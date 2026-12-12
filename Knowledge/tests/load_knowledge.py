"""Opt-in load and implementation-performance regressions; excluded from functional discovery."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from knowledge.core import confluence as cf, confluence_sync as sync, discovery
from fixtures import addition,initialized
from confluence_fixtures import document


class KnowledgeLoadTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.s=initialized(Path(self.tmp.name))

    def register(self,**kw):return cf.register(self.s,document(**kw))['source']

    def test_thousand_page_metadata_inventory_is_paged_without_git_or_bodies(self):
        with patch.object(discovery,'inventory',side_effect=AssertionError('no Git scan')):
            for index in range(1000):
                value=document(page=str(index));metadata={k:value[k] for k in ('instance','page_id','version','title','url')}
                self.assertEqual(sync.observe(self.s,metadata)['action'],'FETCH_CONTENT')
        result=cf.dispatch(self.s,'inventory',{'limit':20,'max_bytes':16000})
        self.assertEqual(len(result['rows']),20)
        with self.s.connection() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM confluence_pages').fetchone()[0],1000)
            self.assertEqual(db.execute('SELECT count(*) FROM confluence_blobs').fetchone()[0],0)

    def test_large_body_cache_is_bounded(self):
        a=self.register(content='a'*5000000);b=self.register(page='102',content='b'*5000000)
        with self.s.connection() as db:
            cf.snapshot(db,a['snapshot']);cf.snapshot(db,b['snapshot'])
            from knowledge.core.sqlite_snapshot import view
            cache=view(db,'confluence-body-lru',lambda:None);self.assertLessEqual(cache['bytes'],8*1024*1024)

    def test_transaction_reuses_schema_and_candidate_validation(self):
        from knowledge.core import store
        self.s.submit(addition())
        with store.validation_schemas():
            store.shape(store.empty())
            with patch.object(store.validation,'check_schema',side_effect=AssertionError('schema revalidated')):
                store.validate_records(store.empty())
                store.shape(store.empty())
        self.assertTrue(self.s.prepare()['ok'])
        with patch.object(store,'candidate',wraps=store.candidate) as validate:
            with self.s.connection():pass
        self.assertEqual(validate.call_count,1)
