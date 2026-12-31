"""Non-SQL checks for the experimental J05-J09 codecs and release guard."""
import unittest
from importlib.resources import files
from knowledge.shared.util import canonical_json, digest, KnowledgeError, loads
from knowledge.server.mssql import SqlServer
from knowledge.server.semantic_storage import Encoder
from storage_prototype import graph_parts, graph_join, review_parts
from benchmark_mssql_storage_prototypes import large_graph


class PrototypeContract(unittest.TestCase):
    def test_graph_split_lossless_and_independently_checked(self):
        meta,_,_,_=large_graph(100)
        raw=Encoder(meta['revision']).encode(meta,'graph')
        parts=graph_parts(raw)
        self.assertEqual(graph_join(*parts),loads(raw))
        self.assertNotIn('components',loads(parts[0]))
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            graph_join(parts[0],digest('wrong'),parts[2],parts[3])
        with self.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            graph_join(parts[0],parts[1],parts[2],digest('wrong'))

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
