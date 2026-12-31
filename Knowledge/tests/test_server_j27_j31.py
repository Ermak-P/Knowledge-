"""Contract checks for the optimized, still experimental MSSQL layouts."""
import unittest
from unittest.mock import Mock,patch
from knowledge.server.semantic_storage import Encoder,Reader
from knowledge.shared.util import canonical_json,digest,KnowledgeError,loads
from storage_prototype import graph_parts,TypedEdges,CompactCatalog,CODES
from storage_optimized import SeekEdges,FastCatalog
from review_optimized import inline_rows,keyed_rows,review_keys,read_history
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
