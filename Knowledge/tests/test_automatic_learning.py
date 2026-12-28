"""Primary discovery and learning: independent public guarantees."""
import hashlib
import sqlite3
from contextlib import closing
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from fixtures import fixture, git, initialized, approve
from knowledge.core import discovery as disc, discovery_source, operations, session_knowledge, storage_codec, storage_repack
from knowledge.core.learning import learn, project_rules
from knowledge.core.util import KnowledgeError, canonical_json


class PrimaryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp=tempfile.TemporaryDirectory();cls.addClassCleanup(tmp.cleanup)
        cls.seed=Path(tmp.name);fixture(cls.seed)
        git(cls.seed,'branch','-M','development')

    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)/'project'
        self.remote=Path(tmp.name)/'origin'
        git(tmp.name,'clone','--bare','--no-hardlinks',str(self.seed),str(self.remote))
        git(tmp.name,'clone','--no-hardlinks','-c','core.autocrlf=false','-c','core.fsmonitor=false',str(self.remote),str(self.root))
        git(self.root,'config','user.name','Synthetic');git(self.root,'config','user.email','synthetic@example.invalid')
        self.store=initialized(self.root)
        git(self.root,'checkout','-b','feature')

    def advance(self,relative='Tests/Main.cs',text='public class MainOnly {}\n'):
        git(self.root,'checkout','development')
        (self.root/relative).write_text(text)
        git(self.root,'add',relative);git(self.root,'commit','-m','advance primary')
        git(self.root,'push','origin','development');git(self.root,'checkout','feature')

    def lesson(self,**changes):
        path='Tests/Independent.cs'
        value={'path':path,'line':1,'anchor':'public class Independent {}',
               'statement':'The existing independent test fixture is available for reuse.',
               'hashes':['sha256:'+hashlib.sha256((self.root/path).read_bytes()).hexdigest()]}
        return {**value,**changes}

    def test_committed_and_dirty_feature_sources_are_not_discovered(self):
        feature=self.root/'Tests/Feature.cs';feature.write_text('public class FeatureOnly {}\n')
        git(self.root,'add','Tests/Feature.cs');git(self.root,'commit','-m','feature only')
        feature.write_text('public class DirtyOnly {}\n')
        first=disc.automatic_scan(self.store,2)
        self.assertEqual(first['branch'],'refs/remotes/origin/development')
        self.assertEqual(first['mode'],'full')
        queue=self.store.export()['queue']
        self.assertTrue(queue)
        self.assertTrue(all(r['payload']['source']['kind']=='primary-commit' for r in queue))
        self.assertNotIn('FeatureOnly',canonical_json(queue))
        self.assertNotIn('DirtyOnly',canonical_json(queue))

    def test_switching_feature_branches_keeps_primary_discovery_and_learning_independent(self):
        original=disc.automatic_scan(self.store)
        git(self.root,'checkout','-b','another-feature')
        path=self.root/'Tests/Independent.cs'
        path.write_text('public class FeatureOnly {}\n')
        git(self.root,'add','Tests/Independent.cs')
        git(self.root,'commit','-m','feature divergence')
        current=disc.automatic_scan(self.store)
        self.assertEqual((current['revision'],current['state']),(original['revision'],'SKIPPED'))
        result=learn(self.store,{'user':[],'observations':[self.lesson(anchor='public class FeatureOnly {}')]})
        self.assertEqual((result['candidate_count'],result['reasons']),(0,['lesson-not-in-primary-source']))
        git(self.root,'checkout','feature')
        self.assertEqual(learn(self.store,{'user':[],'observations':[self.lesson()]})['candidate_count'],1)

    def test_scan_leaves_dirty_feature_worktree_and_index_unchanged(self):
        path=self.root/'Tests/Independent.cs';path.write_text('public class Dirty {}\n')
        head=git(self.root,'rev-parse','HEAD');status=git(self.root,'status','--porcelain')
        disc.automatic_scan(self.store)
        self.assertEqual((git(self.root,'rev-parse','HEAD'),git(self.root,'status','--porcelain'),path.read_text()),(head,status,'public class Dirty {}\n'))

    def test_unchanged_primary_does_not_extract_sources(self):
        disc.automatic_scan(self.store)
        with patch.object(discovery_source,'extract',side_effect=AssertionError('unexpected extraction')), \
             patch.object(type(self.store),'_check_control',side_effect=AssertionError('full control validation')):
            self.assertEqual(disc.automatic_scan(self.store)['state'],'SKIPPED')

    def test_incomplete_primary_refresh_reuses_exact_code_without_hiding_gaps(self):
        self.advance('broken.json','{invalid')
        first=disc.automatic_scan(self.store)
        self.assertEqual(first['state'],'COMPLETED_WITH_GAPS')
        self.advance()
        original=discovery_source.extract
        extracted=[]
        def trace(root,path,entry,raw=None):
            extracted.append(path)
            return original(root,path,entry,raw=raw)
        with patch.object(discovery_source,'extract',side_effect=trace):
            second=disc.automatic_scan(self.store,2)
        self.assertEqual(second['state'],'COMPLETED_WITH_GAPS')
        self.assertTrue(second['gap_reasons'])
        self.assertGreater(second['reused_code_files'],0)
        self.assertNotIn('Tests/Independent.cs',extracted)
        self.assertIn('Tests/Main.cs',extracted)
        self.assertTrue(self.store.validate()['ok'])

    def test_shared_candidates_and_capture_receipts_preserve_audit(self):
        self.advance('broken.json','{invalid')
        disc.automatic_scan(self.store)
        for number in range(3):
            self.advance(text=f'public class MainOnly{number} {{}}\n')
            disc.automatic_scan(self.store)
        with closing(sqlite3.connect(self.store.path)) as db:
            self.assertTrue(any(isinstance(raw,bytes) and raw.startswith(storage_codec.SHARED_MAGIC)
                                for raw, in db.execute('SELECT payload FROM queue')))
            self.assertTrue(any(isinstance(raw,bytes) and raw.startswith(storage_codec.SHARED_MAGIC)
                                for raw, in db.execute("SELECT value FROM metadata WHERE key LIKE 'capture-observation-v1:%'")))
        before=self.store.export()
        self.assertTrue(self.store.validate()['ok'])
        # Simulate old on-disk JSON, including historical capture receipts.
        with self.store.connection(True) as db:
            for table,key,col,where in (
                ('queue','id','payload','1=1'),
                ('metadata','key','value',"key LIKE 'capture-observation-v1:%'"),
            ):
                entries=list(db.execute(f'SELECT {key},{col} FROM {table} WHERE {where}'))
                db.executemany(f'UPDATE {table} SET {col}=? WHERE {key}=?',((text,identifier) for identifier,text in entries))
            db.execute('DELETE FROM metadata WHERE key LIKE ?', (storage_codec.TEMPLATE_PREFIX+'%',))
        preview=storage_repack.preview(self.root,vacuum=True)
        self.assertGreater(preview['preview']['new_templates'],0)
        storage_repack.apply(self.root,preview['preview'],preview['fingerprint'])
        self.assertEqual(before,self.store.export())
        self.assertTrue(self.store.validate()['ok'])

    def test_incremental_primary_commit_preserves_existing_candidates(self):
        disc.automatic_scan(self.store)
        self.advance()
        newer=disc.automatic_scan(self.store,2)
        self.assertEqual(newer['mode'],'incremental')
        self.assertEqual(newer['changed_paths'],['Tests/Main.cs'])
        approve(self.store)
        claims=self.store.export()['records']['claims']
        self.assertTrue(any('MainOnly' in c['statement'] for c in claims))
        self.assertTrue(any('Independent' in c['statement'] for c in claims))

    def test_primary_change_invalidates_exact_approval(self):
        disc.automatic_scan(self.store)
        plan=self.store.prepare()
        self.assertTrue(plan['ok'],plan)
        self.advance()
        with self.assertRaisesRegex(KnowledgeError,'stale-plan'):
            self.store.apply(plan['fingerprint'],plan['fingerprint'])
        self.assertFalse(self.store.export()['records']['claims'])

    def test_fetch_failure_uses_cached_primary_revision(self):
        initial=disc.automatic_scan(self.store)
        # An unavailable *same* remote is safe to use via its cached ref.
        self.remote.rename(self.remote.with_name('offline'))
        cached=disc.automatic_scan(self.store)
        self.assertEqual((cached['remote'],cached['revision'],cached['state']),('cached',initial['revision'],'SKIPPED'))

    def test_interrupted_automatic_scan_resumes_checkpoint(self):
        original=disc.ScanSession.scan
        def interrupted(session,*args,**kwargs):
            result=original(session,*args,**kwargs)
            self.assertFalse(result['processing_complete'])
            raise RuntimeError('interrupted after durable checkpoint')
        with patch.object(disc.ScanSession,'scan',interrupted),self.assertRaisesRegex(RuntimeError,'interrupted'):
            disc.automatic_scan(self.store,1)
        self.assertFalse(self.store.export()['queue'])
        resumed=disc.automatic_scan(self.store,1)
        self.assertTrue(resumed['coverage_complete'],resumed)
        self.assertGreater(resumed['candidate_count'],0)

    def test_primary_drift_before_completion_does_not_publish_candidates(self):
        with patch.object(discovery_source,'primary_current',return_value=False):
            with self.assertRaisesRegex(KnowledgeError,'source-changed-during-scan-restart'):
                disc.automatic_scan(self.store)
        self.assertFalse(self.store.export()['queue'])

    def test_standalone_review_uses_exact_observed_primary_lines_only(self):
        disc.automatic_scan(self.store)
        read={'path':'Tests/Independent.cs','lines':[{'number':1,'text':'public class Independent {}'},
                                                     {'number':2,'text':'invented line'}]}
        inputs=session_knowledge.review_sources(self.store,{'reads':[read]})
        self.assertEqual(inputs['sources'][0]['lines'],[read['lines'][0]])
        self.assertEqual(inputs['sources'][0]['hash'],self.lesson()['hashes'][0])
        (self.root/read['path']).write_text('public class FeatureOnly {}\n')
        self.assertEqual(session_knowledge.review_sources(self.store,{'reads':[read]})['sources'],[])
        self.assertEqual(session_knowledge.review_sources(self.store,{'reads':[dict(read,path='../outside.cs')]})['sources'],[])

    def test_native_review_refresh_and_historical_deduplication(self):
        disc.automatic_scan(self.store)
        value={'user':[],'observations':[self.lesson()]}
        self.assertEqual(learn(self.store,value,native=True)['candidate_count'],1)
        self.assertEqual(learn(self.store,value)['candidate_count'],0)
        self.advance()
        disc.automatic_scan(self.store)
        self.assertEqual(learn(self.store,value,native=True)['candidate_count'],0)
        approve(self.store)
        claim=next(c for c in self.store.export()['records']['claims'] if c['statement']==value['observations'][0]['statement'])
        self.assertEqual(claim['provenance']['actor'],'knowledge-dsh-review')

    def test_native_context_does_not_expose_pending_or_stale_claims(self):
        disc.automatic_scan(self.store)
        value={'user':[],'observations':[self.lesson()]}
        learn(self.store,value,native=True)
        query={'task':'existing independent test fixture'}
        self.assertFalse(session_knowledge.context(self.store,query)['context']['claims'])
        approve(self.store)
        self.assertFalse(any(c['statement']==value['observations'][0]['statement']
                            for c in session_knowledge.context(self.store,query)['context']['claims']))
        self.assertTrue(any(c['statement']==value['observations'][0]['statement']
                            for c in self.store.context(query['task'],include_unconfirmed=True)['claims']))
        (self.root/'Tests/Independent.cs').write_text('public class Changed {}\n')
        self.assertFalse(any(c['statement']==value['observations'][0]['statement']
                             for c in session_knowledge.context(self.store,query)['context']['claims']))

    def test_reviewed_lesson_requires_explicit_approval(self):
        disc.automatic_scan(self.store)
        observation=self.lesson()
        result=learn(self.store,{'user':[],'observations':[observation]})
        self.assertEqual(result['candidate_count'],1,result)
        self.assertFalse(self.store.export()['records']['claims'])
        approve(self.store)
        self.assertTrue(any(c['statement']==observation['statement'] for c in self.store.export()['records']['claims']))

    def test_reviewed_lesson_survives_unrelated_primary_commit(self):
        disc.automatic_scan(self.store)
        observation=self.lesson()
        self.assertEqual(learn(self.store,{'user':[],'observations':[observation]})['candidate_count'],1)
        self.advance()
        disc.automatic_scan(self.store)
        approve(self.store)
        self.assertTrue(any(c['statement']==observation['statement'] for c in self.store.export()['records']['claims']))

    def test_reviewed_lesson_is_not_rebound_after_evidence_changes(self):
        disc.automatic_scan(self.store)
        observation=self.lesson()
        self.assertEqual(learn(self.store,{'user':[],'observations':[observation]})['candidate_count'],1)
        self.advance('Tests/Independent.cs','public class Changed {}\n')
        disc.automatic_scan(self.store)
        approve(self.store)
        self.assertFalse(any(c['statement']==observation['statement'] for c in self.store.export()['records']['claims']))

    def test_feature_only_observation_is_rejected(self):
        disc.automatic_scan(self.store)
        feature=self.root/'Tests/Experimental.cs';feature.write_text('public class Experimental {}\n')
        observation=self.lesson(path='Tests/Experimental.cs',anchor='public class Experimental {}',
                                hashes=['sha256:'+hashlib.sha256(feature.read_bytes()).hexdigest()])
        result=learn(self.store,{'user':[],'observations':[observation]})
        self.assertEqual((result['candidate_count'],result['reasons']),(0,['lesson-not-in-primary-source']))

    def test_wrong_primary_hash_rejects_lesson(self):
        disc.automatic_scan(self.store)
        result=learn(self.store,{'user':[],'observations':[self.lesson(hashes=['sha256:'+'0'*64])]})
        self.assertEqual((result['candidate_count'],result['reasons']),(0,['lesson-not-in-primary-source']))

    def test_wrong_source_line_rejects_lesson(self):
        disc.automatic_scan(self.store)
        result=learn(self.store,{'user':[],'observations':[self.lesson(line=2)]})
        self.assertEqual((result['candidate_count'],result['reasons']),(0,['lesson-evidence-unverified']))

    def test_repeated_reviewed_lesson_is_not_queued_twice(self):
        disc.automatic_scan(self.store)
        value={'user':[],'observations':[self.lesson()]}
        self.assertEqual(learn(self.store,value)['candidate_count'],1)
        self.assertEqual(learn(self.store,value)['candidate_count'],0)

    def test_k48_remote_check_is_shared_and_local_ref_drift_invalidates_it(self):
        from knowledge.core import primary_remote
        disc.automatic_scan(self.store)
        with patch.object(discovery_source,'git_process',wraps=discovery_source.git_process) as process:
            self.assertEqual(primary_remote.check(self.store,{'interval_ms':900000})['state'],'SKIPPED')
            self.assertEqual(disc.automatic_scan(self.store,remote_interval_ms=900000)['remote'],'recent-verified')
            self.assertFalse(any('fetch' in call.args for call in process.call_args_list))
        self.advance()
        with patch.object(discovery_source,'git_process',wraps=discovery_source.git_process) as process:
            result=disc.automatic_scan(self.store,remote_interval_ms=900000)
            self.assertEqual(result['remote'],'fetched')
            self.assertTrue(any('fetch' in call.args for call in process.call_args_list))
        self.assertEqual(disc.automatic_scan(self.store)['remote'],'fetched') # manual bypass

    def test_k49_eight_observations_have_one_full_control_validation(self):
        from knowledge.core.read_metrics import active
        disc.automatic_scan(self.store)
        values=[self.lesson(statement=f'Independent fixture behavior review number {i}.') for i in range(8)]
        metrics={};token=active.set(metrics)
        try:
            result=learn(self.store,{'user':[],'observations':values},native=True)
        finally:active.reset(token)
        self.assertEqual(result['candidate_count'],8)
        self.assertEqual(metrics['db_quick_check']['calls'],1)
        self.assertEqual(metrics['db_control_validation']['calls'],1)
        self.assertEqual(learn(self.store,{'user':[],'observations':values},native=True)['candidate_count'],0)
        self.assertTrue(self.store.validate()['ok'])

    def test_k49_atomic_fault_rolls_back_all_reviewed_candidates(self):
        disc.automatic_scan(self.store)
        before=self.store.export()['queue']
        values=[self.lesson(statement=f'Independent reviewed behavior {i}.') for i in range(3)]
        with patch('knowledge.core.store.checkpoint',side_effect=RuntimeError('fault')):
            with self.assertRaises(RuntimeError):learn(self.store,{'user':[],'observations':values},native=True)
        self.assertEqual(self.store.export()['queue'],before)

    def test_k50_checkpoint_budget_never_publishes_partial_scan(self):
        from knowledge.core.learning import primary_scan
        first=disc.automatic_scan(self.store,2,total_files=1,remote_interval_ms=900000)
        self.assertTrue(first['checkpoint_pending'])
        self.assertEqual(first['processed_files'],1)
        self.assertGreater(first['remaining_files'],0)
        self.assertEqual(self.store.export()['queue'],[])
        self.assertIsNone(primary_scan(self.store))
        for _ in range(100):
            result=disc.automatic_scan(self.store,2,total_files=1,remote_interval_ms=900000)
            if not result.get('checkpoint_pending'):break
            self.assertEqual(result['scan_id'],first['scan_id'])
            self.assertLessEqual(result['processed_files'],1)
        self.assertFalse(result.get('checkpoint_pending',False))
        self.assertEqual(result['scan_id'],first['scan_id'])
        self.assertIsNotNone(primary_scan(self.store))

    def test_k51_exact_review_cache_requires_ack_and_revalidates_inputs(self):
        disc.automatic_scan(self.store)
        path='Tests/Independent.cs';line='public class Independent {}'
        reads={'reads':[{'path':path,'lines':[{'number':1,'sha256':hashlib.sha256(line.encode()).hexdigest()}]}],
               'review_route':['local','model-a']}
        first=session_knowledge.review_sources(self.store,reads)
        self.assertFalse(first['cache_hit'])
        self.assertEqual(first['sources'][0]['lines'][0]['text'],line)
        self.assertFalse(session_knowledge.review_sources(self.store,reads)['cache_hit'])
        from knowledge.core.read_projection import logical_digest
        with self.store.observation_connection() as db:before=logical_digest(db)
        session_knowledge.acknowledge_review(self.store,{**reads,'review_key':first['review_key']})
        with self.store.observation_connection() as db:self.assertEqual(logical_digest(db),before)
        self.assertTrue(session_knowledge.review_sources(self.store,reads)['cache_hit'])
        self.assertFalse(session_knowledge.review_sources(self.store,{**reads,'review_route':['local','model-b']})['cache_hit'])
        (self.root/path).write_text('public class Different {}\n')
        self.assertEqual(session_knowledge.review_sources(self.store,reads)['sources'],[])
        with self.assertRaisesRegex(KnowledgeError,'review-cache-source-changed'):
            session_knowledge.acknowledge_review(self.store,{**reads,'review_key':first['review_key']})
        self.assertTrue(self.store.validate()['ok'])


class UserLearningTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.store=initialized(self.root)
        self.rule={'id':'session:12:quote','text':'Интеграционные тесты должны использовать TestBase.'}

    def test_user_instruction_is_saved_without_git(self):
        result=learn(self.store,{'user':[self.rule],'observations':[]})
        self.assertEqual(result['saved_rules'],1)
        self.assertEqual(project_rules(self.root,'Implement calculator')['testing'][0]['text'],self.rule['text'])

    def test_repeated_user_instruction_is_not_duplicated(self):
        value={'user':[self.rule],'observations':[]}
        learn(self.store,value)
        self.assertEqual(learn(self.store,value)['duplicate_rules'],1)
        self.assertEqual(len(operations.OperationalStore(self.root).records()['records']),1)

    def test_retired_rule_is_not_delivered(self):
        saved=operations.teach(self.root,self.rule['text'],{'type':'user-message','id':self.rule['id']})
        operations.retire(self.root,saved['id'],expected_revision=saved['revision'])
        self.assertFalse(project_rules(self.root,'integration tests'))

    def test_corrected_rule_replaces_old_revision(self):
        saved=operations.teach(self.root,self.rule['text'],{'type':'user-message','id':self.rule['id']})
        corrected='Integration tests must use SharedFixture.'
        operations.teach(self.root,corrected,{'type':'user-message','id':'session:13'},identifier=saved['id'],expected_revision=saved['revision'])
        self.assertEqual([r['text'] for r in project_rules(self.root,'integration tests')['testing']],[corrected])

    def test_testing_ranks_test_guidance_above_competing_coding_guidance(self):
        rules=[self.rule['text'],'Coding implementation classes must be public.','Architecture planning must identify project boundaries.',
               'Integration test fixture uses SharedFixture.','Coding must reuse existing methods.','Database configuration uses a shared endpoint.']
        for index,rule in enumerate(rules):
            operations.teach(self.root,rule,{'type':'user-message','id':f'role:{index}'})
        selected=project_rules(self.root,'integration tests')
        self.assertIn(selected['testing'][0]['text'],[rules[0],rules[3]])
        self.assertIn(selected['coding'][0]['text'],[rules[1],rules[4]])

    def test_learning_does_not_store_credentials(self):
        result=learn(self.store,{'user':[{'id':'secret:1','text':'Remember api_key=synthetic-secret'}],'observations':[]})
        self.assertEqual((result['saved_rules'],result['reasons']),(0,['memory-secret-denied']))
