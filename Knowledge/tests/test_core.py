from contextlib import closing
import hashlib
import json
import multiprocessing
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from knowledge.core.store import Store
from knowledge.core.project import Project
from knowledge.core.util import KnowledgeError, canonical_json, loads
from knowledge.core import migration

from fixtures import addition,legacy_addition,legacy_fixture


def competing(root,barrier,results,automatic):
    barrier.wait(timeout=20)
    try:
        result=Store(root).submit(addition('synthetic.other','Synthetic basket preserves quantities.') if automatic else addition())
        results.put(result['result'])
    except KnowledgeError as e:
        results.put(e.code)


def crash(root,phase,operation,pid=None):
    def kill(p):
        if p==phase: os._exit(73)
    with patch('knowledge.core.store.checkpoint',kill),patch('knowledge.core.migration.checkpoint',kill):
        s=Store(root)
        if operation=='submit': s.submit(addition())
        elif operation=='apply': s.apply(pid,pid)
        elif operation=='ack': s.acknowledge(pid)
        elif operation=='init': s.init()
        else: migration.apply(root,pid)


class CoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='knowledge-tests-')
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'проект with spaces'; self.root.mkdir()
        (self.root/'Fixture.cs').write_text('Synthetic basket preserves quantities.\n')
        self.s=Store(self.root); self.s.init()

    def commit(self,item=None):
        self.s.submit(item or addition()); p=self.s.prepare(); self.assertTrue(p['ok']); f=p['fingerprint']
        self.s.apply(f,f); self.s.acknowledge(f); return f

    def test_init_and_version_cli(self):
        self.assertEqual(self.s.validate()['counts'],{'claims':0,'evidence':0,'relationships':0})
        p=subprocess.run([sys.executable,'-m','knowledge.core.cli','version','--root',str(self.root)],timeout=60,capture_output=True,text=True)
        self.assertEqual(p.returncode,0,p.stderr); self.assertEqual(loads(p.stdout)['operations'],['add','update','retire','supersede','reactivate'])
        self.assertTrue(self.s.has_revisions())
        self.assertNotIn('v2_operations',loads(p.stdout))
        self.assertNotIn('candidate_versions',loads(p.stdout))
        self.assertFalse((self.root/'.knowledge/tools').exists())

    def test_end_to_end_identity_provenance(self):
        item=addition()
        item['operations'][1]['payload']['content_hash']='sha256:'+hashlib.sha256((self.root/'Fixture.cs').read_bytes()).hexdigest()
        f=self.commit(item)
        self.assertEqual(self.s.lookup('claims','synthetic.rule')['record'],item['operations'][0]['payload'])
        q=self.s.context('synthetic.rule'); self.assertEqual(q['claims'][0]['provenance'],item['operations'][0]['payload']['provenance'])
        self.assertEqual(q['evidence'][0]['id'],'evidence.synthetic.rule')
        self.assertEqual(self.s.status()['queue'][0]['binding'],f)

    def test_duplicate_retry(self):
        f=self.commit(); self.assertEqual(self.s.submit(addition())['result'],'duplicate')
        self.assertEqual(self.s.apply(f,f)['result'],'already-committed'); self.s.acknowledge(f)
        self.assertEqual(self.s.validate()['counts']['claims'],1)

    def test_busy_all_mutations(self):
        from knowledge.core import lifecycle as life
        cid=self.s.submit(addition())['candidate']; p=self.s.prepare()['fingerprint']
        with self.s.connection(True):
            for fn in [lambda:self.s.submit(addition()),self.s.prepare,
                       lambda:self.s.apply(p,p),lambda:self.s.acknowledge(p),
                       lambda:life.dispose(self.s,cid,'deferred','test')]:
                with self.assertRaisesRegex(KnowledgeError,'store-busy-retry'): fn()
        self.s.apply(p,p); self.s.acknowledge(p)

    def test_competing_writers(self):
        ctx=multiprocessing.get_context('fork' if os.name=='posix' else 'spawn'); barrier=ctx.Barrier(3); results=ctx.Queue()
        workers=[ctx.Process(target=competing,args=(str(self.root),barrier,results,i)) for i in (False,True)]
        try:
            for p in workers:p.start()
            barrier.wait(timeout=20)
            for p in workers:p.join(20);self.assertEqual(p.exitcode,0)
        finally:
            for p in workers:
                if p.is_alive():p.kill();p.join(5)
        values=[results.get(timeout=2) for _ in workers]
        self.assertIn('submitted',values)
        self.assertTrue(all(v in ('submitted','store-busy-retry') for v in values),values)
        self.assertEqual(len(self.s.status()['queue']),values.count('submitted'))
        p=self.s.prepare();self.assertTrue(p['ok'],p['blocked']);self.s.apply(p['fingerprint'],p['fingerprint']);self.s.acknowledge(p['fingerprint'])
        self.assertEqual(self.s.validate()['counts']['claims'],1)

    def test_bad_candidates(self):
        originals=self.s.export()
        mutations=[lambda x:x.update(operation='retire'),lambda x:x['operations'][0].update(action='delete'),lambda x:x.update(version=True),
                   lambda x:x.update(lifecycle='retired'),lambda x:x['operations'][0]['payload'].update(id='../escape'),
                   lambda x:x['operations'][0]['payload'].update(statement=' '),
                   lambda x:x['operations'][0]['payload'].update(statement=chr(0xD800)),lambda x:x['operations'][0]['payload'].update(evidence=[])]
        for mutate in mutations:
            item=addition(); mutate(item)
            with self.assertRaises(KnowledgeError):self.s.submit(item)
        self.assertEqual(self.s.export(),originals)

    def test_json_restrictions(self):
        for text in ['{"a":1,"a":2}','{"a":NaN}','{broken']:
            with self.assertRaises(KnowledgeError): loads(text)

    def test_damaged_plan_refused(self):
        self.s.submit(addition());self.s.prepare()
        with closing(sqlite3.connect(self.s.path)) as db, db:db.execute("UPDATE plans SET payload='{}'")
        with self.assertRaisesRegex(KnowledgeError,'corrupt-plan'):self.s.recover()

    def test_conflicting_ids_are_blocked_without_mutating_canonical(self):
        self.s.submit(addition())
        self.s.submit(addition(statement='Changed payload with reused identity.'))
        plan=self.s.prepare()
        self.assertFalse(plan['ok'])
        self.assertEqual(self.s.validate()['counts']['claims'],0)
        with self.assertRaisesRegex(KnowledgeError,'blocked-plan'):
            self.s.apply(plan['fingerprint'],plan['fingerprint'])

    def test_wrong_approval_never_applies(self):
        self.s.submit(addition()); p=self.s.prepare()['fingerprint']
        with self.assertRaisesRegex(KnowledgeError,'exact-approval'):self.s.apply(p,'wrong')
        self.assertEqual(self.s.validate()['counts']['claims'],0)

    def test_queue_change_invalidates_approval(self):
        self.s.submit(addition()); p=self.s.prepare()['fingerprint']
        self.s.submit(addition('another','Synthetic separate item.'))
        with self.assertRaisesRegex(KnowledgeError,'stale-plan'):self.s.apply(p,p)
        self.assertEqual(self.s.validate()['counts']['claims'],0)
        p=self.s.prepare()['fingerprint']; self.s.apply(p,p)

    def test_invalid_graph_is_blocked(self):
        item=addition();item['operations'][1]['payload']['substantiates']=['missing']
        self.s.submit(item);p=self.s.prepare();self.assertFalse(p['ok']);self.assertTrue(p['blocked'])
        with self.assertRaisesRegex(KnowledgeError,'blocked-plan'):self.s.apply(p['fingerprint'],p['fingerprint'])

    def test_corrupt_queue_refused(self):
        item=addition();registered=self.s.submit(item)
        self.assertEqual(self.s.submit(item)['candidate'],registered['candidate'])
        with closing(sqlite3.connect(self.s.path)) as db, db:
            db.execute('UPDATE queue SET payload=?',(canonical_json(addition('wrong','Wrong payload')),))
        with self.assertRaises(KnowledgeError):self.s.submit(item)
        with closing(sqlite3.connect(self.s.path)) as db, db:db.execute("UPDATE queue SET payload='{}'")
        for fn in [self.s.prepare,lambda:self.s.submit(addition()),self.s.recover,self.s.validate]:
            with self.assertRaises(KnowledgeError):fn()

    def test_crash_boundaries(self):
        ctx=multiprocessing.get_context('fork' if os.name=='posix' else 'spawn')
        def run(phase,op,pid=None):
            p=ctx.Process(target=crash,args=(str(self.root),phase,op,pid));p.start();self.addCleanup(lambda p=p: p.kill() if p.is_alive() else None);p.join(20);self.assertEqual(p.exitcode,73)
        run('queue-written','submit');self.assertEqual(self.s.status()['queue'],[])
        self.s.submit(addition());pid=self.s.prepare()['fingerprint']
        run('canonical-record-written','apply',pid);self.assertEqual(self.s.validate()['counts']['claims'],0)
        run('after-canonical-commit','apply',pid);self.assertEqual(self.s.validate()['counts']['claims'],1)
        self.assertEqual(self.s.status()['queue'][0]['status'],'pending')
        run('acknowledgment-written','ack',pid);self.assertEqual(self.s.status()['queue'][0]['status'],'pending')
        self.s.recover();self.assertEqual(self.s.status()['queue'][0]['status'],'imported')
        self.s.recover();self.assertEqual(self.s.validate()['counts']['claims'],1)

    def test_init_crash_before_and_after_publication(self):
        other=self.root.parent/'fresh';other.mkdir()
        for phase in ('init-before-publish','init-after-publish'):
            p=multiprocessing.get_context('fork' if os.name=='posix' else 'spawn').Process(target=crash,args=(str(other),phase,'init'))
            p.start();self.addCleanup(lambda p=p: p.kill() if p.is_alive() else None);p.join(20);self.assertEqual(p.exitcode,73)
            if phase=='init-before-publish':self.assertFalse((other/'.knowledge/store.sqlite3').exists())
            else:self.assertEqual(Store(other).validate()['counts']['claims'],0)
        Store(other).init()

    def test_changed_committed_payload_preserved(self):
        self.s.submit(addition());pid=self.s.prepare()['fingerprint'];self.s.apply(pid,pid)
        with closing(sqlite3.connect(self.s.path)) as db, db:
            row=db.execute("SELECT payload FROM records WHERE kind='claims'").fetchone();item=loads(row[0]);item['statement']='Unrelated edit.'
            db.execute("UPDATE records SET payload=? WHERE kind='claims'",(canonical_json(item),))
        with self.assertRaisesRegex(KnowledgeError,'canonical-revision-mismatch'):self.s.recover()
        with closing(sqlite3.connect(self.s.path)) as db:
            self.assertEqual(loads(db.execute("SELECT payload FROM records WHERE kind='claims'").fetchone()[0])['statement'],'Unrelated edit.')
            self.assertEqual(db.execute('SELECT status FROM queue').fetchone()[0],'pending')

    def test_missing_receipt_and_exact_historical_revision_are_rejected(self):
        from knowledge.core import lifecycle as life
        pid=self.commit();claim=self.s.lookup('claims','synthetic.rule')['record']
        self.commit(life.batch([life.op('update','claims',claim['id'],1,dict(claim,statement='Updated assertion.'))],'review update'))
        self.commit(life.batch([life.op('update','claims',claim['id'],2,claim)],'restore original meaning'))
        with closing(sqlite3.connect(self.s.path)) as db:
            receipt=db.execute('SELECT payload FROM receipts WHERE plan=?',(pid,)).fetchone()[0]
            raw=db.execute('SELECT payload FROM revisions WHERE id=? AND revision=1',(claim['id'],)).fetchone()[0]
            cid=db.execute('SELECT id FROM queue WHERE binding=?',(pid,)).fetchone()[0]
            cases=[
                ("UPDATE queue SET binding=NULL WHERE id=?",(cid,),
                 "UPDATE queue SET binding=? WHERE id=?",(pid,cid),'corrupt-queue-binding'),
                ("UPDATE queue SET status='pending' WHERE id=?",(cid,),
                 "UPDATE queue SET status='imported' WHERE id=?",(cid,),'corrupt-queue-binding'),
                ("UPDATE queue SET binding='unknown-plan' WHERE id=?",(cid,),
                 "UPDATE queue SET binding=? WHERE id=?",(pid,cid),'corrupt-queue-binding'),
                ('DELETE FROM receipts WHERE plan=?',(pid,),
                 'INSERT INTO receipts VALUES (?,?)',(pid,receipt),'receipt-plan-mismatch'),
                ("UPDATE queue SET status='pending',binding=NULL WHERE binding=?",(pid,),
                 "UPDATE queue SET status='imported',binding=? WHERE id IN (SELECT id FROM queue WHERE status='pending')",(pid,),'acknowledgment-ownership-mismatch')]
            for field,value,code in [('record',dict(claim,statement='Corrupted historical assertion.'),'historical-receipt-payload-mismatch'),
                                     ('reason','Unrelated review','historical-revision-ownership-mismatch'),
                                     ('source',{'unrelated':True},'historical-revision-ownership-mismatch')]:
                old=loads(raw);old[field]=value
                cases.append(('UPDATE revisions SET payload=? WHERE id=? AND revision=1',(canonical_json(old),claim['id']),
                              'UPDATE revisions SET payload=? WHERE id=? AND revision=1',(raw,claim['id']),code))
            for sql,args,undo,undo_args,code in cases:
                with self.subTest(code=code,sql=sql):
                    with db:db.execute(sql,args)
                    try:
                        with self.assertRaisesRegex(KnowledgeError,code):self.s.validate()
                    finally:
                        with db:db.execute(undo,undo_args)
            with db:db.execute('DELETE FROM revisions WHERE id=? AND revision=2',(claim['id'],))
            with self.assertRaisesRegex(KnowledgeError,'corrupt-revision-history'):self.s.validate()

    def test_ack_payload_not_just_id(self):
        self.s.submit(addition());pid=self.s.prepare()['fingerprint'];self.s.apply(pid,pid)
        with closing(sqlite3.connect(self.s.path)) as db, db:
            item=addition();item['operations'][0]['payload']['statement']='Replaced same claim ID.'
            from knowledge.core.util import digest
            db.execute('UPDATE queue SET id=?,payload=?',(digest(item),canonical_json(item)))
        with self.assertRaisesRegex(KnowledgeError,'ownership-mismatch'):self.s.acknowledge(pid)
        with closing(sqlite3.connect(self.s.path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM records WHERE kind='claims'").fetchone()[0],1)

    def test_project_roots_and_isolation(self):
        other=self.root.parent/'проект with spaces2';other.mkdir();Store(other).init()
        self.commit();self.assertEqual(Store(other).context('synthetic.rule')['claims'],[])
        self.assertNotEqual(Project(other).identity,Project(self.root).identity)
        for root in [None,str(self.root/'..'),str(self.root/'missing')]:
            with self.assertRaises(KnowledgeError):Project(root)

    def test_copied_store_identity(self):
        import shutil
        other=self.root.parent/'copied';other.mkdir();shutil.copytree(self.s.base,other/'.knowledge')
        with self.assertRaisesRegex(KnowledgeError,'identity-mismatch'):Store(other).validate()

    def test_budget_no_answer_and_unconfirmed(self):
        item=addition(status='INFERRED')
        item['operations'][1]['payload']['content_hash']='sha256:'+hashlib.sha256((self.root/'Fixture.cs').read_bytes()).hexdigest()
        self.commit(item)
        self.assertEqual(self.s.context('synthetic.rule')['claims'],[])
        q=self.s.context('synthetic.rule',include_unconfirmed=True)
        self.assertEqual(q['claims'][0]['status'],'INFERRED'); self.assertFalse(q['claims'][0]['confirmed'])
        self.assertEqual(self.s.context('xylophonequasar')['result'],'insufficient-evidence')
        for size in [256,512,1000,16000]:
            value=self.s.context('synthetic.rule',size,include_unconfirmed=True)
            self.assertLessEqual(len(canonical_json(value).encode()),size)
            if 'truncation' in value:
                self.assertEqual(value['truncation']['returned'],len(value['claims']))
                self.assertEqual(value['truncation']['dropped'],value['truncation']['candidates']-len(value['claims']))
        for size in [-1,True,255,1000001]:
            with self.assertRaises(KnowledgeError):self.s.context('query',size)

    def test_business_rule_requires_authoritative_evidence(self):
        item=addition();item['operations'][0]['payload']['type']='business_rule'
        self.s.submit(item)
        plan=self.s.prepare()
        self.assertFalse(plan['ok'])
        self.assertEqual(plan['blocked'][0]['code'],'confirmed-requires-support')
        self.assertFalse(self.s.export()['records']['claims'])

    def test_legacy_candidate_is_not_admitted(self):
        with self.assertRaisesRegex(KnowledgeError,'unsupported-candidate-version'):
            self.s.submit(legacy_addition())
        self.assertFalse(self.s.status()['queue'])


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'legacy space';self.root.mkdir()
        self.records,self.queue=legacy_fixture(self.root)

    def test_lossless_repeat_restore(self):
        import hashlib
        from knowledge.core.store import SCHEMAS
        from knowledge.core import validation as v
        schema=loads((SCHEMAS/'evidence.schema.json').read_text(encoding='utf-8'))
        schema['properties']['source']['anyOf'].pop()
        self.assertEqual(hashlib.sha256(json.dumps(schema,sort_keys=True).encode()).hexdigest(),v.SCHEMA_HASHES['evidence'])
        before=migration.snapshot(self.root);preview=migration.preview(self.root)
        migration.apply(self.root,preview['fingerprint'])
        exported=Store(self.root).export()
        for g,items in self.records.items():self.assertEqual(sorted(exported['records'][g],key=lambda r:r['id']),sorted(items,key=lambda r:r['id']))
        self.assertEqual(exported['history'][0]['legacy_queue'],self.queue)
        self.assertEqual({q['id']:q['status'] for q in exported['queue']},{q['id']:q['status'] for q in self.queue})
        self.assertTrue(Store(self.root).has_revisions())
        self.assertEqual(len(exported['revisions']),sum(len(rs) for rs in self.records.values()))
        pending=next(q['payload'] for q in self.queue if q['id']=='legacy-pending')
        self.assertEqual(Store(self.root).candidate_text('legacy-pending'),canonical_json(pending))
        for q in self.queue:
            self.assertEqual(next(row['payload'] for row in exported['queue'] if row['id']==q['id']),q['payload'])
            with self.assertRaisesRegex(KnowledgeError,'unsupported-candidate-version'):
                Store(self.root).submit(q['payload'])
        self.assertEqual(migration.snapshot(self.root),before)
        self.assertEqual(migration.apply(self.root,preview['fingerprint'])['result'],'already-migrated')
        dest=self.root.parent/'restored';migration.restore_legacy(self.root,dest)
        original=self.root/'.ai'
        self.assertEqual({p.relative_to(original).as_posix():p.read_bytes() for p in original.rglob('*') if p.is_file()},
                         {p.relative_to(dest).as_posix():p.read_bytes() for p in dest.rglob('*') if p.is_file()})
        with self.assertRaises(KnowledgeError):migration.restore_legacy(self.root,dest)
        s=Store(self.root);p=s.prepare();self.assertTrue(p['ok'],p['blocked'])
        self.assertEqual(p['resolved']['legacy-pending']['version'],2)
        s.apply(p['fingerprint'],p['fingerprint']);s.recover()
        self.assertEqual(s.lookup('claims','synthetic.pending')['revision']['revision'],1)

    def test_incomplete_and_dual_store(self):
        next((self.root/'.ai/state/population/plans').glob('*.json')).unlink()
        with self.assertRaisesRegex(KnowledgeError,'missing-plan'):migration.preview(self.root)
        with self.assertRaisesRegex(KnowledgeError,'legacy-store-present'):Store(self.root).init()

    def test_interrupted_migration(self):
        before=migration.snapshot(self.root);pid=migration.preview(self.root)['fingerprint']
        for phase in ('migration-record-written','migration-before-publish'):
            p=multiprocessing.get_context('fork' if os.name=='posix' else 'spawn').Process(target=crash,args=(str(self.root),phase,'migrate',pid));p.start();self.addCleanup(lambda p=p: p.kill() if p.is_alive() else None);p.join(20)
            self.assertEqual(p.exitcode,73);self.assertFalse((self.root/'.knowledge/store.sqlite3').exists())
            self.assertEqual(migration.snapshot(self.root),before)
        migration.apply(self.root,pid);Store(self.root).validate()

    def test_migration_crash_after_publication(self):
        pid=migration.preview(self.root)['fingerprint']
        p=multiprocessing.get_context('fork' if os.name=='posix' else 'spawn').Process(target=crash,args=(str(self.root),'migration-after-publish','migrate',pid))
        p.start();self.addCleanup(lambda p=p: p.kill() if p.is_alive() else None);p.join(20);self.assertEqual(p.exitcode,73)
        Store(self.root).validate()
        self.assertEqual(migration.apply(self.root,pid)['result'],'already-migrated')

    def test_stale_and_ambiguous_target(self):
        pid=migration.preview(self.root)['fingerprint'];(self.root/'.ai/extra.txt').write_text('unrelated')
        with self.assertRaisesRegex(KnowledgeError,'approval'):migration.apply(self.root,pid)
        # Independent store + legacy input must never be silently merged.
        import shutil
        backup=self.root.parent/'saved';shutil.move(self.root/'.ai',backup)
        Store(self.root).init();shutil.move(backup,self.root/'.ai')
        with self.assertRaisesRegex(KnowledgeError,'ambiguous-dual'):Store(self.root).validate()
        with self.assertRaises(KnowledgeError):migration.apply(self.root,migration.preview(self.root)['fingerprint'])
