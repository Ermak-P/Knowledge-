"""K37–K39 gap traversal, overlay I/O and role/rule delivery regressions."""
import json
import unittest
from unittest.mock import patch

from confluence_fixtures import document, analyze_page
from fixtures import approve, git
from knowledge.adapters.dsh.native_read import dispatch, bundle
from knowledge.core import (confluence, confluence_sync, context_profile, engineering_intelligence as ei,
                            engineering_records as er, feature_overlay as fo,
                            learning, operations, session_knowledge, semantic_index)
from knowledge.core.util import KnowledgeError, canonical_json
import test_k22_k28 as prior


class K37K39(unittest.TestCase):
    setUp=prior.RemainingFixture.setUp
    commit=prior.RemainingFixture.commit
    symbol_id=staticmethod(prior.RemainingFixture.symbol_id)
    analyzer_result=prior.RemainingFixture.analyzer_result
    build=prior.RemainingFixture.build
    term=prior.RemainingFixture.term
    decision=prior.RemainingFixture.decision

    def test_certified_unchanged_confluence_pending_and_changed(self):
        doc=document();src=confluence.register(self.store,doc)['source']
        quote=doc['content'].strip()
        analyze_page(self.store,src,[{'statement':quote,'quote':quote,'role':'requirement'}])
        meta={key:doc[key] for key in ('instance','page_id','version','title','url')}
        confluence_sync.observe(self.store,meta)
        def page_gaps():
            return [r for r in ei.gaps(self.store,max_items=100)['gaps'] if r['id']==src['identity']]
        self.assertTrue(any('disposition' in g['reason'] for g in page_gaps()),page_gaps())
        approve(self.store)
        self.assertEqual(confluence_sync.observe(self.store,meta)['action'],'SKIP')
        self.assertEqual(page_gaps(),[])
        # New version, unchanged bytes can reuse its certified coverage.
        confluence.register(self.store,document(version=2))
        self.assertEqual(page_gaps(),[])
        confluence.register(self.store,document(version=3,content='New requirement.'))
        self.assertTrue(any('certified analysis' in g['reason'] for g in page_gaps()),page_gaps())

    def test_only_current_active_terms_count(self):
        self.term(status='proposed')
        def absent():return bool(ei.gaps(self.store,'dictionary')['gaps'])
        self.assertTrue(absent())
        self.term(status='retired',expected=1)
        self.assertTrue(absent())
        doc=document();source=confluence.register(self.store,doc)['source']
        self.term('documented',source={**source,'quote':doc['content'].strip()})
        self.assertFalse(absent())
        confluence.register(self.store,document(version=2,content='Changed.'))
        self.assertTrue(absent())

    def test_cursors_traverse_freshness_and_details_and_bind_filters(self):
        counts=[];cursor=None
        with patch.object(ei,'MAX_CLAIM_FRESHNESS_CHECKS',2):
            while True:
                r=ei.gaps(self.store,cursor=cursor,max_items=1,max_bytes=20000)
                self.assertLessEqual(r['checked_claims'],2)
                counts.append(r['checked_claims'])
                self.assertEqual(r['claim_offset'],sum(counts[:-1]))
                if cursor is None:
                    first=r
                    self.assertGreater(r['remaining_gap_count'],0)
                    found=list(r['gaps']);detail=r['details_cursor']
                    while detail:
                        q=ei.gaps(self.store,cursor=detail,max_items=1)
                        self.assertEqual(q['next_cursor'],r['next_cursor'])
                        found+=q['gaps'];detail=q['details_cursor']
                    self.assertEqual(len(found),r['found_count'])
                    self.assertEqual(len({canonical_json(row) for row in found}),len(found))
                cursor=r['next_cursor']
                if not cursor:break
            self.assertEqual(sum(counts),first['total_confirmed_claims'])
            self.assertGreater(len(counts),1)
            self.assertEqual(r['unchecked_claims'],0)
            cursor=first['next_cursor']
            with self.assertRaisesRegex(KnowledgeError,'stale-gaps-cursor'):ei.gaps(self.store,'other',cursor=cursor)
            with self.assertRaisesRegex(KnowledgeError,'stale-gaps-cursor'):ei.gaps(self.store,cursor=cursor,target='net9.0')
            self.term()
            with self.assertRaisesRegex(KnowledgeError,'stale-gaps-cursor'):ei.gaps(self.store,cursor=cursor)
            fresh=ei.gaps(self.store)['next_cursor']
            (self.root/'Core/Source.cs').write_text('public class Changed {}')
            self.commit()
            with self.assertRaisesRegex(KnowledgeError,'stale-gaps-cursor'):ei.gaps(self.store,cursor=fresh)

    def test_semantic_rebuild_invalidates_page_even_without_database_change(self):
        with patch.object(ei,'MAX_CLAIM_FRESHNESS_CHECKS',2):
            cursor=ei.gaps(self.store)['next_cursor']
            self.build()
            with self.assertRaisesRegex(KnowledgeError,'stale-gaps-cursor'):ei.gaps(self.store,cursor=cursor)
            cursor=ei.gaps(self.store)['next_cursor']
            semantic_index.index_path(self.store).write_bytes(b'invalid sqlite')
            with self.assertRaisesRegex(KnowledgeError,'stale-gaps-cursor'):ei.gaps(self.store,cursor=cursor)
            self.assertTrue(any(g['kind']=='architecture' for g in ei.gaps(self.store)['gaps']))

    def test_overlay_two_pass_limit_and_changed_content(self):
        for i in range(4):(self.root/f'Probe{i}.cs').write_bytes(b'/'*4096)
        actual=fo.read_current;calls=[]
        def observed(root,path,limit):
            result=actual(root,path,limit);calls.append((path,limit,result[1]))
            return result
        with patch.object(fo,'MAX_BYTES_READ',4096),patch.object(fo,'read_current',side_effect=observed):
            r=fo.overlay(self.store,max_bytes=100000)
        self.assertEqual((r['read_bytes'],r['verification_read_bytes'],r['budget_skipped_count']),(4096,4096,3))
        self.assertEqual(len(calls),5)
        self.assertEqual(sum(c[2] for c in calls),8192)
        def mutate(root,path,limit):
            result=actual(root,path,limit)
            if result[1]:(root/path).write_bytes(b'+'*4096)
            return result
        with patch.object(fo,'MAX_BYTES_READ',4096),patch.object(fo,'read_current',side_effect=mutate):
            self.assertEqual(fo.overlay(self.store)['result'],'overlay-changed-during-read')

    def test_literal_batched_git_tree(self):
        paths=['A [literal].cs','B space.cs','C.cs']
        for p in paths:(self.root/p).write_text('public class Extra {}')
        rev=self.commit()
        actual=fo.git.git_process
        with patch.object(fo.git,'git_process',wraps=actual) as calls:
            result=fo.tree_blobs(self.root,rev,paths+['missing.cs'])
        self.assertEqual(calls.call_count,1)
        self.assertEqual(result,{p:git(self.root,'rev-parse',rev+':'+p).strip() for p in paths})

    def decision_record(self):
        data=self.decision();data['scope']=['project-wide']
        er.manage(self.store,{'action':'decision','id':'test-policy','expected_revision':0,'data':data})

    def test_omitted_decision_visible_in_native_bundle_and_standalone(self):
        self.decision_record()
        for i in range(6):
            operations.teach(self.root,f'NUnit test fixture task {i}',{'type':'user-message','id':f'session:{i}'})
        r=learning.project_rules(self.root,'NUnit',standalone=True)
        self.assertEqual(len(r['agent']),6)
        self.assertFalse(any(x['id'].startswith('decision:') for x in r['agent']))
        self.assertEqual(r['omitted_decisions']['agent'],1)
        self.assertEqual(r['rule_diagnostics']['agent']['potentially_overlapping_decisions'],1)
        self.assertEqual(r['rule_diagnostics']['agent']['omitted_decision_ids'],['test-policy'])
        result=json.loads(dispatch(self.root,{'tool':'knowledge_decisions','arguments':{'query':'test-policy'}}))
        self.assertEqual(result['decisions'][0]['id'],'test-policy')
        standalone=session_knowledge.rules(self.store,{'task':'NUnit'})
        self.assertEqual(standalone['rules_diagnostics']['omitted_decisions'],1)
        value=json.loads(bundle(self.root,{'tool':'knowledge_context','arguments':{'task':'NUnit'},'rules_task':'NUnit'}))
        self.assertEqual(value['rules_diagnostics'],standalone['rules_diagnostics'])
        self.assertLessEqual(len(canonical_json(r['agent']).encode()),3000)

    def test_new_relevant_decision_can_rank_ahead_and_new_roles(self):
        for i in range(6):
            operations.teach(self.root,f'NUnit fixture {i}',{'type':'user-message','id':f'session:{i}'})
        self.decision_record()
        r=learning.project_rules(self.root,'NUnit test VSTest',standalone=True)
        self.assertTrue(any(x['id'].startswith('decision:') for x in r['agent']),r)
        for role in ('testing','refactoring'):
            args={'task':'Core Source','role':role}
            def read(known=None):
                return json.loads(dispatch(self.root,{'tool':'knowledge_context','arguments':{**args,'known':known}}))
            first=read();self.assertTrue(first['claims'],first)
            fp=first['context_delivery']['fingerprints']
            self.assertTrue(read(fp)['context_delivery']['unchanged'])
            self.assertEqual(read()['claims'],first['claims'])
            self.assertEqual(first['context_delivery']['role'],role)


if __name__=='__main__':unittest.main()
