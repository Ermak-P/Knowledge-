"""K25: reviewed retrieval corpus and explicit paired-run comparison."""
import math
from statistics import mean
from time import perf_counter
from .util import canonical_json, digest, require
from .retrieval import estimated_tokens
from . import engineering_records as er
from .access import consumer_scope
from .read_snapshot import ReadSnapshot
from . import discovery_source as git

RETRIEVAL_PROFILE={'max_bytes':16000,'max_items':10,'primary':True}

THRESHOLDS={'recall_at_5':.90,'recall_at_10':.95,'unsafe_current_count':0,
            'irrelevant_context_fraction':.20,'repeat_p95_ms':1000}


def percentile(values,p):
    return sorted(values)[max(0,math.ceil(p*len(values))-1)]


def ids(row,key,required=False):
    v=row.get(key,[])
    require(isinstance(v,list) and len(v)<=100 and all(er.ident(x) for x in v) and len(set(v))==len(v) and (not required or v),'invalid-eval-ids')
    return set(v)


def measure(store,request):
    require(isinstance(request,dict) and set(request)<= {'cases','repeats','paired_runs'} and 'cases' in request,'invalid-eval-request')
    cases=request['cases'];repeats=request.get('repeats',3)
    require(isinstance(cases,list) and 1<=len(cases)<=100 and type(repeats) is int and 2<=repeats<=10,'invalid-eval-cases')
    case_ids=set();rows=[];warm=[];bad=0;irrelevant=total=0
    revision=git.primary_head(store.project.root)[:2]
    require(er.revision(revision[1]),'eval-primary-unavailable')
    cache=ReadSnapshot(durable=True)
    corpus_snapshot=None
    for c in cases:
        require(isinstance(c,dict) and set(c)<= {'id','task','expected','required','forbidden'} and er.ident(c.get('id')) and er.string(c.get('task'),10000) and c['id'] not in case_ids,'invalid-eval-case')
        case_ids.add(c['id']);expected=ids(c,'expected',True);required=ids(c,'required') if 'required' in c else expected
        forbidden=ids(c,'forbidden');require(required<=expected and not expected&forbidden,'invalid-eval-ground-truth')
        first=None;first_ms=None;unsafe=set();latencies=[]
        for i in range(repeats):
            with consumer_scope(),cache.activate():
                start=perf_counter();r=store.context(c['task'],**RETRIEVAL_PROFILE);ms=(perf_counter()-start)*1000
            require(r.get('ok') is True,'eval-context-failed')
            scope=r.get('diagnostics',{}).get('verification_scope',{})
            require(scope.get('kind')=='primary-snapshot' and scope.get('state')=='verified'
                    and (scope.get('branch'),scope.get('revision'))==revision
                    and er.hash64(scope.get('snapshot_identity')),
                    'eval-primary-snapshot-unverified')
            stamp=(scope['snapshot_identity'],cache.identity)
            require(cache.identity is not None,'eval-database-snapshot-unavailable')
            if corpus_snapshot is None:corpus_snapshot=stamp
            require(stamp==corpus_snapshot,'eval-database-snapshot-changed')
            claims=r.get('claims',[]);found=[x['id'] for x in claims]
            proof=digest([claims,r.get('evidence',[]),r.get('documented',[]),
                          r.get('dependencies'),r.get('conflicts')])
            unsafe.update(x['id'] for x in claims if x['id'] in forbidden or not x.get('confirmed') or not x.get('current',{}).get('freshness',{}).get('trusted'))
            if i==0:
                first=r;first_ms=ms;first_ids=found;first_proof=proof
            else:
                require(found==first_ids and proof==first_proof,'eval-snapshot-or-ranking-changed')
                warm.append(ms);latencies.append(ms)
            require(git.primary_head(store.project.root)[:2]==revision,'eval-primary-changed')
        # Repeated calls must agree on the returned ranked set, unless source
        # drift occurs (then the corpus is not a controlled benchmark).
        require(found==first_ids,'eval-snapshot-or-ranking-changed')
        claims=first.get('claims',[]);ev={x['id']:x for x in first.get('evidence',[])}
        useful_ids={i for x in claims if x['id'] in expected for i in x.get('evidence_ids',[])}
        # Count claim/evidence payload tokens; protocol overhead is reported
        # separately, not misclassified as irrelevant business content.
        all_tokens=sum(estimated_tokens(canonical_json(x)) for x in claims)+sum(estimated_tokens(canonical_json(x)) for x in ev.values())
        waste=sum(estimated_tokens(canonical_json(x)) for x in claims if x['id'] not in expected)+sum(estimated_tokens(canonical_json(x)) for k,x in ev.items() if k not in useful_ids)
        total+=all_tokens;irrelevant+=waste;bad+=len(unsafe)
        rows.append({'id':c['id'],'recall_at_5':len(expected&set(first_ids[:5]))/len(expected),'recall_at_10':len(expected&set(first_ids[:10]))/len(expected),
                     'missing_required':sorted(required-set(first_ids)),'unsafe_current_ids':sorted(unsafe),'returned_ids':first_ids,
                     'context_payload_token_estimate':all_tokens,'irrelevant_token_estimate':waste,
                     'full_response_token_estimate':estimated_tokens(canonical_json(first)),
                     'first_ms':round(first_ms,3),'repeat_p95_ms':round(percentile(latencies,.95),3)})
    metrics={'recall_at_5':mean(x['recall_at_5'] for x in rows),'recall_at_10':mean(x['recall_at_10'] for x in rows),
             'unsafe_current_count':bad,'irrelevant_context_fraction':irrelevant/max(1,total),'repeat_p95_ms':round(percentile(warm,.95),3)}
    gates={k:metrics[k]>=v if k.startswith('recall') else metrics[k]<=v for k,v in THRESHOLDS.items()}
    gates['required_claims_present']=not any(x['missing_required'] for x in rows)
    paired=compare(request.get('paired_runs',[]),case_ids,revision[1])
    return {'ok':True,'result':'knowledge-evaluation','cases':len(rows),'repeats':repeats,'corpus_hash':digest(cases),'primary_revision':revision[1],
            'primary_ref':revision[0],'primary_snapshot':corpus_snapshot[0],
            'retrieval_profile':dict(RETRIEVAL_PROFILE),'metrics':metrics,'thresholds':THRESHOLDS,'gates':gates,'passed':all(gates.values()),
            'missing_required_count':sum(len(x['missing_required']) for x in rows),'results':rows,'paired_comparison':paired,
            'authority':'operator-reviewed-ground-truth','note':'Retrieval metrics apply only to supplied corpus; token counts are estimates, not model tokenizer counts.'}


def compare(pairs,case_ids,primary_revision):
    require(isinstance(pairs,list) and len(pairs)<=100,'invalid-eval-pairs')
    seen=set();rows=[]
    for p in pairs:
        require(isinstance(p,dict) and set(p)=={'id','model','revision','with_knowledge','without_knowledge'} and p['id'] in case_ids and p['id'] not in seen and er.string(p['model'],128) and er.revision(p['revision']),'invalid-eval-pair')
        require(p['revision']==primary_revision,'eval-pair-revision-mismatch')
        seen.add(p['id'])
        for key in ('with_knowledge','without_knowledge'):
            m=p[key]
            require(isinstance(m,dict) and set(m)=={'success','tokens','elapsed_ms'} and type(m['success']) is bool
                    and type(m['tokens']) is int and 0<=m['tokens']<=10**12 and type(m['elapsed_ms']) is int and 0<=m['elapsed_ms']<=10**12,'invalid-eval-run')
        rows.append(p)
    if not rows:return {'available':False,'note':'Supply controlled paired DSH run outcomes for the same tasks, model and revision; no execution fabricated.'}
    a=[x['with_knowledge'] for x in rows];b=[x['without_knowledge'] for x in rows]
    def summary(v):return {'success_rate':mean(x['success'] for x in v),'tokens':sum(x['tokens'] for x in v),'elapsed_ms':sum(x['elapsed_ms'] for x in v)}
    left,right=summary(a),summary(b)
    return {'available':True,'authority':'operator-reported-paired-dsh-runs','pairs':len(rows),'revision':primary_revision,'models':sorted({x['model'] for x in rows}),'with_knowledge':left,'without_knowledge':right,
            'token_reduction_fraction':1-left['tokens']/right['tokens'] if right['tokens'] else None,
            'elapsed_reduction_fraction':1-left['elapsed_ms']/right['elapsed_ms'] if right['elapsed_ms'] else None,
            'all_cases_paired':seen==case_ids}
