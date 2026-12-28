"""Regression evidence for durable learning and bounded discovery."""
import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from fixtures import fixture,git,initialized
from knowledge.core import discovery,discovery_checkpoint,discovery_source,learning,operations,session_knowledge
from knowledge.core.read_metrics import active
from knowledge.core.util import KnowledgeError

class LearningReliabilityTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.store=initialized(self.root)
        self.rows=[{'id':str(i),'text':f'Always use convention {i}.'} for i in range(8)]
    def test_batch_is_atomic_on_transient_failure_and_replay_is_bounded(self):
        original=operations._teach_row;count=0
        def fail(*args,**kwargs):
            nonlocal count
            count+=1
            if count==2:raise KnowledgeError('store-busy-retry')
            return original(*args,**kwargs)
        with patch.object(operations,'_teach_row',side_effect=fail):
            with self.assertRaisesRegex(KnowledgeError,'store-busy-retry'):
                learning.learn(self.store,{'user':self.rows,'observations':[]})
        self.assertEqual(operations.OperationalStore(self.root).records()['records'],[])
        for expected in ('saved_rules','duplicate_rules'):
            metrics={};token=active.set(metrics)
            try:result=learning.learn(self.store,{'user':self.rows,'observations':[]})
            finally:active.reset(token)
            self.assertEqual(result[expected],8)
            self.assertLessEqual(metrics['db_control_validation']['calls'],2)

class DiscoveryPerformanceTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        base=Path(tmp.name);seed=base/'seed';seed.mkdir();fixture(seed)
        remote=base/'origin';self.root=base/'project'
        git(base,'clone','--bare','--no-hardlinks',str(seed),str(remote))
        git(base,'clone','--no-hardlinks',str(remote),str(self.root))
        git(self.root,'config','user.name','Synthetic');git(self.root,'config','user.email','synthetic@example.invalid')
        self.store=initialized(self.root)
        discovery.automatic_scan(self.store)
    def advance(self):
        for i in range(8):(self.root/'Tests'/f'Perf{i}.cs').write_text(f'public class Perf{i} {{}}\n')
        git(self.root,'add','Tests');git(self.root,'commit','-m','perf');git(self.root,'push')
    def test_checkpoint_compaction_and_inventory_reuse(self):
        self.advance();cache={}
        original=discovery_source.primary_inventory
        with patch.object(discovery_checkpoint,'COMPACT_EVERY',2),patch.object(discovery_source,'primary_inventory',wraps=original) as inventory:
            for i in range(30):
                result=discovery.automatic_scan(self.store,1,total_files=1,remote_interval_ms=60000,inventory_cache=cache)
                if not result.get('checkpoint_pending'):break
                with self.store.observation_connection() as db:
                    seq=discovery_checkpoint.generation(db,result['scan_id'])[0]
                    self.assertLess(seq,2)
            else:self.fail('bounded scan never completed')
            self.assertEqual(inventory.call_count,1)
        self.assertTrue(result['coverage_complete']);self.assertTrue(self.store.validate()['ok'])
    def test_review_order_and_subset_reuse(self):
        self.advance();discovery.automatic_scan(self.store)
        rows=[{'path':p,'lines':[{'number':1,'sha256':hashlib.sha256((self.root/p).read_text().splitlines()[0].encode()).hexdigest()}]}
              for p in ('Tests/Perf0.cs','Tests/Perf1.cs')]
        request={'reads':rows,'review_route':['local','model']}
        first=session_knowledge.review_sources(self.store,request)
        self.assertEqual(len(first['sources']),2)
        session_knowledge.acknowledge_review(self.store,{**request,'review_key':first['review_key']})
        self.assertTrue(session_knowledge.review_sources(self.store,{**request,'reads':rows[::-1]})['cache_hit'])
        self.assertTrue(session_knowledge.review_sources(self.store,{**request,'reads':rows[:1]})['cache_hit'])
