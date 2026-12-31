"""Regressions for R01–R14. SQL Server driver/locks remain opt-in in test_server.py."""
import re
import os
import uuid
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from server_fixtures import fixture, git, record_addition
from knowledge.shared.util import KnowledgeError, canonical_json, digest
from knowledge.shared.record_schema import empty
from knowledge.server.domain import context, verified_patch
from knowledge.server.discovery import scan, unchanged
from knowledge.server.indexes import insert_rows, affected_records, context_subset, insert_source_index, source_matches
from knowledge.server.mssql import SqlServer
from knowledge.server.cli import run_worker




class DomainReview(unittest.TestCase):
    def test_approved_advisory_claim_visible_by_default(self):
        records=record_addition(status='INFERRED')['records']
        result=context(records,{'task':'synthetic basket'},1)
        self.assertEqual(result['claims'][0]['status'],'NEEDS_HUMAN_CONFIRMATION')
        self.assertEqual(context(records,{'task':'synthetic basket','include_unconfirmed':False},1)['result'],'no-match')

    def test_large_claim_does_not_hide_smaller_match(self):
        large=record_addition('a','Synthetic '+'X'*3000)['records']
        small=record_addition('b','Synthetic basket')['records']
        both={k:large[k]+small[k] for k in large}
        result=context(both,{'task':'Synthetic','max_bytes':1024,'max_items':1},1)
        self.assertEqual([r['id'] for r in result['claims']],['b'])

    def test_review_attestation_requires_matching_source_hash(self):
        records=record_addition(status='INFERRED')['records']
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


class TrackingCursor:
    def __init__(self,cursor):self.cursor=cursor;self.statements=[]
    def execute(self,sql,*params):
        self.statements.append((sql,params))
        self.cursor.execute(sql,*params)
        return self
    def __iter__(self):return iter(self.cursor)
    def fetchone(self):return self.cursor.fetchone()
    def fetchall(self):return self.cursor.fetchall()


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class RelationalIndexTests(unittest.TestCase):
    def setUp(self):
        self.storage=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.storage.initialize()
        suffix=uuid.uuid4().hex;org='index-org-'+suffix
        project='index-one-'+suffix;other='index-two-'+suffix
        token=self.storage.provision(org,project,'one-'+suffix,'admin')
        other_token=self.storage.provision(org,other,'two-'+suffix,'admin')
        transaction=self.storage.transaction()
        cursor=transaction.__enter__()
        self.addCleanup(transaction.__exit__,None,None,None)
        self.pid,_,_,self.actor=self.storage.authorize(cursor,token,project,'admin',True)
        self.other,_,_,self.other_actor=self.storage.authorize(cursor,other_token,other,'admin',True)
        self.c=TrackingCursor(cursor)

    def publish(self,pid,patch,generation):
        return self.storage.publish(self.c,pid,self.actor if pid==self.pid else self.other_actor,generation,patch)

    def test_search_is_project_scoped_and_materializes_only_matches(self):
        self.publish(self.pid,record_addition('a','Special widget',status='INFERRED')['records'],0)
        self.publish(self.pid,record_addition('b','Other unrelated',status='INFERRED')['records'],1)
        self.publish(self.other,record_addition('c','Special widget',status='INFERRED')['records'],0)
        self.c.statements.clear()
        records,truncated=context_subset(self.c,self.pid,'special',True)
        self.assertFalse(truncated)
        self.assertEqual([r['id'] for r in records['claims']],['a'])
        self.assertEqual(len(records['evidence']),1)
        self.assertTrue(all('WHERE project_id=? AND id IN' in sql for sql,_ in self.c.statements if 'SELECT id,kind,payload' in sql))
        self.assertEqual(context_subset(self.c,self.pid,'special',False)[0]['claims'],[])

    def test_incremental_validation_detects_global_duplicates_and_cycles(self):
        a=record_addition('a','First item',status='INFERRED')['records']
        b=record_addition('b','Second item',status='INFERRED')['records'];b['claims'][0]['depends_on']=['a']
        self.publish(self.pid,a,0);self.publish(self.pid,b,1)
        dup=record_addition('c','First item',status='INFERRED')['records']
        with self.assertRaisesRegex(KnowledgeError,'duplicate-statement'):affected_records(self.c,self.pid,dup)
        patch=empty();patch['claims']=[dict(a['claims'][0],depends_on=['b'])]
        with self.assertRaisesRegex(KnowledgeError,'dependency-cycle'):affected_records(self.c,self.pid,patch)
        # independent new component does not fetch prior records
        other=record_addition('z','Third item',status='INFERRED')['records']
        existing,_=affected_records(self.c,self.pid,other)
        self.assertEqual(existing,empty())

    def test_source_search_uses_project_and_terms(self):
        obs={'path':'Test.cs','line':1,'statement':'Special widget','content_hash':'sha256:'+'1'*64,'category':'class'}
        from knowledge.server.source_storage import write_file
        for pid,path in ((self.pid,obs['path']),(self.other,'Other.cs')):
            write_file(self.c,pid,path,{'hash':obs['content_hash']},False)
            insert_source_index(self.c,pid,digest(path),[dict(obs,path=path)],path=path,entry={'hash':obs['content_hash']})
        self.assertEqual(source_matches(self.c,self.pid,'special',10),[obs])
        self.assertEqual(source_matches(self.c,self.pid,'missing',10),[])


class BatchTests(unittest.TestCase):
    def test_batch_is_bounded_by_sql_parameter_limit(self):
        cursor=Mock()
        insert_rows(cursor,'source_terms',('project_id','term','path_digest','ordinal'),
                    ((1,'term','a',i) for i in range(1100)))
        self.assertEqual(sum((len(call.args)-1)//4 for call in cursor.execute.call_args_list),1100)
        self.assertLess(cursor.execute.call_count,20)
        self.assertTrue(all(len(call.args)-1<=2000 for call in cursor.execute.call_args_list))


class WorkerReview(unittest.TestCase):
    def test_transient_failure_does_not_end_worker(self):
        db=Mock();db.work_once.side_effect=[RuntimeError('test'),True,KeyboardInterrupt()]
        sleeps=[]
        with self.assertRaises(KeyboardInterrupt):
            run_worker(db,{},sleep=sleeps.append)
        self.assertEqual(db.work_once.call_count,3)
        self.assertEqual(sleeps,[2])
