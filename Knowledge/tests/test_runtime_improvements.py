"""Regression contracts K07-K10 using disposable projects, never live stores."""
import json
import tempfile
from datetime import datetime,timezone
from pathlib import Path
import unittest
from unittest.mock import patch

from fixtures import initialized
from confluence_fixtures import document
from knowledge.core import confluence as cf, confluence_schedule as schedule, storage_repack
from knowledge.core.status_summary import inspect
from knowledge.adapters.dsh.native_read import dispatch,bundle


class RuntimeImprovements(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name);self.store=initialized(self.root)

    def test_storage_health_is_observational_and_records_zero_savings(self):
        before=self.store.path.read_bytes()
        with patch.object(storage_repack,'selection',side_effect=AssertionError('status must not preview repack')):
            status=inspect(self.root)['storage']
        self.assertIsNone(status['last_repack_at'])
        self.assertFalse(status['recommended'])
        self.assertEqual(self.store.path.read_bytes(),before)
        result=storage_repack.compact(self.store,vacuum=True)
        self.assertTrue(result['ok']);self.assertEqual(result['saved_payload_bytes'],0)
        status=inspect(self.root)['storage']
        self.assertIsNotNone(status['last_repack_at'])
        self.assertEqual(status['growth_bytes'],0)

    def test_native_fast_path_and_bundle_preserve_reference_tool_contract(self):
        for arguments in ({'task':'Synthetic'}, {'task':'Synthetic','max_bytes':256},
                          {'task':'Synthetic','max_bytes':'512'}, {'task':None}, {'task':'','source_paths':['../bad.cs']},
                          {'task':'x','extra':'invalid'}):
            request={'tool':'knowledge_context','arguments':arguments}
            self.assertEqual(dispatch(self.root,request),dispatch(self.root,request,force_mcp=True))
        request={'tool':'knowledge_context','arguments':{'task':'Synthetic','max_bytes':256}}
        before=self.store.path.read_bytes()
        result=json.loads(bundle(self.root,{**request,'rules_task':'Synthetic'}))
        self.assertEqual(result['response'],dispatch(self.root,request))
        self.assertLessEqual(len(result['response'].encode()),256)
        self.assertEqual(result['rules_state'],'COMPLETED')
        self.assertEqual(self.store.path.read_bytes(),before)

    def test_persistent_cursor_second_pass_and_backoff_reset_on_new_version(self):
        sources=[cf.register(self.store,document(page=str(i)))['source'] for i in range(9)]
        ordered=sorted(sources,key=lambda row:row['identity'])
        fixed=datetime(2026,12,24,tzinfo=timezone.utc)
        def queue():return cf.dispatch(self.store,'analysis_queue',{})
        def failed(page):return cf.dispatch(self.store,'analysis_outcome',{'source':page,'outcome':'failed','reason':'review-provider-error'})
        with patch.object(schedule,'clock',return_value=fixed):
            first=queue()
            self.assertEqual([r['identity'] for r in first['rows']],[v['identity'] for v in ordered[:8]])
            self.assertTrue(first['remaining_ready'])
            for page in ordered[:8]:failed(page)
            # A fresh Store instance sees the durable cursor.
            self.store=type(self.store)(self.root)
            second=queue()
            self.assertEqual(second['rows'][0]['identity'],ordered[8]['identity'])
            for page in ordered[:8]:failed(page)
            self.assertEqual([r['identity'] for r in queue()['rows']],[ordered[8]['identity']])
            state=inspect(self.root)['confluence']
            self.assertEqual(state['analysis_delayed'],8)
            self.assertEqual(state['analysis_ready'],1)
            self.assertEqual(state['issues'][0]['reason'],'review-provider-error')
            with self.store.observation_connection() as db:old=cf.page(db,ordered[0]['identity'])
            new=cf.register(self.store,document(page=old['page_id'],version=2))['source']
            self.assertIn(new['identity'],[r['identity'] for r in queue()['rows']])
            self.assertEqual(inspect(self.root)['confluence']['analysis_delayed'],7)

    def test_capture_issue_blocks_conflicting_saved_body_until_consistent_retrieval(self):
        doc=document();source=cf.register(self.store,doc)['source']
        metadata={k:doc[k] for k in ('instance','page_id','title','url','version')}
        cf.dispatch(self.store,'capture_failure',{'metadata':metadata,'reason':'conflicting-page-version'})
        self.assertEqual(cf.dispatch(self.store,'analysis_queue',{})['rows'],[])
        self.assertEqual(inspect(self.root)['confluence']['capture_required'],1)
        self.assertFalse(self.store.export()['records']['claims'])
        self.assertEqual(cf.register(self.store,doc)['source'],source)
        self.assertEqual(len(cf.dispatch(self.store,'analysis_queue',{})['rows']),1)
        self.assertEqual(inspect(self.root)['confluence']['capture_required'],0)
