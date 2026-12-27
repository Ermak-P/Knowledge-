"""K40/K41: reusable read authority, lossless no-op updates and invalidation."""
import json
import os
import sqlite3
from pathlib import Path
from contextlib import closing
import unittest
from unittest.mock import patch

from fixtures import addition, git
from confluence_fixtures import document, proposal
from knowledge.adapters.dsh.native_read import dispatch, POOLED_READ_TOOLS
from knowledge.core import (confluence, maintenance_seal, manual_knowledge,
                            read_projection, read_snapshot, storage_repack)
from knowledge.core.store import Store
from knowledge.core.util import canonical_json, KnowledgeError
import test_k22_k28 as prior


class MaintenanceFixture(unittest.TestCase):
    setUp=prior.RemainingFixture.setUp
    commit=prior.RemainingFixture.commit
    symbol_id=staticmethod(prior.RemainingFixture.symbol_id)
    analyzer_result=prior.RemainingFixture.analyzer_result
    build=prior.RemainingFixture.build
    endpoint=prior.RemainingFixture.endpoint
    term=prior.RemainingFixture.term

    def request(self,name,args=None,reference=False):
        return json.loads(dispatch(self.root,{'tool':'knowledge_'+name,'arguments':args or {}},force_mcp=reference))

    def test_engineering_read_authority_matches_mcp_and_nonempty_graph(self):
        self.term();self.build()
        self.assertTrue(read_snapshot.prime(self.store))
        records=self.store.export()['records']
        specs=[
            ('dictionary',{'query':'LicenseType'}),('gaps',{}),('overlay',{}),
            ('impact',{'query':self.symbol_id('Core','Work')}),
            ('symbols',{'query':'Work'}),('tests',{}),('architecture',{}),
            ('traceability',{}),('decisions',{}),('runtime',{}),
            ('get_claim',{'identifier':records['claims'][0]['id']}),
            ('get_evidence',{'identifier':records['evidence'][0]['id']}),
            ('context',{'task':'Core Source'})]
        self.assertEqual({'knowledge_'+name for name,_ in specs},POOLED_READ_TOOLS)
        references=[self.request(name,args,True) for name,args in specs]
        self.assertTrue(all(v['ok'] for v in references),references)
        self.assertTrue(references[0]['terms'])
        self.assertTrue(references[3]['affected'],references[3])
        self.assertTrue(references[4]['symbols'],references[4])
        cache=read_snapshot.ReadSnapshot(durable=True)
        with cache.activate(),patch.object(Store,'_check_control',side_effect=AssertionError('unexpected receipt replay')):
            for (name,args),expected in zip(specs,references):
                self.assertEqual(self.request(name,args),expected,name)
            self.assertIsNotNone(cache.identity)
        # One-shot native fallback also reads the authenticated graph.
        with patch.object(Store,'_check_control',side_effect=AssertionError('unexpected receipt replay')):
            self.assertEqual(self.request('dictionary',specs[0][1]),references[0])

    def test_argument_validation_stays_mcp_owned(self):
        for name,args in [('dictionary',{'query':['invalid']}),('gaps',{'max_items':'bad'}),
                          ('impact',{'depth':'bad'}),('symbols',{}),('overlay',{'max_bytes':{}})]:
            with self.subTest(name=name):
                self.assertEqual(self.request(name,args),self.request(name,args,True))
                self.assertFalse(self.request(name,args)['ok'])

    def test_two_readers_and_source_drift_never_reuse_final_answer(self):
        self.term()
        readers=[read_snapshot.ReadSnapshot(durable=True) for _ in range(2)]
        def read(index,name,args=None):
            with readers[index].activate():return self.request(name,args)
        first=[read(i,'dictionary') for i in range(2)]
        self.assertEqual(first[0],first[1])
        self.term(status='retired',expected=1)
        for i in range(2):
            new=read(i,'dictionary')
            self.assertEqual(new,self.request('dictionary',reference=True))
            self.assertNotEqual(first[i],new)
        before=self.store.path.read_bytes()
        overlay=read(0,'overlay')
        (self.root/'Core/Source.cs').write_text('public class NewDirtyType {}\n')
        self.assertNotEqual(overlay['fingerprint'],read(0,'overlay')['fingerprint'])
        self.assertEqual(read(1,'overlay'),self.request('overlay',reference=True))
        self.assertEqual(before,self.store.path.read_bytes())
        self.commit(primary=True)
        self.assertEqual(read(0,'context',{'task':'Core'}),self.request('context',{'task':'Core'},True))
        self.assertEqual(before,self.store.path.read_bytes())

    def test_read_projection_tamper_and_same_size_database_replacement(self):
        self.term();self.assertTrue(read_snapshot.prime(self.store))
        _,path=read_projection.location(self.store)
        raw=bytearray(path.read_bytes());raw[-1]^=1;path.write_bytes(raw)
        reference=self.request('dictionary',reference=True)
        with patch.object(Store,'_check_control',autospec=True,side_effect=Store._check_control) as control:
            self.assertEqual(self.request('dictionary'),reference)
            self.assertEqual(control.call_count,1)
        cache=read_snapshot.ReadSnapshot(durable=True)
        with cache.activate():
            self.assertEqual(self.request('dictionary'),reference)
            stamp=self.store.path.stat()
            # Replace with a same-size SQLite image whose committed ownership
            # is corrupt. Restore timestamp to defeat stat-only identities.
            replacement=self.store.path.with_name('replacement.sqlite3')
            replacement.write_bytes(self.store.path.read_bytes())
            with closing(sqlite3.connect(replacement)) as db,db:
                db.execute("UPDATE queue SET binding=? WHERE status='imported'",('0'*64,))
            self.assertEqual(replacement.stat().st_size,stamp.st_size)
            os.utime(replacement,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))
            os.replace(replacement,self.store.path)
            self.assertFalse(self.request('dictionary')['ok'])

    def update(self,**kwargs):
        return manual_knowledge.run(self.store,initialize=False,**kwargs)

    def test_unchanged_update_skips_selection_and_preserves_every_logical_row(self):
        first=self.update()
        self.assertEqual(first['storage']['state'],'COMPLETED',first)
        self.assertEqual(first['storage']['maintenance_proof'],'READY')
        before=self.store.export()
        with patch.object(storage_repack,'selection',side_effect=AssertionError('redundant selection')):
            second=self.update()
        self.assertEqual(second['storage']['reason'],'verified-unchanged-storage',second)
        self.assertEqual(second['import']['imported'],0)
        self.assertEqual(second['read_projection'],'READY')
        self.assertEqual(before,self.store.export())
        self.assertIn('discovery',second['timings_ms']);self.assertIn('recovery_ms',second['import'])
        forced=self.update(force_repack=True)
        self.assertEqual(forced['storage']['state'],'COMPLETED')
        self.assertEqual(before,self.store.export())

    def test_pending_confluence_and_interrupted_import_are_processed_at_same_git(self):
        self.update()
        rev=git(self.root,'rev-parse','HEAD')
        source=confluence.register(self.store,document())['source']
        self.store.submit(proposal(self.store,source))
        first=self.update()
        self.assertEqual(first['import']['state'],'ACKNOWLEDGED',first)
        self.assertEqual(first['storage']['state'],'COMPLETED')
        self.store.submit(addition('second','Reviewed knowledge.'))
        plan=self.store.prepare()
        self.store.apply(plan['fingerprint'],plan['fingerprint'])
        recovered=self.update()
        self.assertEqual(recovered['import']['recovered'],1)
        self.assertEqual(recovered['storage']['state'],'COMPLETED')
        self.assertEqual(git(self.root,'rev-parse','HEAD'),rev)
        self.assertEqual(self.update()['storage']['state'],'SKIPPED')

    def test_storage_seal_tamper_release_change_and_same_size_raw_cell(self):
        self.update()
        _,path=maintenance_seal.location(self.store)
        raw=bytearray(path.read_bytes());raw[-1]^=1;path.write_bytes(raw)
        self.assertEqual(self.update()['storage']['state'],'COMPLETED')
        with patch.object(maintenance_seal,'release',return_value=['new-release','codec','sqlite']):
            self.assertEqual(self.update()['storage']['state'],'COMPLETED')
            self.assertEqual(self.update()['storage']['state'],'SKIPPED')
        self.assertEqual(self.update()['storage']['state'],'COMPLETED')
        # Insert a valid unrelated durable control record (no Git change),
        # seal it, and mutate a raw cell with identical size and timestamp.
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("INSERT INTO metadata VALUES ('audit-fixture','one')")
        self.assertEqual(self.update()['storage']['state'],'COMPLETED')
        stamp=self.store.path.stat()
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("UPDATE metadata SET value='two' WHERE key='audit-fixture'")
        os.utime(self.store.path,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))
        self.assertEqual(stamp.st_size,self.store.path.stat().st_size)
        self.assertEqual(self.update()['storage']['state'],'COMPLETED')

    def test_failed_repack_does_not_issue_new_maintenance_proof(self):
        self.update()
        self.term()
        with patch.object(storage_repack,'_rewrite',side_effect=KnowledgeError('fixture-failure')):
            failed=self.update()
        self.assertFalse(failed['storage']['ok'])
        self.assertEqual(self.update()['storage']['state'],'COMPLETED')
        self.assertEqual(self.update()['storage']['state'],'SKIPPED')

    def test_remote_telemetry_only_change_reuses_proof(self):
        first=self.update()
        ref=first['discovery']['branch'];revision=first['discovery']['revision']
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',
                       ('publication-fetch-v1',canonical_json({'at':'2026-01-01T00:00:00Z','branch':ref,'revision':revision})))
        self.assertEqual(self.update()['storage']['reason'],'verified-unchanged-storage')

    def test_corrupt_storage_is_not_reported_as_unchanged(self):
        self.update()
        stamp=self.store.path.stat()
        with closing(sqlite3.connect(self.store.path)) as db,db:
            db.execute("UPDATE queue SET binding=? WHERE status='imported'",('0'*64,))
        os.utime(self.store.path,ns=(stamp.st_atime_ns,stamp.st_mtime_ns))
        self.assertEqual(stamp.st_size,self.store.path.stat().st_size)
        result=self.update()
        self.assertEqual(result['state'],'COMPLETED_WITH_GAPS',result)
        self.assertFalse(result['storage']['ok'])
        self.assertEqual(result['read_projection'],'UNAVAILABLE')

    def test_valid_seal_still_checks_physical_integrity(self):
        self.update()
        with patch.object(read_projection,'verify_integrity',side_effect=KnowledgeError('corrupt-database')) as integrity:
            result=self.update()
        integrity.assert_called()
        self.assertFalse(result['storage']['ok'])
        self.assertEqual(result['storage']['error'],'corrupt-database')
