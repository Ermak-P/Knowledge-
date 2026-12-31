"""Lossless normalization of semantic proofs, documents and typed revisions."""
import os
import unittest
import uuid
from importlib.resources import files

from knowledge.core.util import canonical_json, digest, loads, KnowledgeError
from knowledge.server import documents, engineering, semantic, storage_v5
from knowledge.server.mssql import SqlServer
from knowledge.server.semantic_storage import Encoder, Reader, read_graph
from confluence_fixtures import document


def graph():
    proof={'path':'Core/Service.cs','blob':'a'*40,'content_hash':'sha256:'+'b'*64,
           'revision':'c'*40,'line':1,'column':2}
    meta={'solution':'Pilot.slnx','configuration':'Debug','target':'net10.0',
          'evaluated':False,'complete':True,'identity':'d'*64,'revision':proof['revision'],
          'authority':'offline-roslyn-pilot','compiler':'test','gap_count':0,'gaps':[],
          'unindexed_calls':0,'projects':[],
          'components':[{'project':'Core','symbol_counts':{'method':2},'evidence':[proof]}],
          'connections':[{'from':'Core','to':'Other','kind':'calls','count':1,'evidence':proof}]}
    nodes=[{'id':i,'documentation_id':i,'name':i,'signature':i,'evidence':[proof,{**proof,'line':3}]}
           for i in ('A','B')]
    edges=[{'from':'A','to':'B','kind':'calls','evidence':proof}]
    di=[{'caller':'A','service':'B','implementation':'A','evidence':proof}]
    return meta,nodes,edges,di


def scope(meta):
    return digest([meta[k] for k in ('solution','configuration','target','evaluated')])


class ProofContract(unittest.TestCase):
    def test_roundtrip_all_proof_locations_and_integrity(self):
        meta,nodes,edges,di=graph()
        encoder=Encoder(meta['revision'])
        values=[('graph',meta),('node',nodes[0]),('edge',edges[0]),('di',di[0])]
        encoded=[(kind,value,encoder.encode(value,kind)) for kind,value in values]
        self.assertEqual(len(encoder.files),1)
        mapping={i:(path,blob,h) for path,(i,blob,h) in encoder.files.items()}
        reader=Reader.from_mapping(meta['revision'],mapping)
        for kind,value,raw in encoded:
            self.assertNotIn('content_hash',raw)
            self.assertNotIn('"blob"',raw)
            self.assertNotIn('"path"',raw)
            self.assertEqual(reader.decode(raw,digest(value),kind),value)
        _,value,raw=encoded[1]
        bad=Reader.from_mapping(meta['revision'],{1:('Different.cs','a'*40,'sha256:'+'b'*64)})
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            bad.decode(raw,digest(value),'node')
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            Reader.from_mapping(meta['revision'],{}).decode(raw,digest(value),'node')
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            encoder.proof({**value['evidence'][0],'blob':'f'*40})
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            encoder.proof({**value['evidence'][0],'revision':'f'*40})


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class NormalizedSql(unittest.TestCase):
    def setUp(self):
        self.db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.db.install()
        s=uuid.uuid4().hex;self.project='v6-'+s;self.token=self.db.provision('v6-org-'+s,self.project,'admin-'+s,'admin')
        with self.db.transaction() as c:
            self.pid,_,_,_=self.db.authorize(c,self.token,self.project,'admin',True)

    def test_shared_body_history_search_and_project_isolation(self):
        self.db.execute(self.token,self.project,'document_scope',{'roots':['https://docs.example.invalid/wiki']})
        def register(page):
            return self.db.execute(self.token,self.project,'document_register',{'page':page})['source']
        first=register(document())
        second=register(document(version=2))
        third=register(document(page='202'))
        fourth=register(document(version=3,content='Changed document.'))
        register({**document(version=3,content='Changed document.'),'title':'New title'})
        with self.db.transaction() as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.document_bodies WHERE project_id=?',self.pid).fetchone()[0],2)
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.document_versions WHERE project_id=?',self.pid).fetchone()[0],4)
            self.assertIsNone(c.execute("SELECT COL_LENGTH('kn.document_versions','content')").fetchone()[0])
            for source in (first,second,third):
                meta,text,current=documents.read_version(c,self.pid,source)
                self.assertEqual(text,document()['content'])
                self.assertEqual(meta['version'],source['revision'])
                self.assertEqual(current,source==third)
            meta,text,current=documents.read_version(c,self.pid,fourth)
            self.assertTrue(current);self.assertEqual(text,'Changed document.')
            self.assertEqual(meta['title'],document()['title'])
        current=self.db.execute(self.token,self.project,'document_get',{'id':first['identity']})
        self.assertEqual(current['metadata']['title'],'New title')
        result=self.db.execute(self.token,self.project,'document_search',{'task':'Changed'})
        self.assertEqual(len(result['items']),1)
        s=uuid.uuid4().hex;other='other-'+s;token=self.db.provision('other-org-'+s,other,'admin-'+s,'admin')
        self.db.execute(token,other,'document_scope',{'roots':['https://docs.example.invalid/wiki']})
        self.db.execute(token,other,'document_register',{'page':document()})
        with self.db.transaction() as c:
            other_pid,_,_,_=self.db.authorize(c,token,other,'admin',True)
            self.assertNotEqual(other_pid,self.pid)
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.document_bodies WHERE project_id=?',other_pid).fetchone()[0],1)
            with self.assertRaisesRegex(KnowledgeError,'unknown-confluence-snapshot'):
                documents.read_version(c,other_pid,fourth)

    def test_graph_and_revision_pointer(self):
        meta,nodes,edges,di=graph();s=scope(meta)
        row={'kind':'decision','id':'sample','revision':1,'data':{'status':'active','value':'old'}}
        new={**row,'revision':2,'data':{'status':'active','value':'new'}}
        with self.db.transaction() as c:
            for _ in range(2):semantic.publish(c,self.pid,(meta,nodes,edges,di))
            engineering.persist(c,self.pid,row,'legacy')
            engineering.persist(c,self.pid,new,'native')
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.semantic_files WHERE project_id=?',self.pid).fetchone()[0],1)
            raw,hashed=c.execute('SELECT metadata,digest FROM kn.semantic_graphs WHERE project_id=?',self.pid).fetchone()
            restored,reader=read_graph(c,self.pid,s,raw,hashed)
            self.assertEqual(restored,meta)
            self.assertEqual(reader.decode(*c.execute('SELECT payload,digest FROM kn.semantic_nodes WHERE project_id=? AND id=?',self.pid,digest('A')).fetchone(),'node'),nodes[0])
            self.assertEqual(reader.decode(*c.execute('SELECT payload,digest FROM kn.semantic_edges WHERE project_id=?',self.pid).fetchone(),'edge'),edges[0])
            self.assertEqual(reader.decode(*c.execute('SELECT payload,id FROM kn.semantic_di WHERE project_id=?',self.pid).fetchone(),'di'),di[0])
            result=semantic.query(c,self.pid,{'state':'captured','identity':meta['identity']},'symbols',{'query':'A'})
            self.assertEqual(result['di'],di);self.assertEqual(result['relationships'],edges)
            for column in ('payload','digest','origin'):
                self.assertIsNone(c.execute("SELECT COL_LENGTH('kn.engineering_current',?)",column).fetchone()[0])
            origin,raw=c.execute('SELECT origin,payload FROM kn.engineering_current_data WHERE project_id=?',self.pid).fetchone()
            self.assertEqual((origin,loads(raw)),('native',new))
            self.assertEqual([loads(r[0]) for r in c.execute('SELECT payload FROM kn.engineering_history WHERE project_id=? ORDER BY revision',self.pid)],[row,new])


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL_NORMALIZE'),'requires dedicated v5 upgrade database')
class UpgradeFromV5(unittest.TestCase):
    def test_populated_upgrade_atomic_and_idempotent(self):
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL_NORMALIZE'])
        meta,nodes,edges,di=graph();s=scope(meta)
        page1,body=documents.prepare(document())
        page2,_=documents.prepare(document(version=2))
        row={'kind':'decision','id':'sample','revision':1,'data':{'status':'active','value':'old'}}
        with db.transaction() as c:
            c.execute("EXEC('CREATE SCHEMA kn AUTHORIZATION dbo')")
            for name in ('schema.sql','schema_v2.sql','schema_v3.sql','schema_v4.sql','schema_v5.sql'):
                c.execute(files('knowledge.server').joinpath(name).read_text(encoding='utf-8'))
            storage_v5.upgrade(c)
            c.execute('UPDATE kn.schema_version SET version=5')
            c.execute("INSERT INTO kn.organizations(name) VALUES(N'org')")
            c.execute("INSERT INTO kn.projects(organization_id,name) VALUES(1,N'old')")
            c.execute("INSERT INTO kn.documents VALUES(1,?,2,?,'available',?)",page2['identity'],page2['snapshot'],canonical_json(page2))
            for m in (page1,page2):
                c.execute('INSERT INTO kn.document_versions VALUES(1,?,?,?,?,?,?)',m['snapshot'],m['identity'],m['version'],m['content_hash'],canonical_json(m),body)
            c.execute('INSERT INTO kn.semantic_graphs VALUES(1,?,?,?,?)',s,meta['identity'],canonical_json(meta),digest(meta))
            for n in nodes:
                c.execute('INSERT INTO kn.semantic_nodes VALUES(1,?,?,?,?)',s,digest(n['id']),canonical_json(n),digest(n))
            for i,e in enumerate(edges):
                c.execute('INSERT INTO kn.semantic_edges VALUES(1,?,?,?,?,?,?)',s,i,digest(e['from']),digest(e['to']),canonical_json(e),digest(e))
            for d in di:
                c.execute('INSERT INTO kn.semantic_di VALUES(1,?,?,?,?)',s,digest(d),canonical_json(d),digest(d))
            c.execute("INSERT INTO kn.engineering_history VALUES(1,'decision','sample',1,'native',?,?)",canonical_json(row),digest(row))
            # Deliberately corrupt the current copy, preserving the original in history.
            c.execute("INSERT INTO kn.engineering_current VALUES(1,'decision','sample',1,'native','active',N'{}',?)",digest(row))
        with self.assertRaisesRegex(KnowledgeError,'engineering-current-history-mismatch'):
            db.install()
        with db.transaction() as c:
            self.assertEqual(c.execute('SELECT version FROM kn.schema_version').fetchone()[0],5)
            self.assertIsNone(c.execute("SELECT OBJECT_ID('kn.document_bodies')").fetchone()[0])
            self.assertEqual(c.execute('SELECT payload FROM kn.semantic_nodes WHERE id=?',digest('A')).fetchone()[0],canonical_json(nodes[0]))
            c.execute('UPDATE kn.engineering_current SET payload=?',canonical_json(row))
        db.install();db.install();db.check_schema()
        with db.transaction() as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.document_bodies').fetchone()[0],1)
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.document_versions').fetchone()[0],2)
            for m in (page1,page2):
                self.assertEqual(documents.read_version(c,1,{'kind':'confluence','identity':m['identity'],'revision':m['version'],'snapshot':m['snapshot']})[:2],(m,body))
            restored,reader=read_graph(c,1,s,*c.execute('SELECT metadata,digest FROM kn.semantic_graphs').fetchone())
            self.assertEqual(restored,{**{k:v for k,v in meta.items() if k!='projects'},'compiled_project_count':len(meta['projects'])})
            for kind,table,expected,checksum in [('node','semantic_nodes',nodes,'digest'),('edge','semantic_edges',edges,'digest'),('di','semantic_di',di,'id')]:
                actual=reader.decode_many(c.execute('SELECT payload,'+checksum+' FROM kn.'+table).fetchall(),kind)
                self.assertEqual(sorted(map(canonical_json,actual)),sorted(map(canonical_json,expected)))
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.semantic_files').fetchone()[0],1)
            self.assertEqual(loads(c.execute('SELECT payload FROM kn.engineering_current_data').fetchone()[0]),row)
