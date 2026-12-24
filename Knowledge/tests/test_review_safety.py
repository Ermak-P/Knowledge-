"""Regression fixtures for the global review; all repositories are disposable."""
import hashlib
import os
import zipfile
import json
from unittest.mock import patch
import sqlite3
import tempfile
from pathlib import Path
from contextlib import closing
import unittest

from fixtures import git, fixture, initialized, addition
from knowledge.core import discovery, learning, maintenance, manual_knowledge
from knowledge.core.store import Store
from knowledge.core.util import KnowledgeError


class ReviewSafety(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.seed = self.base / 'seed'
        self.seed.mkdir()
        fixture(self.seed)
        self.root = self.base / 'project'
        git(self.base, 'clone', '--no-hardlinks', '-c', 'core.autocrlf=false', str(self.seed), str(self.root))
        self.store = initialized(self.root)
        manual_knowledge.run(self.store, initialize=True)

    def lesson(self):
        path = 'Tests/Independent.cs'
        raw = (self.root / path).read_bytes()
        return {'user': [], 'observations': [{'path': path, 'line': 1, 'anchor': raw.decode().strip(),
            'statement': 'Independent sends every order to ImaginaryBilling through Kafka.',
            'hashes': ['sha256:' + hashlib.sha256(raw).hexdigest()]}]}

    def test_invented_statement_not_confirmed(self):
        learning.learn(self.store, self.lesson(), native=True)
        manual_knowledge.run(self.store, initialize=False)
        self.assertFalse(any('ImaginaryBilling' in c['statement'] for c in
                             self.store.context('ImaginaryBilling', primary=True)['claims']))
        all_claims = self.store.context('ImaginaryBilling', include_unconfirmed=True, primary=True)['claims']
        self.assertTrue(any('ImaginaryBilling' in c['statement'] and c['status']=='INFERRED' for c in all_claims))
        self.assertTrue(self.store.context('Independent', primary=True)['claims'])

    def test_unrelated_origin_cannot_publish(self):
        another = self.base / 'another'
        another.mkdir()
        git(another,'init')
        git(another,'config','user.name','Unrelated')
        git(another,'config','user.email','other@example.invalid')
        # Use root branch name, but a completely different initial tree.
        git(another,'symbolic-ref','HEAD',git(self.seed,'symbolic-ref','HEAD'))
        (another / 'Other.cs').write_text('public class UnrelatedProduct {}\n')
        git(another, 'add', '.')
        git(another, 'commit', '-m', 'new product')
        before = self.store.export()
        ref = git(self.root, 'symbolic-ref', 'refs/remotes/origin/HEAD')
        previous = git(self.root, 'rev-parse', ref)
        git(self.root, 'remote', 'set-url', 'origin', str(another))
        with self.assertRaisesRegex(KnowledgeError, 'repository-'):
            manual_knowledge.run(self.store, initialize=False)
        self.assertEqual(git(self.root, 'rev-parse', ref), previous)
        self.assertEqual(self.store.export(), before)

    def test_backup_large_source(self):
        (self.root / 'large.txt').write_bytes(b'x' * (2*1024*1024+1))
        result = maintenance.preview(self.root, 'backup', destination=self.base/'backup.zip')
        self.assertTrue(result['ok'])

    def test_large_backup_restore(self):
        # Valid SQLite with enough free pages to exceed the previous archive cap.
        with closing(sqlite3.connect(self.store.path)) as db, db:
            db.execute('CREATE TABLE transient_padding(data BLOB)')
            remaining=int(os.environ.get('KNOWLEDGE_BACKUP_TEST_MIB','129'))
            while remaining:
                chunk=min(remaining,32)
                db.execute('INSERT INTO transient_padding VALUES (zeroblob(?))',(chunk*1024*1024,))
                remaining-=chunk
            db.execute('DROP TABLE transient_padding')
        self.assertGreater(self.store.path.stat().st_size, 128*1024*1024)
        artifact=self.store.base/'synthetic-artifact.bin'
        artifact.write_bytes(os.urandom(3*1024*1024))
        artifact_hash=maintenance.file_hash(artifact)
        before = self.store.export()
        archive = self.base/'backup.zip'
        prepared = maintenance.preview(self.root,'backup',destination=archive)
        maintenance.apply(self.root,prepared['preview'],prepared['fingerprint'])
        manifest,_=maintenance.read_backup(archive,self.store.project)
        self.assertEqual(manifest['archive_version'],2)
        self.assertEqual(manifest['files']['.knowledge/synthetic-artifact.bin'],artifact_hash)
        restore = maintenance.preview(self.root,'restore',archive=archive,recovery=self.base/'old')
        maintenance.apply(self.root,restore['preview'],restore['fingerprint'])
        self.assertEqual(self.store.export(),before)
        self.assertEqual(maintenance.file_hash(artifact),artifact_hash)

    def test_confirm_is_explicit_revision_bound_decision(self):
        from knowledge.core import lesson_review
        learning.learn(self.store,self.lesson(),native=True)
        manual_knowledge.run(self.store,initialize=False)
        claim=next(c for c in self.store.export()['records']['claims'] if c['statement']==self.lesson()['observations'][0]['statement'])
        reason='Synthetic explicit decision for regression only.'
        args=(self.store,claim['id'],1,'confirm',reason)
        preview=lesson_review.preview(*args)
        with self.assertRaisesRegex(KnowledgeError,'exact-lesson-review-approval-required'):
            lesson_review.submit(*args,'wrong')
        with self.assertRaisesRegex(KnowledgeError,'exact-lesson-review-approval-required'):
            self.store.submit(preview['preview']['candidate'])
        lesson_review.submit(*args,preview['fingerprint'])
        manual_knowledge.run(self.store,initialize=False)
        self.assertEqual(self.store.lookup('claims',claim['id'])['record']['status'],'CONFIRMED')
        with self.assertRaisesRegex(KnowledgeError,'stale-lesson-review'):
            lesson_review.preview(*args)
        self.assertEqual(len(self.store.export()['revisions'])>0,True)

    def test_legacy_pending_claim_is_projected_without_rewriting_candidate(self):
        from copy import deepcopy
        learning.learn(self.store,self.lesson(),native=True)
        item=deepcopy(next(r['payload'] for r in self.store.export()['queue'] if r['status']=='pending'))
        for op in item['operations']:
            if op['kind']=='claims':
                op['payload'].update(status='CONFIRMED',last_verified='2026-12-01')
        # Simulate previously installed producer using a valid legacy payload.
        original=next(r['id'] for r in self.store.export()['queue'] if r['status']=='pending')
        from knowledge.core import lifecycle
        lifecycle.dispose(self.store,original,'rejected','fixture legacy producer')
        cid=self.store.submit(item)['candidate']
        manual_knowledge.run(self.store,initialize=False)
        saved=next(r for r in self.store.export()['queue'] if r['id']==cid)
        self.assertEqual(saved['payload'],item)
        self.assertEqual(saved['status'],'imported')
        self.assertFalse(self.store.context('ImaginaryBilling',primary=True)['claims'])

    def test_same_history_mirror_is_accepted(self):
        mirror=self.base/'mirror.git'
        git(self.base,'clone','--bare','--no-hardlinks',str(self.seed),str(mirror))
        git(self.root,'remote','set-url','origin',str(mirror))
        with self.assertRaisesRegex(KnowledgeError,'repository-remote-unverified'):
            self.store.context('Independent',primary=True)
        self.assertEqual(manual_knowledge.run(self.store,initialize=False)['state'],'COMPLETED')
        self.assertTrue(self.store.context('Independent',primary=True)['claims'])

    def test_force_push_to_older_commit_is_refused(self):
        (self.seed/'New.cs').write_text('public class NewFact {}\n')
        git(self.seed,'add','New.cs');git(self.seed,'commit','-m','advance')
        manual_knowledge.run(self.store,initialize=False)
        git(self.seed,'reset','--hard','HEAD^')
        with self.assertRaisesRegex(KnowledgeError,'repository-history-conflict'):
            manual_knowledge.run(self.store,initialize=False)


    def test_reject_preserves_history(self):
        from knowledge.core import lesson_review
        learning.learn(self.store,self.lesson(),native=True)
        manual_knowledge.run(self.store,initialize=False)
        claim=next(c for c in self.store.export()['records']['claims'] if 'ImaginaryBilling' in c['statement'])
        args=(self.store,claim['id'],1,'reject','Synthetic rejected interpretation')
        prepared=lesson_review.preview(*args)
        lesson_review.submit(*args,prepared['fingerprint'])
        manual_knowledge.run(self.store,initialize=False)
        record=self.store.lookup('claims',claim['id'])
        self.assertEqual(record['revision']['lifecycle'],'retired')
        self.assertFalse(self.store.context('ImaginaryBilling',include_unconfirmed=True,primary=True)['claims'])
        self.assertEqual([r['revision'] for r in self.store.export()['revisions'] if r['id']==claim['id']],[1,2])

    def test_legacy_historical_confirmation_is_not_a_fact(self):
        from knowledge.core import trust, lifecycle, status_summary
        learning.learn(self.store,self.lesson(),native=True)
        row=next(r for r in self.store.export()['queue'] if r['status']=='pending')
        original=row['payload']
        for op in original['operations']:
            if op['kind']=='claims':
                op['payload'].update(status='CONFIRMED',last_verified='2026-12-01')
        lifecycle.dispose(self.store,row['id'],'rejected','synthetic legacy fixture')
        self.store.submit(original)
        # Construct a legally sealed predecessor history, before new policy.
        with patch.object(trust,'project_candidate',side_effect=lambda value,*args:value):
            manual_knowledge.run(self.store,initialize=False)
        raw=next(c for c in self.store.export()['records']['claims'] if 'ImaginaryBilling' in c['statement'])
        self.assertEqual(raw['status'],'CONFIRMED')
        self.assertEqual(self.store.lookup('claims',raw['id'])['record']['status'],'INFERRED')
        self.assertFalse(self.store.context('ImaginaryBilling',primary=True)['claims'])
        self.assertGreater(status_summary.inspect(self.root)['knowledge']['status_totals']['INFERRED'],0)
        self.assertEqual(self.store.validate()['ok'],True)

    def test_unscanned_legacy_store_requires_exact_enrollment(self):
        from knowledge.core import repository_binding
        root=self.base/'legacy'
        git(self.base,'clone','--no-hardlinks',str(self.seed),str(root))
        store=initialized(root)
        store.submit(addition())
        with closing(sqlite3.connect(store.path)) as db, db:
            db.execute('DELETE FROM metadata WHERE key=?',(repository_binding.KEY,))
        with self.assertRaisesRegex(KnowledgeError,'repository-binding-required'):
            manual_knowledge.run(store,initialize=False)
        plan=repository_binding.enrollment_preview(store)
        with self.assertRaisesRegex(KnowledgeError,'exact-repository-binding-approval-required'):
            repository_binding.enroll(store,'wrong')
        repository_binding.enroll(store,plan['fingerprint'])
        self.assertEqual(manual_knowledge.run(store,initialize=False)['state'],'COMPLETED')
        with self.assertRaisesRegex(KnowledgeError,'repository-already-bound'):
            repository_binding.enrollment_preview(store)

    def test_archive_v1_and_corrupt_member(self):
        archive=self.base/'backup.zip'
        plan=maintenance.preview(self.root,'backup',destination=archive)
        maintenance.apply(self.root,plan['preview'],plan['fingerprint'])
        v1=self.base/'v1.zip'
        corrupt=self.base/'bad.zip'
        with zipfile.ZipFile(archive) as source:
            manifest=json.loads(source.read('MANIFEST.json'))
            manifest['archive_version']=1
            manifest.pop('file_sizes')
            with zipfile.ZipFile(v1,'w') as target, zipfile.ZipFile(corrupt,'w') as bad:
                for z in (target,bad):z.writestr('MANIFEST.json',json.dumps(manifest))
                for name in manifest['files']:
                    data=source.read(name)
                    target.writestr(name,data)
                    bad.writestr(name,data[:-1]+bytes([data[-1]^1]))
        self.assertEqual(maintenance.read_backup(v1,self.store.project)[0]['archive_version'],1)
        before=self.store.export()
        with self.assertRaisesRegex(KnowledgeError,'backup-checksum-mismatch'):
            maintenance.read_backup(corrupt,self.store.project)
        self.assertEqual(self.store.export(),before)
