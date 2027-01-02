"""Regression/contract tests for isolated R04/R05/R08 experiments."""
import unittest
from copy import deepcopy

from knowledge.server.indexes import MAX_TERMS, CANDIDATE_LIMIT
from knowledge.shared.util import canonical_json, digest, KnowledgeError
from retrieval_experiments import Corpus, Ranked, bounded_query, expanded_query, features, bm25_factor, idf, pack, pack_budget_coverage
from retrieval_experiment_fixtures import fixture
from server_fixtures import record_addition
from benchmark_retrieval_experiments import score_one, evaluate_fixture


def corpus(records, verified=None, project='Synthetic'):
    scope={'commit':digest(project)[:40],'source_identity':digest([project,'snapshot'])}
    return Corpus(project,scope,records,verified if verified is not None else
                  [x['id'] for x in records['claims']])


def records(*pairs):
    result={'claims':[],'evidence':[],'relationships':[]}
    for key,statement in pairs:
        patch=record_addition(key,statement)['records']
        for k in result:result[k].extend(patch[k])
    return result


class IdentifierTests(unittest.TestCase):
    def test_expanded_identifiers_retain_full_names(self):
        counts,order=features('My.XMLReaderFactory<T> TestCase8137_ValidateParcel ОбъёмПартии')
        for term in ('my.xmlreaderfactory','xmlreaderfactory','xml','reader','factory','t',
                     'testcase8137_validateparcel','test','case','8137','validate','parcel',
                     'объёмпартии','объём','партии'):
            self.assertIn(term,counts)
        self.assertEqual(order[0],'my.xmlreaderfactory')
        self.assertEqual(features('XMLParser XMLParser')[0]['xml'],2)

    def test_query_cap_with_whole_terms_first_and_stable_order(self):
        q='ImportantTypeName '+' '.join('ordinary'+str(i) for i in range(500))
        terms=expanded_query(q)
        self.assertEqual(len(terms),MAX_TERMS)
        self.assertEqual(terms[0],'importanttypename')
        self.assertEqual(terms,expanded_query(q))
        self.assertEqual(len(set(terms)),len(terms))

    def test_late_identifier_cannot_bypass_query_cap(self):
        c=corpus(records(('a','head'),('z','head LateBoostToken')))
        task='head '+' '.join(f'x{i}' for i in range(MAX_TERMS-1))
        late=task+' LateBoostToken'
        self.assertEqual(bounded_query(task),bounded_query(late))
        for mode in ('split','idf','bm25'):
            self.assertEqual(c.rank({'task':task},mode),c.rank({'task':late},mode))

    def test_candidate_stage_is_broad_rank_stage_guards_full_names(self):
        c=corpus(records(('a','RealNamespace.ParcelStore.ReadAsync'),
                         ('b','ArchiveRenewalTimer'),('z','ArchiveTimer')))
        for query in ('MissingNamespace.ParcelStore.ReadAsync','NonexistentArchiveTimer'):
            req={'task':query}
            self.assertTrue(c.experimental_candidates(req))
            for mode in ('split','idf','bm25'):
                self.assertFalse(c.rank(req,mode))
        req={'task':'ArchiveRenewalTimer'}
        self.assertEqual({r.id for r in c.experimental_candidates(req)},{'b','z'})
        self.assertEqual([r.id for r in c.rank(req,'idf')],['b'])

    def test_underscore_aliases_and_multiple_identifiers(self):
        c=corpus(records(('a','TestCase8137_ValidateParcel'),('b','ArchiveWriter'),('z','ArchiveReader'),('x','manifest authorization')))
        for mode in ('split','idf','bm25'):
            self.assertEqual([r.id for r in c.rank({'task':'TestCase8137 ValidateParcel'},mode)],['a'])
            self.assertEqual({r.id for r in c.rank({'task':'ArchiveWriter ArchiveReader'},mode)},{'b','z'})
            self.assertEqual({r.id for r in c.rank({'task':'ArchiveWriter manifest authorization'},mode)},{'b','x'})
            self.assertFalse(c.rank({'task':'MissingArchiveWriter manifest authorization'},mode))

    def test_exact_shortlist_priority_and_cap_metadata_after_guard(self):
        r=records(*[(f'synthetic.{i:04}','Archive Timer') for i in range(CANDIDATE_LIMIT+10)],
                  ('z.exact','ArchiveRenewalTimer'))
        c=corpus(r)
        req={'task':'ArchiveRenewalTimer'}
        shortlist=c.experimental_candidates(req)
        self.assertEqual(len(shortlist),CANDIDATE_LIMIT)
        self.assertEqual(shortlist[0].id,'z.exact')
        ranked=c.rank(req,'bm25',candidates=shortlist)
        self.assertEqual([x.id for x in ranked],['z.exact'])
        response,_=pack(c,ranked,req,candidate_limit=True)
        self.assertTrue(response['diagnostics']['candidate_limit'])
        self.assertEqual([x['id'] for x in response['claims']],['z.exact'])

    def test_candidate_loss_metrics_observe_guard_separately(self):
        data,corpora=fixture()
        case=deepcopy(next(x for x in data['cases'] if x['case_id'].endswith('-anchored-context')))
        # This mixed question has known standalone context, but no verified
        # identifier anchor. The conservative guard may withhold it. Report
        # the lost relevant group as rank-stage loss, not as candidate loss.
        case['question']='MissingCheckpointWriter manifest checkpoint authorization'
        case['required_evidence_groups']=case['required_evidence_groups'][1:]
        case['expected_fact_ids']=case['expected_fact_ids'][1:]
        row=score_one(data,corpora[case['project']],case,'split')
        self.assertGreater(row['candidate_count'],row['ranked_count'])
        self.assertEqual(row['candidate_recall'],1)
        self.assertEqual(row['ranked_recall'],0)
        self.assertEqual(row['stage_group_losses']['candidate_not_ranked'],1)

    def test_exact_identifier_wins_over_components(self):
        c=corpus(records(('a.decoy','Archive Renewal Timer'),('z.exact','ArchiveRenewalTimer')))
        req={'task':'ArchiveRenewalTimer'}
        for mode in ('split','idf','bm25'):
            self.assertEqual(c.rank(req,mode)[0].id,'z.exact')
        self.assertEqual(c.baseline({'task':'Archive Renewal Timer'})['claims'][0]['id'],'a.decoy')

    def test_split_recall_regression_fixture_and_exact_queries(self):
        dataset,corpora=fixture()
        for case in dataset['cases']:
            if case['category']!='exact':
                continue
            c=corpora[case['project']]
            base=score_one(dataset,c,case,'baseline')
            variant=score_one(dataset,c,case,'split')
            self.assertTrue(variant['complete'],case['case_id'])
            self.assertGreaterEqual(variant['delivered_recall'],base['delivered_recall'])

    def test_path_before_candidate_cap_and_deterministic_tie(self):
        r=records(*[(f'synthetic.{i:04}','CommonToken') for i in range(CANDIDATE_LIMIT+10)])
        last=r['evidence'][-1]
        last.update(source='Selected.cs',location='Selected.cs#L1')
        c=corpus(r)
        req={'task':'CommonToken','source_paths':['Selected.cs']}
        ranked=c.rank(req,'split')
        self.assertEqual(len(ranked),CANDIDATE_LIMIT)
        self.assertEqual(ranked[0].id,r['claims'][-1]['id'])
        self.assertEqual(ranked,c.rank(req,'split'))


class WeightTests(unittest.TestCase):
    def test_real_tf_length_and_project_local_df(self):
        a=corpus(records(('a','rare rare'),('b','common rare filler filler filler'),('c','common')))
        b=corpus(records(('a','rare'),('b','rare'),('c','rare')),project='Other')
        self.assertEqual(a.df['rare'],2)
        self.assertEqual(b.df['rare'],3)
        self.assertEqual(a.counts['a']['rare'],2)
        self.assertGreater(idf(10,1),idf(10,9))
        self.assertGreater(bm25_factor(2,5,5),bm25_factor(1,5,5))
        self.assertGreater(bm25_factor(1,3,5),bm25_factor(1,10,5))
        with self.assertRaises(KnowledgeError):idf(10,11)

    def test_bm25_length_and_tf_contrast_under_id_permutation(self):
        for task,good,bad in (('amber','amber routing','amber '+'filler '*50),
                              ('violet','violet violet violet','violet one two three')):
            for target,decoy in (('a','z'),('z','a')):
                c=corpus(records((target,good),(decoy,bad)))
                request={'task':task}
                plain=c.rank(request,'idf')
                self.assertAlmostEqual(plain[0].score,plain[1].score)
                self.assertEqual(plain[0].id,'a')
                self.assertEqual(c.rank(request,'bm25')[0].id,target)

    def test_strict_scope_before_cap(self):
        r=records(*[(f'advisory.{i:04}','SharedToken') for i in range(CANDIDATE_LIMIT+10)],
                  ('verified.last','SharedToken'))
        c=corpus(r,verified={'verified.last'})
        ranked=c.rank({'task':'SharedToken','include_unconfirmed':False},'idf')
        self.assertEqual([x.id for x in ranked],['verified.last'])
        response,_=pack(c,ranked,{'task':'SharedToken','include_unconfirmed':False})
        self.assertEqual(response['claims'][0]['status'],'CONFIRMED')

    def test_scope_and_advisory_do_not_gain_authority(self):
        a=corpus(records(('same.id','AlphaPrivateToken')),verified=set(),project='Alpha')
        b=corpus(records(('same.id','BetaPrivateToken')),project='Beta')
        # Component overlap may find a shortlist hit, but must not establish a foreign identifier.
        foreign_query={'task':'BetaPrivateToken'}
        own,_=pack(a,a.rank(foreign_query,'split'),foreign_query)
        self.assertFalse(own['claims'])
        self.assertTrue(a.experimental_candidates(foreign_query))
        self.assertFalse(a.rank({'task':'CobaltZygomatic'},'split'))
        other,_=pack(b,b.rank({'task':'AlphaPrivateToken'},'split'),{'task':'AlphaPrivateToken'})
        self.assertFalse(other['claims'])
        response,_=pack(a,a.rank({'task':'AlphaPrivateToken'},'split'),{'task':'AlphaPrivateToken'})
        self.assertEqual(response['claims'][0]['status'],'NEEDS_HUMAN_CONFIRMATION')
        self.assertIsNone(response['claims'][0]['last_verified'])
        strict={'task':'AlphaPrivateToken','include_unconfirmed':False}
        self.assertFalse(a.rank(strict,'split'))
        stale_ranked=a.rank({'task':'AlphaPrivateToken'},'split')
        strict_response,loss=pack(a,stale_ranked,strict)
        self.assertFalse(strict_response['claims'])
        self.assertEqual(loss['authority_filtered'],1)


class BundleTests(unittest.TestCase):
    def test_greedy_can_recover_multi_source_without_extending_budget(self):
        data,corpora=fixture()
        case=next(x for x in data['cases'] if x['case_id'].endswith('-pack'))
        c=corpora[case['project']]
        legacy=score_one(data,c,case,'idf')
        alternate=score_one(data,c,case,'idf-budget-coverage')
        self.assertFalse(legacy['complete'])
        self.assertTrue(alternate['complete'])
        self.assertEqual(legacy['candidate_recall'],alternate['candidate_recall'])
        self.assertLessEqual(alternate['response_bytes'],case['request']['max_bytes'])

    def test_greedy_preserves_feasible_exact_bundle_under_byte_pressure(self):
        r=records(('good','ArchiveRenewalTimer'),('other','ArchiveTimer cache'),
                  ('third','RenewalTimer policy'))
        r['evidence'][0]['description']='x'*1400
        c=corpus(r)
        req={'task':'ArchiveRenewalTimer','max_items':3,'max_bytes':2700}
        # Explicitly feed a broad ranked list to exercise the packer itself,
        # independent of the exact-identifier filter in the experimental ranker.
        ranked=[Ranked('good',4.05,frozenset({'archive','renewal','timer','archiverenewaltimer'}),False,1),
                Ranked('other',0.60,frozenset({'archive','timer'}),False),
                Ranked('third',0.60,frozenset({'renewal','timer'}),False)]
        plain,_=pack(c,ranked,req)
        greedy,loss=pack(c,ranked,req,coverage=True)
        gated,gated_loss=pack_budget_coverage(c,ranked,req)
        self.assertEqual([x['id'] for x in gated['claims']],['good'])
        self.assertEqual(gated_loss['budget_repack'],1)
        self.assertEqual([x['id'] for x in plain['claims']],['good'])
        self.assertEqual([x['id'] for x in greedy['claims']],['good'])
        self.assertGreater(loss['byte_limit'],0)
        self.assertLessEqual(len(canonical_json(greedy).encode()),req['max_bytes'])

    def test_impossible_item_limit_not_bypassed(self):
        data,corpora=fixture()
        case=next(x for x in data['cases'] if x['case_id'].endswith('-pack-impossible'))
        for mode in ('baseline-coverage','idf-coverage','idf-budget-coverage','bm25-budget-coverage'):
            row=score_one(data,corpora[case['project']],case,mode)
            self.assertFalse(row['complete'])
            self.assertLessEqual(row['delivered_claims'],1)

    def test_deduplicate_shared_proof_and_reject_missing_inactive(self):
        r=records(('a','SharedToken one'),('b','SharedToken two'),('c','SharedToken three'))
        proof=r['evidence'][0]
        r['claims'][1]['evidence']=[proof['id']]
        proof['substantiates'].append('b')
        r['evidence'][2]['status']='inactive'
        c=corpus(r)
        req={'task':'SharedToken','max_bytes':16000}
        result,loss=pack(c,c.rank(req,'split'),req,coverage=True)
        self.assertEqual({x['id'] for x in result['claims']},{'a','b'})
        self.assertEqual([x['id'] for x in result['evidence']],[proof['id']])
        self.assertEqual(loss['missing_or_inactive_proof'],1)

    def test_small_budget_no_split_and_exact_delta_fingerprint(self):
        r=records(('a','SharedToken one'))
        r['evidence'][0]['description']='x'*3000
        c=corpus(r)
        small={'task':'SharedToken','max_bytes':1024}
        response,loss=pack(c,c.rank(small,'split'),small,coverage=True)
        self.assertFalse(response['claims'])
        self.assertFalse(response['evidence'])
        self.assertLessEqual(len(canonical_json(response).encode()),1024)
        self.assertEqual(loss['byte_limit'],1)
        big={'task':'SharedToken','known':{},'max_bytes':16000}
        ranked=c.rank(big,'split')
        result,_=pack(c,ranked,big,coverage=True)
        known=result['context_delivery']['fingerprints']
        same,_=pack(c,ranked,{**big,'known':known},coverage=True)
        self.assertFalse(same['claims'])
        self.assertEqual(len(same['context_delivery']['unchanged']),1)
        wrong,_=pack(c,ranked,{**big,'known':{'a':'0'*64}},coverage=True)
        self.assertEqual(len(wrong['claims']),1)
        with self.assertRaises(KnowledgeError):
            pack(c,ranked,{**big,'known':{'a':'invalid'}},coverage=True)
        conflict=deepcopy(r)
        conflict['claims'][0]['conflicts_with']=['unresolved']
        conflicting=corpus(conflict)
        v,_=pack(conflicting,conflicting.rank(big,'split'),big,coverage=True)
        same,_=pack(conflicting,conflicting.rank(big,'split'),
                    {**big,'known':v['context_delivery']['fingerprints']},coverage=True)
        self.assertEqual(len(same['claims']),1)

    def test_report_comparisons_and_no_runtime_mutation(self):
        report=evaluate_fixture(repeat=1)
        self.assertEqual(report['cases'],len(fixture()[0]['cases']))
        self.assertEqual(report['sql_shadow']['status'],'not-run')
        self.assertIsNone(report['model_accuracy'])
        self.assertEqual(report['qualification'],'synthetic-offline-experiment-not-production')
        self.assertEqual(report['paired']['baseline -> split']['candidate_recall']['regressed'],0)
        for mode in ('split','idf','bm25','idf-coverage','idf-budget-coverage','bm25-budget-coverage'):
            self.assertEqual(report['rankers'][mode]['summary']['negative_retrieval_empty']['mean'],1)
        self.assertGreater(report['rankers']['split']['summary']['candidate_count'],
                           report['rankers']['split']['summary']['ranked_count'])
        data,corpora=fixture()
        case=next(x for x in data['cases'] if x['case_id'].endswith('-pack'))
        c=corpora[case['project']]
        from benchmark_retrieval_quality import request_for
        req=request_for(case,False)
        before=digest(c.baseline(req))
        records_before=digest(c.subset(list(c.claims)))
        score_one(data,c,case,'idf-budget-coverage')
        self.assertEqual(digest(c.baseline(req)),before)
        self.assertEqual(digest(c.subset(list(c.claims))),records_before)


if __name__=='__main__':unittest.main()
