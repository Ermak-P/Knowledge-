"""R01–R03 acceptance tests: synthetic only, never production content."""
import unittest
from knowledge.server.domain import context
from knowledge.server.retrieval_diagnostics import trace, attach
from knowledge.shared.util import canonical_json, digest, KnowledgeError
from server_fixtures import record_addition
from retrieval_quality import validate_dataset, evaluate, compare, synthetic_fixture


class DiagnosticsTests(unittest.TestCase):
    def records(self):
        return record_addition('synthetic.a', 'Synthetic target', status='CONFIRMED')['records']

    def test_opt_in_trace_preserves_payload(self):
        records=self.records()
        source={'state':'captured','revision':'a'*40,'identity':'b'*64}
        request={'task':'target','max_bytes':1024}
        baseline=context(records,request,1,source,{'synthetic.a'})
        with trace(private=True) as t:
            actual=context(records,request,1,source,{'synthetic.a'})
            annotated=attach(actual,t,1024)
        self.assertEqual(actual,baseline)
        self.assertLessEqual(len(canonical_json(annotated).encode()),1024)
        self.assertNotIn('synthetic.a',canonical_json(t.public()))
        self.assertIn('byte_limit',t.counts)

    def test_missing_proof_rank_and_trust(self):
        records=self.records()
        records['evidence'].clear()
        with trace(private=True) as t:
            result=context(records,{'task':'target'},1,{'state':'missing'},set())
        self.assertEqual(result['claims'][0]['status'],'NEEDS_HUMAN_CONFIRMATION')
        self.assertEqual(t.counts['missing_proof'],1)
        self.assertEqual(t.counts['authority_downgrade'],1)
        self.assertIn('source_unavailable',t.counts)
        with trace() as t:
            context(records,{'task':'target','include_unconfirmed':False},1,{'state':'missing'},set())
        self.assertEqual(t.counts['authority_filtered'],1)

    def test_item_limit_and_delta(self):
        records=self.records()
        second=record_addition('synthetic.b','Synthetic target too')['records']
        for k in records:records[k]+=second[k]
        source={'state':'captured','revision':'a'*40,'identity':'b'*64}
        verified={'synthetic.a','synthetic.b'}
        with trace(private=True) as t:
            result=context(records,{'task':'target','max_items':1,'known':{}},1,source,verified)
        self.assertEqual(t.counts['item_limit'],1)
        known=result['context_delivery']['fingerprints']
        with trace(private=True) as t:
            result=context(records,{'task':'target','max_items':1,'known':known},1,source,verified)
        self.assertEqual(t.counts['delta_reused'],1)
        self.assertFalse(result['claims'])


class QualityTests(unittest.TestCase):
    def test_synthetic_dataset_and_or_groups(self):
        dataset, corpus=synthetic_fixture()
        validate_dataset(dataset)
        self.assertGreaterEqual(len(dataset['cases']),30)
        case=next(x for x in dataset['cases'] if len(x['required_evidence_groups'])>1)
        refs=[case['required_evidence_groups'][0][0]]
        row=evaluate(case,refs,refs)
        self.assertFalse(row['complete'])
        self.assertIn(row['delivered_recall'],(0.5,1/3))
        refs=[group[0] for group in case['required_evidence_groups']]
        self.assertTrue(evaluate(case,refs,refs)['complete'])

    def test_invalid_leak_and_revision(self):
        from copy import deepcopy
        dataset,_=synthetic_fixture()
        other=deepcopy(dataset)
        other['cases'][1]['question']=other['cases'][0]['question']
        with self.assertRaises(KnowledgeError):validate_dataset(other)
        other=deepcopy(dataset)
        other['cases'][0]['commit']='f'*40
        with self.assertRaises(KnowledgeError):validate_dataset(other)
        other=deepcopy(dataset)
        other['cases'][1]['case_id']=other['cases'][0]['case_id']
        with self.assertRaises(KnowledgeError):validate_dataset(other)

    def test_independent_git_locator_checks_committed_bytes(self):
        import hashlib
        import tempfile
        from pathlib import Path
        from server_fixtures import fixture,git
        from benchmark_retrieval_quality import verify_locators
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);fixture(root)
            commit=git(root,'rev-parse','HEAD');path='Core/ExternalManagement.cs'
            raw=(root/path).read_bytes()
            ref={'project':'p','commit':commit,'kind':'source','authority':'lexical-source',
                 'locator':{'path':path,'line':1,'content_hash':hashlib.sha256(raw).hexdigest()}}
            dataset={'projects':{'p':{'commit':commit}},'catalog':{'proof':ref}}
            verify_locators(dataset,None,{'p':tmp})
            (root/path).write_text('dirty checkout',encoding='utf-8')
            verify_locators(dataset,None,{'p':tmp})
            ref['locator']['content_hash']='0'*64
            with self.assertRaises(KnowledgeError):verify_locators(dataset,None,{'p':tmp})

    def test_sql_fixture_and_prefixed_source_hashes(self):
        import hashlib
        import tempfile
        from pathlib import Path
        from server_fixtures import git
        from benchmark_retrieval_quality_mssql import prepare_fixture
        from benchmark_retrieval_quality import verify_locators
        from retrieval_quality import source_ref, record_ref
        from knowledge.shared.record_schema import validate_records
        dataset, corpus=synthetic_fixture()
        project='SyntheticAlpha'
        records=corpus[project]
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            config=prepare_fixture(root,project,records)
            validate_records(records)
            commit=git(root,'rev-parse',config['ref'])
            proof=records['evidence'][0]
            raw=(root/proof['source']).read_bytes()
            self.assertEqual(proof['content_hash'],'sha256:'+hashlib.sha256(raw).hexdigest())
            locator=source_ref(project,commit,{'path':proof['source'],'line':1,
                                              'content_hash':proof['content_hash']})
            self.assertEqual(locator['locator']['content_hash'],hashlib.sha256(raw).hexdigest())
            class ExactLookup:
                def call(self,project,action,request):
                    return {'ok':True,'result':'found','lifecycle':'active','record':proof}
            verified={'projects':{project:{'commit':commit}},'catalog':{
                'source':locator,'proof':record_ref(project,commit,'evidence','active-evidence',proof)}}
            verify_locators(verified,ExactLookup(),{project:tmp})

    def test_compare_disallows_incompatible_runs(self):
        with self.assertRaises(KnowledgeError):
            compare({'dataset_digest':'a'},{'dataset_digest':'b'})


class IntegrationContracts(unittest.TestCase):
    def test_strict_filter_probe_opt_in_and_candidate_cap(self):
        from unittest.mock import patch
        from knowledge.server import indexes
        from knowledge.shared.record_schema import empty
        source={'state':'captured','revision':'a'*40,'identity':'b'*64}
        with patch.object(indexes,'record_subset',return_value=(empty(),{},{})), \
             patch.object(indexes,'claim_candidates',side_effect=[[],['advisory']]) as select:
            with trace() as t:indexes.context_subset(None,1,'target',False,source,diagnose=True)
            self.assertEqual(select.call_count,2)
            self.assertEqual(t.counts['no_sql_candidate'],1)
            self.assertEqual(t.counts['sql_authority_probe_match'],1)
            self.assertNotIn('advisory',canonical_json(t.public()))
        with patch.object(indexes,'record_subset',return_value=(empty(),{},{})), \
             patch.object(indexes,'claim_candidates',return_value=[]) as select:
            with trace(private=True) as t:indexes.context_subset(None,1,'target',False,source)
            self.assertEqual(select.call_count,1)
            self.assertEqual(t.counts['sql_authority_filter_active'],1)
        with trace() as t:
            context(empty(),{'task':'target'},1,source,set(),True)
        self.assertEqual(t.counts['candidate_cap_reached'],1)
        self.assertEqual(t.counts['no_ranked_claim'],1)

    def test_context_diagnostics_wire_budget_fallback_and_stale_hint(self):
        from unittest.mock import patch
        from knowledge.server.mssql import SqlServer
        from knowledge.shared.record_schema import empty
        db=SqlServer('synthetic',connect=lambda *args:None)
        source={'state':'captured','revision':'a'*40,'identity':'b'*64}
        observation={'path':'Fixture.cs','line':1,'content_hash':'c'*64,'statement':'x'*4000,'category':'test'}
        with patch.object(db,'source_status',return_value=source), \
             patch('knowledge.server.mssql.context_subset',return_value=(empty(),False)), \
             patch.object(db,'verified_ids',return_value=set()), \
             patch('knowledge.server.mssql.source_matches',return_value=[observation]):
            req={'task':'target','max_bytes':1024}
            baseline=db._read_context(None,1,req,1)
            with trace() as t:
                result=db._read_context(None,1,{**req,'retrieval_diagnostics':True,'expected_source_revision':'f'*40},1)
            self.assertEqual(t.counts['source_revision_mismatch'],1)
            self.assertEqual(t.counts['fallback_byte_limit'],1)
            self.assertEqual(result.get('claims'),baseline.get('claims'))
            self.assertLessEqual(len(canonical_json(result).encode()),1024)
            self.assertNotIn('Fixture.cs',canonical_json(result.get('retrieval_diagnostics',{})))

    def test_request_has_no_gold_and_grade_cannot_claim_wrong_delivery(self):
        from benchmark_retrieval_quality import request_for,apply_grades,template
        data,_=synthetic_fixture();case=data['cases'][0]
        request=request_for(case,True)
        for key in ('required_evidence_groups','expected_fact_ids','expected_answerability','catalog','case_id'):
            self.assertNotIn(key,request)
        local=template()
        self.assertEqual(len(local['cases']),100)
        self.assertEqual(sum(c['split']=='dev' for c in local['cases']),60)
        with self.assertRaises(KnowledgeError):validate_dataset(local)
        row=evaluate(case,[],[]);row.update(delivery_digest='a',output_digest='b')
        grade={'case_id':case['case_id'],'delivery_digest':'x','output_digest':'b','facts_correct':[],
               'contradiction_free':True,'grounded':False,'refused':True,'prompt_tokens':10,
               'total_tokens':20,'total_duration_ms':100}
        with self.assertRaises(KnowledgeError):
            apply_grades([row],[case],{'model_config':{'model':'synthetic'},'rows':[grade]})
        grade['delivery_digest']='a'
        apply_grades([row],[case],{'model_config':{'model':'synthetic'},'rows':[grade]})
        self.assertFalse(row['answer_correct'])
        self.assertTrue(row['false_refusal'])

    def test_contextvar_isolation_and_no_displacement(self):
        from concurrent.futures import ThreadPoolExecutor
        from knowledge.server import retrieval_diagnostics as diag
        def query(i):
            with trace() as t:
                diag.count('sample',i)
                return t.public()['counts']['sample']
        with ThreadPoolExecutor(max_workers=5) as pool:
            self.assertEqual(list(pool.map(query,range(20))),list(range(20)))
        self.assertIsNone(diag.active.get())
        value={'ok':True,'claims':['x'*980]}
        with trace() as t:
            diag.count('sample',10)
            budget=len(canonical_json(value).encode())
            self.assertEqual(attach(value,t,budget),value)


# Exercise the real read pipeline and the candidate probe on the same
# disposable integration database used by existing tests.
import os
@unittest.skipUnless(os.environ.get('KNOWLEDGE_TEST_MSSQL'),'requires disposable SQL Server')
class RetrievalSql(unittest.TestCase):
    def test_real_candidate_trace_and_diagnostic_compatibility(self):
        import uuid
        from knowledge.server.mssql import SqlServer
        db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL']);db.initialize()
        suffix=uuid.uuid4().hex;org='quality-'+suffix;project='quality-'+suffix
        author=db.provision(org,project,'author-'+suffix,'contributor')
        reviewer=db.provision(org,project,'reviewer-'+suffix,'reviewer')
        data=record_addition('synthetic.quality','SyntheticQualityIdentifier',status='INFERRED')['records']
        proposal=db.execute(author,project,'submit',{'expected_generation':0,'records':data})['id']
        db.execute(reviewer,project,'review',{'id':proposal,'decision':'approved'})
        request={'task':'SyntheticQualityIdentifier','include_unconfirmed':True}
        plain=db.execute(author,project,'context',request)
        with trace(private=True) as t:
            result=db.execute(author,project,'context',{**request,'retrieval_diagnostics':True})
        stats=result.pop('retrieval_diagnostics')
        self.assertEqual(result,plain)
        self.assertEqual(t.counts['sql_candidates'],1)
        self.assertEqual(t.candidates[0]['claim']['id'],'synthetic.quality')
        self.assertNotIn('synthetic.quality',canonical_json(stats))
        strict=db.execute(author,project,'context',{**request,'include_unconfirmed':False,'retrieval_diagnostics':True})
        self.assertEqual(strict['result'],'no-match')
        self.assertEqual(strict['retrieval_diagnostics']['counts']['sql_authority_scope_unavailable'],1)


if __name__=='__main__':unittest.main()
