"""SQLite integrity, transaction snapshots and Knowledge-only backup."""
from contextlib import closing
from copy import deepcopy
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from knowledge.core import operations as op,maintenance as m
from knowledge.core.util import KnowledgeError,canonical_json,digest


class OperationalStorageTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)/'project';self.root.mkdir()
        (self.root/'Fixture.cs').write_text('class Fixture {}\n')
        self.shared=Path(self.tmp.name)/'shared';self.store=op.OperationalStore(self.root)
        self.saved=op.teach(self.root,'Remember fixture encoding',{'type':'user-message','id':'one'},
            binding={'trigger':{'tool':'patch','name':'Fixture.cs'},'behavior':{'adapter':'preserve-format'}})
        self.record=self.store.records()['records'][0]
    def tearDown(self):self.tmp.cleanup()
    def mutate(self,sql,args=()):
        with closing(sqlite3.connect(self.store.path)) as db, db:db.execute(sql,args)
    def lookup(self):return op.lookup(self.root,{'tool':'patch','name':'Fixture.cs'},{},shared=self.shared)

    def test_old_executable_instruction_cannot_be_created(self):
        with self.assertRaisesRegex(KnowledgeError, 'execution-binding-no-longer-supported'):
            op.teach(self.root, 'Start resource', {'type':'user-message','id':'legacy'},
                     binding={'trigger':{'tool':'shell','name':'start'},'behavior':{'adapter':'dependency'}})
        self.assertEqual(self.store.records()['records'], [self.record])

    def test_historical_instruction_and_transfer_remain_readable_but_not_executable(self):
        from knowledge.core import transfers
        historical=deepcopy(self.record);historical.pop('content_hash')
        historical.update(revision=2,recovery_authorized=True,
            behavior={'adapter':'check','procedure':{'id':'legacy','check':{'argv':[str(self.root/'legacy')],'timeout':1},
                'deadline':1,'interval':1,'attempts':0}})
        with self.store.connection(True) as db:op.append(db,historical)
        saved=self.store.records()['records'][0]
        self.assertEqual(self.store.history(saved['id'])[-1],saved)
        result=self.lookup()['records'][0]
        self.assertIsNone(result['behavior']);self.assertFalse(result['recovery_authorized'])
        intent={'version':1,'id':'legacy','phase':'prepared','from':{'scope':'project','id':saved['id']},
                'to':{'scope':'shared','id':'absent'},'payload':{'binding':{'trigger':saved['trigger']}}}
        intent['seal']=digest(intent)
        self.mutate('INSERT INTO metadata VALUES (?,?)',(transfers.PREFIX+intent['id'],canonical_json(intent)))
        self.assertEqual(transfers.intents(self.root),[intent])
        with self.assertRaisesRegex(KnowledgeError,'instruction-transfer-pending'):self.lookup()
        self.assertEqual(transfers.intents(self.root),[intent])
        self.assertEqual(self.store.records()['records'],[saved])
        intent['seal']='invalid'
        self.mutate('UPDATE metadata SET value=? WHERE key=?',(canonical_json(intent),transfers.PREFIX+intent['id']))
        with self.assertRaisesRegex(KnowledgeError,'corrupt-instruction-transfer'):self.store.records()

    def test_public_results_are_detached(self):
        result=self.store.records()
        self.assertEqual(set(result),{'state','records'})
        result['records'][0]['status']='retired'
        self.assertEqual(self.store.records()['records'][0]['status'],'active')

    def test_snapshot_invalidation_on_mutation_and_rollback(self):
        with self.store.connection(True) as db:
            op.current(db);db.execute('SAVEPOINT test')
            db.execute('SELECT 1').execute('UPDATE operational_current SET payload=?',('{}',))
            with self.assertRaises(KnowledgeError):op.current(db)
            db.execute('ROLLBACK TO test');self.assertEqual(op.current(db)[0]['id'],self.saved['id'])
            db.rollback();db.execute('BEGIN IMMEDIATE');self.assertEqual(op.current(db)[0]['id'],self.saved['id'])
            # A base-class write also changes total_changes and cannot reuse trust.
            sqlite3.Connection.execute(db,'UPDATE operational_current SET payload=?',('{}',))
            with self.assertRaises(KnowledgeError):op.current(db)
            db.rollback()

        # Savepoint rollback through a base cursor must also invalidate the view.
        with self.store.connection(True) as db:
            raw=db.cursor(factory=sqlite3.Cursor)
            raw.execute('SAVEPOINT correction')
            value=deepcopy(self.record);value['revision']=2;value['status']='retired';value.pop('content_hash')
            op.append(db,value);self.assertEqual(op.current(db)[0]['status'],'retired')
            raw.execute('ROLLBACK TO correction')
            self.assertEqual(op.current(db)[0]['status'],'active')
            sqlite3.Connection.rollback(db)
            sqlite3.Connection.execute(db,'BEGIN IMMEDIATE')
            self.assertEqual(op.current(db)[0]['status'],'active')

        from knowledge.core import lifecycle as life
        from knowledge.core.store import Store
        from fixtures import addition,approve
        store=Store(self.root);store.submit(addition());approve(store)
        claim=store.lookup('claims','synthetic.rule')['record']
        with store.connection(True) as db:
            latest=life.latest(db);latest[claim['id']]['record']['statement']='detached mutation'
            self.assertEqual(life.latest(db)[claim['id']]['record'],claim)
            latest=life.latest(db)[claim['id']];latest['record']['statement']='transaction mutation'
            db.execute('UPDATE revisions SET payload=? WHERE id=? AND revision=1',(canonical_json(latest),claim['id']))
            self.assertEqual(life.latest(db)[claim['id']],latest)
            db.rollback()
        self.assertEqual(store.lookup('claims',claim['id'])['record'],claim)

        with closing(sqlite3.connect(self.store.path)) as db, db:
            op.current(db);db.execute('UPDATE operational_current SET payload=?',('{}',))
            with self.assertRaises(KnowledgeError):op.current(db)
            db.rollback()

    def test_current_and_historical_corruption_is_detected(self):
        other=op.teach(self.root,'Other rule',{'type':'user-message','id':'two'},binding={'trigger':{'tool':'patch','name':'Other.cs'},'behavior':{'adapter':'preserve-format'}})
        raw=self.store.path.read_bytes()
        for sql,args in [
            ('UPDATE operational_current SET payload=? WHERE id=?',('{}',other['id'])),
            ('UPDATE operational_history SET payload=? WHERE id=?',('{}',other['id'])),
            ('INSERT INTO operational_history VALUES (?,?,?)',('orphan',1,canonical_json(self.record)))]:
            with self.subTest(sql=sql):
                self.store.path.write_bytes(raw);self.mutate(sql,args)
                with self.assertRaises(KnowledgeError):self.lookup()
        self.store.path.write_bytes(raw)

        value=deepcopy(self.record);value['revision']=2;value.pop('content_hash')
        with self.store.connection(True) as db:op.append(db,value)
        self.store.records()
        self.mutate('UPDATE operational_history SET payload=? WHERE revision=1',('{}',))
        with self.assertRaises(KnowledgeError):self.lookup()

    def test_invalid_and_orphan_events_are_not_no_match(self):
        raw=self.store.path.read_bytes()
        for event in ({'request':'bad','result':{}},{'request':'a'*64,'result':{'id':'absent','revision':1}},{'request':'a'*64,'result':{'id':[],'revision':1}}):
            self.store.path.write_bytes(raw);self.mutate('INSERT INTO operational_events VALUES (?,?)',(digest(event),canonical_json(event)))
            with self.assertRaises(KnowledgeError):self.lookup()
        self.store.path.write_bytes(raw)

    def test_teaching_rolls_back_on_failure_and_busy_writer_is_rejected(self):
        original = op.append
        def fail_after_write(db, value):
            original(db, value)
            raise RuntimeError('crash')
        with patch.object(op, 'append', side_effect=fail_after_write):
            with self.assertRaises(RuntimeError):
                op.teach(self.root, 'New rule', {'type':'user-message','id':'failed'})
        self.assertEqual(self.store.records()['records'], [self.record])
        with closing(sqlite3.connect(self.store.path)) as db, db:
            db.execute('BEGIN IMMEDIATE')
            with self.assertRaisesRegex(KnowledgeError,'store-busy-retry'):
                op.teach(self.root, 'Another rule', {'type':'user-message','id':'busy'})

    def test_project_instruction_overrides_shared_and_other_project_reads_shared(self):
        binding={'trigger':{'tool':'patch','name':'Fixture.cs'},'behavior':{'adapter':'preserve-format'}}
        shared=op.teach(self.root,'Shared rule',{'type':'user-message','id':'shared'},
                        scope='shared',shared=self.shared,binding=binding)
        self.assertEqual([r['id'] for r in self.lookup()['records']],[self.record['id']])
        other=Path(self.tmp.name)/'other';other.mkdir()
        self.assertEqual(op.OperationalStore(other).records()['state'],'absent')
        result=op.lookup(other,binding['trigger'],{},shared=self.shared)
        self.assertEqual([r['id'] for r in result['records']],[shared['id']])
        self.assertEqual(op.OperationalStore(other,'shared',self.shared).history(shared['id'])[0]['original'],'Shared rule')

    def test_offline_runtime_migration_preserves_store_and_refuses_online_move(self):
        from knowledge.core.runtime_migration import migrate
        from knowledge.core.runtime_paths import CONTROL_LOCK, WRITER_LOCK
        for name in (CONTROL_LOCK,WRITER_LOCK):(self.root/name).touch()
        with self.assertRaisesRegex(KnowledgeError,'runtime-migration-requires-offline'):
            migrate(self.root)
        with self.assertRaisesRegex(KnowledgeError,'legacy-runtime-layout'):
            self.store.records()
        result=migrate(self.root,offline=True)
        self.assertEqual(set(result['artifacts']),{CONTROL_LOCK,WRITER_LOCK})
        self.assertEqual(self.store.records()['records'],[self.record])
        self.assertEqual(migrate(self.root,offline=True)['state'],'already-migrated')

    def test_backup_and_restore_recovery_do_not_include_harness(self):
        harness = self.root / '.harness'
        harness.mkdir()
        sentinel = harness / 'runs.sqlite3'
        sentinel.write_bytes(b'not a Knowledge database')
        archive = Path(self.tmp.name) / 'knowledge.zip'
        preview = m.preview(self.root, 'backup', archive)
        result = m.apply(self.root, preview['preview'], preview['fingerprint'])
        self.assertTrue(result['ok'])
        self.assertEqual(sentinel.read_bytes(), b'not a Knowledge database')
        self.assertIn('.knowledge/store.sqlite3',result['backup']['manifest']['files'])
        self.assertTrue(all(name.startswith('.knowledge/') for name in result['backup']['manifest']['files']))
        op.teach(self.root,'New passive rule',{'type':'user-message','id':'after-backup'})
        recovery=Path(self.tmp.name)/'before-restore'
        restore=m.preview(self.root,'restore',archive=archive,recovery=recovery)
        with patch.object(m,'fault',side_effect=lambda phase: (_ for _ in ()).throw(RuntimeError('interrupted restore')) if phase=='restore-old-moved' else None):
            with self.assertRaisesRegex(RuntimeError,'interrupted restore'):
                m.apply(self.root,restore['preview'],restore['fingerprint'])
        self.assertEqual(m.recover(self.root)['status'],'COMPLETED')
        self.assertEqual(m.apply(self.root,restore['preview'],restore['fingerprint'])['status'],'COMPLETED')
        self.assertEqual(self.store.records()['records'],[self.record])
        self.assertTrue((recovery/'.knowledge/store.sqlite3').is_file())
        self.assertEqual(sentinel.read_bytes(),b'not a Knowledge database')

if __name__=='__main__':unittest.main()
