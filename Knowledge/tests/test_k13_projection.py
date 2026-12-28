"""Authenticated host read model: new processes, tampering and freshness."""
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fixtures import fixture, git, initialized
from knowledge.core import manual_knowledge, read_projection, primary_remote
from knowledge.core.read_snapshot import ReadSnapshot, prime
from knowledge.core.store import Store
from knowledge.core.util import KnowledgeError


class ProjectionTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.base=Path(tmp.name).resolve()
        self.host=self.base/'host';self.host.mkdir()
        self.cache=self.host/'.knowledge-read-cache-v1'
        mock=patch.object(read_projection,'cache_root',return_value=self.cache)
        mock.start();self.addCleanup(mock.stop)
        self.seed=self.base/'seed';self.seed.mkdir();fixture(self.seed)
        self.root=self.base/'project'
        git(self.base,'clone','--no-hardlinks','-c','core.autocrlf=false',str(self.seed),str(self.root))
        self.store=initialized(self.root)
        result=manual_knowledge.run(self.store,initialize=True)
        self.assertEqual(result['read_projection'],'READY')
        _,self.path=read_projection.location(self.store)

    def fresh(self,task='Independent'):
        # No resident process-memory identity or views survive this boundary.
        with ReadSnapshot(durable=True).activate():
            return self.store.context(task,primary=True)

    def test_cold_exact_snapshot_skips_receipt_replay_and_preserves_response(self):
        reference=self.store.context('Independent',primary=True)
        before=self.store.path.read_bytes()
        with patch.object(Store,'_check_control',side_effect=AssertionError('unexpected historical replay')):
            self.assertEqual(self.fresh(),reference)
            self.assertEqual(self.fresh(),reference)
        self.assertEqual(self.store.path.read_bytes(),before)

    def test_invalid_mac_is_never_trusted_and_rebuilt(self):
        before=self.path.read_bytes()
        bad=bytearray(before);bad[-10]^=1;self.path.write_bytes(bad)
        with patch.object(Store,'_check_control',autospec=True,side_effect=Store._check_control) as control:
            self.assertTrue(self.fresh()['claims'])
            self.assertEqual(control.call_count,1)
        self.assertNotEqual(self.path.read_bytes(),bad)
        with patch.object(Store,'_check_control',side_effect=AssertionError('cache should have been repaired')):
            self.assertTrue(self.fresh()['claims'])

    def test_database_mutation_same_size_timestamp_is_rejected(self):
        stamp=self.store.path.stat()
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("UPDATE queue SET binding=? WHERE status='imported'",('0'*64,))
        os.utime(self.store.path,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))
        self.assertEqual(self.store.path.stat().st_size,stamp.st_size)
        with self.assertRaises(KnowledgeError):self.fresh()
        self.assertFalse(prime(self.store))

    def test_telemetry_only_change_rebinds_without_replay(self):
        before=self.path.read_bytes()
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(primary_remote.KEY,'{}'))
        with patch.object(Store,'_check_control',side_effect=AssertionError('telemetry cannot invalidate graph proof')):
            self.assertTrue(self.fresh()['claims'])
        self.assertNotEqual(self.path.read_bytes(),before)
        with patch.object(read_projection,'logical_digest',side_effect=AssertionError('physical proof should now match')):
            self.assertTrue(self.fresh()['claims'])

    def test_release_change_revalidates(self):
        with patch.object(read_projection,'release',return_value='new-release'), \
             patch.object(Store,'_check_control',autospec=True,side_effect=Store._check_control) as control:
            self.assertTrue(self.fresh()['claims'])
            self.assertEqual(control.call_count,1)

    def test_current_git_must_be_verified_even_with_seal(self):
        (self.seed/'New.cs').write_text('public class NewlyPublishedWidget {}\n')
        git(self.seed,'add','New.cs');git(self.seed,'commit','-m','advance primary')
        git(self.root,'fetch','origin')
        with patch.object(Store,'_check_control',side_effect=AssertionError('database unchanged')):
            result=self.fresh()
        self.assertEqual(result['result'],'primary-snapshot-refresh-required')
        self.assertFalse(result['claims'])

    def test_cache_unavailable_falls_back(self):
        with patch.object(read_projection,'cache_root',return_value=self.root/'untrusted-cache'), \
             patch.object(Store,'_check_control',autospec=True,side_effect=Store._check_control) as control:
            self.assertTrue(self.fresh()['claims'])
            self.assertEqual(control.call_count,1)
        self.assertFalse((self.root/'untrusted-cache').exists())

    def test_unrelated_data_change_revalidates_and_never_uses_old_projection(self):
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("INSERT INTO metadata VALUES ('new-untrusted-key','value')")
        with patch.object(Store,'_check_control',autospec=True,side_effect=Store._check_control) as control:
            self.assertTrue(self.fresh()['claims'])
            self.assertEqual(control.call_count,1)

    def test_pending_candidate_does_not_replay_committed_receipts(self):
        from fixtures import addition
        before=self.fresh()
        self.store.submit(addition())
        reference=self.store.context('Independent',primary=True)
        with patch.object(Store,'_check_control',side_effect=AssertionError('pending data has no canonical ownership')):
            self.assertEqual(self.fresh(),reference)
        self.assertEqual(before['claims'],reference['claims'])

    def test_pending_only_proof_rechecks_independent_controls(self):
        from fixtures import addition
        self.store.submit(addition())
        with patch.object(Store,'_check_aux_control',side_effect=KnowledgeError('fixture-invalid-control')):
            with self.assertRaisesRegex(KnowledgeError,'fixture-invalid-control'):
                self.fresh()

    def test_committed_unacknowledged_plan_requires_full_validation(self):
        from fixtures import addition
        self.store.submit(addition())
        plan=self.store.prepare()
        self.store.apply(plan['fingerprint'],plan['fingerprint'])
        with patch.object(Store,'_check_control',autospec=True,side_effect=Store._check_control) as control:
            self.fresh()
            self.assertEqual(control.call_count,1)

    def test_large_database_uses_streaming_proof_without_full_replay(self):
        with patch('knowledge.core.read_snapshot.MAX_DATABASE_BYTES',1),              patch.object(Store,'_check_control',side_effect=AssertionError('logical proof should match')):
            self.assertTrue(self.fresh()['claims'])
            self.assertTrue(self.fresh()['claims'])

    def test_k61_authority_path_reuses_only_canonical_graph(self):
        reference=self.store.context('Independent',primary=True)
        with patch('knowledge.core.read_snapshot.AUTHORITY_DATABASE_BYTES',0),patch.object(Store,'_check_control',side_effect=AssertionError('unexpected historical replay')):
            self.assertEqual(self.fresh(),reference)
            self.assertEqual(self.fresh(),reference)
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("UPDATE queue SET binding=? WHERE status='imported'",('0'*64,))
        with patch('knowledge.core.read_snapshot.AUTHORITY_DATABASE_BYTES',0),self.assertRaises(KnowledgeError):
            self.fresh()

    def test_real_fresh_interpreter_reuses_authenticated_projection(self):
        import json,subprocess,sys
        request={'tool':'knowledge_context','arguments':{'task':'Independent'}}
        env={**os.environ,'HOME':str(self.host),'USERPROFILE':str(self.host)}
        argv=[sys.executable,'-I','-B','-X','utf8','-m','knowledge.adapters.dsh.native_read',
              '--root',str(self.root),'--profile']
        reference=self.store.context('Independent',primary=True)
        for _ in range(2):
            process=subprocess.run(argv,input=json.dumps(request).encode(),capture_output=True,check=True,env=env,timeout=60)
            self.assertEqual(json.loads(process.stdout),reference)
            profile=json.loads(process.stderr.splitlines()[-1])
            self.assertIn('projection_load',profile['timings'])
            self.assertNotIn('receipt_validation',profile['timings'])
