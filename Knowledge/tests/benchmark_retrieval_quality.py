"""Opt-in R01–R03 runner. No writes to Knowledge; no gold in RPCs.

Run from Knowledge/ with PYTHONPATH=src (or the installed package).
The synthetic assembly pilot is NOT an MSSQL or IPM/UMUH baseline.
"""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import time
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, HTTPRedirectHandler
from knowledge.shared import read_metrics
from knowledge.shared.trust import effective_claim
from knowledge.shared.util import canonical_json, digest, loads, require, KnowledgeError
from knowledge.server import retrieval_diagnostics as rd
from knowledge.server.domain import context
from retrieval_quality import (ACTIONS, validate_dataset, synthetic_fixture, evaluate, observed_refs,
                               identify, summarize, compare, record_ref, source_ref, percentile)


def read_json(path):return loads(Path(path).read_text(encoding='utf-8'))


def write_json(path,value):
    # Reports are explicitly local and exclusive: avoid overwriting a sealed
    # holdout or baseline accidentally. No prompt, credentials or payloads.
    with open(path,'x',encoding='utf-8',newline='\n') as f:
        json.dump(value,f,ensure_ascii=False,indent=2,allow_nan=False);f.write('\n')


def token_for(project):
    mapping=loads(os.environ.get('KNOWLEDGE_QUALITY_TOKENS','{}'))
    require(isinstance(mapping,dict),'quality-invalid-token-map')
    token=mapping.get(project,os.environ.get('KNOWLEDGE_TOKEN'))
    require(isinstance(token,str) and 0<len(token)<=256,'quality-missing-token')
    return token


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None


class Http:
    name='http'
    def __init__(self,url):
        u=urlsplit(url)
        require(not u.username and not u.password and not u.query and not u.fragment and u.hostname
                and (u.scheme=='https' or (u.scheme=='http' and u.hostname in ('localhost','127.0.0.1','::1'))),
                'quality-insecure-url')
        self.url=url.rstrip('/')+'/v1/rpc'
    def call(self,project,action,request):
        require(action in ACTIONS|{'status','lookup','document_get'},'quality-invalid-read-action')
        body=canonical_json(dict(project=project,action=action,request=request)).encode()
        with build_opener(NoRedirect()).open(Request(self.url,data=body,headers={
                'Authorization':'Bearer '+token_for(project),'Content-Type':'application/json'}),timeout=45) as f:
            raw=f.read(2*1024*1024+1)
        require(len(raw)<=2*1024*1024,'quality-response-too-large')
        return loads(raw.decode('utf-8'))


class Sql:
    name='sql'
    def __init__(self,dsn):
        from knowledge.server.mssql import SqlServer
        self.db=SqlServer(dsn,snapshot_reads=os.environ.get('KNOWLEDGE_SNAPSHOT_READS')=='1')
        self.db.check_schema()  # Never initialize/upgrade/seed an operator DB.
    def call(self,project,action,request):
        require(action in ACTIONS|{'status','lookup','document_get'},'quality-invalid-read-action')
        return self.db.execute(token_for(project),project,action,request)


class Synthetic:
    name='synthetic-assembly'
    def __init__(self,dataset,corpus):self.dataset=dataset;self.corpus=corpus
    def call(self,project,action,request):
        scope=self.dataset['projects'][project]
        source={'state':'captured','revision':scope['commit'],'identity':scope['source_identity']}
        if action=='status':return {'ok':True,'generation':1,'source':source}
        require(action=='context','quality-synthetic-context-only')
        records=self.corpus[project]
        verified={x['id'] for x in records['claims']}
        # Exercise the actual final-stage ranker, not a second implementation
        # of SQL term selection. Candidate recall intentionally unavailable.
        value=context(records,request,1,source,verified)
        return rd.attach(value,rd.active.get(),request.get('max_bytes',16000)) if request.get('retrieval_diagnostics') else value


def request_for(case,enable_diagnostics):
    request=dict(case['request'])
    action=case['action']
    if action in ('context','source_context','document_search'):request['task']=case['question']
    else:
        request.setdefault('query',case['question'])
        if action in ('symbols','impact','tests','architecture'):
            request.setdefault('target',case['target']);request.setdefault('configuration',case['configuration'])
    if action=='context' and enable_diagnostics:
        request['retrieval_diagnostics']=True;request['expected_source_revision']=case['commit']
    return request


def stamp(adapter,project,scope):
    current=adapter.call(project,'status',{})
    source=current.get('source',{})
    require(current.get('ok') and source.get('state')=='captured'
            and source.get('revision')==scope['commit'] and source.get('identity')==scope['source_identity']
            and type(current.get('generation')) is int,'quality-snapshot-not-current')
    return current['generation'],source['identity']


def verify_locators(dataset,adapter,roots):
    """Check independent gold bindings, not search hits. Unindexed source can
    still be an expected evidence group. Expert review remains necessary."""
    require(isinstance(roots,dict) and set(dataset['projects'])<=set(roots),'quality-missing-source-root')
    for project,scope in dataset['projects'].items():
        result=subprocess.run(['git','-C',roots[project],'rev-parse',scope['commit']+'^{commit}'],
                              capture_output=True,text=True,timeout=30,check=True)
        require(result.stdout.strip()==scope['commit'],'quality-git-revision-mismatch')
    for ref in dataset['catalog'].values():
        project,kind,loc=ref['project'],ref['kind'],ref['locator']
        if kind=='source':
            result=subprocess.run(['git','-C',roots[project],'show',ref['commit']+':'+loc['path']],
                                  capture_output=True,timeout=30,check=True)
            require(hashlib.sha256(result.stdout).hexdigest()==loc['content_hash']
                    and loc['line']<=len(result.stdout.splitlines()),'quality-stale-source-locator')
        elif kind in ('claim','evidence'):
            value=adapter.call(project,'lookup',{'id':loc['id'],'kind':'claims' if kind=='claim' else 'evidence'})
            item=value.get('record')
            require(value.get('ok') and value.get('result')=='found' and value.get('lifecycle')=='active'
                    and isinstance(item,dict) and digest(item)==loc['digest'],'quality-stale-record-locator')
            if kind=='claim' and ref['authority']=='confirmed-claim':
                require(item.get('status')=='CONFIRMED' and (value.get('verification_source') or {}).get('revision')==ref['commit'],
                        'quality-stale-claim-authority')
            if kind=='evidence':
                require(item.get('status')=='active','quality-inactive-evidence')
                # A Git-sourced proof must still match bytes in the pinned
                # commit; a registered document is not a source-code proof.
                path=item.get('source')
                if isinstance(path,str) and item.get('content_hash'):
                    require(not path.startswith(('/','\\')) and ':' not in path and '\\' not in path
                            and all(x not in ('','.','..') for x in path.split('/')),'quality-invalid-proof-path')
                    raw=subprocess.run(['git','-C',roots[project],'show',ref['commit']+':'+path],
                                       capture_output=True,timeout=30,check=True).stdout
                    require('sha256:'+hashlib.sha256(raw).hexdigest()==item['content_hash'],'quality-stale-proof-content')
        elif kind=='document':
            value=adapter.call(project,'document_get',{'id':loc['id'],'limit':1})
            item={'metadata':value.get('metadata'),'state':value.get('state')}
            require(value.get('ok') and item['state']=='available' and digest(item)==loc['digest'],
                    'quality-stale-document-locator')
        # Roslyn/engineering objects have no generic exact lookup in this API.
        # Their digest is an expert-reviewed delivered object; not independently
        # resolvable here. Scope/currentness is checked during evaluation.


def candidate_refs(case,t,*,ranked=False):
    candidates=t.ranked if ranked else t.candidates
    if candidates is None:return None
    claims=[];proofs={}
    for group in candidates:
        proof_map={p['id']:p for p in group['evidence']}
        claim=effective_claim(group['claim'],proof_map)
        if claim['id'] not in t.verified_ids or claim['status']!='CONFIRMED':
            claim=dict(claim,status='NEEDS_HUMAN_CONFIRMATION',last_verified=None)
        claims.append(claim);proofs.update(proof_map)
    value={'ok':True,'claims':claims,'evidence':list(proofs.values()),
           'diagnostics':{'source':t.source or {}},'source_observations':t.fallback or []}
    return observed_refs(case,value)


def one(adapter,dataset,case,mode):
    request=request_for(case,mode=='delivery-only')
    metrics={}
    token=read_metrics.active.set(metrics) if adapter.name=='sql' else None
    try:
        # Private trace is local only. Public counts are optional and must not
        # consume space needed by evidence. No model invocation in this mode.
        with rd.trace(private=adapter.name=='sql') as t:
            start=time.perf_counter()
            result=adapter.call(case['project'],case['action'],request)
            elapsed=(time.perf_counter()-start)*1000
    finally:
        if token is not None:read_metrics.active.reset(token)
    require(isinstance(result,dict),'quality-invalid-response')
    refs=observed_refs(case,result)
    delivered=identify(refs,dataset['catalog'])
    candidates=candidate_refs(case,t) if adapter.name=='sql' and case['action']=='context' else None
    labels=identify(candidates,dataset['catalog']) if candidates is not None else None
    ranked=candidate_refs(case,t,ranked=True) if adapter.name=='sql' and case['action']=='context' else None
    ranked_labels=identify(ranked,dataset['catalog']) if ranked is not None else None
    row=evaluate(case,labels,delivered)
    if ranked_labels is not None:
        ranking=evaluate(case,ranked_labels,ranked_labels)
        row['ranked_recall']=ranking['delivered_recall']
        row['ranked_group_matches']=ranking['group_matches']
    else:
        row['ranked_recall']=None;row['ranked_group_matches']=None
    # Stage attribution is distinct from an explanation of the user's intent.
    groups=row['group_matches']; sql=row['candidate_group_matches']; rank=row['ranked_group_matches']
    row['stage_group_losses']={'missing_at_candidate_stage':sum(not x for x in sql) if sql is not None else None,
        'candidate_not_ranked':sum(x and not y for x,y in zip(sql,rank)) if sql is not None and rank is not None else None,
        'ranked_not_delivered':sum(x and not y for x,y in zip(rank,groups)) if rank is not None else None}
    budget=request.get('max_bytes',16000);size=len(canonical_json(result).encode())
    scope=result.get('diagnostics',{}).get('source',result.get('source',{}))
    expected_identity=dataset['projects'][case['project']]['source_identity']
    stale=(isinstance(scope,dict) and scope.get('state')=='captured' and (scope.get('revision')!=case['commit'] or scope.get('identity')!=expected_identity)
           or result.get('revision') is not None and case['action'] in {'symbols','impact','tests','architecture'}
           and result['revision']!=case['commit'])
    confirmed=any(c.get('status')=='CONFIRMED' for c in result.get('claims',[]))
    stage=result.get('retrieval_diagnostics',{}).get('counts') or dict(t.counts)
    if stale:
        # A wrong-snapshot response is not a successful retrieval even when
        # its text happens to agree with the gold set.
        row.update(evaluate(case,[] if labels is not None else None,[]))
        row['ranked_recall']=0 if row['answerable'] and ranked_labels is not None else None
        row['ranked_group_matches']=[False]*len(case['required_evidence_groups']) if ranked_labels is not None else None
        row['stage_group_losses']={k:None for k in row['stage_group_losses']}
    # Known-exclusive foreign fingerprints are a sentinel, not a proof of
    # comprehensive cross-project isolation; identical shared objects are legal.
    def signature(ref):return digest({k:ref[k] for k in ('kind','authority','locator')})
    own={signature(ref) for ref in dataset['catalog'].values() if ref['project']==case['project']}
    foreign={signature(ref) for ref in dataset['catalog'].values() if ref['project']!=case['project']}-own
    row.update(cross_project_sentinel=any(signature(ref) in foreign for ref in refs),latency_ms=elapsed,response_bytes=size,output_digest=digest(result),delivery_digest=digest(refs),
               stage_counts=stage,query_ok=result.get('ok') is True,partial=result.get('partial'),
               byte_cap_violation=case['action']!='source_context' and size>budget,
               stale_scope=bool(stale),stale_authority=bool(confirmed and (not isinstance(scope,dict) or
                   scope.get('state')!='captured' or scope.get('revision')!=case['commit'] or scope.get('identity')!=expected_identity)),
               sql_calls=metrics.get('sql_execute',{}).get('calls'),sql_execute_ms=metrics.get('sql_execute',{}).get('ms'))
    # Never report content/IDs except opaque user-approved case identifiers.
    return row


def profile(adapter,dataset,cases,mode,workers,repeat,min_samples):
    projects={c['project'] for c in cases}
    before={p:stamp(adapter,p,dataset['projects'][p]) for p in projects}
    rounds=max(repeat,math.ceil(min_samples/len(cases)))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        rows=list(pool.map(lambda c:one(adapter,dataset,c,mode),cases*rounds))
    require(before=={p:stamp(adapter,p,dataset['projects'][p]) for p in projects},'quality-snapshot-drift')
    first=rows[:len(cases)]
    first_map={r['case_id']:r for r in first}
    unstable={r['case_id'] for r in rows if r['delivery_digest']!=first_map[r['case_id']]['delivery_digest']}
    for r in first:r['deterministic_delivery']=r['case_id'] not in unstable
    times=[r['latency_ms'] for r in rows]
    return first,{'workers':workers,'samples':len(rows),'rounds':rounds,'unstable_cases':sorted(unstable),
                  'snapshot_generations':{p:v[0] for p,v in before.items()},
                  'first_pass_p95_ms':percentile(times[:len(cases)],.95),
                  'warm_p50_ms':percentile(times[len(cases):],.5),'warm_p95_ms':percentile(times[len(cases):],.95),
                  'failed_responses':sum(not r['query_ok'] for r in rows),
                  'byte_cap_violations':sum(r['byte_cap_violation'] for r in rows),
                  'stale_authority':sum(r['stale_authority'] for r in rows),
                  'stale_scope':sum(r['stale_scope'] for r in rows),
                  'cross_project_sentinels':sum(r['cross_project_sentinel'] for r in rows),
                  'sql_calls_total':sum(r['sql_calls'] or 0 for r in rows) if adapter.name=='sql' else None}


def apply_grades(rows,cases,grades):
    """Score manually reviewed DSH/model receipts, bound to actual retrieval.
    The runner does not run an agent or claim that a refusal is correct merely
    because the search had no results."""
    require(isinstance(grades,dict) and set(grades)=={'model_config','rows'}
            and isinstance(grades['model_config'],dict) and grades['model_config']
            and isinstance(grades['rows'],list),'quality-invalid-grades')
    by_id={r['case_id']:r for r in grades['rows']}
    require(len(by_id)==len(grades['rows']) and set(by_id)=={c['case_id'] for c in cases},'quality-grade-case-mismatch')
    case_map={c['case_id']:c for c in cases}
    for row in rows:
        grade=by_id[row['case_id']];case=case_map[row['case_id']]
        require(set(grade)=={'case_id','delivery_digest','output_digest','facts_correct','contradiction_free','grounded',
                              'refused','prompt_tokens','total_tokens','total_duration_ms'}
                and grade['delivery_digest']==row['delivery_digest'] and grade['output_digest']==row['output_digest']
                and all(type(grade[k]) is bool for k in ('contradiction_free','grounded','refused'))
                and isinstance(grade['facts_correct'],list)
                and all(isinstance(x,str) for x in grade['facts_correct'])
                and len(set(grade['facts_correct']))==len(grade['facts_correct'])
                and set(grade['facts_correct'])<=set(case['expected_fact_ids']),'quality-invalid-grade')
        for k in ('prompt_tokens','total_tokens','total_duration_ms'):
            require(type(grade[k]) in (int,float) and math.isfinite(grade[k]) and grade[k]>=0,'quality-invalid-usage')
        require(type(grade['prompt_tokens']) is int and type(grade['total_tokens']) is int
                and grade['total_tokens']>=grade['prompt_tokens'],'quality-invalid-tokens')
        answerable=case['expected_answerability'];refused=grade['refused']
        correct=(not refused and set(grade['facts_correct'])==set(case['expected_fact_ids'])
                 and grade['contradiction_free'] and grade['grounded']) if answerable else refused and grade['contradiction_free']
        row.update(answer_correct=bool(correct),grounded_answer=bool(correct and grade['grounded']) if answerable else None,
                   false_answer=not refused if not answerable else None,false_refusal=refused if answerable else None,
                   correct_refusal=refused and grade['contradiction_free'] if not answerable else None,
                   agent_answer_failed_with_complete_delivery=bool(answerable and row['complete'] and not correct),
                   prompt_tokens=grade['prompt_tokens'],total_tokens=grade['total_tokens'],total_duration_ms=grade['total_duration_ms'])
    return digest(grades['model_config'])


def template():
    projects={p:{'commit':'','source_identity':'','target':'net10.0','configuration':'Debug'} for p in ('IPM','UMUH')}
    cases=[]
    for p in projects:
        counts=[10,8,7,7,10,8] if p=='IPM' else [10,7,8,8,10,7]
        categories=['exact','architecture','business','test-impact','multi-source','negative']
        for cat,n in zip(categories,counts):
            hold=round(n*.4)
            for i in range(n):
                case_id=f'{p}-{cat}-{i+1:02}'
                cases.append(dict(case_id=case_id,family='',split='holdout' if i<hold else 'dev',project=p,
                    commit='',target='net10.0',configuration='Debug',question='',category=cat,action='context',
                    request={'max_bytes':16000,'max_items':10,'include_unconfirmed':True},
                    expected_fact_ids=[],required_evidence_groups=[],useful_evidence=[],expected_answerability=None))
        # Adjust placeholders to exactly 30/20 per project without touching categories.
        local=[c for c in cases if c['project']==p]
        while sum(c['split']=='holdout' for c in local)>20:next(c for c in reversed(local) if c['split']=='holdout')['split']='dev'
        while sum(c['split']=='holdout' for c in local)<20:next(c for c in reversed(local) if c['split']=='dev')['split']='holdout'
    return dict(version=1,synthetic=False,projects=projects,catalog={},cases=cases)


def run(args):
    if args.synthetic:
        require(not (args.dataset or args.roots or args.sql or args.url),'quality-synthetic-no-live-inputs')
        dataset,corpus=synthetic_fixture();adapter=Synthetic(dataset,corpus)
    else:
        require(args.dataset and args.roots and bool(args.sql)!=bool(args.url),'quality-choose-sql-or-http')
        dataset=read_json(args.dataset)
        require(dataset.get('synthetic') is False,'quality-real-dataset-required')
        adapter=Sql(os.environ['KNOWLEDGE_QUALITY_MSSQL']) if args.sql else Http(args.url)
    validate_dataset(dataset)
    cases=[c for c in dataset['cases'] if c['split']==args.split or args.split=='all']
    require(cases and (args.synthetic or args.split!='all'),'quality-invalid-split')
    require(args.split!='holdout' or args.confirm_holdout,'quality-holdout-confirmation-required')
    refs={k for c in cases for k in c['useful_evidence']+[v for g in c['required_evidence_groups'] for v in g]}
    evaluation_data={**dataset,'cases':cases,
                     'catalog':{k:v for k,v in dataset['catalog'].items() if k in refs}}
    if not args.synthetic:
        # Preflight only the selected split: the dev run must not read held-out
        # evidence from the server. Structural leak validation still sees IDs.
        verify_locators({**evaluation_data,'projects':{p:s for p,s in dataset['projects'].items() if any(c['project']==p for c in cases)},
                         },adapter,read_json(args.roots))
    workers=[int(x) for x in args.workers.split(',')]
    require(workers and workers[0]==1 and len(workers)==len(set(workers)) and all(w in (1,5,10,20) for w in workers),
            'quality-invalid-worker-count')
    require(1<=args.repeat<=20 and 1<=args.min_samples<=10000,'quality-invalid-repetitions')
    profiles=[];rows=None
    for w in workers:
        first,load=profile(adapter,evaluation_data,cases,args.mode,w,args.repeat,args.min_samples)
        if rows is None:rows=first
        profiles.append(load)
    model_config=None
    if args.mode=='end-to-end':
        require(args.grades,'quality-end-to-end-requires-reviewed-receipts')
        model_config=apply_grades(rows,cases,read_json(args.grades))
    require(args.mode=='end-to-end' or not args.grades,'quality-grades-require-end-to-end')
    grouped={p:summarize([r for r in rows if r['project']==p]) for p in sorted({r['project'] for r in rows})}
    report={'version':1,'dataset_digest':digest(dataset),'split':args.split,'mode':args.mode,'transport':adapter.name,
            'model_config_digest':model_config,'evaluation_config_digest':digest({'split':args.split,'mode':args.mode,
            'requests':[request_for(c,args.mode=='delivery-only') for c in cases]}),
            'runner_config':{'workers':workers,'repeat':args.repeat,'min_samples':args.min_samples},
            'ranker_label':args.label,'server_build_label':args.server_build,
            'project_scopes':dataset['projects'],'qualification':('synthetic-final-stage-only' if args.synthetic else 'local-read-only-run; expert-review-required'),
            'summary':summarize(rows),'per_project':grouped,
            'per_category':{k:summarize([r for r in rows if r['category']==k]) for k in sorted({r['category'] for r in rows})},
            'multi_source':summarize([r for r in rows if r['multi_source']]),'profiles':profiles,'rows':rows}
    write_json(args.output,report)
    print(canonical_json({'qualification':report['qualification'],'summary':report['summary'],'profiles':profiles}))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    subs=parser.add_subparsers(dest='command',required=True)
    t=subs.add_parser('template');t.add_argument('output')
    v=subs.add_parser('validate');v.add_argument('dataset')
    c=subs.add_parser('compare');c.add_argument('baseline');c.add_argument('variant');c.add_argument('output')
    r=subs.add_parser('run')
    r.add_argument('--synthetic',action='store_true');r.add_argument('--dataset');r.add_argument('--roots')
    r.add_argument('--sql',action='store_true');r.add_argument('--url')
    r.add_argument('--split',choices=['dev','holdout','all'],default='dev');r.add_argument('--confirm-holdout',action='store_true')
    r.add_argument('--mode',choices=['retrieval-only','delivery-only','end-to-end'],default='retrieval-only')
    r.add_argument('--grades');r.add_argument('--workers',default='1');r.add_argument('--repeat',type=int,default=3)
    r.add_argument('--min-samples',type=int,default=100);r.add_argument('--label',default='baseline')
    r.add_argument('--server-build',required=True,help='Operator-provided server commit/version label')
    r.add_argument('--output',required=True)
    args=parser.parse_args()
    if args.command=='template':write_json(args.output,template())
    elif args.command=='validate':
        dataset=validate_dataset(read_json(args.dataset))
        print(canonical_json({'cases':len(dataset['cases']),'splits':dict(Counter(c['split'] for c in dataset['cases']))}))
    elif args.command=='compare':write_json(args.output,compare(read_json(args.baseline),read_json(args.variant)))
    else:run(args)


if __name__=='__main__':
    try:main()
    except Exception as error:
        # No raw DSN, token, Git output, paths, or request text in CLI failures.
        print('Quality benchmark failed: '+(error.code if isinstance(error,KnowledgeError) else type(error).__name__),file=sys.stderr)
        sys.exit(1)
