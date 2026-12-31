"""Completed job retention on SQL Server."""
import os
import unittest
import uuid
from knowledge.shared.util import digest, KnowledgeError
from knowledge.server.mssql import SqlServer

@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class StorageSql(unittest.TestCase):
    def setUp(self):
        self.db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.db.initialize()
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
