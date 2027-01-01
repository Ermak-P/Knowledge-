"""Lossless normalization of semantic proofs, documents and typed revisions."""
import os
import unittest
import uuid
from importlib.resources import files

from knowledge.shared.util import canonical_json, digest, loads, KnowledgeError
from knowledge.server import documents, engineering, semantic
from knowledge.server.mssql import SqlServer
from knowledge.server.semantic_storage import Encoder, Reader
from knowledge.server.semantic_catalog import read_graph
from knowledge.server import semantic_edges
from server_document_fixture import document


from server_graph_fixture import graph,scope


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
        self.db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.db.initialize()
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
            engineering.persist(c,self.pid,row,'native')
            engineering.persist(c,self.pid,new,'native')
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.semantic_files WHERE project_id=?',self.pid).fetchone()[0],1)
            restored,reader=read_graph(c,self.pid,s)
            self.assertEqual(restored,meta)
            self.assertEqual(reader.decode(*c.execute('SELECT payload,digest FROM kn.semantic_nodes WHERE project_id=? AND id=?',self.pid,digest('A')).fetchone(),'node'),nodes[0])
            rows=semantic_edges.frontier(c,self.pid,s,[digest('A')],'outgoing')
            self.assertEqual(semantic_edges.decode(reader,[(r[3],r[4]) for r in rows]),edges)
            self.assertEqual(reader.decode(*c.execute('SELECT payload,id FROM kn.semantic_di WHERE project_id=?',self.pid).fetchone(),'di'),di[0])
            result=semantic.query(c,self.pid,{'state':'captured','identity':meta['identity']},'symbols',{'query':'A'})
            self.assertEqual(result['di'],di);self.assertEqual(result['relationships'],edges)
            for column in ('payload','digest','origin'):
                self.assertIsNone(c.execute("SELECT COL_LENGTH('kn.engineering_current',?)",column).fetchone()[0])
            origin,raw=c.execute('SELECT origin,payload FROM kn.engineering_current_data WHERE project_id=?',self.pid).fetchone()
            self.assertEqual((origin,loads(raw)),('native',new))
            self.assertEqual([loads(r[0]) for r in c.execute('SELECT payload FROM kn.engineering_history WHERE project_id=? ORDER BY revision',self.pid)],[row,new])
