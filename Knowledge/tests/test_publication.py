"""K05/K06 public contracts, disposable repositories and exact source revisions."""
from copy import deepcopy
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fixtures import fixture, git, initialized, addition
from knowledge.core import discovery, discovery_source, lifecycle, manual_knowledge
from knowledge.core.status_summary import inspect
from knowledge.core.util import canonical_json, KnowledgeError


class PublicationTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        base=Path(temp.name)
        seed=base/'seed';seed.mkdir();fixture(seed)
        git(seed,'branch','-M','main')
        remote=base/'remote.git';git(base,'clone','--bare','--no-hardlinks',str(seed),str(remote))
        self.root=base/'project';git(base,'clone','--no-hardlinks','-c','core.autocrlf=false',str(remote),str(self.root))
        git(self.root,'config','user.name','fixture');git(self.root,'config','user.email','fixture@example.invalid')
        self.store=initialized(self.root)
        manual_knowledge.run(self.store,initialize=True)

    def advance(self,name='ExtraWidget'):
        (self.root/'Tests'/f'{name}.cs').write_text(f'public class {name} {{}}\n')
        git(self.root,'add','Tests');git(self.root,'commit','-m','advance');git(self.root,'push','origin','main')

    def context(self,query='ExtraWidget',budget=16000):
        return self.store.context(query,max_bytes=budget,primary=True)

    def request(self,query='ExtraWidget'):
        control=self.context(query)['maintenance']
        return {k:control[k] for k in ('action','revision','scan','ref') if k in control}

    def publication(self):
        return inspect(self.root)['primary_snapshot'].get('publication',{})

    def test_scanned_not_published_then_import_only(self):
        self.advance();scan=discovery.automatic_scan(self.store)
        status=inspect(self.root)
        self.assertEqual(status['primary_snapshot']['state'],'CURRENT')
        self.assertEqual(self.publication().get('state'),'PENDING',status)
        self.assertEqual(self.publication()['scan_id'],scan['scan_id'])
        pending=self.context()
        self.assertFalse(pending['claims'])
        self.assertEqual(pending['result'],'primary-publication-pending')
        self.assertEqual(pending['maintenance']['action'],'import')
        self.assertTrue(self.context('Independent')['claims'])
        before=self.store.path.read_bytes()
        self.assertIsNotNone(status['primary_snapshot']['last_successful_fetch'])
        self.assertEqual(before,self.store.path.read_bytes())
        with patch.object(discovery,'automatic_scan',side_effect=AssertionError('import-only must not fetch')), \
             patch('knowledge.core.storage_repack.compact',side_effect=AssertionError('read must not compact')):
            result=manual_knowledge.automatic(self.store,self.request())
        self.assertEqual(result['import']['imported'],1)
        self.assertEqual(self.publication()['state'],'APPLIED')
        self.assertTrue(self.context()['claims'])
        self.assertEqual(self.context()['maintenance']['action'],'none')

    def test_no_lexical_changes_do_not_recommend_import(self):
        (self.root/'Notes.md').write_text('New documentation without code.')
        git(self.root,'add','Notes.md');git(self.root,'commit','-m','notes');git(self.root,'push','origin','main')
        discovery.automatic_scan(self.store)
        self.assertEqual(self.publication()['state'],'NO_CHANGES')
        self.assertEqual(self.context()['maintenance']['action'],'none')
        self.assertIsNone(inspect(self.root)['next_action'])

    def test_small_budgets_keep_control_for_stale_and_unpublished(self):
        self.advance()
        for budget in (256,512,1024,16000):
            value=self.context(budget=budget)
            self.assertLessEqual(len(canonical_json(value).encode()),budget)
            self.assertEqual(value.get('maintenance',{}).get('action'),'refresh',value)
        discovery.automatic_scan(self.store)
        for budget in (256,512,1024,16000):
            value=self.context(budget=budget)
            self.assertLessEqual(len(canonical_json(value).encode()),budget)
            self.assertEqual(value.get('maintenance',{}).get('action'),'import',value)
            self.assertEqual(value['maintenance']['scan'],self.publication()['scan_id'])

    def test_old_duplicate_conflict_does_not_block_independent_scan(self):
        first=self.store.submit(addition())['candidate']
        second=self.store.submit(addition(statement='Independent conflicting review.'))['candidate']
        self.advance()
        blocked=manual_knowledge.run(self.store,initialize=False)
        self.assertEqual(blocked['import']['state'],'BLOCKED')
        status=inspect(self.root)
        self.assertEqual(status['primary_snapshot']['state'],'CURRENT')
        self.assertIn('duplicate-conflict',status.get('manual_import_blocker',{}).get('reasons',{}))
        self.assertEqual(status['primary_snapshot']['publication']['state'],'PENDING')
        self.assertFalse(self.context()['claims'])
        self.assertTrue(self.context('Independent')['claims'])
        result=manual_knowledge.automatic(self.store,self.request())
        self.assertEqual(result['import']['imported'],1)
        self.assertTrue(self.context()['claims'])
        rows={r['id']:r['status'] for r in self.store.export()['queue']}
        self.assertEqual((rows[first],rows[second]),('pending','pending'))

    def test_overlapping_review_blocks_and_is_not_repeated_until_changed(self):
        self.advance();discovery.automatic_scan(self.store)
        candidate=next(r for r in self.store.export()['queue'] if r['status']=='pending')
        conflicting=deepcopy(candidate['payload'])
        conflicting['source']=None;conflicting['reason']='Explicit outstanding review'
        for op in conflicting['operations']:
            if op['kind']=='claims':op['payload']['statement']='Unrelated unverified meaning'
        conflict=self.store.submit(conflicting)['candidate']
        request=self.request()
        result=manual_knowledge.automatic(self.store,request)
        self.assertEqual(result['import']['state'],'BLOCKED',result)
        self.assertEqual(self.publication()['state'],'BLOCKED')
        self.assertIn('pending-review-overlap',self.publication()['reasons'])
        self.assertEqual(self.context()['maintenance']['action'],'none')
        self.assertFalse(self.context()['claims'])
        self.assertTrue(self.context('Independent')['claims'])
        before=self.store.path.read_bytes()
        manual_knowledge.automatic(self.store,request)
        self.assertEqual(self.store.path.read_bytes(),before)
        lifecycle.dispose(self.store,conflict,'rejected','Reviewed conflict')
        self.assertEqual(self.publication()['state'],'PENDING')
        self.assertEqual(manual_knowledge.automatic(self.store,self.request())['import']['imported'],1)

    def test_commit_crash_recovers_only_acknowledgment(self):
        self.advance();discovery.automatic_scan(self.store)
        request=self.request()
        def fail(phase):
            if phase=='after-canonical-commit':raise RuntimeError('simulated interruption')
        with patch('knowledge.core.store.checkpoint',side_effect=fail):
            with self.assertRaisesRegex(RuntimeError,'simulated interruption'):
                manual_knowledge.automatic(self.store,request)
        self.assertEqual(self.publication()['state'],'COMMITTED')
        self.assertTrue(self.context()['claims'])
        revisions=self.store.export()['revisions']
        with patch.object(self.store,'apply',side_effect=AssertionError('must not apply again')):
            result=manual_knowledge.automatic(self.store,self.request())
        self.assertEqual(result['import']['recovered'],1)
        self.assertEqual(result['import']['imported'],0)
        self.assertEqual(self.store.export()['revisions'],revisions)
        self.assertEqual(self.publication()['state'],'APPLIED')

    def test_other_committed_plan_is_not_applied_or_acknowledged(self):
        cid=self.store.submit(addition())['candidate']
        plan=self.store.prepare();self.store.apply(plan['fingerprint'],plan['fingerprint'])
        self.advance();discovery.automatic_scan(self.store)
        result=self.context()
        self.assertEqual(result['maintenance']['action'],'none')
        self.assertEqual(self.publication()['state'],'BLOCKED')
        self.assertEqual(self.publication()['next_action'],'recover-committed-plan')
        row=next(r for r in self.store.export()['queue'] if r['id']==cid)
        self.assertEqual(row['status'],'pending')

    def test_superseded_predecessor_does_not_keep_publication_pending(self):
        self.advance();discovery.automatic_scan(self.store)
        old=self.request()
        # Another unrelated primary change regenerates the still-pending
        # previous observation with a verified current source binding.
        (self.root/'Notes.md').write_text('New documentation without code.')
        git(self.root,'add','Notes.md');git(self.root,'commit','-m','another');git(self.root,'push','origin','main')
        discovery.automatic_scan(self.store)
        with self.assertRaisesRegex(KnowledgeError,'primary-publication-source-changed'):
            manual_knowledge.automatic(self.store,old)
        current=self.request()
        self.assertNotEqual(old['scan'],current['scan'])
        self.assertEqual(manual_knowledge.automatic(self.store,current)['import']['imported'],1)
        self.assertEqual(self.publication()['state'],'APPLIED')
        self.assertEqual(self.context()['maintenance']['action'],'none')
        self.assertEqual(inspect(self.root)['candidates']['pending_unreplaced'],0)

    def test_model_and_human_decisions_are_not_implicitly_imported(self):
        from knowledge.core import learning, lesson_review
        path='Tests/Independent.cs'
        raw=(self.root/path).read_bytes()
        observation={'path':path,'line':1,'anchor':raw.decode().strip(),'statement':'Synthetic semantic interpretation.',
                     'hashes':['sha256:'+hashlib.sha256(raw).hexdigest()]}
        learning.learn(self.store,{'user':[],'observations':[observation]},native=True)
        manual_knowledge.import_candidates(self.store)
        claim=next(c for c in self.store.export()['records']['claims'] if c['statement']==observation['statement'])
        args=(self.store,claim['id'],1,'confirm','explicit synthetic review')
        preview=lesson_review.preview(*args)
        review=lesson_review.submit(*args,preview['fingerprint'])['candidate']
        self.advance();discovery.automatic_scan(self.store)
        manual_knowledge.automatic(self.store,self.request())
        row=next(r for r in self.store.export()['queue'] if r['id']==review)
        self.assertEqual(row['status'],'pending')
        self.assertEqual(self.store.lookup('claims',claim['id'])['record']['status'],'INFERRED')
        self.assertEqual(self.context()['maintenance']['action'],'none')
