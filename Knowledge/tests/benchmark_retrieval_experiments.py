"""Offline R04/R05/R08 comparisons on independently labelled synthetic cases.

Optional SQL shadow check uses only local temporary tables on the disposable
KnowledgeQualityTest SQL database; never seeds or migrates the real schema.
"""
import argparse
from collections import Counter
import math
import os
import statistics
import time

from benchmark_retrieval_quality import request_for, write_json
from retrieval_experiment_fixtures import fixture
from retrieval_experiments import bounded_query, pack, RANKERS, Ranked, experimental_order, guarded_candidates, pack_budget_coverage
from retrieval_quality import compare, evaluate, identify, observed_refs, summarize
from knowledge.server.indexes import CANDIDATE_LIMIT
from knowledge.server.domain import source_hints
from knowledge.shared.util import canonical_json, digest, require, KnowledgeError

VARIANTS = ('baseline','split','idf','bm25','baseline-coverage','idf-coverage','idf-budget-coverage','bm25-budget-coverage')
PAIRS = (('baseline','split'),('split','idf'),('split','bm25'),('idf','bm25'),
         ('baseline','idf'),('baseline','bm25'),
         ('baseline','baseline-coverage'),('idf','idf-coverage'),('idf','idf-budget-coverage'),('bm25','bm25-budget-coverage'),
         ('idf-budget-coverage','bm25-budget-coverage'))


def refs_for(corpus, case, ids):
    return observed_refs(case,{'ok':True,'claims':[corpus.effective(i) for i in ids],
                              'evidence':corpus.subset(ids)['evidence'],'source':corpus.source})


def score_one(dataset, corpus, case, variant):
    req = request_for(case,False)
    mode = variant.removesuffix('-budget-coverage').removesuffix('-coverage')
    start = time.perf_counter()
    if variant=='baseline':
        candidate_ids=corpus.baseline_candidates(req)
        response=corpus.baseline(req,ids=candidate_ids)
        losses={}
        elapsed=(time.perf_counter()-start)*1000
        # Diagnostic rank reconstruction is outside the measurement.
        ranked=corpus.rank(req,mode,candidates=candidate_ids)
    else:
        query=bounded_query(req['task'])
        if mode=='baseline':
            candidate_ids=corpus.baseline_candidates(req)
            ranked=corpus.rank(req,mode,candidates=candidate_ids,query=query)
        else:
            candidates=corpus.experimental_candidates(req,query)
            candidate_ids=[r.id for r in candidates]
            ranked=corpus.rank(req,mode,candidates=candidates,query=query)
        cap_reached=len(candidate_ids)==CANDIDATE_LIMIT
        if variant.endswith('-budget-coverage'):
            response,losses=pack_budget_coverage(corpus,ranked,req,candidate_limit=cap_reached)
        else:
            response,losses=pack(corpus,ranked,req,coverage=variant.endswith('-coverage'),candidate_limit=cap_reached)
        elapsed=(time.perf_counter()-start)*1000
    size=len(canonical_json(response).encode())
    require(response['ok'] and size<=req['max_bytes'],'experiment-invalid-response')
    refs=observed_refs(case,response)
    delivered=identify(refs,dataset['catalog'])
    candidates=identify(refs_for(corpus,case,candidate_ids),dataset['catalog'])
    rank_refs=identify(refs_for(corpus,case,[r.id for r in ranked]),dataset['catalog'])
    row=evaluate(case,candidates,delivered)
    rank=evaluate(case,rank_refs,rank_refs)
    row['ranked_recall']=rank['delivered_recall']
    row['stage_group_losses']={
        'missing_at_candidate_stage':sum(not x for x in row['candidate_group_matches']),
        'candidate_not_ranked':sum(x and not y for x,y in zip(row['candidate_group_matches'],rank['group_matches'])),
        'ranked_not_delivered':sum(x and not y for x,y in zip(rank['group_matches'],row['group_matches']))}
    # Proof is the first required evidence; a claim+proof bundle has its own
    # position. Do not silently change the R01 evidence-unit Hit@1 definition.
    bundles=[c['id'] for c in response['claims']]
    expected_proofs={key for group in case['required_evidence_groups'] for key in group}
    delivered_proofs={e['id'] for e in response['evidence']}
    proof_rank=next((i for i,c in enumerate(response['claims'],1)
                     if c['id']+'.evidence' in expected_proofs and
                     all(p in delivered_proofs for p in c['evidence'])),None)
    row.update(bundle_hit_at_1=proof_rank==1 if row['answerable'] else None,
               bundle_mrr=(1/proof_rank if proof_rank else 0) if row['answerable'] else None,
               response_bytes=size,latency_ms=elapsed,packing_losses=losses,
               delivery_digest=digest(refs),delivered_claims=len(bundles),
               candidate_count=len(candidate_ids),ranked_count=len(ranked))
    require(all(i in corpus.claims for i in bundles),'experiment-cross-project')
    require(all(p in corpus.evidence for p in delivered_proofs),'experiment-foreign-proof')
    require(all(c['status']!='CONFIRMED' or c['id'] in corpus.verified for c in response['claims']),
            'experiment-authority-increase')
    return row


def summary(rows):
    out=summarize(rows)
    for k in ('bundle_hit_at_1','bundle_mrr'):
        values=[r[k] for r in rows if r[k] is not None]
        out[k]={'n':len(values),'mean':statistics.mean(values) if values else None}
    out['stage_group_losses']={k:sum(r['stage_group_losses'][k] for r in rows)
                               for k in rows[0]['stage_group_losses']} if rows else {}
    out['packing_losses']=dict(sum((Counter(r['packing_losses']) for r in rows),Counter()))
    out['candidate_count']=sum(r['candidate_count'] for r in rows)
    out['ranked_count']=sum(r['ranked_count'] for r in rows)
    return out


def evaluate_fixture(repeat=3):
    dataset,corpora=fixture()
    common={'dataset_digest':digest(dataset),'split':'dev','mode':'retrieval-only',
            'transport':'offline-experiment','model_config_digest':None,
            'evaluation_config_digest':digest([request_for(c,False) for c in dataset['cases']]),
            'runner_config':{'repeat':repeat},'project_scopes':dataset['projects'],'profiles':[]}
    reports={}
    for variant in VARIANTS:
        batches=[]
        for _ in range(repeat):
            batches.append([score_one(dataset,corpora[c['project']],c,variant) for c in dataset['cases']])
        rows=batches[0]
        require(all([r['delivery_digest'] for r in b]==[r['delivery_digest'] for r in rows]
                    for b in batches),'experiment-nondeterministic-results')
        for i,row in enumerate(rows):
            row['latency_ms']=statistics.median(b[i]['latency_ms'] for b in batches)
        reports[variant]={**common,'rows':rows,'summary':summary(rows),
                          'multi_source':summary([r for r in rows if r['multi_source']]),
                          'per_category':{k:summary([r for r in rows if r['category']==k])
                                          for k in sorted({r['category'] for r in rows})}}
    paired={a+' -> '+b:compare(reports[a],reports[b]) for a,b in PAIRS}
    return {'version':2,'qualification':'synthetic-offline-experiment-not-production',
            'dataset_digest':common['dataset_digest'],'cases':len(dataset['cases']),
            'rankers':reports,'paired':paired,
            'sql_shadow':{'status':'not-run'},
            'model_accuracy':None,'production_sql_latency':None,
            'decision':'experimental-only; no default or production schema change'}


def sql_shadow():
    """Verify actual SQL math against the offline ranker, not runtime latency.

    N/DF/dl and TF are populated from the same frozen, project-scoped synthetic
    corpus. The connection owns temporary tables only; no persistent writes.
    """
    from knowledge.server.mssql import SqlServer
    ds,corpora=fixture()
    db=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL_QUALITY'])
    comparisons=0
    with db.transaction() as c:
        require(c.execute('SELECT DB_NAME()').fetchone()[0]=='KnowledgeQualityTest',
                'experiment-not-disposable-db')
        c.execute('CREATE TABLE #rq_docs(id nvarchar(300) COLLATE Latin1_General_100_BIN2 PRIMARY KEY, dl int NOT NULL)')
        c.execute('CREATE TABLE #rq_terms(term binary(32) NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL, tf int NOT NULL, PRIMARY KEY(term,id))')
        c.execute('CREATE TABLE #rq_query(term binary(32) PRIMARY KEY)')
        for project,corpus in corpora.items():
            c.execute('DELETE FROM #rq_terms; DELETE FROM #rq_docs;')
            c.executemany('INSERT INTO #rq_docs(id,dl) VALUES(?,?)',list(corpus.lengths.items()))
            c.executemany('INSERT INTO #rq_terms(term,id,tf) VALUES(?,?,?)',
                          [(bytes.fromhex(digest(t)),i,tf) for i,counts in corpus.counts.items() for t,tf in counts.items()])
            stats=c.execute('SELECT COUNT_BIG(*),AVG(CONVERT(float,dl)) FROM #rq_docs').fetchone()
            require(stats[0]==corpus.n and math.isclose(stats[1],corpus.avgdl),'experiment-sql-corpus-mismatch')
            for case in (x for x in ds['cases'] if x['project']==project):
                req=request_for(case,False)
                query=bounded_query(req['task'])
                c.execute('DELETE FROM #rq_query')
                if query.terms:
                    c.executemany('INSERT INTO #rq_query(term) VALUES(?)',[(bytes.fromhex(digest(t)),) for t in query.terms])
                # Fixed expressions; no user-controlled SQL. DF computed only
                # for queried terms, against the entire active project corpus.
                raw=c.execute("""WITH df AS (
                    SELECT t.term, COUNT_BIG(*) df FROM #rq_terms t JOIN #rq_query q ON q.term=t.term GROUP BY t.term
                ), weights AS (
                    SELECT t.id,t.tf,d.dl,LOG(1.0+(? - CONVERT(float,df.df)+0.5)/(CONVERT(float,df.df)+0.5)) w
                    FROM #rq_terms t JOIN df ON df.term=t.term JOIN #rq_docs d ON d.id=t.id
                )
                SELECT id, COUNT_BIG(*), SUM(w),
                    SUM(w*tf*2.2/(tf+1.2*(0.25+0.75*dl/?)))
                FROM weights GROUP BY id""",corpus.n,corpus.avgdl).fetchall()
                scores={i:(float(overlap),float(weighted),float(bm25)) for i,overlap,weighted,bm25 in raw}
                paths=set(source_hints(req))
                # SQL computes the independent lexical shortlist from overlap.
                # Shared path/name policy is applied on both paths; it is not
                # a separate SQL implementation of the exact-name guard.
                actual=[]
                for i in corpus.eligible(req):
                    path=bool(paths & corpus.evidence_paths(i))
                    if i in scores or path:
                        exact=corpus.exact_count(i,query)
                        matched=frozenset(set(query.terms) & corpus.counts[i].keys())
                        require(len(matched)==scores.get(i,(0,0,0))[0],'experiment-sql-overlap-parity')
                        actual.append(Ranked(i,len(matched)+2*exact+128*path,matched,path,exact))
                shortlisted=sorted(actual,key=experimental_order)[:CANDIDATE_LIMIT]
                expected_candidates=corpus.experimental_candidates(req,query)
                require([(r.id,r.score) for r in shortlisted]==[(r.id,r.score) for r in expected_candidates],
                        'experiment-sql-candidate-parity')
                for pos,mode in enumerate(RANKERS[1:]):
                    actual=[]
                    for r in guarded_candidates(query,shortlisted):
                        value=scores.get(r.id,(0,0,0))[pos]+2*r.exact_matches+128*r.path_match
                        actual.append(Ranked(r.id,value,frozenset(),r.path_match,r.exact_matches))
                    ordered=sorted(actual,key=experimental_order)
                    expected=corpus.rank(req,mode,candidates=expected_candidates,query=query)
                    require(len(ordered)==len(expected) and all(a.id==b.id and a.path_match==b.path_match and
                            a.exact_matches==b.exact_matches and math.isclose(a.score,b.score,rel_tol=1e-10,abs_tol=1e-10)
                            for a,b in zip(ordered,expected)),
                            'experiment-sql-score-parity')
                    comparisons+=1
    return {'status':'passed','comparisons':comparisons,'qualification':'synthetic-temp-table-SQL-math-only'}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output',required=True)
    parser.add_argument('--sql-check',action='store_true')
    args=parser.parse_args()
    report=evaluate_fixture()
    if args.sql_check:
        report['sql_shadow']=sql_shadow()
    write_json(args.output,report)
    summary_only={mode:{k:r['summary'][k] for k in ('candidate_recall','delivered_recall','complete','bundle_hit_at_1','bundle_mrr','response_bytes','stage_group_losses','negative_retrieval_empty')}
                  for mode,r in report['rankers'].items()}
    print('RETRIEVAL_EXPERIMENT_SUMMARY '+canonical_json({'qualification':report['qualification'],'cases':report['cases'],
                                                         'rankers':summary_only,'multi_source':{m:r['multi_source']['complete'] for m,r in report['rankers'].items()},'sql_shadow':report['sql_shadow']}))


if __name__=='__main__':
    try:main()
    except Exception as error:
        raise SystemExit('Retrieval experiment failed: '+(error.code if isinstance(error,KnowledgeError) else type(error).__name__)) from None
