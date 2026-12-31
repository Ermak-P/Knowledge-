"""Contract checks for the optimized, still experimental MSSQL layouts."""
import unittest
import os
from unittest.mock import Mock,patch
from knowledge.server.semantic_storage import Encoder,Reader
from knowledge.shared.util import canonical_json,digest,KnowledgeError,loads
from storage_prototype import graph_parts,TypedEdges,CompactCatalog,CODES
from storage_optimized import SeekEdges,FastCatalog
from review_optimized import inline_rows,keyed_rows,review_keys,read_history,bulk_insert,wire_batches
from test_server_storage_v6 import scope
from benchmark_mssql_storage_prototypes import large_graph


class SeekContract(unittest.TestCase):
    def test_seek_keeps_public_endpoints_order_and_bound_parameters(self):
        for column,other in (('source_id','target_id'),('target_id','source_id')):
            a,b='source','target';ha,hb=digest(a),digest(b)
            first,second=(ha,hb) if column=='source_id' else (hb,ha)
            row=(first,1,second,a,b,CODES['calls'],1,2,3,bytes.fromhex(digest('edge')))
            old,new=Mock(),Mock()
            old.execute.return_value=[row];new.execute.return_value=[row]
            expected=TypedEdges.frontier(old,7,'a'*64,[first],column,other)
            self.assertEqual(SeekEdges.frontier(new,7,'a'*64,[first],column,other),expected)
            args=new.execute.call_args.args
            self.assertIn('FORCESEEK',args[0])
            self.assertIn('IX_lab_from' if column=='source_id' else 'IX_lab_to',args[0])
            self.assertEqual(args[1:],(first,7,'a'*64))
            new.execute.return_value=[(*row[:3],'tampered',*row[4:])]
            with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                SeekEdges.frontier(new,7,'a'*64,[first],column,other)
        self.assertEqual(SeekEdges.frontier(Mock(),1,'a'*64,[],'source_id','target_id'),[])
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            SeekEdges.frontier(Mock(),1,'a'*64,[ha]*33,'source_id','target_id')


class CatalogContract(unittest.TestCase):
    def test_optimized_catalog_preserves_full_digest_and_header_boundary(self):
        meta,_,_,_=large_graph(100)
        enc=Encoder(meta['revision']);raw=enc.encode(meta,'graph');sid=scope(meta);full=digest(meta)
        header,hh,summary,sh,manifest=graph_parts(raw,sid,full)
        row=(sid,meta['identity'],full,header,hh,sh,manifest,summary)
        mapping={i:(path,blob,h) for path,(i,blob,h) in enc.files.items()}
        def reader(*_):return Reader.from_mapping(meta['revision'],mapping)
        with patch('storage_optimized.Reader',side_effect=reader),patch('storage_prototype.Reader',side_effect=reader):
            for header_only in (True,False):
                self.assertEqual(FastCatalog.decode(None,1,row,header_only)[:2],CompactCatalog.decode(None,1,row,header_only)[:2])
            # Noncanonical whitespace is a valid decoded identity.
            noncanonical=(*row[:3],' '+header,*row[4:7],' '+summary)
            self.assertEqual(FastCatalog.decode(None,1,noncanonical,False)[1],meta)
            bad=(*row[:7],'{}')
            self.assertEqual(FastCatalog.decode(None,1,bad,True)[:2],FastCatalog.decode(None,1,row,True)[:2])
            for broken in (bad,(*row[:4],None,*row[5:]),(*row[:6],digest('bad-manifest'),summary),
                           (sid,meta['identity'],full,*graph_row_parts(meta,raw,sid,full))):
                with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                    FastCatalog.decode(None,1,broken,False)
        damaged=dict(mapping)
        i=next(iter(damaged));p,b,h=damaged[i];damaged[i]=('other-file.cs',b,h)
        with patch('storage_optimized.Reader',return_value=Reader.from_mapping(meta['revision'],damaged)):
            with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                FastCatalog.decode(None,1,row,False)


def graph_row_parts(meta,raw,sid,full):
    # A consistently re-hashed encoded summary still must match the published
    # full *public* graph digest after proof restoration.
    value=loads(raw);value['components']=[]
    h,hh,s,sh,m=graph_parts(canonical_json(value),sid,full)
    return h,hh,sh,m,s


class HistoryContract(unittest.TestCase):
    def test_inline_keeps_nulls_scope_and_source(self):
        common=(1,'r',1,'{}',digest({}),7,'date')
        rows=[(*common,None), (2,*common[1:],canonical_json({'review_id':'a'*64,'reason':'Ж','source':None,'lifecycle':'active','successor':None}))]
        refs=[(2,'r',1,'a'*64,'active',None)]
        self.assertEqual(list(inline_rows(rows,refs)),[(*rows[0][:7],None,None,None),(*rows[1][:7],'a'*64,'active',None)])
        with self.assertRaisesRegex(KnowledgeError,'review-prototype-invalid'):
            list(inline_rows(rows,[]))
        c=Mock()
        base=(1,'{}',digest({}),7,'date')
        c.execute.return_value=[(*base,'a'*64,'active',None,'Ж','null',None,None),(*base,None,None,None,None,None,None,None)]
        actual=read_history(c,'inline',2,'r',limit=20,before=9)
        self.assertEqual(actual[0][5],dict(review_id='a'*64,lifecycle='active',successor=None,reason='Ж',source=None))
        self.assertIsNone(actual[1][5])
        self.assertEqual(c.execute.call_args.args[1:],(20,2,'r',9))
        c.execute.return_value=[(*base,'a'*64,'active',None,None,None,None,None)]
        with self.assertRaisesRegex(KnowledgeError,'review-prototype-integrity-failure'):
            read_history(c,'inline',2,'r')

    def test_keyed_reviews_have_project_local_identity_and_same_public_metadata(self):
        rid='a'*64;shared=[(1,rid,'one','null'),(2,rid,'two','null'),(2,'b'*64,'three','null')]
        keys=review_keys(shared)
        self.assertEqual(keys,{(1,rid):1,(2,rid):1,(2,'b'*64):2})
        rows=[(2,'r',1,'{}',digest({}),7,'date',canonical_json({'review_id':rid,'reason':'two','source':None,'lifecycle':'active','successor':None}))]
        refs=[(2,'r',1,rid,'active',None)]
        self.assertEqual(list(keyed_rows(rows,refs,keys))[0][-3:],(1,'active',None))
        with self.assertRaisesRegex(KnowledgeError,'review-prototype-invalid'):
            list(keyed_rows(rows,refs,{(1,rid):1}))
        c=Mock()
        base=(1,'{}',digest({}),7,'date')
        c.execute.return_value=[(*base,rid,'active',None,'two','null',None,None,1)]
        self.assertEqual(read_history(c,'keyed',2,'r')[0][5]['review_id'],rid)
        c.execute.return_value=[(*base,None,None,None,None,None,None,None,1)]
        with self.assertRaisesRegex(KnowledgeError,'review-prototype-integrity-failure'):
            read_history(c,'keyed',2,'r')

    def test_bulk_transport_preserves_long_unicode_payload_and_nullable_columns(self):
        from datetime import datetime
        rid='a'*64;src=canonical_json({'identity':'b'*64});payload=canonical_json({'message':'Ж🚀'*5000})
        base=(3,'r',1,payload,digest(loads(payload)),None,datetime(2026,1,1,1,2,3))
        shared=[(3,rid,'Ж'*5000,src)];keys=review_keys(shared)
        reviewed=(*base,canonical_json({'review_id':rid,'reason':shared[0][2],'source':loads(src),'lifecycle':'active','successor':None}))
        ordinary=(3,'s',1,*base[3:],None)
        links=[(3,'r',1,rid,'active',None)]
        c=Mock()
        bulk_insert(c,'keyed',[reviewed,ordinary],shared,links,keys)
        sql,parents,revisions=c.execute.call_args.args
        self.assertIn('FROM OPENJSON(?)',sql)
        self.assertEqual(loads(parents)[0],[3,1,rid,shared[0][2],src])
        parsed=loads(revisions)
        self.assertEqual(parsed[0][3],payload)
        self.assertEqual(parsed[0][6],'2026-01-01T01:02:03')
        self.assertEqual(parsed[0][-3:],[1,'active',None])
        self.assertEqual(parsed[1][-3:],[None,None,None])
        self.assertEqual(len(list(wire_batches([['x'*50],['y'*50]],max_bytes=100))),2)

    def test_fresh_install_gate_does_not_require_migration_or_representative_data(self):
        from storage_qualification_gate import assess
        profile={'name':'demo','correctness':True,'storage':{'v8':100,'compact':60},'publication':{'v8':[100]*5,'compact':[100]*5},
                 'reads':[{'scenario':'symbols','v8':{'p95_ms':50,'samples':40},'compact':{'p95_ms':45,'samples':40},
                           'paired_p95_ms':{'v8':[50]*5,'compact':[45]*5}}]}
        result=assess([profile],fresh_install_only=True)
        self.assertEqual(result['release'],'eligible-for-fresh-install-review')
        self.assertEqual(result['missing'],[])
        self.assertEqual(result['production_schema'],8)
        profile['correctness']=False
        self.assertEqual(assess([profile],fresh_install_only=True)['release'],'retain-v8')

    def test_graph_proof_scan_does_not_copy_the_graph_and_preserves_wire(self):
        from knowledge.server.semantic_storage import iter_proofs,map_proofs
        meta,nodes,edges,di=large_graph(100)
        for value,kind in ((meta,'graph'),(nodes[0],'node'),(edges[0],'edge'),(di[0],'di')):
            old=[]
            map_proofs(value,kind,lambda p:(old.append(p),p)[1])
            self.assertEqual(list(iter_proofs(value,kind)),old)
        enc=Encoder(meta['revision']);raw=enc.encode(meta,'graph')
        packed=loads(raw);mapping={i:(p,b,h) for p,(i,b,h) in enc.files.items()}
        restored=Reader.from_mapping(meta['revision'],mapping).decode_values(iter([(packed,digest(meta))]),'graph')
        self.assertEqual(restored,[meta])


    @unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
    def test_sql_bulk_transport_preserves_values_beyond_json_value_limit(self):
        from knowledge.server.mssql import SqlServer
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL'])
        payload=canonical_json({'text':'Ж🚀'*5000})
        with db.transaction() as c:
            value=c.execute("SELECT payload,reason FROM OPENJSON(?) WITH (payload nvarchar(max) '$[0]',reason nvarchar(max) '$[1]')",canonical_json([[payload,'Ж'*5000]])).fetchone()
        self.assertEqual(tuple(value),(payload,'Ж'*5000))
