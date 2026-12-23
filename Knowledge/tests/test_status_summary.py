"""Fast, observational Knowledge status independent of canonical validation."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from fixtures import addition, fixture, git, initialized, approve
from knowledge.core import discovery, discovery_source
from knowledge.core.status_summary import inspect
from knowledge.core.store import Store


class StatusSummaryTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        fixture(self.root)
        self.ref='refs/remotes/origin/develop'
        git(self.root,'update-ref',self.ref,'HEAD')
        git(self.root,'symbolic-ref','refs/remotes/origin/HEAD',self.ref)

    def test_absent_store_no_creation(self):
        result=inspect(self.root)
        self.assertFalse(result['database']['present'])
        self.assertEqual(result['next_action'],'/knowledge-init')
        self.assertFalse((self.root/'.knowledge').exists())

    def test_counts_and_stale_ref_without_verification_or_inventory(self):
        store=initialized(self.root)
        discovery.automatic_scan(store);approve(store)
        store.submit(addition('pending.fact','Pending knowledge.'))
        predecessor=store.submit(addition('older.fact','Older knowledge.'))['candidate']
        # A refresh link is enough for observational status; import validates its semantics.
        with store.connection(True) as db:
            db.execute('INSERT INTO metadata VALUES (?,?)',('candidate-refresh-v1:'+predecessor,'{}'))
        before=store.path.read_bytes()
        with patch.object(Store,'_check_control',side_effect=AssertionError('canonical validation')), \
             patch.object(discovery_source,'inventory',side_effect=AssertionError('inventory')), \
             patch.object(discovery_source,'primary_inventory',side_effect=AssertionError('primary inventory')), \
             patch.object(discovery_source,'primary_blobs',side_effect=AssertionError('source reads')):
            result=inspect(self.root)
        self.assertGreater(result['knowledge']['confirmed_active'],0)
        self.assertEqual(result['candidates']['pending'],2)
        self.assertEqual(result['candidates']['pending_replaced'],1)
        self.assertEqual(result['candidates']['pending_unreplaced'],1)
        self.assertGreater(result['candidates']['imported'],0)
        self.assertEqual(result['primary_snapshot']['state'],'CURRENT')
        self.assertEqual(result['primary_snapshot']['snapshot_revision'],git(self.root,'rev-parse',self.ref))
        self.assertFalse(result['primary_snapshot']['remote_checked'])
        self.assertEqual(result['next_action'],'/knowledge-update')
        self.assertEqual(store.path.read_bytes(),before)
        (self.root/'Tests/Independent.cs').write_text('public class Changed {}\n')
        git(self.root,'add','Tests/Independent.cs');git(self.root,'commit','-m','advance')
        git(self.root,'update-ref',self.ref,'HEAD')
        stale=inspect(self.root)
        self.assertEqual(stale['primary_snapshot']['state'],'STALE')
        self.assertNotEqual(stale['primary_snapshot']['local_remote_revision'],stale['primary_snapshot']['snapshot_revision'])

    def test_initialized_without_scan_and_pending(self):
        store=initialized(self.root)
        store.submit(addition())
        status=inspect(self.root)
        self.assertEqual(status['knowledge']['confirmed_active'],0)
        self.assertEqual(status['candidates']['pending_unreplaced'],1)
        self.assertEqual(status['primary_snapshot']['state'],'NOT_SCANNED')
        self.assertIsNone(status['knowledge']['last_canonical_revision_at'])

    def test_confluence_telemetry_is_readonly_and_uses_native_index(self):
        from confluence_fixtures import document, analyze_page
        from knowledge.core import confluence
        store=initialized(self.root)
        source=confluence.dispatch(store,'register_snapshot',document())['source']
        quote='Synthetic checkout requires a shipping address.'
        analyze_page(store,source,[{'statement':quote,'quote':quote,'role':'requirement'}])
        before=store.path.read_bytes()
        stats=inspect(self.root)['confluence']
        self.assertEqual((stats['pages'],stats['snapshots'],stats['analyzed_pages']), (1,1,1))
        self.assertEqual((stats['pending_candidates'],stats['pages_needing_apply']), (1,1))
        self.assertEqual(store.path.read_bytes(),before)
        approve(store)
        before=store.path.read_bytes()
        stats=inspect(self.root)['confluence']
        self.assertEqual((stats['applied_pages'],stats['imported_candidates'],stats['pages_needing_apply']), (1,1,0))
        self.assertEqual(store.path.read_bytes(),before)
