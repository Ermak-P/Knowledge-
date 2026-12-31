"""Regression coverage for storage compaction and lossless archive handling."""
import hashlib
import os
import sqlite3
import tempfile
import unittest
import uuid
from pathlib import Path
from knowledge.core.util import canonical_json, digest, loads, KnowledgeError
from knowledge.server.migrate import snapshot, archive_rows, manifest, external_archive, migrate
from knowledge.server.storage_v5 import compact_envelope, restore_envelope
from knowledge.server.mssql import SqlServer
from fixtures import fixture, initialized, addition, approve


class StorageContract(unittest.TestCase):
    def test_envelope_round_trip_and_mismatch(self):
        record={'id':'r','statement':'example'}
        original={'record':record,'reason':'review','revision':1}
        compact=compact_envelope(canonical_json(original),record)
        self.assertNotIn('record',loads(compact))
        self.assertEqual(restore_envelope(compact,record),original)
        with self.assertRaisesRegex(KnowledgeError,'revision-envelope-mismatch'):
            compact_envelope(canonical_json(original),{'id':'other'})

    def test_verified_archive_with_wal_data_and_no_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'source.db'
            with sqlite3.connect(source) as writer:
                writer.execute('PRAGMA journal_mode=WAL')
                writer.execute('CREATE TABLE raw(value BLOB)')
                writer.executemany('INSERT INTO raw VALUES(?)',[(b'\x00\xff',)]*2);writer.commit()
                with snapshot(source) as db:
                    count,hashed=manifest(archive_rows(db))
                    _,physical,filename=external_archive(db,root/'archive',count,hashed)
                    self.assertEqual(hashlib.sha256(Path(filename).read_bytes()).hexdigest(),physical)
                    self.assertEqual(external_archive(db,root/'archive',count,hashed)[1],physical)
                    with sqlite3.connect(filename) as other:
                        other.execute('INSERT INTO raw VALUES(?)',(b'other',))
                    with self.assertRaisesRegex(KnowledgeError,'(?:migration|archive)-integrity-failure'):
                        external_archive(db,root/'archive',count,hashed)


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class StorageSql(unittest.TestCase):
    def setUp(self):
        self.db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.db.install()
        s=uuid.uuid4().hex;self.project='v5-'+s;self.token=self.db.provision('v5-org-'+s,self.project,'admin-'+s,'admin')

    def test_compacted_job_is_idempotent_and_conflict_is_rejected(self):
        request={'kind':'personal-rule','key':'rule','statement':'Use a synthetic rule.'}
        def enqueue(q):return self.db.execute(self.token,self.project,'enqueue',q)
        i=enqueue(request)['id']
        # Work only until this job is done (other test jobs can also be ready).
        for _ in range(100):
            if enqueue(request)['state']=='done':break
            self.db.work_once()
        else:self.fail('job did not finish')
        with self.db.transaction() as c:
            pid,_,_,_=self.db.authorize(c,self.token,self.project,'admin',True)
            c.execute("UPDATE kn.jobs SET finished_at=DATEADD(day,-31,SYSUTCDATETIME()) WHERE project_id=? AND id=?",pid,i)
        self.assertGreaterEqual(self.db.compact_jobs(),1)
        with self.db.transaction() as c:
            self.assertIsNone(c.execute('SELECT id FROM kn.jobs WHERE project_id=? AND id=?',pid,i).fetchone())
            row=c.execute('SELECT request_digest,finished_at FROM kn.job_receipts WHERE project_id=? AND id=?',pid,i).fetchone()
            self.assertEqual(bytes(row[0]).hex(),digest({'statement':request['statement']}));self.assertIsNotNone(row[1])
        self.assertEqual(enqueue(request),{'ok':True,'id':i,'state':'done'})
        self.assertIn(i,[row[0] for row in self.db.execute(self.token,self.project,'jobs',{})['items']])
        pending=enqueue({**request,'key':'pending'})['id']
        dead=enqueue({**request,'key':'dead'})['id']
        with self.db.transaction() as c:
            c.execute("UPDATE kn.jobs SET state='dead',finished_at=DATEADD(day,-91,SYSUTCDATETIME()) WHERE project_id=? AND id=?",pid,dead)
        self.db.compact_jobs()
        with self.db.transaction() as c:
            self.assertEqual(c.execute('SELECT state FROM kn.jobs WHERE project_id=? AND id=?',pid,pending).fetchone()[0],'pending')
            self.assertEqual(c.execute('SELECT state FROM kn.jobs WHERE project_id=? AND id=?',pid,dead).fetchone()[0],'dead')
        self.assertEqual(self.db.execute(self.token,self.project,'gaps',{})['counts']['dead_jobs_over_90_days'],1)
        self.assertIn(b'knowledge_dead_jobs_over_90_days ',self.db.metrics())

        with self.assertRaisesRegex(KnowledgeError,'idempotency-conflict'):
            enqueue({**request,'statement':'Different rule.'})

    def test_migration_archive_has_no_duplicate_rows_and_history_is_complete(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);store=initialized(root);store.submit(addition());approve(store)
            source=root/'.knowledge/store.sqlite3'
            with snapshot(source) as db:
                identity=db.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
            preview=migrate(None,source,identity,self.project,'',False)
            self.db.bind_migration(self.project,identity,self.token)
            result=migrate(self.db,source,identity,self.project,self.token,True,preview['digest'])
            self.assertTrue(Path(result['archive_path']).is_file())
            with self.db.transaction() as c:
                pid,_,_,_=self.db.authorize(c,self.token,self.project,'admin',True)
                self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.legacy_rows WHERE project_id=?',pid).fetchone()[0],0)
                for raw, in c.execute('SELECT legacy_payload FROM kn.revisions WHERE project_id=? AND legacy_payload IS NOT NULL',pid):
                    self.assertNotIn('record',loads(raw))
                self.assertIsNone(c.execute("SELECT COL_LENGTH('kn.source_files','observations')").fetchone()[0])
            history=self.db.execute(self.token,self.project,'history',{'id':'synthetic.rule'})['items'][0]
            self.assertEqual(history['record'],history['legacy']['record'])
            self.assertTrue(migrate(self.db,source,identity,self.project,self.token,True,preview['digest'])['duplicate'])
            # Simulate the original v4 full SQL archive with the same receipt.
            from knowledge.server.indexes import insert_rows
            with snapshot(source) as source_db, self.db.transaction() as c:
                c.execute('UPDATE kn.migrations SET archive_name=NULL,archive_sha256=NULL WHERE project_id=?',pid)
                insert_rows(c,'legacy_rows',('project_id','table_name','ordinal','payload','digest'),
                            ((pid,t,o,raw,hashlib.sha256(raw.encode()).hexdigest()) for t,o,raw in archive_rows(source_db)))
            self.assertTrue(migrate(self.db,source,identity,self.project,self.token,True,preview['digest'])['duplicate'])
            with self.db.transaction() as c:
                self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.legacy_rows WHERE project_id=?',pid).fetchone()[0],0)



@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL_UPGRADE'),'requires dedicated v4 upgrade test database')
class UpgradeSql(unittest.TestCase):
    def test_existing_v4_upgrade(self):
        from importlib.resources import files
        from knowledge.server.indexes import insert_source_index
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL_UPGRADE'])
        record={'id':'old','statement':'old fact'}
        obs={'statement':'Synthetic lexical observation','path':'File.cs','content_hash':'sha256:'+'1'*64,'line':1,'category':'class'}
        with db.transaction() as c:
            c.execute("EXEC('CREATE SCHEMA kn AUTHORIZATION dbo')")
            for i in ('schema.sql','schema_v2.sql','schema_v3.sql','schema_v4.sql'):
                c.execute(files('knowledge.server').joinpath(i).read_text(encoding='utf-8'))
            c.execute('UPDATE kn.schema_version SET version=4')
            c.execute("INSERT INTO kn.organizations(name) VALUES(N'org')")
            c.execute("INSERT INTO kn.projects(organization_id,name) VALUES(1,N'old')")
            c.execute("INSERT INTO kn.records(project_id,id,kind,type,revision,payload,digest) VALUES(1,N'old','claims',N'technical_fact',1,?,?)",canonical_json(record),digest(record))
            c.execute("INSERT INTO kn.revisions(project_id,id,revision,payload,digest,legacy_payload) VALUES(1,N'old',1,?,?,?)",canonical_json(record),digest(record),canonical_json({'record':record,'reason':'old review'}))
            key=digest('File.cs')
            c.execute("INSERT INTO kn.source_files VALUES(1,?,N'File.cs',?,?)",key,canonical_json({'hash':obs['content_hash']}),canonical_json([obs]))
            insert_source_index(c,1,key,[obs],legacy=True)
            # Corrupt the secondary copy; installer must fail atomically.
            c.execute("UPDATE kn.source_files SET observations=N'[]'")
        with self.assertRaisesRegex(KnowledgeError,'source-observation-copy-mismatch'):
            db.install()
        with db.transaction() as c:
            self.assertEqual(c.execute('SELECT version FROM kn.schema_version').fetchone()[0],4)
            c.execute("UPDATE kn.source_files SET observations=?",canonical_json([obs]))
        db.install();db.install();db.check_schema()
        with db.transaction() as c:
            self.assertIsNone(c.execute("SELECT COL_LENGTH('kn.source_files','observations')").fetchone()[0])
            from knowledge.server.indexes import source_matches
            self.assertEqual(source_matches(c,1,'Synthetic',10),[obs])
            raw=c.execute('SELECT legacy_payload FROM kn.revisions').fetchone()[0]
            self.assertEqual(restore_envelope(raw,record),{'record':record,'reason':'old review'})
