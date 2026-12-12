"""Source verification, bounded replay, and exact incremental observations."""
import contextlib
import io
from pathlib import Path
import os
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from knowledge.core import auto_init, discovery
from knowledge.core.util import KnowledgeError,canonical_json,digest
from fixtures import git, initialized


class DiscoveryRecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'source'
        self.root.mkdir()
        self.store = initialized(self.root)

    def write(self, path, text):
        item = self.root / path
        item.parent.mkdir(parents=True, exist_ok=True)
        item.write_text(text, encoding='utf-8')
        return item

    def commit_fixture(self):
        self.write('.gitignore', '.knowledge/\n.knowledge-control.lock\n')
        git(self.root, 'init')
        git(self.root, 'config', 'user.name', 'Synthetic')
        git(self.root, 'config', 'user.email', 'fixture@example.invalid')
        git(self.root, 'add', '.')
        git(self.root, 'commit', '-m', 'fixture')
        return git(self.root, 'rev-parse', 'HEAD')

    def test_worker_completes_bounded_scan_without_python_children(self):
        for i in range(3):
            self.write(f'Type{i}.cs', f'class Type{i} {{ }}')
        output = self.root.parent / 'results'
        with (patch.object(subprocess, 'Popen', wraps=subprocess.Popen) as children,
              contextlib.redirect_stdout(io.StringIO())):
            self.assertEqual(auto_init.run(self.root, output, max_files=1), 0)
        self.assertTrue(all(Path(call.args[0][0]).stem.casefold()=='git' for call in children.call_args_list),children.call_args_list)
        result = auto_init.read_json(output / 'last-result.json')
        self.assertTrue(result['source_verified'])
        self.assertEqual(len(result['observations']), 3)

    def test_same_size_changed_file_after_proposals_invalidates_completion(self):
        path = self.write('A.cs', 'class Old {}')
        self.write('B.cs', 'class Other {}')
        session = discovery.ScanSession(self.store)
        first = session.scan(max_files=1)
        self.assertFalse(first['source_verified'])
        original = discovery.proposal

        def drift(*args, **kwargs):
            stat = path.stat()
            path.write_text('class New {}', encoding='utf-8')
            os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
            return original(*args, **kwargs)

        with patch.object(discovery, 'proposal', drift):
            with self.assertRaisesRegex(KnowledgeError, 'source-changed-during-scan'):
                session.scan(first['id'], max_files=1)
        self.assertEqual(self.store.status()['queue'], [])
        checkpoint = discovery.status(self.store, first['id'])['scans'][0]
        self.assertEqual(checkpoint['work']['remaining_files'], 1)

    def test_resume_checks_branch_even_when_head_and_files_are_equal(self):
        self.write('A.cs', 'class A {}')
        self.write('B.cs', 'class B {}')
        self.commit_fixture()
        first = discovery.ScanSession(self.store).scan(max_files=1)
        git(self.root, 'checkout', '-b', 'same-content')
        with self.assertRaisesRegex(KnowledgeError, 'stale-scan'):
            discovery.ScanSession(self.store).scan(first['id'], max_files=1)

    def test_warm_cache_matches_full_identity_and_preserves_occurrences(self):
        self.write('Project.csproj', '<Project Sdk="Microsoft.NET.Sdk"/>')
        self.write('A.cs', 'class A {}\nUseSqlite();')
        self.write('B.cs', 'class B {}\nUseSqlite();')
        self.write('C.cs', 'class C {}')
        base = self.commit_fixture()
        discovery.scan(self.store)
        with patch.object(discovery, 'extract', wraps=discovery.extract) as extracts:
            no_op = discovery.scan(self.store, base=base, head='HEAD', incremental=True)
            self.assertEqual(extracts.call_count, 0)
            self.assertTrue(no_op['identity_verification']['complete'])
        self.write('C.cs', 'class B {}\nUseSqlite();')
        trusted = discovery.analysis_scope(self.root)
        incremental = discovery.scan(self.store, base=base, head='HEAD', incremental=True)
        self.assertEqual(incremental['identity_verification']['ambiguous_ids'], sorted(trusted['ambiguous']))

    def test_busy_checkpoint_retries_a_valid_delta_without_reextracting(self):
        for name in ('A', 'B', 'C'):
            self.write(f'{name}.cs', f'class {name} {{}}')
        session = discovery.ScanSession(self.store)
        first = session.scan(max_files=1)
        reader = sqlite3.connect(self.store.path)
        self.addCleanup(reader.close)
        reader.execute('BEGIN')
        reader.execute('SELECT count(*) FROM scans').fetchone()
        original = self.store.discovery_checkpoint_connection
        retries = []

        @contextlib.contextmanager
        def observed():
            try:
                with original() as db:
                    yield db
            except KnowledgeError as error:
                retries.append(error.code)
                reader.rollback()
                raise

        with (patch.object(self.store, 'discovery_checkpoint_connection', observed),
              patch.object(discovery, 'extract', wraps=discovery.extract) as extracts):
            second = session.scan(first['id'], max_files=1)
        self.assertEqual(retries, ['store-busy-retry'])
        self.assertEqual(extracts.call_count, 1)
        self.assertEqual(second['work']['remaining_files'], 1)

    def test_legacy_history_populates_an_exact_cache_without_a_rescan(self):
        self.write('A.cs', 'class A {}')
        self.write('B.cs', 'class B {}')
        base = self.commit_fixture()
        original = discovery.scan(self.store)
        plan = self.store.prepare()['fingerprint']
        with self.store.connection(True) as db:
            db.execute('DROP TABLE discovery_file_cache')
        with patch.object(discovery, 'extract', side_effect=AssertionError('cache migration extracted source')):
            current = discovery.scan(self.store, base=base, head='HEAD', incremental=True)
        self.assertEqual(current['identity_verification']['cached_files'], 2)
        self.assertTrue(current['identity_verification']['complete'])
        self.assertEqual(self.store.prepare()['fingerprint'], plan)
        self.assertEqual(discovery.completed_artifact(self.store, original['id'])['scan_id'], original['id'])

    def test_historical_capture_ownership_survives_but_invalid_receipts_do_not(self):
        self.write('A.cs', 'public class A {}')
        scan=discovery.scan(self.store)
        observation=next(o for o in scan['observations'] if o['subject']=='A')
        plan=self.store.prepare();self.assertTrue(plan['ok'],plan['blocked'])
        pid=plan['fingerprint'];self.store.apply(pid,pid);self.store.acknowledge(pid)
        records=self.store.export()['records']
        claim=next(c for c in records['claims'] if c['id']==observation['id'])
        cid=next(cid for cid,item in plan['candidates'].items()
                 if any(o['kind']=='claims' and o['id']==claim['id'] for o in item['operations']))
        receipt=dict(version=1,extractor=discovery.VERSION,observation=observation,
                     candidate=cid,source=scan['snapshot']['identity'])
        key=discovery.CAPTURE_RECEIPT+digest(receipt)
        with self.store.connection(True) as db:
            self.assertFalse(discovery.capture_owned(db,claim,records))
            db.execute('INSERT INTO metadata VALUES (?,?)',(key,canonical_json(receipt)))
            self.assertTrue(discovery.capture_owned(db,claim,records))
            self.assertFalse(discovery.capture_owned(db,dict(claim,statement='Different reviewed statement.'),records))
            db.execute('UPDATE metadata SET value=? WHERE key=?',('{}',key))
            with self.assertRaises(KnowledgeError) as error:discovery.capture_owned(db,claim,records)
            self.assertEqual(error.exception.code,'corrupt-capture-observation-receipt')
            db.execute('UPDATE metadata SET value=? WHERE key=?',(canonical_json(receipt),key))
        self.assertTrue(self.store.validate()['ok'])

    def test_checkpoint_checksum_blocks_recovery_before_any_extraction(self):
        self.write('A.cs', 'class A {}')
        self.write('B.cs', 'class B {}')
        first = discovery.ScanSession(self.store).scan(max_files=1)
        with self.store.connection(True) as db:
            db.execute("UPDATE discovery_chunks SET payload=x'00'")
        with patch.object(discovery, 'extract', side_effect=AssertionError('corrupt checkpoint replayed')):
            with self.assertRaisesRegex(KnowledgeError, 'corrupt-scan-checkpoint'):
                discovery.ScanSession(self.store).scan(first['id'], max_files=1)


if __name__ == '__main__':
    unittest.main()
