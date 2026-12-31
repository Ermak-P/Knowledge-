"""J01–J04 regressions against the existing schema."""
import os
import unittest
import uuid
from collections import Counter
from contextlib import contextmanager
from importlib.resources import files
from unittest.mock import Mock

from knowledge.server import diagnostics, semantic, source_storage
from knowledge.server.mssql import SqlServer
from knowledge.server.source_checkpoint import Checkpoint
from knowledge.shared.util import digest, KnowledgeError, canonical_json
from test_server_storage_v6 import graph


class CountingCursor:
    def __init__(self):
        self.calls=Counter()
    def execute(self,sql,*params):
        self.calls[' '.join(sql.split()[:3])]+=1
        assert len(params)<=2000
        return self
    def fetchone(self):
        return (1,)


def inventory(size):
    h='sha256:'+'1'*64
    return {f'A/Item{i}.cs':({'hash':h,'bytes':100},[
        {'path':f'A/Item{i}.cs','content_hash':h,'line':2,'statement':f'Project declares class Item{i}.',
         'category':'declaration','unsupported':False}]) for i in range(size)}


class JsonV8Contract(unittest.TestCase):
    def test_json_inventory_matches_schema(self):
        import re
        ddl=files('knowledge.server').joinpath('schema.sql').read_text()
        expected={part.split('(',1)[0]:tuple(re.findall(r'ISJSON\((\w+)\)',part))
                  for part in ddl.split('CREATE TABLE kn.')[1:] if 'ISJSON(' in part}
        self.assertEqual(diagnostics.JSON_COLUMNS,expected)
        self.assertEqual(sum(map(len,expected.values())),19)

    def test_column_sizes_only_aggregates_and_reports_unavailable(self):
        cursor=Mock()
        @contextmanager
        def tx():
            yield cursor
        def execute(sql):
            if 'kn.[jobs]' in sql:raise RuntimeError('private driver details')
            count=sql.count('DATALENGTH(')//2
            cursor.fetchone.return_value=(2,*(x for _ in range(count) for x in (1,20,20)))
            return cursor
        cursor.execute.side_effect=execute
        db=Mock(transaction=tx)
        result=diagnostics.column_sizes(db)
        self.assertFalse(result['available'])
        self.assertEqual(result['unavailable_tables'],[{'table_name':'jobs','error':'RuntimeError'}])
        self.assertEqual(len(result['rows']),19)  # 19 JSON + 2 archives - 2 job columns
        self.assertTrue(all(x['logical_bytes']==20 and x['non_null_count']==1 for x in result['rows']))
        self.assertNotIn('private driver details',canonical_json(result))

    def test_openjson_probe_and_compatibility(self):
        c=Mock()
        c.execute.return_value=c
        c.fetchone.side_effect=[(120,)]
        with self.assertRaisesRegex(KnowledgeError,'sql-compatibility-level-below-130'):
            SqlServer._check_json_support(c)
        self.assertEqual(c.execute.call_count,1)
        c.reset_mock();c.fetchone.side_effect=[(160,),(7,)]
        SqlServer._check_json_support(c)
        self.assertIn('OPENJSON(?)',c.execute.call_args.args[0])
        c.fetchone.side_effect=[(160,)]
        c.execute.side_effect=[c,RuntimeError('42000','driver details')]
        with self.assertRaisesRegex(KnowledgeError,'sql-openjson-unavailable'):
            SqlServer._check_json_support(c)

    def test_batch_counts_for_1000_files(self):
        rows=inventory(1000)
        c=CountingCursor()
        @contextmanager
        def tx():yield c
        cp=Checkpoint(Mock(transaction=tx),1,'job','lease')
        # Match Discovery's 25-file durable groups.
        for start in range(0,1000,25):
            cp.write('identity',dict(list(rows.items())[start:start+25]))
        checkpoint_count=sum(c.calls.values())
        self.assertEqual(checkpoint_count,160)
        c.calls.clear()
        source_storage.publish_files(c,1,{},rows)
        # 60 batched inserts + partition cleanup (no partition fixture).
        self.assertEqual(sum(c.calls.values()),61)
        self.assertLessEqual(checkpoint_count+sum(c.calls.values()),4120*.2)

    def test_unchanged_files_do_not_rebuild_index(self):
        c=CountingCursor()
        old={p:(e,None) for p,(e,_) in inventory(10).items()}
        source_storage.publish_files(c,1,old,old)
        self.assertEqual(sum(c.calls.values()),1)
        self.assertIn('DELETE FROM kn.source_partitions',c.calls)


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class JsonV8Sql(unittest.TestCase):
    def setUp(self):
        self.db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.db.initialize()
        tag=uuid.uuid4().hex;self.project='json-'+tag
        self.token=self.db.provision('org-'+tag,self.project,'admin-'+tag,'admin')
        with self.db.transaction() as c:self.pid,_,_,_=self.db.authorize(c,self.token,self.project,'admin',True)

    def test_root_filters_before_top_and_cross_project_neighbors(self):
        meta,nodes,_,_=graph()
        template=nodes[0]
        proof=template['evidence'][0]
        with self.db.transaction() as c:
            for count in (199,200,201,1000):
                nodes=[{**template,'id':str(i),'documentation_id':str(i),'signature':'void Run()', 'name':'Run',
                        'project':f'P{i}.csproj','evidence':[{**proof,'path':f'P{i}/Code.cs'}]} for i in range(count)]
                ordered=sorted(nodes,key=lambda n:digest(n['id']))
                target=ordered[-1];neighbor=ordered[0]
                edges=[{'from':target['id'],'to':neighbor['id'],'kind':'calls','evidence':target['evidence'][0]}]
                semantic.publish(c,self.pid,(meta,nodes,edges,[]))
                source={'state':'captured','identity':meta['identity']}
                for wanted in (ordered[0],target):
                    for criteria in ({'project':wanted['project']},{'source_path':wanted['evidence'][0]['path']},
                                     {'project':wanted['project'],'source_path':wanted['evidence'][0]['path']}):
                        result=semantic.query(c,self.pid,source,'symbols',{'query':'Run','depth':0,**criteria})
                        self.assertEqual([x['id'] for x in result['symbols']],[wanted['id']],(count,criteria,result))
                result=semantic.query(c,self.pid,source,'symbols',{'query':'Run','project':target['project'],'direction':'outgoing'})
                self.assertEqual({x['id'] for x in result['symbols']},{target['id'],neighbor['id']})
                self.assertEqual(result['relationships'],edges)
                self.assertFalse(semantic.query(c,self.pid,source,'symbols',{'query':'Run','project':target['project'].lower(),'depth':0})['symbols'])

    def test_publish_changes_and_rollback(self):
        data=inventory(104)
        with self.db.transaction() as c:source_storage.publish_files(c,self.pid,{},data)
        old={p:(e,None) for p,(e,_) in data.items()}
        updated=dict(old)
        del updated['A/Item0.cs']
        entry,obs=data['A/Item1.cs']
        updated['A/Item1.cs']=(dict(entry,bytes=101),[])  # remove old observations
        updated['A/Item2.cs']=(dict(data['A/Item2.cs'][0],bytes=102),None)  # preserve observations
        updated['A/New.cs']=({'hash':entry['hash'],'bytes':1},[{**obs[0],'path':'A/New.cs'}])
        def check(c,expected):
            self.assertEqual(dict(source_storage.file_rows(c,self.pid)),{p:e for p,(e,_) in expected.items()})
        bad=dict(updated)
        bad['A/New.cs']=(entry,[{**obs[0],'path':'wrong'}])
        with self.assertRaisesRegex(KnowledgeError,'source-index-file-mismatch'):
            with self.db.transaction() as c:source_storage.publish_files(c,self.pid,old,bad)
        with self.db.transaction() as c:
            check(c,old)
            source_storage.publish_files(c,self.pid,old,updated)
            check(c,updated)
            paths={x[0] for x in c.execute('SELECT path_digest FROM kn.source_observations WHERE project_id=?',self.pid)}
            self.assertEqual(paths,{digest(p) for p in updated if p!='A/Item1.cs'})
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.source_terms WHERE project_id=?',self.pid).fetchone()[0],103*4)

    def test_diagnostics_json_sizes(self):
        data=diagnostics.report(self.db,json_sizes=True)['sections']['json_sizes']
        self.assertTrue(data['available'],data)
        self.assertEqual(len(data['rows']),21)
        canonical_json(data)
