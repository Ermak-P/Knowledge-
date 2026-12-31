"""Regressions for R01–R14. SQL Server driver/locks remain opt-in in test_server.py."""
import re
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from fixtures import fixture, git, initialized, addition, approve, legacy_addition
from knowledge.core.util import KnowledgeError, canonical_json, digest
from knowledge.core.record_schema import empty
from knowledge.server.migrate import migrate, snapshot
from knowledge.server.domain import context, verified_patch
from knowledge.server.discovery import scan, unchanged
from knowledge.server.indexes import insert_rows, affected_records, context_subset, insert_source_index, source_matches
from knowledge.server.mssql import SqlServer
from knowledge.server.cli import run_worker


class MigrationReview(unittest.TestCase):
    def test_native_control_validation_rejects_broken_plan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);store=initialized(root);store.submit(addition());approve(store)
            path=root/'.knowledge/store.sqlite3'
            with sqlite3.connect(path) as db:
                identity=db.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
                db.execute('DELETE FROM plans')
            with self.assertRaisesRegex(KnowledgeError,'corrupt-queue-binding'):
                migrate(None,path,identity,'IPM','',False)

    def test_apply_requires_reviewed_exact_digest_before_sql(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);store=initialized(root)
            path=root/'.knowledge/store.sqlite3'
            with snapshot(path) as db:
                identity=db.execute("SELECT value FROM metadata WHERE key='project'").fetchone()[0]
            storage=Mock()
            with self.assertRaisesRegex(KnowledgeError,'migration-preview-digest-mismatch'):
                migrate(storage,path,identity,'IPM','token',True,'wrong')
            storage.transaction.assert_not_called()


class DomainReview(unittest.TestCase):
    def test_approved_advisory_claim_visible_by_default(self):
        records=legacy_addition(status='INFERRED')['records']
        result=context(records,{'task':'synthetic basket'},1)
        self.assertEqual(result['claims'][0]['status'],'NEEDS_HUMAN_CONFIRMATION')
        self.assertEqual(context(records,{'task':'synthetic basket','include_unconfirmed':False},1)['result'],'no-match')

    def test_large_claim_does_not_hide_smaller_match(self):
        large=legacy_addition('a','Synthetic '+'X'*3000)['records']
        small=legacy_addition('b','Synthetic basket')['records']
        both={k:large[k]+small[k] for k in large}
        result=context(both,{'task':'Synthetic','max_bytes':1024,'max_items':1},1)
        self.assertEqual([r['id'] for r in result['claims']],['b'])

    def test_review_attestation_requires_matching_source_hash(self):
        records=legacy_addition(status='INFERRED')['records']
        evidence=records['evidence'][0];evidence['content_hash']='sha256:'+'1'*64
        with self.assertRaisesRegex(KnowledgeError,'server-source-verification-required'):
            verified_patch(records,empty(),lambda _: {'hash':'sha256:'+'2'*64},7,'2026-12-30')
        verified=verified_patch(records,empty(),lambda _: {'hash':evidence['content_hash']},7,'2026-12-30')
        claim=verified['claims'][0]
        self.assertEqual(claim['status'],'CONFIRMED')
        self.assertEqual(claim['provenance']['actor'],'7')
        self.assertEqual(context(verified,{'task':'synthetic basket'},1)['claims'][0]['status'],'NEEDS_HUMAN_CONFIRMATION')
        self.assertEqual(context(verified,{'task':'synthetic basket','include_unconfirmed':False},1)['result'],'no-match')
        self.assertEqual(context(verified,{'task':'synthetic basket','include_unconfirmed':False},1,verified_ids={claim['id']})['claims'][0]['status'],'CONFIRMED')

    def test_snapshot_identity_stable_and_unchanged_probe(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root);ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
            config={'root':str(root),'ref':ref}
            first,rows=scan(config,None,{})
            previous=dict(first,files={k:v[0] for k,v in rows.items()})
            second,rows2=scan(config,previous,rows)
            self.assertEqual(first['identity'],second['identity'])
            self.assertEqual(second['changed_count'],0)
            self.assertTrue(unchanged(config,second))
            self.assertEqual(rows,rows2)


class PortableCursor:
    """Only adapts TOP/COUNT_BIG syntax; no simulation of SQL Server locking."""
    def __init__(self,db):self.cursor=db.cursor();self.statements=[]
    def execute(self,sql,*params):
        self.statements.append((sql,params))
        sql=sql.replace('COUNT_BIG','COUNT')
        if sql.startswith('SELECT TOP (?) '):
            sql=sql.replace('SELECT TOP (?) ','SELECT ',1)+' LIMIT ?'
            params=(*params[1:],params[0])
        self.cursor.execute(sql,params)
        return self
    def __iter__(self):return iter(self.cursor)
    def fetchone(self):return self.cursor.fetchone()
    def fetchall(self):return self.cursor.fetchall()


class RelationalIndexTests(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(':memory:');self.addCleanup(self.db.close)
        self.db.execute("ATTACH ':memory:' AS kn")
        self.db.executescript('''
          CREATE TABLE kn.records(project_id INTEGER,id TEXT,kind TEXT,type TEXT,status TEXT,lifecycle TEXT,successor TEXT,revision INTEGER,PRIMARY KEY(project_id,id));
          CREATE TABLE kn.record_links(project_id INTEGER,source_id TEXT,target_id TEXT,relation TEXT,PRIMARY KEY(project_id,source_id,target_id,relation));
          CREATE TABLE kn.evidence_paths(project_id INTEGER,id TEXT,path_digest TEXT,PRIMARY KEY(project_id,id));
          CREATE TABLE kn.claim_terms(project_id INTEGER,term TEXT,id TEXT,PRIMARY KEY(project_id,term,id));
          CREATE TABLE kn.claim_statements(project_id INTEGER,id TEXT,statement_digest TEXT,PRIMARY KEY(project_id,id));
          CREATE TABLE kn.revisions(project_id INTEGER,id TEXT,revision INTEGER,payload TEXT,digest TEXT,actor INTEGER);
          CREATE VIEW kn.records_data AS SELECT r.*,h.payload,h.digest FROM records r JOIN revisions h ON h.project_id=r.project_id AND h.id=r.id AND h.revision=r.revision;
          CREATE TABLE kn.projects(id INTEGER PRIMARY KEY,generation INTEGER);
          INSERT INTO kn.projects VALUES (1,0),(2,0);
          CREATE TABLE kn.source_terms(project_id INTEGER,term TEXT,path_digest TEXT,ordinal INTEGER);
          CREATE TABLE kn.source_files(project_id INTEGER,path_digest TEXT,path TEXT,content_hash TEXT);
          CREATE TABLE kn.source_observations(project_id INTEGER,path_digest TEXT,ordinal INTEGER,line INTEGER,statement TEXT,category TEXT,unsupported INTEGER,digest TEXT);
        ''')
        self.c=PortableCursor(self.db);self.storage=SqlServer('test',connect=Mock())
    def publish(self,pid,patch,generation):
        return self.storage.publish(self.c,pid,7,generation,empty(),patch)

    def test_search_is_project_scoped_and_materializes_only_matches(self):
        self.publish(1,legacy_addition('a','Special widget',status='INFERRED')['records'],0)
        self.publish(1,legacy_addition('b','Other unrelated',status='INFERRED')['records'],1)
        self.publish(2,legacy_addition('c','Special widget',status='INFERRED')['records'],0)
        self.c.statements.clear()
        records,truncated=context_subset(self.c,1,'special',True)
        self.assertFalse(truncated)
        self.assertEqual([r['id'] for r in records['claims']],['a'])
        self.assertEqual(len(records['evidence']),1)
        self.assertTrue(all('WHERE project_id=? AND id IN' in sql for sql,_ in self.c.statements if 'SELECT id,kind,payload' in sql))
        self.assertEqual(context_subset(self.c,1,'special',False)[0]['claims'],[])

    def test_incremental_validation_detects_global_duplicates_and_cycles(self):
        a=legacy_addition('a','First item',status='INFERRED')['records']
        b=legacy_addition('b','Second item',status='INFERRED')['records'];b['claims'][0]['depends_on']=['a']
        self.publish(1,a,0);self.publish(1,b,1)
        dup=legacy_addition('c','First item',status='INFERRED')['records']
        with self.assertRaisesRegex(KnowledgeError,'duplicate-statement'):affected_records(self.c,1,dup)
        patch=empty();patch['claims']=[dict(a['claims'][0],depends_on=['b'])]
        with self.assertRaisesRegex(KnowledgeError,'dependency-cycle'):affected_records(self.c,1,patch)
        # independent new component does not fetch prior records
        other=legacy_addition('z','Third item',status='INFERRED')['records']
        existing,_=affected_records(self.c,1,other)
        self.assertEqual(existing,empty())

    def test_source_search_uses_project_and_terms(self):
        obs={'path':'Test.cs','line':1,'statement':'Special widget','content_hash':'sha256:'+'1'*64,'category':'class'}
        self.c.execute('INSERT INTO kn.source_files VALUES(?,?,?,?)',1,'a',obs['path'],obs['content_hash'])
        self.c.execute('INSERT INTO kn.source_files VALUES(?,?,?,?)',2,'a','Other.cs',obs['content_hash'])
        insert_source_index(self.c,1,'a',[obs],path=obs['path'],entry={'hash':obs['content_hash']});insert_source_index(self.c,2,'a',[dict(obs,path='Other.cs')],path='Other.cs',entry={'hash':obs['content_hash']})
        self.assertEqual(source_matches(self.c,1,'special',10),[obs])
        self.assertEqual(source_matches(self.c,1,'missing',10),[])

    def test_batch_is_bounded_by_sql_parameter_limit(self):
        self.c.statements.clear()
        insert_rows(self.c,'source_terms',('project_id','term','path_digest','ordinal'),
                    ((1,'term','a',i) for i in range(1100)))
        self.assertEqual(self.db.execute('SELECT count(*) FROM kn.source_terms').fetchone()[0],1100)
        self.assertLess(len(self.c.statements),20)
        self.assertTrue(all(len(params)<=2000 for _,params in self.c.statements))


class WorkerReview(unittest.TestCase):
    def test_transient_failure_does_not_end_worker(self):
        db=Mock();db.work_once.side_effect=[RuntimeError('test'),True,KeyboardInterrupt()]
        sleeps=[]
        with self.assertRaises(KeyboardInterrupt):
            run_worker(db,{},sleep=sleeps.append)
        self.assertEqual(db.work_once.call_count,3)
        self.assertEqual(sleeps,[2])
