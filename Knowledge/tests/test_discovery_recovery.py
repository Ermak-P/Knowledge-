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
from knowledge.core import discovery_freshness, discovery_reconciliation, discovery_source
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

    def test_worker_cancellation_preserves_checkpoint_and_candidates(self):
        for i in range(2):
            self.write(f'Type{i}.cs', f'class Type{i} {{ }}')
        output = self.root.parent / 'results'
        output.mkdir();cancel=output/'cancel.json';cancel.write_text('{"job":"synthetic-job"}')
        first=discovery.scan(self.store,max_files=1)
        before=discovery.status(self.store,first['id']);queue=self.store.status()['queue']
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(auto_init.ScanCancelled):
                auto_init.run(self.root,output,scan_id=first['id'],max_files=1,cancel_path=cancel,cancel_job='synthetic-job')
            self.assertEqual(discovery.status(self.store,first['id']),before)
            self.assertEqual(self.store.status()['queue'],queue)
            cancel.unlink()
            self.assertEqual(auto_init.run(self.root,output,scan_id=first['id'],max_files=1),0)
        self.assertEqual(auto_init.read_checkpoint(output/'checkpoint.json')['scan_id'],first['id'])

    def test_worker_resumes_bounded_scan_from_verified_locator(self):
        for i in range(3):
            self.write(f'Type{i}.cs', f'class Type{i} {{ }}')
        output=self.root.parent/'results'
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(auto_init.ScanError,'Scan call limit reached'):
                auto_init.run(self.root,output,max_files=1,max_calls=1)
            locator=output/'checkpoint.json'
            saved=auto_init.read_checkpoint(locator)
            before=discovery.status(self.store,saved['scan_id'])
            with self.assertRaisesRegex(auto_init.ScanError,'different project or scan scope'):
                auto_init.run(self.root,output,max_files=1,incremental=True)
            auto_init.write_json(locator,{**saved,'checksum':'invalid'})
            with self.assertRaises(auto_init.CheckpointError):
                auto_init.run(self.root,output,max_files=1)
            self.assertEqual(discovery.status(self.store,saved['scan_id']),before)
            auto_init.write_json(locator,saved)
            self.assertEqual(auto_init.run(self.root,output,max_files=1),0)
        result=auto_init.read_json(output/'last-result.json')
        self.assertEqual(result['id'],saved['scan_id'])
        self.assertTrue(result['source_verified'])
        self.assertEqual(len(result['observations']),3)

    def test_unmerged_index_blocks_source_inventory(self):
        self.write('A.cs','class A {}')
        self.commit_fixture()
        blob=git(self.root,'rev-parse','HEAD:A.cs')
        entries='0 '+('0'*len(blob))+'\tA.cs\n'
        entries+=''.join(f'100644 {blob} {stage}\tA.cs\n' for stage in (1,2,3))
        subprocess.run(['git','-C',str(self.root),'update-index','--index-info'],
                       input=entries.encode(),check=True,capture_output=True,timeout=30)
        snapshot=discovery_source.inventory(self.root)
        self.assertEqual(snapshot['files']['A.cs']['status'],'blocked')
        self.assertEqual(snapshot['snapshot_kind'],'working-tree-with-hashes')
        self.assertEqual({entry.rsplit(' ',1)[1] for entry in snapshot['index_blobs']['A.cs']},{'1','2','3'})

    def test_same_size_changed_file_after_proposals_invalidates_completion(self):
        path = self.write('A.cs', 'class Old {}')
        self.write('B.cs', 'class Other {}')
        session = discovery.ScanSession(self.store)
        first = session.scan(max_files=1)
        self.assertFalse(first['source_verified'])
        original = discovery_reconciliation.proposal

        def drift(*args, **kwargs):
            stat = path.stat()
            path.write_text('class New {}', encoding='utf-8')
            os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
            return original(*args, **kwargs)

        with patch.object(discovery_reconciliation, 'proposal', drift):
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
        no_op=discovery.scan(self.store,base=base,head='HEAD',incremental=True)
        self.assertTrue(no_op['identity_verification']['complete'])
        self.write('C.cs', 'class B {}\nUseSqlite();')
        trusted = discovery_freshness.analysis_scope(self.root)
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
              patch.object(discovery_source, 'extract', wraps=discovery_source.extract) as extracts):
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
        current=discovery.scan(self.store,base=base,head='HEAD',incremental=True)
        self.assertEqual(current['identity_verification']['cached_files'], 2)
        self.assertTrue(current['identity_verification']['complete'])
        self.assertEqual(self.store.prepare()['fingerprint'], plan)
        self.assertEqual(discovery.completed_artifact(self.store, original['id'])['scan_id'], original['id'])

    def test_historical_capture_ownership_survives_but_invalid_receipts_do_not(self):
        self.write('A.cs', 'public class A {}')
        self.write('broken.json','{invalid')
        scan=discovery.scan(self.store)
        self.assertEqual(scan['state'],'COMPLETED_WITH_GAPS')
        observation=next(o for o in scan['observations'] if o['subject']=='A')
        plan=self.store.prepare();self.assertTrue(plan['ok'],plan['blocked'])
        pid=plan['fingerprint'];self.store.apply(pid,pid);self.store.acknowledge(pid)
        records=self.store.export()['records']
        claim=next(c for c in records['claims'] if c['id']==observation['id'])
        cid=next(cid for cid,item in plan['candidates'].items()
                 if any(o['kind']=='claims' and o['id']==claim['id'] for o in item['operations']))
        with self.store.connection(True) as db:
            receipt=next(r for r in discovery_reconciliation.validate_capture_receipts(db) if r['candidate']==cid and r['observation']['id']==observation['id'])
            key=discovery_reconciliation.CAPTURE_RECEIPT+digest(receipt)
            self.assertEqual(receipt['source'],scan['snapshot']['identity'])
            self.assertTrue(discovery_reconciliation.capture_owned(db,claim,records))
            db.execute('DELETE FROM metadata WHERE key=?',(key,))
            self.assertFalse(discovery_reconciliation.capture_owned(db,claim,records))
            db.execute('INSERT INTO metadata VALUES (?,?)',(key,canonical_json(receipt)))
            self.assertTrue(discovery_reconciliation.capture_owned(db,claim,records))
            self.assertFalse(discovery_reconciliation.capture_owned(db,dict(claim,statement='Different reviewed statement.'),records))
            db.execute('UPDATE metadata SET value=? WHERE key=?',('{}',key))
            with self.assertRaises(KnowledgeError) as error:discovery_reconciliation.capture_owned(db,claim,records)
            self.assertEqual(error.exception.code,'corrupt-capture-observation-receipt')
            db.execute('UPDATE metadata SET value=? WHERE key=?',(canonical_json(receipt),key))
        self.assertTrue(self.store.validate()['ok'])

    def test_checkpoint_checksum_blocks_recovery_before_any_extraction(self):
        self.write('A.cs', 'class A {}')
        self.write('B.cs', 'class B {}')
        first = discovery.ScanSession(self.store).scan(max_files=1)
        with self.store.connection(True) as db:
            db.execute("UPDATE discovery_chunks SET payload=x'00'")
        with patch.object(discovery_source, 'extract', side_effect=AssertionError('corrupt checkpoint replayed')):
            with self.assertRaisesRegex(KnowledgeError, 'corrupt-scan-checkpoint'):
                discovery.ScanSession(self.store).scan(first['id'], max_files=1)


if __name__ == '__main__':
    unittest.main()
