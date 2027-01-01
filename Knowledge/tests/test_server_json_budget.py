"""Exact wire budgets, atomic fanout and redundant serialization regression."""
import random
import unittest
from unittest.mock import patch
from knowledge.shared import util
from knowledge.shared.util import JsonBudget, canonical_json, digest
from knowledge.server import engineering, semantic_storage, semantic_catalog
from test_server_storage_v6 import graph

class JsonBudgetTests(unittest.TestCase):
    def test_matches_full_serialization_at_every_boundary(self):
        rng=random.Random(9846)
        for limit in (18, 83, 1024, 4096, 65536):
            original={'partial':False,'items':[],'proofs':[],'next':None}
            value={**original,'items':[],'proofs':[]}
            tracker=JsonBudget(value,limit)
            for i in range(160):
                items=[{'text':rng.choice(('кириллица 🚀','"\\\n','abc',''))*rng.randrange(16)}]
                proofs=[{'id':i,'x':None}]*rng.randrange(3)
                candidate={**original,'items':original['items']+items,'proofs':original['proofs']+proofs,'next':i}
                expected=len(canonical_json(candidate).encode())<=limit
                self.assertEqual(tracker.extend({'items':items,'proofs':proofs},replace={'next':i}),expected)
                if expected: original=candidate
                else:
                    tracker.set('partial',True);original['partial']=True
                self.assertEqual(value,original)
                self.assertEqual(tracker.size,len(canonical_json(value).encode()))

    def test_serializes_only_new_elements(self):
        value={'items':[]};tracker=JsonBudget(value,100000)
        with patch.object(util,'canonical_json',wraps=canonical_json) as encode:
            for i in range(100):self.assertTrue(tracker.append('items',{'i':i,'s':'🚀'*20}))
            self.assertEqual(encode.call_count,100)
            self.assertTrue(all('items' not in call.args[0] for call in encode.call_args_list))
        self.assertEqual(tracker.size,len(canonical_json(value).encode()))

    def test_catalog_parses_header_and_summary_at_most_once(self):
        from test_server_storage_v6 import scope
        meta,_,_,_=graph()
        encoder=semantic_storage.Encoder(meta['revision']);raw=encoder.encode(meta,'graph')
        reader=semantic_storage.Reader.from_mapping(meta['revision'],{i:(p,b,h) for p,(i,b,h) in encoder.files.items()})
        sid=scope(meta);full=digest(meta)
        header,hh,summary,sh,m=semantic_catalog.parts(raw,sid,full)
        row=(sid,meta['identity'],full,header,hh,sh,m,summary)
        with patch.object(semantic_catalog,'Reader',return_value=reader),patch.object(semantic_catalog,'loads',wraps=util.loads) as parse:
            self.assertEqual(semantic_catalog.decode(None,1,row,header_only=True)[1],util.loads(header))
            self.assertEqual(parse.call_count,1)
            parse.reset_mock()
            self.assertEqual(semantic_catalog.decode(None,1,row,header_only=False)[1],meta)
            self.assertEqual(parse.call_count,2)

    def test_history_digests_and_wire_size(self):
        from unittest.mock import Mock
        for row in ({'kind':'term','id':'a','revision':1,'data':{'value':'кириллица 🚀'}},
                    {'kind':'run','id':'b','revision':2,'data':{'cases':[],'revision':'a'*40}}):
            cursor=Mock()
            with patch.object(engineering,'insert_cases'),patch.object(engineering,'canonical_json',wraps=canonical_json) as encode:
                engineering.history_insert(cursor,1,row,'native')
                body,_=engineering.payload_parts(row)
                self.assertEqual(cursor.execute.call_args.args[-4:],(canonical_json(body),digest(row),digest(body),len(canonical_json(row).encode())))
                self.assertEqual(encode.call_count,2 if row['kind']=='run' else 1)
