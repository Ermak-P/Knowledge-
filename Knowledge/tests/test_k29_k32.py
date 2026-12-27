"""Primary scope, project identity, publication and Confluence tombstone regression tests."""
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from fixtures import git, initialized, approve
from confluence_fixtures import document, analyze_page
import test_k13_k16 as native
import test_review_regressions as reviewed
from knowledge.adapters.dsh.native_read import dispatch
from knowledge.core import (
    confluence as cf, confluence_sync as sync, discovery, discovery_source as sources,
    engineering_records as er, knowledge_evaluation as evaluation, learning,
    manual_knowledge, operations, repository_binding as binding,
)
from knowledge.core.read_snapshot import ReadSnapshot
from knowledge.core.util import KnowledgeError, canonical_json, digest, loads


class PrimarySafety(unittest.TestCase):
    def fixture(self, cls=native.NativeReads):
        f=cls();self.addCleanup(f.doCleanups);f.setUp();return f

    def request(self, store, query='Independent', budget=16000):
        response=store.context(query,primary=True,max_bytes=budget)
        return {k:v for k,v in response['maintenance'].items() if k in ('action','revision','ref','scan')}

    def switch(self, f, revision, name='develop'):
        git(f.root,'update-ref','refs/remotes/origin/'+name,revision)
        git(f.root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/'+name)

    def test_k29_default_ref_switch_hides_old_checkout_and_invalidates_eval(self):
        f=self.fixture(reviewed.ReviewRegressions)
        old=git(f.root,'rev-parse','HEAD')
        ids=[r['id'] for r in f.store.context('Core',primary=True)['claims']]
        self.assertTrue(ids)
        (f.root/'Core/Source.cs').write_text('namespace Demo; public class NewType {}\n')
        new=f.commit(primary=False);self.switch(f,new)
        git(f.root,'checkout','--detach',old)
        result=json.loads(dispatch(f.root,{'tool':'knowledge_context','arguments':{'task':'Core'}}))
        self.assertEqual(result['result'],'primary-snapshot-refresh-required')
        self.assertFalse(result['claims'])
        self.assertTrue(result['partial'])
        self.assertEqual(result['diagnostics']['verification_scope']['branch'],'refs/remotes/origin/develop')
        self.assertEqual(result['maintenance']['ref'],digest('refs/remotes/origin/develop'))
        with self.assertRaisesRegex(KnowledgeError,'eval-primary-snapshot-unverified'):
            evaluation.measure(f.store,{'cases':[{'id':'case','task':'Core','expected':ids}],'repeats':2})
        manual_knowledge.automatic(f.store,self.request(f.store,'NewType'))
        refreshed=f.store.context('NewType',primary=True)
        self.assertEqual(refreshed['diagnostics']['verification_scope']['revision'],new)
        self.assertTrue(any('NewType' in claim['statement'] for claim in refreshed['claims']))
        self.assertFalse(set(ids)&{claim['id'] for claim in refreshed['claims'] if claim['current']['freshness']['trusted']})

    def test_k29_same_sha_other_ref_requires_new_scan_and_positive_eval(self):
        f=self.fixture()
        old=git(f.root,'rev-parse','HEAD')
        git(f.seed,'branch','develop',old)
        request=self.request(f.store)
        self.assertEqual(request['action'],'none')
        self.switch(f,old)
        with ReadSnapshot().activate():
            self.assertFalse(f.store.context('Independent',primary=True)['claims'])
            req=self.request(f.store,budget=256)
            self.assertEqual(req['action'],'refresh')
            self.assertEqual(req['ref'],digest('refs/remotes/origin/develop'))
            manual_knowledge.automatic(f.store,req)
            result=f.store.context('Independent',primary=True)
            self.assertTrue(result['claims'])
            self.assertEqual(result['diagnostics']['verification_scope']['branch'],'refs/remotes/origin/develop')
        ids=[r['id'] for r in result['claims']]
        report=evaluation.measure(f.store,{'cases':[{'id':'case','task':'Independent','expected':ids}],'repeats':2})
        self.assertTrue(report['passed'],report)
        self.assertEqual(report['primary_ref'],'refs/remotes/origin/develop')

    def test_k29_extractor_change_also_requires_refresh(self):
        f=self.fixture()
        with patch.object(sources,'VERSION','synthetic-next-extractor'):
            result=f.store.context('Independent',primary=True)
        self.assertFalse(result['claims'])
        self.assertEqual(result['maintenance']['action'],'refresh')

    def test_k29_eval_rejects_changed_evidence_even_with_same_rank(self):
        f=self.fixture()
        first=f.store.context('Independent',primary=True)
        expected=[r['id'] for r in first['claims']]
        self.assertTrue(expected)
        real=f.store.context
        calls=0
        def changed(*args,**kwargs):
            nonlocal calls
            calls+=1
            r=real(*args,**kwargs)
            if calls==2:r['evidence'][0]['description']='changed despite identical ranked IDs'
            return r
        with patch.object(f.store,'context',side_effect=changed), self.assertRaisesRegex(KnowledgeError,'eval-snapshot-or-ranking-changed'):
            evaluation.measure(f.store,{'cases':[{'id':'case','task':'Independent','expected':expected}],'repeats':2})

    def test_k29_gitless_and_unscanned_git_store_keep_document_context(self):
        for use_git in (False,True):
            with self.subTest(git=use_git), tempfile.TemporaryDirectory() as temp:
                root=Path(temp).resolve()
                if use_git:
                    git(root,'init','-b','main');git(root,'config','user.name','Synthetic');git(root,'config','user.email','fixture@example.invalid')
                    (root/'Source.cs').write_text('class Local {}\n')
                    git(root,'add','Source.cs');git(root,'commit','-m','baseline')
                store=initialized(root);doc=document()
                source=cf.register(store,doc)['source']
                quote=doc['content'].strip()
                analyze_page(store,source,[{'statement':quote,'quote':quote,'role':'requirement'}]);approve(store)
                result=store.context('shipping',primary=True)
                self.assertTrue(result['claims'])
                self.assertEqual(result['diagnostics']['verification_scope']['kind'],'working-tree')
                self.assertNotIn('maintenance',result)

    def test_k31_fetch_advances_b_to_c_and_requires_new_request(self):
        f=self.fixture()
        f.advance();git(f.root,'fetch','origin')
        b=self.request(f.store,'NewlyPublishedWidget')
        before=f.store.export()['records']
        (f.seed/'Other.cs').write_text('public class FurtherChange{}\n')
        git(f.seed,'add','Other.cs');git(f.seed,'commit','-m','advance primary again')
        with self.assertRaisesRegex(KnowledgeError,'primary-publication-source-changed'):
            manual_knowledge.automatic(f.store,b)
        self.assertEqual(f.store.export()['records'],before)
        c=self.request(f.store,'FurtherChange')
        self.assertNotEqual(c['revision'],b['revision'])
        report=manual_knowledge.automatic(f.store,c)
        self.assertEqual(report['import']['state'],'ACKNOWLEDGED')
        self.assertTrue(f.store.context('FurtherChange',primary=True)['claims'])
        self.assertEqual(self.request(f.store,'FurtherChange')['action'],'none')
        with self.assertRaisesRegex(KnowledgeError,'primary-publication-source-changed'):
            manual_knowledge.automatic(f.store,b)

    def test_k31_interrupted_scan_and_concurrent_requests_for_distinct_revisions(self):
        f=self.fixture()
        f.advance();git(f.root,'fetch','origin')
        b=self.request(f.store,'NewlyPublishedWidget')
        before=f.store.export()['records']
        with patch.object(manual_knowledge,'import_primary',side_effect=RuntimeError('interrupted after scan')):
            with self.assertRaisesRegex(RuntimeError,'interrupted after scan'):
                manual_knowledge.automatic(f.store,b)
        self.assertEqual(f.store.export()['records'],before)
        (f.seed/'Other.cs').write_text('public class FurtherChange{}\n')
        git(f.seed,'add','Other.cs');git(f.seed,'commit','-m','advance primary again')
        git(f.root,'fetch','origin')
        c=self.request(f.store,'FurtherChange')
        self.assertNotEqual(c['revision'],b['revision'])
        with ThreadPoolExecutor(max_workers=2) as pool:
            stale=pool.submit(manual_knowledge.automatic,f.store,b)
            current=pool.submit(manual_knowledge.automatic,f.store,c)
            with self.assertRaisesRegex(KnowledgeError,'primary-publication-source-changed'):
                stale.result()
            self.assertEqual(current.result()['import']['state'],'ACKNOWLEDGED')
        self.assertTrue(f.store.context('FurtherChange',primary=True)['claims'])
        self.assertEqual(self.request(f.store,'FurtherChange')['action'],'none')

    def test_k31_same_sha_different_ref_rejects_old_refresh(self):
        f=self.fixture()
        f.advance();git(f.root,'fetch','origin')
        request=self.request(f.store)
        git(f.seed,'branch','develop',request['revision'])
        self.switch(f,request['revision'])
        before=f.store.export()['records']
        with self.assertRaisesRegex(KnowledgeError,'primary-publication-source-changed'):
            manual_knowledge.automatic(f.store,request)
        self.assertEqual(f.store.export()['records'],before)
        fresh=self.request(f.store)
        self.assertNotEqual(fresh['ref'],request['ref'])
        manual_knowledge.automatic(f.store,fresh)
        self.assertTrue(f.store.context('NewlyPublishedWidget',primary=True)['claims'])


class RepositorySafety(unittest.TestCase):
    def init_repo(self,root,name):
        git(root,'init','-b','main');git(root,'config','user.name','Synthetic');git(root,'config','user.email','fixture@example.invalid')
        (root/'Source.cs').write_text('class '+name+' {}\n');git(root,'add','Source.cs');git(root,'commit','-m',name)

    def decision(self,store,identifier='oldproject'):
        data=reviewed.ReviewRegressions().decision()
        data.update(scope=['project-wide'],decision='Only first project uses NUnit')
        return er.manage(store,{'action':'decision','id':identifier,'expected_revision':0,'data':data})

    def test_k30_local_head_binding_and_first_remote(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve()/'project';root.mkdir();self.init_repo(root,'Before')
            store=initialized(root);self.decision(store)
            with store.observation_connection() as db:
                anchor=binding.baseline(db)
                self.assertEqual(anchor,{'revision':git(root,'rev-parse','HEAD'),'remote':None,'primary':False})
            git(root,'remote','add','origin',str(root.parent/'origin'))
            git(root,'update-ref','refs/remotes/origin/main','HEAD')
            git(root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')
            self.assertIn('oldproject',json.dumps(learning.project_rules(root,'NUnit',standalone=True)))
            (root/'.git').rename(root.parent/'old-git')
            self.init_repo(root,'OtherProject')
            with self.assertRaisesRegex(KnowledgeError,'repository-history'):
                learning.project_rules(root,'NUnit',standalone=True)
            with self.assertRaisesRegex(KnowledgeError,'repository-history'):
                self.decision(store,'second')

    def test_k30_legacy_metadata_requires_enrollment_even_without_origin(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve();self.init_repo(root,'Before')
            store=initialized(root);self.decision(store)
            with closing(sqlite3.connect(store.path)) as db,db:
                db.execute('DELETE FROM metadata WHERE key=?',(binding.KEY,))
            with self.assertRaisesRegex(KnowledgeError,'repository-binding-required'):
                learning.project_rules(root,'NUnit',standalone=True)
            preview=binding.enrollment_preview(store)
            # Simulate a legacy writer changing only the engineering metadata.
            data=reviewed.ReviewRegressions().decision()
            with store.connection(True,repository_guard=False) as db:
                er.save(db,'decision','later',0,data)
            with self.assertRaisesRegex(KnowledgeError,'exact-repository-binding-approval-required'):
                binding.enroll(store,preview['fingerprint'])
            preview=binding.enrollment_preview(store)
            binding.enroll(store,preview['fingerprint'])
            self.assertIn('oldproject',json.dumps(learning.project_rules(root,'NUnit',standalone=True)))

    def test_k30_empty_store_binds_on_first_write_after_git_init(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve();store=initialized(root)
            self.init_repo(root,'Before')
            self.decision(store)
            with store.observation_connection() as db:
                self.assertEqual(binding.baseline(db)['revision'],git(root,'rev-parse','HEAD'))

    def test_k30_gitless_operational_rules_remain_available(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp).resolve()
            operations.teach(root,'Use NUnit for project tests',{'type':'user-message','id':'sample'})
            self.assertTrue(learning.project_rules(root,'NUnit',standalone=True))


class ConfluenceDeletionSafety(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.store=initialized(Path(temp.name).resolve())
        self.doc=document();self.quote=self.doc['content'].strip()
        self.source=cf.register(self.store,self.doc)['source']
        analyze_page(self.store,self.source,[{'statement':self.quote,'quote':self.quote,'role':'requirement'}])
        approve(self.store);self.assertTrue(self.store.context('shipping',primary=True)['claims'])

    def deleted(self):
        return sync.confirm_deleted(self.store,self.source['identity'],'native-page-status-deleted')['deletion_event']

    def page(self):
        with self.store.connection() as db:return cf.page(db,self.source['identity'])

    def test_k32_failures_and_late_page_metadata_cannot_revive_deleted_page(self):
        event=self.deleted()
        for reason in ('TIMEOUT','ACCESS_DENIED','UNAVAILABLE','NOT_FOUND_UNCONFIRMED','INCOMPLETE_RESPONSE'):
            sync.failure(self.store,self.source['identity'],reason)
            self.assertFalse(self.store.context('shipping',primary=True)['claims'])
            page=self.page();self.assertEqual(page['availability'],'deleted');self.assertEqual(page['deletion_event'],event)
            self.assertEqual(page['last_error'],reason)
        info={key:self.doc[key] for key in ('instance','page_id','version','title','url')}
        for version in (self.doc['version'],self.doc['version']+1):
            with self.assertRaisesRegex(KnowledgeError,'confluence-page-confirmed-deleted'):
                sync.observe(self.store,{**info,'version':version})
            with self.assertRaisesRegex(KnowledgeError,'confluence-page-confirmed-deleted'):
                cf.register(self.store,{**self.doc,'version':version})
        self.assertEqual(self.deleted(),event)
        result=manual_knowledge.import_candidates(self.store)
        self.assertEqual(result['state'],'ACKNOWLEDGED')
        self.assertFalse(self.store.context('shipping',primary=True)['claims'])
        self.assertEqual(manual_knowledge.import_candidates(self.store)['state'],'SKIPPED')

    def test_k32_independent_current_document_preserves_claim_not_deleted_proof(self):
        other=cf.register(self.store,document(page='102'))['source']
        analyze_page(self.store,other,[{'statement':self.quote,'quote':self.quote,'role':'requirement'}])
        approve(self.store)
        before=self.store.context('shipping',primary=True)
        self.assertEqual(len(before['claims'][0]['evidence_ids']),2)
        self.deleted();sync.failure(self.store,self.source['identity'],'TIMEOUT')
        result=self.store.context('shipping',primary=True)
        self.assertTrue(result['claims'][0]['current']['freshness']['trusted'])
        self.assertEqual(len(result['claims'][0]['evidence_ids']),1)
        self.assertEqual(len(result['evidence']),1)
        self.assertIn('confluence-page-confirmed-deleted',result['claims'][0]['current']['freshness']['evidence'].values())

    def test_k32_legacy_overwritten_tombstone_is_read_safely(self):
        event=self.deleted()
        with closing(sqlite3.connect(self.store.path)) as db,db:
            page=loads(db.execute('SELECT payload FROM confluence_pages WHERE identity=?',(self.source['identity'],)).fetchone()[0])
            page.update(availability='verification-failed',processing_status='SNAPSHOT_REGISTERED')
            db.execute('UPDATE confluence_pages SET payload=? WHERE identity=?',(canonical_json(page),self.source['identity']))
        self.assertFalse(self.store.context('shipping',primary=True)['claims'])
        self.assertEqual(self.deleted(),event)
        self.assertEqual(manual_knowledge.import_candidates(self.store)['state'],'ACKNOWLEDGED')

    def test_k32_explicit_restore_requires_new_revision_applied_delete_and_exact_event(self):
        event=self.deleted();sid=self.source['identity'];version=self.doc['version']+1
        with self.assertRaisesRegex(KnowledgeError,'needs-applied-deletion'):
            sync.confirm_restored(self.store,sid,'native-page-status-current',event,version)
        manual_knowledge.import_candidates(self.store)
        with self.assertRaisesRegex(KnowledgeError,'stale-confluence-restoration-binding'):
            sync.confirm_restored(self.store,sid,'native-page-status-current','0'*64,version)
        with self.assertRaisesRegex(KnowledgeError,'needs-newer-version'):
            sync.confirm_restored(self.store,sid,'native-page-status-current',event,self.doc['version'])
        result=sync.confirm_restored(self.store,sid,'native-page-status-current',event,version)
        self.assertEqual(result['state'],'RESTORED_REQUIRES_ANALYSIS')
        self.assertFalse(self.store.context('shipping',primary=True)['claims'])
        quote='Restored page requires fresh shipping validation.'
        source=cf.register(self.store,{**self.doc,'version':version,'content':quote+'\n'})['source']
        analyze_page(self.store,source,[{'statement':quote,'quote':quote,'role':'requirement'}])
        self.assertFalse(self.store.context('fresh shipping',primary=True)['claims'])
        approve(self.store)
        self.assertTrue(any(x['statement']==quote for x in self.store.context('fresh shipping',primary=True)['claims']))
        event2=sync.confirm_deleted(self.store,sid,'native-page-status-deleted')['deletion_event']
        self.assertNotEqual(event,event2)
        with self.assertRaisesRegex(KnowledgeError,'stale-confluence-restoration-binding'):
            sync.confirm_restored(self.store,sid,'native-page-status-current',event,version+1)
        self.assertFalse(self.store.context('fresh shipping',primary=True)['claims'])


if __name__=='__main__':unittest.main()
