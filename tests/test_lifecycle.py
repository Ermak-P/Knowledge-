"""Lifecycle approvals, graph integrity, recovery and reactivation."""
from contextlib import closing
from copy import deepcopy
import json
import hashlib
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from knowledge.core.store import Store, checkpoint
from knowledge.core import lifecycle as life, discovery as disc
from knowledge.core import discovery_freshness, discovery_reconciliation, discovery_source
from knowledge.core.util import KnowledgeError, canonical_json, loads, digest
from fixtures import addition, fixture, initialized, approve, git


class HistoricalUpgradeCompatibilityTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store=initialized(Path(temp.name))
        self.value=addition('synthetic.old','Historical fixture record.')
        # Earlier P0 -> P1 runtimes wrote exactly this reason and did not
        # generate a receipt: the first revision represents pre-plan state.
        with self.store.connection(True) as db:
            for op in self.value['operations']:
                db.execute('INSERT INTO records VALUES (?,?,?)',
                           (op['id'],op['kind'],canonical_json(op['payload'])))
                life.append(db,op['id'],op['kind'],op['payload'],'active','upgrade',
                            'preserved P0 payload; verification time unknown',None)

    def test_legacy_p0_revision_is_preserved_and_allows_new_import(self):
        before=self.store.path.read_bytes()
        self.assertTrue(self.store.validate()['ok'])
        self.assertEqual(self.store.init()['counts'],{'claims':1,'evidence':1,'relationships':0})
        self.assertEqual(self.store.path.read_bytes(),before)
        prior=self.store.export()['revisions']
        self.assertEqual(self.store.lookup('claims','synthetic.old')['result'],'found')
        self.store.submit(addition('synthetic.new','Independent new fixture record.'))
        approve(self.store)
        result=self.store.export()
        self.assertTrue(all(row in result['revisions'] for row in prior))
        self.assertEqual(len(result['records']['claims']),2)
        self.assertTrue(self.store.validate()['ok'])

    def test_arbitrary_unowned_revision_is_still_rejected(self):
        with closing(sqlite3.connect(self.store.path)) as db,db:
            raw,=db.execute('SELECT payload FROM revisions WHERE id=?',('synthetic.old',)).fetchone()
            row=loads(raw)
            row['reason']='arbitrary unowned revision'
            db.execute('UPDATE revisions SET payload=? WHERE id=?',(canonical_json(row),'synthetic.old'))
        with self.assertRaisesRegex(KnowledgeError,'unowned-historical-revision'):
            self.store.validate()
        with self.assertRaisesRegex(KnowledgeError,'unowned-historical-revision'):
            self.store.lookup('claims','synthetic.old')


class LifecyclePipelineTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name);fixture(self.root);self.s=initialized(self.root)
    def tearDown(self):self.tmp.cleanup()
    def scan(self,**kwargs):return disc.scan(self.s,max_files=10000,**kwargs)

    def test_scan_resume_source_drift_and_idempotence(self):
        r=disc.scan(self.s,max_files=1);self.assertFalse(r['complete']);self.assertTrue(r['observations'])
        # Actual new process resumes durable observations, not an in-memory instance.
        p=subprocess.run([sys.executable,'-m','knowledge.core.cli','scan','--root',str(self.root),'--scan-id',r['id'],'--max-files','100'],timeout=60,capture_output=True,text=True)
        self.assertEqual(p.returncode,0,p.stdout);done=loads(p.stdout);self.assertTrue(done['complete'])
        count=len(self.s.status()['queue']);self.scan();self.assertEqual(len(self.s.status()['queue']),count)
        (self.root/'Api/New.cs').write_text('public class New {}')
        with self.assertRaisesRegex(KnowledgeError,'stale-scan'):disc.scan(self.s,r['id'])
        self.assertFalse(done['semantic_coverage_complete']);self.assertTrue(any(e['status']=='partial' for e in done['coverage'].values()))

    def test_removed_component_complete_pipeline(self):
        independent=self.root/'Tests/Independent.cs'
        independent.write_text('public class Independent { public string Label => "EM historical logs"; }\n')
        git(self.root,'add','-A');git(self.root,'commit','-m','synthetic independent EM label')
        before=self.scan();approve(self.s)
        reviewed=addition('synthetic.em.history','Independent formatter labels historical EM logs.')
        reviewed['operations'][1]['payload'].update(source='Tests/Independent.cs',location='Tests/Independent.cs#L1',content_hash='sha256:'+hashlib.sha256(independent.read_bytes()).hexdigest())
        self.s.submit(reviewed)
        wiring=next(o for o in before['observations'] if o['category']=='wiring')
        declaration=next(o for o in before['observations'] if o['subject']=='ExternalManagement' and o['category']=='declaration')
        consumer=self.s.lookup('claims',wiring['id'])['record']
        relation=dict(id='synthetic.removal.dependency',type='depends_on',**{'from':consumer['id'],'to':declaration['id']},provenance={'actor':'synthetic','method':'reviewed fixture wiring'})
        self.s.submit(life.batch([life.op('update','claims',consumer['id'],1,dict(consumer,depends_on=[declaration['id']])),life.op('add','relationships',relation['id'],0,relation)],'Reviewed synthetic registration/declaration dependency'));approve(self.s)
        base=git(self.root,'rev-parse','HEAD')
        old={o['id'] for o in before['observations'] if o['path']=='Core/ExternalManagement.cs'}
        (self.root/'Core/ExternalManagement.cs').unlink()
        (self.root/'Api/appsettings.json').write_text('{}\n')
        (self.root/'Api/Program.cs').write_text('services.AddDbContext<AppContext>();\n')
        git(self.root,'add','-A');git(self.root,'commit','-m','synthetic complete removal')
        after=self.scan(base=base,head='HEAD');preview=disc.reconcile(self.s,after['id'])
        self.assertTrue(preview['proposal'])
        self.assertNotIn('synthetic.em.history',[o['id'] for o in preview['proposal']['operations']])
        self.s.submit(preview['proposal']);p=approve(self.s)
        self.assertTrue(old)
        self.assertEqual(life.history(self.s,relation['id'])['revisions'][-1]['lifecycle'],'retired')
        for i in old:
            h=life.history(self.s,i)['revisions'];self.assertEqual(h[-1]['lifecycle'],'retired');self.assertEqual(len(h),2)
        self.assertFalse(any(c['id'] in old for c in self.s.context('ExternalManagement')['claims']))
        self.assertTrue(self.s.context('Independent')['claims'])
        self.assertIn('synthetic.em.history',[c['id'] for c in self.s.context('historical EM logs')['claims']])
        self.assertEqual(self.s.apply(p,p)['result'],'already-committed')

    def test_source_change_invalidates_discovery_approval(self):
        self.scan();p=self.s.prepare()['fingerprint'];(self.root/'Tests/New.cs').write_text('public class New {}')
        with self.assertRaisesRegex(KnowledgeError,'stale-plan'):self.s.apply(p,p)
        self.assertFalse(self.s.export()['records']['claims'])

    def test_freshness_no_false_retirement_and_no_promotion(self):
        r=self.scan();approve(self.s);c=next(c for c in self.s.export()['records']['claims'] if 'Independent' in c['statement'])
        path=self.root/'Tests/Independent.cs';path.write_text('// unrelated\n'+path.read_text())
        self.assertTrue(discovery_freshness.freshness(self.root,c,self.s.export()['records'])['trusted'])
        path.unlink();r=self.scan();rec=disc.reconcile(self.s,r['id'])
        self.assertIsNone(rec['proposal']);self.assertNotIn(c['id'],[c['id'] for c in self.s.context('Independent')['claims']])
        self.assertEqual(self.s.lookup('claims',c['id'])['record']['status'],'CONFIRMED')
        # External facts and historical/independent mentions never retire by text matching.
        a=addition('external.em','External EM was historically deployed.','INFERRED');self.s.submit(a);approve(self.s)
        r=self.scan();row=next(x for x in disc.reconcile(self.s,r['id'])['claims'] if x['id']=='external.em')
        self.assertEqual(row['classification'],'not-verifiable');self.assertFalse(row['retirement_proposed'])

    def test_incremental_rename_add_delete_dirty_and_range(self):
        self.scan();approve(self.s);base=git(self.root,'rev-parse','HEAD')
        (self.root/'Tests/Independent.cs').rename(self.root/'Tests/Renamed.cs')
        (self.root/'Tests/New.cs').write_text('public class NewThing {}\n')
        git(self.root,'add','-A');git(self.root,'commit','-m','synthetic rename addition')
        (self.root/'Api/Program.cs').write_text('app.MapGet("/new", () => "new");\n')
        r=self.scan(base=base,head='HEAD');self.assertIn('R100',r['snapshot']['delta']['committed']);self.assertEqual(r['snapshot']['snapshot_kind'],'working-tree-with-hashes')
        self.assertTrue(any(o['subject']=='NewThing' for o in r['observations']));self.assertTrue(r['snapshot']['dirty'])
        with self.assertRaises(KnowledgeError):self.scan(base='missing',head='HEAD')

    def test_scan_interruption_preserves_completed_checkpoint(self):
        first=disc.scan(self.s,max_files=1)
        code="from knowledge.core import store,discovery;import os;s=store.Store("+repr(str(self.root))+");store.checkpoint=lambda phase:os._exit(73) if phase=='before-commit' else None;discovery.scan(s,"+repr(first['id'])+",100)"
        self.assertEqual(subprocess.run([sys.executable,'-c',code],timeout=60).returncode,73)
        checkpoint=disc.status(self.s,first['id'])['scans'][0];self.assertEqual(checkpoint,{k:v for k,v in first.items() if k!='ok'})
        done=disc.scan(self.s,first['id'],100);self.assertTrue(done['complete']);self.assertEqual(len({o['id'] for o in done['observations']}),len(done['observations']))

    def test_incomplete_blocked_and_changed_evidence_refuse_absence(self):
        self.scan();approve(self.s);base=git(self.root,'rev-parse','HEAD')
        (self.root/'Core/ExternalManagement.cs').unlink();(self.root/'Api/Program.cs').write_text('')
        git(self.root,'add','-A');git(self.root,'commit','-m','synthetic removal')
        (self.root/'Tests/Huge.cs').write_text('x'*(discovery_source.LIMIT+1))
        r=self.scan(base=base,head='HEAD');self.assertFalse(r['complete']);self.assertIsNone(disc.reconcile(self.s,r['id'])['proposal'])

    def test_rejected_proposal_remains_rejected_on_new_snapshot(self):
        self.scan();cid=self.s.status()['queue'][0]['id'];life.dispose(self.s,cid,'rejected','unsupported')
        original=next(q for q in self.s.export()['queue'] if q['id']==cid);(self.root/'README.md').write_text('Unrelated new docs.')
        self.scan();queue=self.s.export()['queue']
        self.assertEqual(next(q for q in queue if q['id']==cid)['status'],'rejected')
        self.assertFalse(any(q['id']!=cid and q['payload']['version']==2 and discovery_reconciliation.proposal_identity(q['payload'])==discovery_reconciliation.proposal_identity(original['payload']) for q in queue))


class HistoricalGraphTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name);self.s=initialized(self.root)

    def test_update_old_ack_supersede_and_history(self):
        source=self.root/'Fixture.cs';source.write_text('Independent synthetic fixture.\n')
        value=addition('synthetic.independent','Independent synthetic assertion.')
        value['operations'][1]['payload']['content_hash']='sha256:'+hashlib.sha256(source.read_bytes()).hexdigest()
        self.s.submit(value);old_plan=approve(self.s);c=value['operations'][0]['payload']
        change=dict(c,statement='Synthetic revised independent declaration.')
        successor=dict(c,id='synthetic.successor',statement='Synthetic explicit successor.')
        # Add evidence pointing to successor through an existing source-backed payload.
        e=dict(next(e for e in self.s.export()['records']['evidence'] if e['id']==c['evidence'][0]),id='synthetic.evidence',substantiates=[successor['id']])
        successor['evidence']=[e['id']]
        self.s.submit(life.batch([life.op('update','claims',c['id'],1,change)],'synthetic update'));approve(self.s)
        self.s.acknowledge(old_plan);self.s.apply(old_plan,old_plan)
        self.assertEqual(self.s.lookup('claims',c['id'])['record']['statement'],change['statement'])
        self.s.submit(life.batch([life.op('add','claims',successor['id'],0,successor),life.op('add','evidence',e['id'],0,e),life.op('supersede','claims',c['id'],2,successor=successor['id'])],'synthetic replacement'))
        approve(self.s);self.assertEqual(life.history(self.s,c['id'])['revisions'][-1]['lifecycle'],'superseded')
        self.assertNotIn(c['id'],[c['id'] for c in self.s.context('independent')['claims']])

    def test_disposition_and_valid_batch(self):
        cid=self.s.submit(addition())['candidate']
        life.dispose(self.s,cid,'deferred','human review required');self.s.submit(addition())
        self.assertEqual(next(q for q in self.s.status()['queue'] if q['id']==cid)['status'],'deferred')
        self.s.submit(addition('synthetic.other','Independent reviewed claim.'))
        self.assertNotIn(cid,self.s.prepare()['included']);approve(self.s)
        self.assertEqual(self.s.status()['reviews'][0]['reason'],'human review required')

    def test_graph_dependent_retirement_requires_reviewed_closure(self):
        for name in ('a','b'):self.s.submit(addition('synthetic.'+name,'Independent claim '+name))
        approve(self.s);a,b=self.s.export()['records']['claims']
        b=dict(b,depends_on=[a['id']]);rel=dict(id='synthetic.dep',type='depends_on',**{'from':b['id'],'to':a['id']},provenance={'actor':'synthetic','method':'fixture'})
        self.s.submit(life.batch([life.op('update','claims',b['id'],1,b),life.op('add','relationships',rel['id'],0,rel)],'dependency'));approve(self.s)
        x=self.s.submit(life.batch([life.op('retire','claims',a['id'],1)],'retirement'))
        self.assertFalse(self.s.prepare()['ok']);life.dispose(self.s,x['candidate'],'rejected','requires closure')
        self.s.submit(life.batch([life.op('retire','claims',a['id'],1),life.op('retire','claims',b['id'],2),life.op('retire','relationships',rel['id'],1)],'reviewed closure'));approve(self.s)
        self.assertEqual(life.history(self.s,rel['id'])['revisions'][-1]['lifecycle'],'retired')

    def test_mixed_add_update_retire_ack_crash_and_competing_approval(self):
        for name in ('a','b'):self.s.submit(addition('synthetic.'+name,'Independent claim '+name))
        approve(self.s);a,b=self.s.export()['records']['claims']
        new=dict(a,id='synthetic.new',statement='Synthetic distinct new claim.')
        e=dict(next(e for e in self.s.export()['records']['evidence'] if e['id']==a['evidence'][0]),id='synthetic.new.evidence',substantiates=[new['id']]);new['evidence']=[e['id']]
        ops=[life.op('update','claims',a['id'],1,dict(a,statement=a['statement']+' revised')),life.op('retire','claims',b['id'],1),life.op('add','claims',new['id'],0,new),life.op('add','evidence',e['id'],0,e)]
        self.s.submit(life.batch(ops,'synthetic mixed actions'));p=self.s.prepare()['fingerprint']
        code="from knowledge.core import store;import os;s=store.Store("+repr(str(self.root))+");store.checkpoint=lambda phase:os._exit(73) if phase=='canonical-record-written' else None;s.apply("+repr(p)+","+repr(p)+")"
        self.assertEqual(subprocess.run([sys.executable,'-c',code],timeout=60).returncode,73)
        self.assertEqual(self.s.lookup('claims',new['id'])['result'],'no-match');self.assertEqual(len(life.history(self.s,a['id'])['revisions']),1)
        # Two actual processes apply one exact plan. The loser may observe bounded contention or already committed.
        code="from knowledge.core import store;from knowledge.core.util import KnowledgeError;s=store.Store("+repr(str(self.root))+")\ntry: s.apply("+repr(p)+","+repr(p)+")\nexcept KnowledgeError as e:\n assert e.code=='store-busy-retry'"
        processes=[subprocess.Popen([sys.executable,'-c',code]) for _ in range(2)]
        try:
            self.assertEqual([p.wait(timeout=30) for p in processes],[0,0])
        finally:
            for process in processes:
                if process.poll() is None:process.kill();process.wait(timeout=10)
        self.assertEqual(len(life.history(self.s,a['id'])['revisions']),2)
        code="from knowledge.core import store;import os;s=store.Store("+repr(str(self.root))+");store.checkpoint=lambda phase:os._exit(73) if phase=='acknowledgment-written' else None;s.acknowledge("+repr(p)+")"
        self.assertEqual(subprocess.run([sys.executable,'-c',code],timeout=60).returncode,73);self.s.recover();self.s.acknowledge(p)
        self.assertEqual(self.s.lookup('claims',new['id'])['result'],'found')
        self.assertEqual(life.history(self.s,b['id'])['revisions'][-1]['lifecycle'],'retired')

    def test_retired_edge_does_not_constrain_new_current_payload(self):
        s=self.s
        for name in ('a','b'):s.submit(addition('synthetic.'+name,'Independent claim '+name))
        approve(s);a,b=s.export()['records']['claims'];linked=dict(b,depends_on=[a['id']]);rel=dict(id='synthetic.relation',type='depends_on',**{'from':b['id'],'to':a['id']},provenance={'actor':'synthetic','method':'fixture'})
        s.submit(life.batch([life.op('update','claims',b['id'],1,linked),life.op('add','relationships',rel['id'],0,rel)],'synthetic link'));approve(s)
        s.submit(life.batch([life.op('update','claims',b['id'],2,b),life.op('retire','relationships',rel['id'],1),life.op('retire','claims',a['id'],1)],'retain independent dependent with reviewed edge removal'));approve(s)
        self.assertEqual(s.lookup('claims',b['id'])['record']['depends_on'],[])
        self.assertEqual(life.history(s,b['id'])['revisions'][1]['record']['depends_on'],[a['id']])
        self.assertEqual(life.history(s,rel['id'])['revisions'][-1]['lifecycle'],'retired')


class RecoveryTests(unittest.TestCase):
    def test_historical_database_migration_preserves_receipts_and_requires_new_approval(self):
        from fixtures import legacy_addition
        from knowledge.core.store import create_tables
        from knowledge.core.util import fingerprint
        with tempfile.TemporaryDirectory() as tmp:
            s=Store(tmp);s.base.mkdir()
            imported=legacy_addition();pending=legacy_addition('other','Other pending claim.')
            with closing(sqlite3.connect(s.path)) as db:
                create_tables(db,s.project.identity,historical=True)
                for kind,rows in imported['records'].items():
                    db.executemany('INSERT INTO records VALUES (?,?,?)',
                                   [(r['id'],kind,canonical_json(r)) for r in rows])
                old={}
                for item,status in ((imported,'COMMITTED'),(pending,'PREPARED')):
                    cid=digest(item)
                    plan=dict(version=1,project=s.project.identity,base=fingerprint(imported['records']),
                              candidates={cid:item},included=[cid],skipped=[],blocked=[])
                    pid=fingerprint(plan);old[status]=pid
                    db.execute('INSERT INTO plans VALUES (?,?,?)',(pid,canonical_json(plan),status))
                    db.execute('INSERT INTO queue VALUES (?,?,?,NULL)',(cid,canonical_json(item),'pending'))
                db.commit()
            before=s.export()
            with self.assertRaisesRegex(KnowledgeError,'upgrade-required'):s.prepare()
            p=life.upgrade_preview(s)
            code="from knowledge.core import store,lifecycle;import os;s=store.Store("+repr(tmp)+");store.checkpoint=lambda phase:os._exit(73) if phase=='before-commit' else None;lifecycle.upgrade(s,"+repr(p['fingerprint'])+")"
            self.assertEqual(subprocess.run([sys.executable,'-c',code],timeout=60).returncode,73)
            self.assertEqual(s.export(),before)
            result=life.upgrade(s,p['fingerprint']);self.assertTrue(Path(result['backup']).is_file())
            self.assertEqual({k:s.export()[k] for k in before},before)
            s.recover()
            with self.assertRaisesRegex(KnowledgeError,'stale-plan'):s.apply(old['PREPARED'],old['PREPARED'])
            plan=s.prepare();self.assertTrue(plan['ok'],plan['blocked'])
            self.assertEqual(plan['resolved'][digest(pending)]['version'],2)
            s.apply(plan['fingerprint'],plan['fingerprint']);s.recover()
            self.assertEqual(s.lookup('claims','other')['record'],pending['records']['claims'][0])
            self.assertEqual(life.upgrade(s,life.upgrade_preview(s)['fingerprint'])['result'],'already-upgraded')
            from knowledge.core import plan_storage
            before=s.export()
            retention=plan_storage.preview(tmp,compact_receipts=True)
            self.assertEqual([row['fingerprint'] for row in retention['preview']['compact_receipts']],[old['COMMITTED']])
            result=plan_storage.clean(tmp,retention['preview'],retention['fingerprint'])
            self.assertEqual(result['compacted_receipts'],1)
            self.assertEqual(s.export(),before)
            self.assertEqual(s.apply(old['COMMITTED'],old['COMMITTED'])['result'],'already-committed')
            s.acknowledge(old['COMMITTED']);self.assertEqual(s.export(),before)

    def test_source_drift_during_apply_rolls_back_knowledge_only(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);s=initialized(root);disc.scan(s,max_files=100);p=s.prepare()['fingerprint']
            source=root/'Tests/Independent.cs'
            def mutate(phase):
                if phase=='canonical-record-written':source.write_text('public class ConcurrentEdit {}\n')
            with patch('knowledge.core.store.checkpoint',mutate):
                with self.assertRaisesRegex(KnowledgeError,'source-drift-before-commit'):s.apply(p,p)
            self.assertEqual(s.export()['records']['claims'],[])
            self.assertEqual(source.read_text(),'public class ConcurrentEdit {}\n')
            queue=s.status()['queue'];self.assertTrue(queue)
            self.assertTrue(all(q['status']=='pending' for q in queue))


class SuccessorIntegrityTests(unittest.TestCase):
    def test_successor_requires_claim_and_historical_chains_remain_valid(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);s=initialized(root)
            for name in ('a','b','c'):s.submit(addition('synthetic.'+name,'Independent claim '+name))
            approve(s);a,b,c=s.export()['records']['claims']
            rejected=s.submit(life.batch([life.op('supersede','claims',a['id'],1,successor=a['evidence'][0])],'invalid evidence successor'))
            self.assertFalse(s.prepare()['ok']);life.dispose(s,rejected['candidate'],'rejected','successor must be a claim')
            s.submit(life.batch([life.op('supersede','claims',a['id'],1,successor=b['id'])],'first successor'));approve(s)
            s.submit(life.batch([life.op('supersede','claims',b['id'],1,successor=c['id'])],'later successor'));approve(s)
            self.assertEqual(life.history(s,a['id'])['revisions'][-1]['successor'],b['id'])
            self.assertEqual(life.history(s,b['id'])['revisions'][-1]['successor'],c['id']);self.assertTrue(s.validate()['ok'])
            s.submit(life.batch([life.op('supersede','claims',c['id'],1,successor=a['id'])],'invalid successor cycle'))
            self.assertFalse(s.prepare()['ok'])


class ReactivationModelTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name);self.s=initialized(self.root)
        for name in ('a','b','c'):self.s.submit(addition('synthetic.'+name,'Independent claim '+name))
        approve(self.s)
        self.a,self.b,_=self.s.export()['records']['claims']
        self.s.submit(life.batch([life.op('retire','claims',self.a['id'],1)],'synthetic manual retirement'))
        self.retired_plan=approve(self.s)
    def tearDown(self):self.tmp.cleanup()
    def submit(self,ops):return self.s.submit(life.batch(ops,'explicit reviewed round-2 batch'))
    def relationship(self):
        return dict(id='synthetic.r2.edge',type='depends_on',**{'from':self.b['id'],'to':self.a['id']},provenance={'actor':'synthetic','method':'fixture'})
    def mixed(self,reactivate_relationship=False):
        updated=dict(self.a,statement=self.a['statement']+' Reviewed reintroduction.')
        relation=self.relationship()
        ops=[life.op('reactivate','claims',self.a['id'],2,updated),life.op('update','claims',self.b['id'],1,dict(self.b,depends_on=[self.a['id']])),
             life.op('reactivate' if reactivate_relationship else 'add','relationships',relation['id'],2 if reactivate_relationship else 0,relation)]
        return updated,ops

    def test_duplicate_reactivation_is_rejected_before_writes(self):
        replacement=dict(self.a,id='synthetic.replacement')
        evidence=deepcopy(next(e for e in self.s.export()['records']['evidence'] if e['id']==self.a['evidence'][0]))
        evidence.update(id='synthetic.replacement.evidence',substantiates=[replacement['id']],provenance={'actor':'synthetic-reviewer','method':'reviewed-fixture-source'});replacement['evidence']=[evidence['id']]
        self.submit([life.op('add','claims',replacement['id'],0,replacement),life.op('add','evidence',evidence['id'],0,evidence)]);approve(self.s)
        self.assertTrue(self.s.validate()['ok']) # inactive historical duplicate is allowed
        before=life.history(self.s,self.a['id'])
        self.submit([life.op('reactivate','claims',self.a['id'],2,self.a)]);preview=self.s.prepare()
        self.assertFalse(preview['ok']);self.assertIn('duplicate-statement',[b['code'] for b in preview['blocked']])
        self.assertEqual(life.history(self.s,self.a['id']),before)
        with self.assertRaises(KnowledgeError):self.s.apply(preview['fingerprint'],preview['fingerprint'])

    def test_valid_mixed_reactivation_uses_new_payload_and_final_graph(self):
        expected,ops=self.mixed();self.submit(ops);preview=self.s.prepare();self.assertTrue(preview['ok'],preview)
        with self.s.connection() as db:simulated=life.simulate(self.s,db,preview['candidates'])
        pid=preview['fingerprint'];self.s.apply(pid,pid);self.s.acknowledge(pid)
        self.assertEqual(simulated,self.s.export()['records'])
        self.assertEqual(self.s.lookup('claims',self.a['id'])['record'],expected)
        self.assertEqual(self.s.lookup('claims',self.b['id'])['record']['depends_on'],[self.a['id']])
        self.assertEqual([r['lifecycle'] for r in life.history(self.s,self.a['id'])['revisions']],['active','retired','active'])
        self.assertTrue(self.s.validate()['ok'])

    def test_reactivation_payload_orphans_cycles_and_inactive_dependencies_fail_preview(self):
        cases=[ [life.op('reactivate','claims',self.a['id'],2,dict(self.a,depends_on=['missing.claim']))],
                [life.op('reactivate','claims',self.a['id'],2,dict(self.a,depends_on=[self.b['id']])),life.op('update','claims',self.b['id'],1,dict(self.b,depends_on=[self.a['id']]))] ]
        for ops in cases:
            with self.subTest(ops=ops):
                before=life.history(self.s,self.a['id']);submitted=self.submit(ops);preview=self.s.prepare();self.assertFalse(preview['ok'])
                self.assertEqual(life.history(self.s,self.a['id']),before);life.dispose(self.s,submitted['candidate'],'rejected','invalid resulting model')
        self.submit([life.op('retire','claims',self.b['id'],1)]);approve(self.s)
        self.submit([life.op('reactivate','claims',self.a['id'],2,dict(self.a,depends_on=[self.b['id']]))]);self.assertFalse(self.s.prepare()['ok'])
        with self.assertRaises(KnowledgeError):life.batch([life.op('reactivate','claims',self.a['id'],2,dict(self.a,unsupported=True))],'bad payload')

    def test_retired_relationship_reactivation_checks_final_endpoints(self):
        # Add a valid edge while A is active, then retire edge and A together.
        self.submit([life.op('reactivate','claims',self.a['id'],2,self.a),life.op('update','claims',self.b['id'],1,dict(self.b,depends_on=[self.a['id']])),life.op('add','relationships','synthetic.r2.edge',0,self.relationship())]);approve(self.s)
        self.submit([life.op('retire','relationships','synthetic.r2.edge',1),life.op('retire','claims',self.a['id'],3),life.op('update','claims',self.b['id'],2,self.b)]);approve(self.s)
        bad=self.submit([life.op('reactivate','relationships','synthetic.r2.edge',2,self.relationship())]);self.assertFalse(self.s.prepare()['ok'])
        life.dispose(self.s,bad['candidate'],'rejected','inactive endpoints')
        self.submit([life.op('reactivate','claims',self.a['id'],4,self.a),life.op('update','claims',self.b['id'],3,dict(self.b,depends_on=[self.a['id']])),life.op('reactivate','relationships','synthetic.r2.edge',2,self.relationship())])
        approve(self.s);self.assertEqual(life.history(self.s,'synthetic.r2.edge')['revisions'][-1]['lifecycle'],'active')

    def test_validate_rejects_corrupt_active_duplicate_without_deleting_history(self):
        # Test-only corruption retains an immutable earlier receipt and matching latest payload.
        with self.s.connection(True) as db:
            bad=dict(self.b,statement=next(c for c in self.s.export()['records']['claims'] if c['id'] not in (self.a['id'],self.b['id']))['statement'])
            db.execute('UPDATE records SET payload=? WHERE id=?',(canonical_json(bad),self.b['id']))
            life.append(db,self.b['id'],'claims',bad,'active','test-only-corruption','synthetic corrupt fixture',None)
        with self.assertRaisesRegex(KnowledgeError,'duplicate-statement'):Store(self.root).validate()
        with closing(sqlite3.connect(self.s.path)) as db, db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM revisions WHERE id=?',(self.b['id'],)).fetchone()[0],2)
            self.assertEqual(db.execute('SELECT payload FROM records WHERE id=?',(self.b['id'],)).fetchone()[0],canonical_json(bad))

    def test_real_reactivation_crashes_approval_recovery_and_old_retries(self):
        expected,ops=self.mixed();self.submit(ops);preview=self.s.prepare();self.assertTrue(preview['ok']);pid=preview['fingerprint']
        with self.assertRaises(KnowledgeError):self.s.apply(pid,'wrong approval')
        from fixtures import addition
        extra=self.s.submit(addition('synthetic.extra','Synthetic unrelated pending proposal.'))
        with self.assertRaises(KnowledgeError):self.s.apply(pid,pid)
        life.dispose(self.s,extra['candidate'],'deferred','preserve unrelated proposal')
        code='from knowledge.core import store;import os;s=store.Store('+repr(str(self.root))+');store.checkpoint=lambda p:os._exit(73) if p=="after-canonical-commit" else None;s.apply('+repr(pid)+','+repr(pid)+')'
        self.assertEqual(subprocess.run([sys.executable,'-c',code],timeout=60).returncode,73)
        self.assertEqual(len(life.history(self.s,self.a['id'])['revisions']),3)
        self.s.recover();self.s.acknowledge(pid);self.s.apply(pid,pid)
        self.s.apply(self.retired_plan,self.retired_plan);self.s.acknowledge(self.retired_plan)
        self.assertEqual(self.s.lookup('claims',self.a['id'])['record'],expected)
        self.assertEqual(len(life.history(self.s,self.a['id'])['revisions']),3)

    def test_inactive_successor_is_rejected_by_resulting_model(self):
        third=next(c for c in self.s.export()['records']['claims'] if c['id'] not in (self.a['id'],self.b['id']))
        self.submit([life.op('retire','claims',third['id'],1)]);approve(self.s)
        self.submit([life.op('reactivate','claims',self.a['id'],2,self.a),life.op('supersede','claims',self.b['id'],1,successor=third['id'])])
        preview=self.s.prepare();self.assertFalse(preview['ok'])
        self.assertIn('inactive-successor-terminal',[b['code'] for b in preview['blocked']])
        self.assertEqual(life.history(self.s,self.a['id'])['revisions'][-1]['lifecycle'],'retired')

    def test_conflicting_operations_are_not_order_dependent(self):
        from fixtures import addition
        value=addition('synthetic.shared','Synthetic shared target.')
        self.s.submit(value)
        candidate=self.s.submit(life.batch([life.op('update','claims','synthetic.shared',0,dict(value['operations'][0]['payload'],statement='Changed shared target.'))],'ambiguous same target'))
        self.assertFalse(self.s.prepare()['ok'])
        with self.s.connection() as db:
            for items in ({'add':value,'update':life.batch([life.op('update','claims','synthetic.shared',0,value['operations'][0]['payload'])],'test')},
                          {'update':life.batch([life.op('update','claims','synthetic.shared',0,value['operations'][0]['payload'])],'test'),'add':value}):
                with self.assertRaises(KnowledgeError):life.simulate(self.s,db,items)
        self.assertEqual(self.s.lookup('claims','synthetic.shared')['result'],'no-match')
