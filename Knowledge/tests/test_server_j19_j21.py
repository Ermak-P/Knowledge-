"""Regression cases for benchmark preflight and byte-limited public reads."""
import os
import subprocess
import sys
import unittest
from unittest.mock import Mock,patch
from contextlib import nullcontext
from knowledge.shared.util import canonical_json,digest
from knowledge.server import engineering,semantic
from knowledge.server.semantic_storage import Reader,Encoder
from benchmark_safety import require_empty_database
from benchmark_mssql_storage_prototypes import large_graph


def size(value):
    return len(canonical_json(value).encode())


class BudgetRegression(unittest.TestCase):
    def semantic_result(self,action,names,limit,large_first=False):
        meta,nodes,_,_=large_graph()
        first={**nodes[0],'signature':'Ж'*1500 if large_first else 'Node0'}
        second=nodes[1]
        for node in (first,second):
            node['test']={'is_test':True}
        nodes=[first,second][:names]
        cursor=Mock();sid='a'*64
        encoder=Encoder(meta['revision'])
        data=[(digest(n['id']),encoder.encode(n,'node'),digest(n)) for n in nodes]
        reader=Reader.from_mapping(meta['revision'],{i:(path,blob,h) for path,(i,blob,h) in encoder.files.items()})
        def execute(sql,*args):
            result=Mock()
            result.fetchall.return_value=([(r[0],) for r in data] if 'FROM kn.semantic_names' in sql else data if 'FROM kn.semantic_nodes WHERE' in sql else [])
            return result
        cursor.execute.side_effect=execute
        with patch.object(semantic,'read_candidates',return_value=[(sid,meta,reader)]):
            return semantic.query(cursor,1,{'state':'captured','identity':meta['identity']},action,{'query':'Node','max_bytes':limit,'depth':0})

    def test_budget_is_distinct_from_no_match(self):
        for action in ('symbols','impact','tests'):
            with self.subTest(action=action):
                v=self.semantic_result(action,1,1024,True)
                self.assertEqual(v['result'],'semantic-response-budget-exceeded')
                self.assertTrue(v['partial']);self.assertLessEqual(size(v),1024)
                self.assertEqual(self.semantic_result(action,0,1024)['result'],'semantic-no-match')
                v=self.semantic_result(action,2,1024,True)
                self.assertEqual(v['result'],'matches');self.assertEqual(len(v['symbols']),1)

    def test_ambiguity_bounded(self):
        meta,_,_,_=large_graph();source={'state':'captured','identity':meta['identity']}
        graphs=[(str(i),{**meta,'solution':'Folder/'+'Ж'*65+str(i)+'.slnx'},None) for i in range(16)]
        with patch.object(semantic,'read_candidates',return_value=graphs):
            for v in (semantic.architecture(None,1,source,{'max_bytes':1024}),
                      semantic.query(None,1,source,'symbols',{'max_bytes':1024,'query':'x'})):
                self.assertEqual(v['result'],'semantic-solution-ambiguous')
                self.assertTrue(v['solutions_truncated'])
                self.assertLessEqual(size(v),1024);self.assertGreater(len(v['solutions']),0)

    def test_nunit_pages_at_final_cursor_boundary(self):
        run='a'*64;header={'id':run,'revision':1,'data':{'revision':'b'*40}}
        for start in (0,9,99):
            for char,n in (('A',255),('Ж',127),('🚀',64)):
                rows=[(i,digest(i),char*n,None,'Passed',1) for i in (start,start+1)]
                rows=[(*r,digest(dict(zip(('id','fullname','method','result','duration_ms'),r[1:])))) for r in rows]
                cursor=Mock()
                cursor.execute.return_value.fetchone.return_value=(canonical_json(header),digest(header),1,'native')
                def execute(sql,*args):
                    result=Mock()
                    result.fetchone.return_value=(canonical_json(header),digest(header),1,'native')
                    result.fetchall.return_value=[r for r in rows if r[0]>args[-1]] if 'kn.test_cases' in sql else []
                    return result
                cursor.execute.side_effect=execute
                args={'run':run,'after':start-1,'max_bytes':65536}
                full=engineering.cases_page(cursor,1,args)
                for limit in (size(full)-1,size(full),size(full)+1):
                    if limit<1024:continue
                    got=[];after=start-1
                    for _ in range(3):
                        v=engineering.cases_page(cursor,1,{**args,'after':after,'max_bytes':limit})
                        self.assertTrue(v['ok']);self.assertLessEqual(size(v),limit)
                        got.extend(x['id'] for x in v['items'])
                        if v['next_after'] is None:break
                        self.assertGreater(v['next_after'],after);after=v['next_after']
                    self.assertEqual(got,[r[1] for r in rows])


    def test_single_nunit_case_too_large(self):
        run='a'*64;header={'id':run,'revision':1,'data':{'revision':'b'*40}}
        fields=(digest(0),'Ж'*1000,None,'Passed',1)
        row=(0,*fields,digest(dict(zip(('id','fullname','method','result','duration_ms'),fields))))
        c=Mock()
        c.execute.return_value.fetchone.return_value=(canonical_json(header),digest(header),1,'native')
        c.execute.return_value.fetchall.return_value=[row]
        value=engineering.cases_page(c,1,{'run':run,'max_bytes':1024})
        self.assertEqual(value,{'ok':False,'error':'response-budget-exceeded','partial':True})


class Preflight(unittest.TestCase):
    def test_busy_database_refused(self):
        db=Mock();cursor=Mock();db.transaction.return_value=nullcontext(cursor)
        cursor.execute.return_value.fetchone.side_effect=[('occupied',1),(42,)]
        with self.assertRaisesRegex(RuntimeError,'fresh disposable'):require_empty_database(db)
        db.initialize.assert_not_called()

    def test_optimized_python_stops_both_entrypoints(self):
        for module in ('benchmark_mssql_scale','benchmark_mssql_storage_prototypes'):
            code=f'import {module} as b; b.main()'
            p=subprocess.run([sys.executable,'-O','-c',code],capture_output=True,env={**os.environ,'PYTHONPATH':os.pathsep.join(sys.path)},text=True)
            self.assertNotEqual(p.returncode,0);self.assertIn('benchmarks require Python without -O',p.stderr)

    @unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL_GUARD'),'requires disposable occupied SQL database')
    def test_real_occupied_database_unchanged(self):
        from knowledge.server.mssql import SqlServer
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL_GUARD'])
        def state():
            with db.transaction() as c:
                return (tuple(c.execute('SELECT snapshot_isolation_state,compatibility_level FROM sys.databases WHERE database_id=DB_ID()').fetchone()),
                        [tuple(r) for r in c.execute('SELECT name,type FROM sys.objects WHERE is_ms_shipped=0 ORDER BY name')],
                        c.execute('SELECT value FROM dbo.GuardMarker').fetchone()[0])
        before=state()
        with self.assertRaisesRegex(RuntimeError,'fresh disposable'):require_empty_database(db)
        self.assertEqual(state(),before)


class QualificationGate(unittest.TestCase):
    def test_gate_requires_correctness_benefit_and_representative_corpus(self):
        from storage_qualification_gate import assess
        profile={'name':'demo','correctness':True,'storage':{'v8':100,'compact':70},
                 'publication':{'v8':[100]*5,'compact':[100]*5},
                 'reads':[{'scenario':'symbols','v8':{'p95_ms':50,'samples':40},'compact':{'p95_ms':45,'samples':40},'paired_p95_ms':{'v8':[50]*5,'compact':[45]*5}}]}
        self.assertEqual(assess([profile])['synthetic_gate'],'pass')
        self.assertEqual(assess([profile])['release'],'retain-v8')
        self.assertEqual(assess([profile],representative=True,transfer_verified=True)['release'],'eligible-for-operator-release-review')
        profile['reads'][0]['compact']['p95_ms']=54
        profile['reads'][0]['paired_p95_ms']['compact']=[54]*5
        self.assertEqual(assess([profile])['synthetic_gate'],'fail')
        profile['reads'][0]['compact']['p95_ms']=45
        profile['reads'][0]['paired_p95_ms']['compact']=[45,54,45,45,45]
        self.assertEqual(assess([profile])['synthetic_gate'],'insufficient-data')
        profile['correctness']=False
        self.assertEqual(assess([profile])['synthetic_gate'],'fail')

    def test_compact_catalog_has_no_duplicate_summary_and_keeps_scope(self):
        from storage_prototype import CompactCatalog,graph_parts,graph_join
        from test_server_storage_v6 import scope
        from knowledge.shared.util import loads
        meta,_,_,_=large_graph()
        enc=Encoder(meta['revision']);raw=enc.encode(meta,'graph')
        parts=graph_parts(raw,scope(meta),digest(meta))
        self.assertEqual(CompactCatalog.catalog_metadata(raw),parts[0])
        self.assertNotIn('components',loads(parts[0]))
        self.assertEqual(graph_join(*parts,scope(meta),meta['identity'],digest(meta)),loads(raw))

    def test_profile_only_reads_and_returns_aggregates(self):
        from profile_mssql_qualification import profile
        from contextlib import contextmanager
        class Cursor:
            def execute(self,sql,*params):
                self.rows=[]
                if 'FROM kn.projects' in sql:self.rows=[(7,)]
                elif 'FROM kn.semantic_graphs g' in sql:self.rows=[(10,20,30,1,2,3,200)]
                elif 'WITH degrees' in sql:self.rows=[(3,110,1)]
                elif 'COUNT_BIG(review_metadata)' in sql:self.rows=[(5,4,100,400)]
                elif 'WITH review_rows' in sql:self.rows=[(4,1,100,100,1)]
                else:raise AssertionError(sql)
                if sql.startswith('SELECT id'):self.asserted=params==('private-project',)
                else:self.asserted=all(p==7 for p in params)
                assert self.asserted
                return self
            def fetchone(self):return self.rows[0]
            def __iter__(self):return iter(self.rows)
        class DB:
            snapshot_reads=False
            @contextmanager
            def transaction(self,**kwargs):yield Cursor()
        value=profile(DB(),'private-project')
        self.assertEqual(value['outgoing_degree']['nodes_over_100'],1)
        self.assertEqual(value['review_batches'][0]['size'],4)
        self.assertEqual(value['graphs'][0]['semantic_edges'],30)
        self.assertNotIn('private-project',str(value))

    @unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
    def test_profile_real_project_scope_and_long_reason(self):
        import uuid
        from profile_mssql_qualification import profile
        from knowledge.server.mssql import SqlServer
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);db.initialize()
        project='profile-'+uuid.uuid4().hex;token=db.provision('profile-org',project,project,'admin')
        with db.transaction() as c:
            pid,_,_,actor=db.authorize(c,token,project,'admin',True)
            semantic.publish(c,pid,large_graph(100))
            for i in range(3):
                metadata=None if i==0 else canonical_json({'review_id':'a'*64,'reason':'Ж'*5000,'source':{'identity':'b'*64},'lifecycle':'active','successor':None})
                c.execute('INSERT INTO kn.revisions(project_id,id,revision,payload,digest,actor,review_metadata) VALUES(?,?,?,?,?,?,?)',
                          pid,'record-'+str(i),1,'{}',digest({}),actor,metadata)
        value=profile(db,project)
        self.assertEqual(value['graphs'][0]['semantic_nodes'],100)
        self.assertEqual(value['history']['revisions'],3)
        self.assertEqual(value['review_batches'],[{'size':2,'count':1,'min_reason_bytes':10000,'max_reason_bytes':10000,'with_source':1}])
        self.assertNotIn(project,repr(value))
