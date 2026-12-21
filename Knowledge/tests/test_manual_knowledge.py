"""Human maintenance commands keep exact import and physical storage contracts."""
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from fixtures import addition, initialized
from knowledge.core import manual_knowledge
from knowledge.core.store import Store
from knowledge.core.util import canonical_json, KnowledgeError


class ManualKnowledgeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = initialized(self.root)

    def test_conflicting_plan_never_imports(self):
        self.store.submit(addition())
        self.store.submit(addition(statement='Conflicting statement.'))
        result = manual_knowledge.import_candidates(self.store)
        self.assertEqual(result['state'],'BLOCKED',result)
        self.assertEqual(result['imported'],0)
        exported = self.store.export()
        self.assertFalse(exported['records']['claims'])
        self.assertTrue(all(row['status']=='pending' for row in exported['queue']))

    def test_committed_import_recovery_then_import_new_pending(self):
        self.store.submit(addition())
        plan = self.store.prepare()
        self.store.apply(plan['fingerprint'],plan['fingerprint'])
        # Simulate interruption after the commit and before acknowledgment.
        self.store.submit(addition('second','Second knowledge.'))
        result = manual_knowledge.import_candidates(self.store)
        self.assertEqual((result['state'],result['recovered'],result['imported']),('ACKNOWLEDGED',1,1))
        self.assertEqual(manual_knowledge.import_candidates(self.store)['imported'],0)
        self.assertEqual(len(self.store.export()['records']['claims']),2)

    def test_stale_exact_plan_is_not_implicitly_reapproved(self):
        self.store.submit(addition())
        with patch.object(self.store,'apply',side_effect=KnowledgeError('stale-plan-prepare-again')) as apply:
            with self.assertRaisesRegex(KnowledgeError,'stale-plan-prepare-again'):
                manual_knowledge.import_candidates(self.store)
        apply.assert_called_once()
        self.assertEqual(apply.call_args.args[0],apply.call_args.args[1])
        self.assertFalse(self.store.export()['records']['claims'])

    def test_update_rewrites_legacy_cells_without_changing_imported_history(self):
        value = addition()
        cid = self.store.submit(value)['candidate']
        manual_knowledge.import_candidates(self.store)
        before = self.store.export()
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute('UPDATE queue SET payload=? WHERE id=?',(canonical_json(value),cid))
        with patch.object(manual_knowledge.discovery,'automatic_scan',
                          return_value={'ok':True,'state':'SKIPPED','reason':'unchanged-source'}):
            result = manual_knowledge.run(self.store,initialize=False)
        self.assertGreater(result['storage']['rows_repacked'],0)
        self.assertEqual(result['import']['imported'],0)
        self.assertEqual(self.store.export(),before)
        self.assertTrue(self.store.validate()['ok'])

    def test_update_reports_durable_import_even_if_compaction_fails(self):
        self.store.submit(addition())
        with patch.object(manual_knowledge.discovery,'automatic_scan',
                          return_value={'ok':True,'state':'SKIPPED','reason':'unchanged-source'}), \
             patch.object(manual_knowledge.storage_repack,'compact',side_effect=KnowledgeError('vacuum-failed')):
            result = manual_knowledge.run(self.store,initialize=False)
        self.assertEqual(result['state'],'COMPLETED_WITH_GAPS')
        self.assertEqual(result['import']['state'],'ACKNOWLEDGED')
        self.assertEqual(result['storage'],{'ok':False,'error':'vacuum-failed'})
        self.assertEqual(len(self.store.export()['records']['claims']),1)

    def test_update_does_not_create_database(self):
        absent = self.root/'absent'
        absent.mkdir()
        store = Store(absent)
        with self.assertRaisesRegex(KnowledgeError,'knowledge-store-absent'):
            manual_knowledge.run(store,initialize=False)
        self.assertFalse(store.path.exists())
