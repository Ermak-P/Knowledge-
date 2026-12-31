"""SQL Server v7 storage, read amplification and mixed-workload regressions."""
import os
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from time import perf_counter

from server_document_fixture import document
from knowledge.shared.util import canonical_json, digest, loads, KnowledgeError
from knowledge.server import documents, engineering, semantic, source_storage
from knowledge.server.mssql import SqlServer
from test_server_storage_v6 import graph, scope
from server_fixtures import record_addition


class V7Contract(unittest.TestCase):
    def test_file_roundtrip(self):
        for value in ({}, {'hash':None,'primary_blob':'a'*40,'head_blob':'a'*40,'working_blob':'a'*40,
                          'git_blob':'a'*40,'git_state':'committed','bytes':123,'partition':'Core.csproj',
                          'analysis_status':'partial','analysis_reason':source_storage.REASONS[0]},
                      {'primary_blob':'a'*40,'working_blob':'b'*40,'hash':'sha256:'+'1'*64}):
            packed=source_storage.pack(value)
            self.assertEqual(source_storage.unpack(*packed),value)
            if value.get('git_state'):
                self.assertNotIn('head_blob',packed[0])
                self.assertNotIn('analysis_reason',packed[0])

    def test_inventory_cache_is_project_and_snapshot_scoped(self):
        from unittest.mock import Mock,patch
        db=SqlServer('test',connect=Mock())
        db.remember_inventory(1,'rev1',{'A.cs':({'hash':'a'},None)})
        db.remember_inventory(2,'rev2',{'B.cs':({'hash':'b'},None)})
        c=Mock()
        self.assertEqual(db.source_inventory(c,1,{'identity':'rev1'}),[('A.cs',{'hash':'a'})])
        self.assertEqual(db.source_inventory(c,2,{'identity':'rev2'}),[('B.cs',{'hash':'b'})])
        with patch('knowledge.server.mssql.file_rows',return_value=[('C.cs',{})]) as query:
            self.assertEqual(db.source_inventory(c,1,{'identity':'other'}),[('C.cs',{})])
            query.assert_called_once_with(c,1)

    def test_engineering_terms_skip_property_names(self):
        self.assertEqual(list(engineering.text_values({'property_name':['hello',False,33,{'nested':'world'}]})),['hello','world'])

    def test_source_projection_validates_binding(self):
        item={'path':'Test.cs','content_hash':'sha256:'+'1'*64,'line':1,'category':'class','statement':'test','legacy_id':'unused','anchor':'unused'}
        data=source_storage.observation(item,'Test.cs',{'hash':item['content_hash']})
        self.assertEqual(set(data),{'line','category','statement','unsupported'})
        with self.assertRaisesRegex(KnowledgeError,'source-index-file-mismatch'):
            source_storage.observation(item,'Other.cs',{'hash':item['content_hash']})


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class V7Sql(unittest.TestCase):
    def setUp(self):
        self.db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.db.initialize()
        s=uuid.uuid4().hex;self.project='v7-'+s;self.org='org-'+s
        self.token=self.db.provision(self.org,self.project,'admin-'+s,'admin')
        with self.db.transaction() as c:self.pid,_,_,_=self.db.authorize(c,self.token,self.project,'admin',True)

    def call(self,action,request=None):
        return self.db.execute(self.token,self.project,action,request or {})

    def test_unicode_slices_and_corruption(self):
        self.call('document_scope',{'roots':['https://docs.example.invalid/wiki']})
        body='a'*1999+'🚀'+'b'*2000+'  '
        source=self.call('document_register',{'page':document(content=body)})['source']
        for start,expected in ((0,body[:2000]),(2000,body[2000:4000]),(4000,'  ')):
            got=self.call('document_review_next')['work']
            self.assertEqual(got['start'],start);self.assertEqual(got['text'],expected)
            self.call('document_review_submit',{**{k:v for k,v in got.items() if k not in ('title','text')},'findings':[]})
        self.assertIsNone(self.call('document_review_next')['work'])
        self.assertEqual(self.call('document_get',{'id':source['identity'],'offset':1999,'limit':2})['content'],'🚀b')
        with self.db.transaction() as c:
            raw=c.execute('SELECT metadata FROM kn.document_versions WHERE project_id=?',self.pid).fetchone()[0]
            self.assertFalse(set(loads(raw))&{'identity','version','snapshot','content_hash','authority'})
            c.execute("UPDATE kn.document_bodies SET content=N'corrupt' WHERE project_id=?",self.pid)
        with self.assertRaisesRegex(KnowledgeError,'confluence-snapshot-integrity-failure'):
            self.call('document_get',{'id':source['identity']})

    def test_archived_review_and_current_revision_pointer(self):
        patch=record_addition('v7.rule','Synthetic v7 review',status='INFERRED')['records']
        s=uuid.uuid4().hex
        writer=self.db.provision(self.org,self.project,'contributor-'+s,'contributor')
        proposal=self.db.execute(writer,self.project,'submit',{'expected_generation':0,'records':patch})['id']
        self.call('review',{'id':proposal,'decision':'approved'})
        self.assertEqual(self.call('proposal',{'id':proposal})['records'],patch)
        self.assertEqual(self.call('history',{'id':'v7.rule'})['items'][0]['record'],patch['claims'][0])
        self.assertEqual(self.call('lookup',{'id':'v7.rule','kind':'claims'})['record']['statement'],patch['claims'][0]['statement'])
        with self.db.transaction() as c:
            self.assertIsNone(c.execute("SELECT COL_LENGTH('kn.records','payload')").fetchone()[0])
            self.assertEqual(tuple(c.execute('SELECT state,payload FROM kn.proposals WHERE project_id=?',self.pid).fetchone()),('approved',None))
            self.assertEqual(c.execute("SELECT COL_LENGTH('kn.claim_terms','term')").fetchone()[0],32)

    def test_case_projection_and_targeted_resolution(self):
        cases=[dict(id=digest(i),fullname='Synthetic.Test'+str(i),method=None,result='Passed',duration_ms=i) for i in range(10)]
        row={'kind':'run','id':digest('run'),'revision':1,'data':{'revision':'a'*40,'cases':cases}}
        with self.db.transaction() as c:
            engineering.persist(c,self.pid,row,'native')
            raw,h=c.execute("SELECT payload,digest FROM kn.engineering_current_data WHERE project_id=? AND kind='run'",self.pid).fetchone()
            self.assertNotIn('cases',loads(raw)['data'])
            self.assertEqual(engineering.read_record(c,self.pid,raw,h),row)
            endpoint={'kind':'test_result','run':row['id'],'case':cases[3]['id']}
            self.assertEqual(engineering.resolve(self.db,c,self.pid,endpoint,{})['result'],'Passed')
        page=self.call('test_cases',{'run':row['id'],'limit':4})
        self.assertEqual(page['items'],cases[:4]);self.assertEqual(page['next_after'],3)
        self.assertEqual(self.call('test_cases',{'run':row['id'],'after':3})['items'],cases[4:])

    def test_graph_20_nodes_batched_and_filtered(self):
        meta,nodes,edges,di=graph()
        nodes=[{**nodes[0],'id':str(i),'documentation_id':str(i),'name':str(i),'signature':str(i)} for i in range(20)]
        edges=[{**edges[0],'from':'0','to':str(i)} for i in range(1,20)]
        class Counting:
            def __init__(self,c):self.c=c;self.count=0
            def execute(self,*args):self.count+=1;return self.c.execute(*args)
        with self.db.transaction() as c:
            semantic.publish(c,self.pid,(meta,nodes,edges,[]))
            other={**meta,'configuration':'Release'}
            semantic.publish(c,self.pid,(other,nodes,edges,[]))
            counter=Counting(c)
            result=semantic.query(counter,self.pid,{'state':'captured','identity':meta['identity']},'symbols',{'query':'0','max_bytes':65536})
            self.assertEqual(len(result['symbols']),20)
            self.assertEqual(len(result['relationships']),19)
            self.assertLessEqual(counter.count,10)
            print('MSSQL batched graph queries=',counter.count)

    def test_snapshot_reader_does_not_wait_for_project_writer(self):
        self.db.enable_snapshot_reads();self.db.snapshot_reads=True
        # The writer holds the same global publication fence used by workers.
        with self.db.transaction() as c:
            c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',self.pid).fetchone()
            with ThreadPoolExecutor(max_workers=1) as pool:
                start=perf_counter()
                result=pool.submit(self.call,'status').result(timeout=4)
                self.assertEqual(result['records'],0)
                self.assertLess(perf_counter()-start,4)

    def test_concurrent_independent_writes_and_refresh_coalescing(self):
        def write(i):
            return self.call('add_rule',{'scope':'personal','statement':'Synthetic repeated rule '+str(i%4)})
        def enqueue(i):
            return self.call('enqueue',{'kind':'refresh-source','key':'refresh-'+str(i)})
        with ThreadPoolExecutor(max_workers=8) as pool:
            result=list(pool.map(write,range(16)))
            jobs=list(pool.map(enqueue,range(16)))
        self.assertEqual(sum(not r['duplicate'] for r in result),4)
        self.assertEqual(len({r['id'] for r in jobs}),1)
        running=jobs[0]['id']
        with self.db.transaction() as c:
            c.execute("UPDATE kn.jobs SET state='running',lease_id=?,lease_until=DATEADD(minute,20,SYSUTCDATETIME()) WHERE project_id=? AND id=?",str(uuid.uuid4()),self.pid,running)
        with ThreadPoolExecutor(max_workers=8) as pool:
            followups=list(pool.map(enqueue,range(16,32)))
        self.assertEqual(len({r['id'] for r in followups}),1)
        self.assertNotEqual(followups[0]['id'],running)
        with self.db.transaction() as c:
            self.assertEqual(c.execute("SELECT COUNT(*) FROM kn.jobs WHERE project_id=? AND kind='refresh-source'",self.pid).fetchone()[0],2)

    def test_diagnostics(self):
        from knowledge.server.diagnostics import report
        data=report(self.db)
        self.assertTrue(data['sections']['storage']['available'],data)
        self.assertTrue(data['sections']['file_io']['available'],data)
        canonical_json(data)
