"""Regression tests for the native read cache, diagnostics, documents and remote freshness."""
import hashlib
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fixtures import fixture, git, initialized
from confluence_fixtures import document, analyze_page
from knowledge.core import confluence, discovery_source, learning, manual_knowledge, primary_remote, publication
from knowledge.core.read_snapshot import ReadSnapshot
from knowledge.core.store import Store
from knowledge.core.util import canonical_json, loads, KnowledgeError


class NativeReads(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.base=Path(tmp.name).resolve()
        self.seed=self.base/'seed';self.seed.mkdir();fixture(self.seed)
        self.root=self.base/'project'
        git(self.base,'clone','--no-hardlinks','-c','core.autocrlf=false',str(self.seed),str(self.root))
        self.store=initialized(self.root)
        manual_knowledge.run(self.store,initialize=True)

    def advance(self):
        (self.seed/'New.cs').write_text('public class NewlyPublishedWidget {}\n')
        git(self.seed,'add','New.cs');git(self.seed,'commit','-m','advance primary')

    def expire(self):
        with closing(sqlite3.connect(self.store.path)) as db, db:
            row=db.execute('SELECT value FROM metadata WHERE key=?',(publication.FETCH_KEY,)).fetchone()
            value=loads(row[0]);value['at']='2000-01-01T00:00:00+00:00'
            db.execute('UPDATE metadata SET value=? WHERE key=?',(canonical_json(value),publication.FETCH_KEY))

    def test_exact_snapshot_reuses_validation_but_not_git_freshness(self):
        cache=ReadSnapshot()
        before=self.store.path.read_bytes()
        with cache.activate(), patch.object(Store,'_check_control',autospec=True,side_effect=Store._check_control) as control:
            first=self.store.context('Independent',primary=True)
            second=self.store.context('Independent',primary=True)
            self.assertTrue(first['claims'])
            self.assertEqual(first,second)
            self.assertEqual(control.call_count,1)
            self.assertEqual(self.store.path.read_bytes(),before)
            self.advance();git(self.root,'fetch','origin')
            stale=self.store.context('Independent',primary=True)
            self.assertEqual(stale['result'],'primary-snapshot-refresh-required')
            self.assertFalse(stale['claims'])

    def test_changed_database_revalidates_committed_receipts(self):
        import os
        with ReadSnapshot().activate():
            self.assertTrue(self.store.context('Independent',primary=True)['claims'])
            stamp=self.store.path.stat()
            with closing(sqlite3.connect(self.store.path)) as db,db:
                db.execute("UPDATE queue SET binding=? WHERE status='imported'",('0'*64,))
            os.utime(self.store.path,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))
            self.assertEqual(self.store.path.stat().st_size,stamp.st_size)
            with self.assertRaises(KnowledgeError):
                self.store.context('Independent',primary=True)

    def test_oversize_snapshot_falls_back_to_full_validation(self):
        with ReadSnapshot().activate(),patch('knowledge.core.read_snapshot.MAX_DATABASE_BYTES',1), \
                patch.object(Store,'_check_control',autospec=True,side_effect=Store._check_control) as control:
            self.store.context('Independent',primary=True)
            self.store.context('Independent',primary=True)
            self.assertEqual(control.call_count,2)

    def test_inferred_match_explains_status_policy(self):
        raw=(self.root/'Tests/Independent.cs').read_bytes()
        learning.learn(self.store,{'user':[],'observations':[{'path':'Tests/Independent.cs','line':1,
            'anchor':raw.decode().strip(),'statement':'ImaginaryWidgetBilling fires on each order.',
            'hashes':['sha256:'+hashlib.sha256(raw).hexdigest()]}]},native=True)
        manual_knowledge.run(self.store,initialize=False)
        result=self.store.context('ImaginaryWidgetBilling',primary=True)
        self.assertFalse(result['claims'],result)
        self.assertGreater(result['diagnostics']['excluded_reasons']['status-policy'],0)
        self.assertIn('INFERRED',result['diagnostics']['excluded_statuses'])
        self.assertTrue(result['diagnostics']['filtered'][0]['source_refs'])
        self.assertTrue(self.store.context('ImaginaryWidgetBilling',primary=True,include_unconfirmed=True)['claims'])

    def test_paraphrase_returns_registered_quote_not_confirmed_summary(self):
        quote='Orders require a verified destination.'
        summary='AddressGatePolicy is mandatory for checkout.'
        source=confluence.register(self.store,document(content=quote+'\n'))['source']
        analyze_page(self.store,source,[dict(statement=summary,quote=quote,role='requirement')])
        manual_knowledge.run(self.store,initialize=False)
        with ReadSnapshot().activate():
            result=self.store.context('AddressGatePolicy',primary=True)
            self.assertFalse(result['claims'],result)
            self.assertEqual(result['result'],'documented-evidence',result)
            proof=result['documented'][0]
            self.assertEqual(proof['quote'],quote)
            self.assertEqual(proof['search_summary'],summary)
            self.assertEqual(proof['status'],'INFERRED')
            self.assertFalse(proof['implementation_verified'])
            self.assertEqual(proof['source']['snapshot'],source['snapshot'])
            confluence.register(self.store,document(version=2,content='Changed document.\n'))
            stale=self.store.context('AddressGatePolicy',primary=True)
            self.assertFalse(stale.get('documented'),stale)
            self.assertFalse(stale['claims'],stale)

    def test_remote_throttle_fetch_and_offline(self):
        req={'interval_ms':900000}
        ref=git(self.root,'symbolic-ref','refs/remotes/origin/HEAD')
        previous=git(self.root,'rev-parse',ref)
        self.advance()
        with patch.object(discovery_source,'primary_head',wraps=discovery_source.primary_head) as head:
            self.assertEqual(primary_remote.check(self.store,req)['reason'],'recent-verified-fetch')
            self.assertFalse(any(c.kwargs.get('refresh') for c in head.call_args_list))
        self.assertEqual(git(self.root,'rev-parse',ref),previous)
        self.expire()
        checked=primary_remote.check(self.store,req)
        self.assertEqual(checked['reason'],'remote-advanced',checked)
        self.assertEqual(git(self.root,'rev-parse',ref),git(self.seed,'rev-parse','HEAD'))
        self.assertEqual(self.store.context('NewlyPublishedWidget',primary=True)['maintenance']['action'],'refresh')
        self.assertEqual(git(self.root,'rev-parse','HEAD'),previous)
        with closing(sqlite3.connect(self.store.path)) as db, db:
            db.execute('DELETE FROM metadata WHERE key=?',(primary_remote.KEY,))
        self.expire()
        self.seed.rename(self.base/'offline')
        unavailable=primary_remote.check(self.store,req)
        self.assertEqual(unavailable['remote_check'],'UNAVAILABLE',unavailable)
        self.assertEqual(primary_remote.check(self.store,req)['reason'],'recent-remote-check')
        with self.store.observation_connection() as db:
            self.assertEqual(publication.fetch_info(db)['at'],'2000-01-01T00:00:00+00:00')
