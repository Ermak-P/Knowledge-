"""Production v9 contracts and SQL storage/integrity regressions."""
import os
import unittest
import uuid
from importlib.resources import files
from unittest.mock import Mock,patch

from knowledge.shared.util import canonical_json,digest,loads,KnowledgeError
from knowledge.server import semantic,semantic_edges as edges,semantic_catalog as catalog,review_batches
from knowledge.server.mssql import SqlServer
from knowledge.server.semantic_storage import Encoder,Reader
from server_graph_fixture import fixture_graph,graph,scope
from server_fixtures import addition,record_addition


class V9Contract(unittest.TestCase):
    def test_only_direct_v9_schema(self):
        ddl=files('knowledge.server').joinpath('schema.sql').read_text()
        self.assertEqual(SqlServer.SCHEMA_VERSION,9)
        self.assertIn('INSERT INTO kn.schema_version VALUES(9)',ddl)
        for name in ('semantic_node_ids','semantic_graph_summary','review_details'):
            self.assertIn('CREATE TABLE kn.'+name,ddl)
        for old in ('review_metadata','lab_','ALTER TABLE'):
            self.assertNotIn(old,ddl)
        self.assertEqual(ddl.count('CREATE TABLE kn.'),49)

    def test_edge_codec_all_kinds_and_digest(self):
        meta,_,relations,_=graph()
        encoder=Encoder(meta['revision']);proof=encoder.proof(relations[0]['evidence'])
        reader=Reader.from_mapping(meta['revision'],{i:(p,b,h) for p,(i,b,h) in encoder.files.items()})
        for kind,code in edges.CODES.items():
            value={**relations[0],'kind':kind}
            packed=(value['from'],value['to'],code,proof['file_id'],proof['line'],proof['column'])
            self.assertEqual(edges.decode(reader,[(packed,digest(value))]),[value])
            with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                edges.decode(reader,[(packed,digest('wrong'))])
        self.assertEqual((edges.CODES['calls'],edges.CODES['references']),(0,8))

    def test_frontier_checks_endpoint_identity_and_sql_parameters(self):
        ha,hb=digest('a'),digest('b')
        for outgoing in (True,False):
            a,b=(ha,hb) if outgoing else (hb,ha)
            row=(a,1,b,'a','b',edges.CODES['calls'],1,2,3,bytes.fromhex(digest('edge')))
            c=Mock();c.execute.return_value=[row]
            direction='outgoing' if outgoing else 'incoming'
            expected=[(a,1,b,row[3:9],digest('edge'))]
            self.assertEqual(edges.frontier(c,7,'a'*64,[a],direction),expected)
            args=c.execute.call_args.args
            self.assertIn('FORCESEEK',args[0])
            self.assertIn('FORCE ORDER',args[0])
            self.assertIn('IX_semantic_from' if outgoing else 'IX_semantic_to',args[0])
            self.assertEqual(args[1:],(a,7,'a'*64))
            c.execute.return_value=[(*row[:3],'tampered',*row[4:])]
            with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                edges.frontier(c,7,'a'*64,[a],direction)
        self.assertEqual(edges.frontier(Mock(),1,'a'*64,[],'outgoing'),[])
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            edges.frontier(Mock(),1,'a'*64,[ha]*33,'outgoing')

    def test_catalog_manifest_and_public_digest(self):
        meta,_,_,_=fixture_graph(160)
        enc=Encoder(meta['revision']);raw=enc.encode(meta,'graph');sid=scope(meta);full=digest(meta)
        header,hh,summary,sh,m=catalog.parts(raw,sid,full)
        row=(sid,meta['identity'],full,header,hh,sh,m,summary)
        mapping={i:(p,b,h) for p,(i,b,h) in enc.files.items()}
        with patch.object(catalog,'Reader',side_effect=lambda *_:Reader.from_mapping(meta['revision'],mapping)):
            self.assertEqual(catalog.decode(None,1,row,header_only=False)[1],meta)
            self.assertNotIn('components',catalog.decode(None,1,row,header_only=True)[1])
            self.assertEqual(catalog.decode(None,1,(*row[:3],' '+header,*row[4:7],' '+summary),header_only=False)[1],meta)
            value=loads(raw);value['components']=[]
            h2,hh2,s2,sh2,m2=catalog.parts(canonical_json(value),sid,full)
            for broken in ((*row[:7],'{}'),(*row[:4],None,*row[5:]),(*row[:6],digest('wrong'),summary),
                           (sid,meta['identity'],full,h2,hh2,sh2,m2,s2),('x'*64,*row[1:])):
                with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                    catalog.decode(None,1,broken,header_only=False)

    def test_bulk_review_preserves_unicode_and_nulls(self):
        c=Mock();c.execute.return_value.fetchone.return_value=(19,)
        raw=canonical_json({'text':'Ж🚀'*5000})
        batch={'reason':'Причина 🚀','source':None}
        row=('r',1,raw,digest(loads(raw)),'active',None)
        review_batches.insert_history(c,3,7,'a'*64,batch,[row])
        parent,child=c.execute.call_args_list
        self.assertEqual(parent.args[1:],(3,'a'*64,batch['reason'],'null'))
        self.assertEqual(child.args[1:4],(3,7,19))
        self.assertEqual(loads(child.args[4]),[list(row)])
        self.assertIn('nvarchar(max)',child.args[0])
        self.assertEqual(len(list(review_batches.wire_batches([['x'*50],['y'*50]],max_bytes=140))),2)


@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class V9Sql(unittest.TestCase):
    def setUp(self):
        self.db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);self.db.initialize()
        tag=uuid.uuid4().hex;self.project='v9-'+tag;org='org-'+tag
        self.token=self.db.provision(org,self.project,'writer-'+tag,'admin')
        self.reviewer=self.db.provision(org,self.project,'reviewer-'+tag,'reviewer')
        with self.db.transaction() as c:self.pid,_,_,_=self.db.authorize(c,self.token,self.project,'admin',True)

    def test_scoped_graph_directions_dense_cap_and_rollback(self):
        release=fixture_graph(160,'Release');meta,nodes,relations,_=release;sid=scope(meta)
        debug=fixture_graph(600)
        source={'state':'captured','identity':meta['identity']}
        args={'query':'Node0','configuration':'Release','max_bytes':65536,'max_items':100}
        def query(c):return semantic.query(c,self.pid,source,'symbols',args)
        with self.db.transaction() as c:
            semantic.publish(c,self.pid,debug);semantic.publish(c,self.pid,release)
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.semantic_edges WHERE project_id=? AND scope=?',self.pid,sid).fetchone()[0],len(relations))
            self.assertIsNone(c.execute("SELECT COL_LENGTH('kn.semantic_edges','payload')").fetchone()[0])
            restored,reader=catalog.read_graph(c,self.pid,sid)
            self.assertEqual(restored,meta)
            for direction,field in (('outgoing','from'),('incoming','to')):
                ids=[n['id'] for n in nodes[:32]]
                rows=edges.frontier(c,self.pid,sid,[digest(i) for i in ids],direction)
                decoded=edges.decode(reader,[(r[3],r[4]) for r in rows])
                expected=[e for i in ids for e in [e for e in relations if e[field]==i][:101]]
                self.assertEqual(decoded,expected)
            before=query(c);self.assertTrue(before['partial'])
            self.assertTrue(before['symbols'])
            self.assertEqual(semantic.query(c,self.pid,{'state':'captured','identity':'f'*64},'symbols',args)['result'],'semantic-index-stale-or-scope-unavailable')
        with self.assertRaisesRegex(RuntimeError,'rollback'):
            with self.db.transaction() as c:
                semantic.publish(c,self.pid,({**meta,'complete':False,'identity':'f'*64},*release[1:]))
                raise RuntimeError('rollback')
        with self.db.transaction() as c:
            self.assertEqual(query(c),before)
            # Incomplete rescan of the same captured revision cannot overwrite a complete graph.
            semantic.publish(c,self.pid,({**meta,'complete':False},*release[1:]))
            self.assertEqual(query(c),before)
            c.execute('UPDATE kn.semantic_edges SET digest=? WHERE project_id=? AND scope=? AND ordinal=0',bytes(32),self.pid,sid)
            with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):query(c)

    def test_snapshot_reader_sees_only_committed_graph_and_scoped_ids(self):
        self.db.enable_snapshot_reads()
        original=graph();meta=original[0]
        changed=({**meta,'authority':'different-authority'},*original[1:])
        token=self.db.provision('other-'+uuid.uuid4().hex,'other-'+uuid.uuid4().hex,'other-'+uuid.uuid4().hex,'admin')
        with self.db.transaction() as c:
            other=c.execute('SELECT project_id FROM kn.memberships m JOIN kn.tokens t ON t.principal_id=m.principal_id WHERE t.digest=?',self.db.token_digest(token)).fetchone()[0]
            semantic.publish(c,self.pid,original)
            semantic.publish(c,other,changed)
        source={'state':'captured','identity':meta['identity']}
        def read(pid):
            with self.db.transaction(snapshot=True) as c:
                return semantic.query(c,pid,source,'symbols',{'query':'A'})
        before=read(self.pid);foreign=read(other)
        self.assertNotEqual(before['authority'],foreign['authority'])
        with self.db.transaction() as c:
            semantic.publish(c,self.pid,changed)
            self.assertEqual(read(self.pid),before)
            self.assertEqual(read(other),foreign)
        self.assertEqual(read(self.pid),foreign)

    def test_review_shared_once_public_history_and_ordinary_revision(self):
        batch=addition('v9-rule','Synthetic review rule','INFERRED')
        batch['reason']=('Причина 🚀 '*300).strip()
        submit=lambda b,g:self.db.execute(self.token,self.project,'batch_submit',{'batch':b,'expected_generation':g})['id']
        approve=lambda rid:self.db.execute(self.reviewer,self.project,'batch_review',{'id':rid,'decision':'approved'})
        rid=submit(batch,0);self.assertEqual(approve(rid)['generation'],1)
        self.assertEqual(approve(rid)['generation'],1)
        for op in batch['operations']:
            history=self.db.execute(self.token,self.project,'history',{'id':op['id']})['items']
            self.assertEqual(history[0]['record'],op['payload'])
            self.assertEqual(history[0]['review'],dict(review_id=rid,lifecycle='active',successor=None,reason=batch['reason'],source=None))
        # Ordinary v1 proposal revisions retain a null review.
        patch=record_addition('ordinary','Ordinary rule','INFERRED')
        with self.db.transaction() as c:
            c.execute('INSERT INTO kn.revisions(project_id,id,revision,payload,digest) VALUES(?,?,?,?,?)',self.pid,'ordinary',1,canonical_json(patch['records']['claims'][0]),digest(patch['records']['claims'][0]))
            self.assertEqual(c.execute('SELECT COUNT(*) FROM kn.review_details WHERE project_id=?',self.pid).fetchone()[0],1)
            self.assertEqual(tuple(c.execute('SELECT COUNT(DISTINCT review_key),COUNT(review_key) FROM kn.revisions WHERE project_id=?',self.pid).fetchone()),(1,len(batch['operations'])))
        self.assertIsNone(self.db.execute(self.token,self.project,'history',{'id':'ordinary'})['items'][0]['review'])
