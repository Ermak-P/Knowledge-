"""Non-SQL checks for the experimental J05-J09 codecs and release guard."""
import unittest
from importlib.resources import files
from knowledge.shared.util import canonical_json, digest, KnowledgeError, loads
from knowledge.server.mssql import SqlServer
from knowledge.server.semantic_storage import Encoder
from storage_prototype import graph_parts, graph_join, graph_header, review_parts, CODES, TypedEdges
from benchmark_mssql_storage_prototypes import large_graph
from test_server_storage_v6 import scope
from knowledge.server.semantic_storage import Reader


class PrototypeContract(unittest.TestCase):
    def test_graph_split_lossless_and_bound(self):
        meta,_,_,_=large_graph(100)
        raw=Encoder(meta['revision']).encode(meta,'graph')
        args=(scope(meta),meta['identity'],digest(meta))
        parts=graph_parts(raw,args[0],args[2])
        self.assertEqual(graph_join(*parts,*args),loads(raw))
        self.assertNotIn('components',loads(parts[0]))
        h,hh,s,sh,manifest=parts
        changed=loads(raw);changed['revision']='e'*40;changed['connections']=[]
        h2,hh2,s2,sh2,m2=graph_parts(canonical_json(changed),args[0],digest(changed))
        for bad in ((h,digest('wrong'),s,sh,manifest,*args),
                    (h,hh,s,digest('wrong'),manifest,*args),
                    (h,hh,s2,sh2,manifest,*args),
                    (h2,hh2,s,sh,manifest,*args),
                    (h2,hh2,s2,sh2,m2,*args),
                    (*parts,'a'*64,args[1],args[2]),
                    (*parts,args[0],'a'*64,args[2])):
            with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):graph_join(*bad)
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            graph_header(h2,hh2,sh2,m2,*args)

    def test_typed_codec_all_kinds_and_digest(self):
        meta,_,edges,_=large_graph(100)
        proof=edges[0]['evidence'];encoder=Encoder(meta['revision'])
        packed=encoder.proof(proof)
        files={i:(path,blob,h) for path,(i,blob,h) in encoder.files.items()}
        reader=Reader.from_mapping(meta['revision'],files)
        for kind,code in CODES.items():
            edge={**edges[0],'kind':kind}
            row=(edge['from'],edge['to'],code,packed['file_id'],proof['line'],proof['column'])
            self.assertEqual(TypedEdges.decode(reader,[(row,digest(edge))]),[edge])
            with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                TypedEdges.decode(reader,[(row,digest('invalid'))])
        self.assertEqual(CODES['calls'],0)
        self.assertEqual(CODES['references'],8)

    def test_review_normalization_scoped_and_null_preserved(self):
        common={'review_id':'a'*64,'reason':'Причина 🚀','source':{'kind':'primary-commit'}}
        first={**common,'lifecycle':'active','successor':None}
        second={**common,'lifecycle':'superseded','successor':'next'}
        rows=[(1,'old',2,canonical_json(second)),(1,'old',1,canonical_json(first)),
              (1,'ordinary',1,None),(2,'old',1,canonical_json({**first,'reason':'Different project'}))]
        shared,links=review_parts(rows)
        self.assertEqual(len(shared),2)
        self.assertEqual(len(links),3)
        self.assertEqual(links[0][-2:],('superseded','next'))
        with self.assertRaisesRegex(KnowledgeError,'review-prototype-conflict'):
            review_parts(rows+[(1,'wrong',1,canonical_json({**first,'reason':'Different reason'}))])

    def test_experimental_tables_never_enter_bootstrap(self):
        self.assertEqual(SqlServer.SCHEMA_VERSION,8)
        text=files('knowledge.server').joinpath('schema.sql').read_text()
        self.assertNotIn('lab_',text)
        self.assertEqual(text.count('CREATE TABLE kn.'),46)
