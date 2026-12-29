"""K33–K36: source drift, scoped NUnit evidence and streaming migration."""
from contextlib import closing
from copy import deepcopy
from pathlib import Path
import shutil
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from fixtures import git, initialized
import test_review_regressions as reviewed
import test_k13_k16 as native
from knowledge.core import (context_delivery, primary_context, discovery_source as sources,
                            engineering_records as er, engineering_analysis as ea, engineering_intelligence as ei,
                            identity_migration as im, primary_remote, manual_knowledge, semantic_index as sem)
from knowledge.core.util import canonical_json, digest, loads, KnowledgeError


class K33Reads(unittest.TestCase):
    def fixture(self):
        f=native.NativeReads();self.addCleanup(f.doCleanups);f.setUp();return f

    def test_primary_moves_twice_no_unbounded_retry(self):
        f=self.fixture();original=context_delivery._context_once
        old=sources.primary_head(f.root)[1];calls=[]
        for branch in ('develop','next'):git(f.root,'update-ref','refs/remotes/origin/'+branch,old)
        def move(*a,**kw):
            value=original(*a,**kw);calls.append(kw['pair'])
            git(f.root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/'+('develop' if len(calls)==1 else 'next'))
            return value
        with patch.object(context_delivery,'_context_once',side_effect=move):
            value=f.store.context('Independent',primary=True,max_bytes=256)
        self.assertEqual(len(calls),2);self.assertEqual(value['result'],'primary-changed-during-read');self.assertTrue(value['partial']);self.assertFalse(value['claims'])
        self.assertLessEqual(len(canonical_json(value).encode()),256)

    def test_one_ref_change_is_retried_and_stable_read_runs_once(self):
        f=self.fixture();old=sources.primary_head(f.root)[1];git(f.root,'update-ref','refs/remotes/origin/develop',old)
        real=context_delivery._context_once;calls=[]
        def move(*a,**kw):
            value=real(*a,**kw);calls.append(kw['pair'])
            if len(calls)==1:git(f.root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/develop')
            return value
        with patch.object(context_delivery,'_context_once',side_effect=move):value=f.store.context('Independent',primary=True)
        self.assertEqual(len(calls),2);self.assertFalse(value['claims']);self.assertEqual(value['maintenance']['action'],'refresh')
        self.assertEqual(value['diagnostics']['verification_scope']['branch'],'refs/remotes/origin/develop')
        with patch.object(context_delivery,'_context_once',wraps=real) as once:
            self.assertEqual(f.store.context('Independent',primary=True)['maintenance']['revision'],old);self.assertEqual(once.call_count,1)

    def test_profile_delta_drops_claims_if_primary_changes_after_core_read(self):
        from knowledge.core import context_profile
        f=self.fixture();old=sources.primary_head(f.root)[1];git(f.root,'update-ref','refs/remotes/origin/develop',old)
        real=context_profile.digest;calls=[]
        def move(value):
            hashed=real(value)
            if not calls:git(f.root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/develop')
            calls.append(1);return hashed
        with patch.object(context_profile,'digest',side_effect=move):
            value=context_profile.deliver(f.store,'Independent',16000,10,False,(),True,{},False)
        self.assertTrue(calls);self.assertEqual(value['result'],'primary-changed-during-read');self.assertFalse(value['claims']);self.assertNotIn('context_delivery',value)


class NUnitCoverage(unittest.TestCase):
    def fixture(self):
        f=reviewed.ReviewRegressions();self.addCleanup(f.doCleanups);f.setUp();return f

    def result(self,f,test,outcome,stamp=None,case='Demo.Tests.Checks(1)',configuration=None,solution=None,target=None):
        attrs=f' end-time="{stamp}"' if stamp else ''
        xml=f.base/'nunit.xml';xml.write_text(f'<test-run{attrs}><test-suite type="Assembly" name="Tests.dll"><test-case fullname="{case}" classname="Demo.Tests" methodname="Checks" result="{outcome}"/></test-suite></test-run>',encoding='utf8')
        run=ea.import_results(f.store,xml,test['revision'],solution or test['solution'],configuration or test['configuration'],target or test['target'])['run']
        with f.store.connection() as db:case_id=er.latest(db,'run')[run]['data']['cases'][0]['id']
        return {'kind':'test_result','run':run,'case':case_id}

    def chain(self,f):
        claim=f.requirement();test=f.endpoint('Tests','Checks','test');node=f.endpoint('Core','Work')
        f.link('impl',node,claim,'implements');f.link('test',claim,test,'verified_by')
        return claim,test,node

    def test_failed_skipped_inconclusive_and_parameter_cases(self):
        f=self.fixture();_,test,_=self.chain(f)
        for i,outcome in enumerate(('Failed','Skipped','Inconclusive','Passed')):
            endpoint=self.result(f,test,outcome,'2026-01-01T04:00:00Z',case=f'Demo.Tests.Checks({i})');f.link('run'+str(i),test,endpoint,'verified_by')
        coverage=f.coverage();self.assertTrue(coverage['compatible_build_coverage']);self.assertTrue(coverage['review_required']);self.assertFalse(coverage['successful_execution_observed'])
        self.assertEqual(set(coverage['test_execution_review_links']),{'run0','run1','run2'})
        gaps=ei.gaps(f.store,'cf.claim',max_bytes=100000)['gaps'];row=next(g for g in gaps if g['kind']=='tests')
        self.assertIn('Failed',row['reason']);self.assertEqual(len(row['run_ids']),3)

    def test_later_dated_pass_supersedes_failure_not_undated_or_other_case(self):
        f=self.fixture();_,test,_=self.chain(f)
        failed=self.result(f,test,'Failed','2026-01-01T04:00:00Z');f.link('old',test,failed,'verified_by')
        passed=self.result(f,test,'Passed','2026-01-01T05:00:00Z');f.link('new',test,passed,'verified_by')
        coverage=f.coverage();self.assertFalse(coverage['review_required']);self.assertTrue(coverage['successful_execution_observed'])
        self.assertEqual(next(r for r in coverage['test_execution_observations'] if r['link']=='old')['superseded_by'],[passed['run']])
        undated=self.result(f,test,'Failed');f.link('undated',test,undated,'verified_by')
        self.assertEqual(f.coverage()['test_execution_review_links'],['undated'])
        f.link('undated',test,undated,'verified_by',expected=1,status='retired');self.assertFalse(f.coverage()['review_required'])
        # Equal-time contradictory results are never ordered by import time.
        tie=self.result(f,test,'Failed','2026-01-01T05:00:00Z');f.link('tie',test,tie,'verified_by')
        self.assertEqual(f.coverage()['test_execution_review_links'],['tie'])

    def test_duplicate_custom_case_names_do_not_allow_supersession(self):
        from knowledge.core import nunit_identity as ni
        scope={'revision':'0'*40,'solution':'Demo.slnx','configuration':'Debug','target':'net10.0'}
        base={'binding':'test','scope':scope,'fullname':'custom name','method':'Demo.Tests.Checks','mapping':{'unique':True}}
        rows=[{**base,'run':'first','case':'a','outcome':'Failed','reported_at':'2026-01-01T04:00:00Z'},
              {**base,'run':'first','case':'b','outcome':'Passed','reported_at':'2026-01-01T04:00:00Z'},
              {**base,'run':'second','case':'c','outcome':'Passed','reported_at':'2026-01-01T05:00:00Z'}]
        self.assertFalse(any(row['superseded'] for row in ni.latest_observations(rows)))

    def test_cycle_and_closed_edge_cannot_transfer_execution(self):
        f=self.fixture();claim,test,_=self.chain(f);run=self.result(f,test,'Failed');f.link('execution',test,run,'verified_by')
        f.link('test',claim,test,'verified_by',expected=1,status='retired')
        self.assertEqual(f.coverage()['test_execution_links'],[])
        # Explicit test->test cycles cannot be followed as proof of execution.
        original=f.analyzer_result
        other_id=sem.identifier('Tests/Tests.csproj','net10.0','Debug','M:Demo.Tests.Other')
        def extra(*args):
            value,error=original(*args);n=next((x for x in value['symbols'] if x['id']==test['id']),None)
            if n:
                value['symbols'].append({**deepcopy(n),'id':other_id,'name':'Other','documentation_id':'M:Demo.Tests.Other','signature':'M:Demo.Tests.Other','test':{**n['test'],'full_name':'Demo.Tests.Other'}})
            return value,error
        f.analyzer_result=extra;f.build();other={**test,'id':other_id}
        f.link('link-a',test,other,'verified_by');f.link('link-b',other,test,'verified_by')
        self.assertEqual(f.coverage()['test_execution_links'],[])
        with self.assertRaisesRegex(KnowledgeError,'invalid-trace-relation-endpoints'):f.link('loop',test,test,'verified_by')

    def test_scope_and_reviewed_ambiguity(self):
        f=self.fixture();claim,test,node=self.chain(f)
        for key,kwargs in [('release',{'configuration':'Release'}),('other-tfm',{'target':'net9.0'}),('other-solution',{'solution':'Other.slnx'})]:
            endpoint=self.result(f,test,'Failed',**kwargs);f.link(key,claim,endpoint,'verified_by')
        result=ea.impact(f.store,query=node['id'],max_bytes=100000)
        self.assertEqual({row['link'] for row in result['business_rules']},{'impl','test'})
        self.assertFalse(any(g['kind']=='tests' and 'Failed' in g['reason'] for g in ei.gaps(f.store,'cf.claim',max_bytes=100000)['gaps']))
        # A duplicate full name in both another project and an overload is ambiguous.
        original=f.analyzer_result
        def overload(*args):
            result,error=original(*args);n=next((x for x in result['symbols'] if x['id']==test['id']),None)
            if n:
                doc='M:Demo.Tests.Checks(System.String)'
                result['symbols'].append({**deepcopy(n),'id':sem.identifier(n['project'],n['target'],n['configuration'],doc),'documentation_id':doc,'signature':doc})
            independent=next((x for x in result['symbols'] if x['id']==f.symbol_id('Independent','Work')),None)
            if independent:
                doc='M:Demo.Tests.Checks'
                result['symbols'].append({**deepcopy(independent),'id':sem.identifier(independent['project'],independent['target'],independent['configuration'],doc),'name':'Checks','documentation_id':doc,'signature':doc,'test':{'framework':'NUnit','full_name':'Demo.Tests.Checks','attributes':['TestAttribute'],'is_test':True,'is_lifecycle':False}})
            return result,error
        f.analyzer_result=overload;f.build();endpoint=self.result(f,test,'Passed')
        with self.assertRaisesRegex(KnowledgeError,'ambiguous-review-required'):f.link('ambiguous',test,endpoint,'verified_by')
        # Reproduce an already persisted pre-K35 ambiguous association.
        with f.store.connection(True) as db:
            er.save(db,'trace','legacy-ambiguous',0,{'from':test,'to':endpoint,'relation':'verified_by','reason':'Legacy operator link','status':'active'})
        legacy=next(r for r in er.trace(f.store,max_bytes=100000)['links'] if r['id']=='legacy-ambiguous')
        self.assertFalse(legacy['current']);self.assertEqual(legacy['test_mapping']['kind'],'ambiguous')
        request={'action':'trace','id':'manual','expected_revision':0,'data':{'from':test,'to':endpoint,'relation':'verified_by','reason':'Reviewed test link','status':'active','test_mapping':{'author':'Operator','reason':'Inspected exact method and assembly'}}}
        er.manage(f.store,request)
        link=next(r for r in er.trace(f.store,max_bytes=100000)['links'] if r['id']=='manual');self.assertTrue(link['current']);self.assertFalse(link['test_mapping']['unique']);self.assertEqual(link['test_mapping']['review']['author'],'Operator')
        self.assertEqual(link['test_mapping']['kind'],'operator-reviewed');self.assertEqual(link['test_mapping']['candidate_count'],3)
        inventory=ea.test_knowledge(f.store,'Checks',max_bytes=100000);self.assertGreaterEqual(inventory['unmapped_or_ambiguous_test_results'],1)
        self.assertTrue(any(x.get('mapping')=='operator-reviewed' for row in inventory['tests'] for x in row['history']))
        self.assertIn('manual',f.coverage()['test_execution_review_links']);self.assertTrue(f.coverage()['review_required'])


class Migration(unittest.TestCase):
    def fixture(self):
        f=native.NativeReads();self.addCleanup(f.doCleanups);f.setUp();return f

    def test_remote_check_success_failure_and_reset_on_move(self):
        f=self.fixture();old=f.store.project.identity;f.expire();self.assertEqual(primary_remote.check(f.store,{'interval_ms':1000})['remote_check'],'VERIFIED')
        self.assertTrue(im.inventory(f.root,old)['ok'])
        # Expire the attempt and fetch marker, then make the actual remote unavailable.
        with closing(sqlite3.connect(f.store.path)) as db,db:
            for k in ('primary-remote-check-v1','publication-fetch-v1'):
                raw=db.execute('SELECT value FROM metadata WHERE key=?',(k,)).fetchone();v=loads(raw[0]);v['at']='2000-01-01T00:00:00+00:00';db.execute('UPDATE metadata SET value=? WHERE key=?',(canonical_json(v),k))
        f.seed.rename(f.base/'offline');self.assertEqual(primary_remote.check(f.store,{'interval_ms':1000})['remote_check'],'UNAVAILABLE')
        before=f.store.export()['records'];moved=f.base/'moved';shutil.copytree(f.root,moved)
        preview=im.preview(moved,old,f.base/'migration');source=preview['preview']['source'];self.assertIn('rows_digest',source['tables']['metadata'])
        result=im.apply(moved,preview['preview'],preview['fingerprint']);self.assertEqual(result['state'],'COMPLETED')
        from knowledge.core.store import Store
        dest=Store(moved);self.assertEqual(dest.export()['records'],before)
        with dest.connection() as db:self.assertIsNone(primary_remote.info(db))
        archived=im.history(moved,'metadata',limit=100,contents=True)
        self.assertTrue(any(row['values'][0]=='primary-remote-check-v1' for row in archived['rows']))
        with dest.connection() as db:self.assertEqual(im.summary(db)['tables']['records']['count'],source['tables']['records']['count'])

    def test_unknown_and_malformed_telemetry_rejected(self):
        f=self.fixture();old=f.store.project.identity
        for key,value,reason in [('unknown-extension','{}','unknown-metadata'),('primary-remote-check-v1','{}','invalid-metadata')]:
            with closing(sqlite3.connect(f.store.path)) as db,db:db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(key,value))
            with self.assertRaisesRegex(KnowledgeError,reason):im.inventory(f.root,old)
            with closing(sqlite3.connect(f.store.path)) as db,db:db.execute('DELETE FROM metadata WHERE key=?',(key,))

    def test_optional_queue_indexes_recognized_without_trusting_supplied_ddl(self):
        f=self.fixture();old=f.store.project.identity
        self.assertTrue(im.inventory(f.root,old)['ok'])
        with closing(sqlite3.connect(f.store.path)) as db,db:
            db.execute('DROP INDEX queue_status_id');db.execute('DROP INDEX queue_binding')
        self.assertTrue(im.inventory(f.root,old)['ok'])
        with closing(sqlite3.connect(f.store.path)) as db,db:
            db.execute('CREATE INDEX queue_status_id ON queue(payload)')
        with self.assertRaisesRegex(KnowledgeError,'identity-unrecognized-schema-definition'):
            im.inventory(f.root,old)

    def test_streaming_interruption_and_legacy_journal_compatibility(self):
        f=self.fixture();old=f.store.project.identity;moved=f.base/'moved';shutil.copytree(f.root,moved)
        with im.m.frozen(moved) as project:
            preview=im._preview(project,old,f.base/'legacy',legacy=True)
        self.assertIn('rows',preview['preview']['source']['tables']['metadata'])
        with patch.object(im,'fault',side_effect=lambda phase: (_ for _ in ()).throw(RuntimeError('stopped')) if phase=='identity-staged-table' else None):
            with self.assertRaisesRegex(RuntimeError,'stopped'):im.apply(moved,preview['preview'],preview['fingerprint'])
        tid=digest(preview['preview'])[:32]
        self.assertEqual(im.recover(moved,tid)['state'],'ROLLED_BACK')
        self.assertEqual(im.inventory(moved,old,legacy=True),preview['preview']['source'])
        # A new-format migration of exactly the same data is still possible.
        current=im.preview(moved,old,f.base/'new');result=im.apply(moved,current['preview'],current['fingerprint'])
        self.assertEqual(result['state'],'COMPLETED')
        from knowledge.core.store import Store
        with Store(moved).connection() as db:self.assertEqual(im.validate_archive(db)['version'],2)
