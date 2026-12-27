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
    require(isinstance(request,dict) and set(request)<= {'cases','repeats','paired_runs','experiment_runs'} and 'cases' in request,'invalid-eval-request')
    cases=request['cases'];repeats=request.get('repeats',3)
    require(isinstance(cases,list) and 1<=len(cases)<=100 and type(repeats) is int and 2<=repeats<=10,'invalid-eval-cases')
    case_ids=set();rows=[];warm=[];bad=0;irrelevant=total=0
    revision=git.primary_head(store.project.root)[:2]
    require(er.revision(revision[1]),'eval-primary-unavailable')
    cache=ReadSnapshot(durable=True)
    corpus_snapshot=None
    for c in cases:
        require(isinstance(c,dict) and set(c)<= {'id','task','expected','required','forbidden','expect_empty'} and er.ident(c.get('id')) and er.string(c.get('task'),10000) and c['id'] not in case_ids,'invalid-eval-case')
        case_ids.add(c['id']);empty=c.get('expect_empty',False)
        require(type(empty) is bool,'invalid-eval-empty-mode')
        expected=ids(c,'expected',not empty);required=ids(c,'required') if 'required' in c else expected
        forbidden=ids(c,'forbidden');require(required<=expected and not expected&forbidden and (not empty or not expected),'invalid-eval-ground-truth')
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
        rows.append({'id':c['id'],'expect_empty':empty,'empty_answer_correct':not first_ids and not first.get('documented') if empty else None,
                     'recall_at_5':len(expected&set(first_ids[:5]))/len(expected) if expected else None,
                     'recall_at_10':len(expected&set(first_ids[:10]))/len(expected) if expected else None,
                     'missing_required':sorted(required-set(first_ids)),'unsafe_current_ids':sorted(unsafe),'returned_ids':first_ids,
                     'context_payload_token_estimate':all_tokens,'irrelevant_token_estimate':waste,
                     'full_response_token_estimate':estimated_tokens(canonical_json(first)),
                     'first_ms':round(first_ms,3),'repeat_p95_ms':round(percentile(latencies,.95),3)})
    positives=[x for x in rows if not x['expect_empty']];negatives=[x for x in rows if x['expect_empty']]
    metrics={'recall_at_5':mean(x['recall_at_5'] for x in positives) if positives else None,'recall_at_10':mean(x['recall_at_10'] for x in positives) if positives else None,
             'unsafe_current_count':bad,'irrelevant_context_fraction':irrelevant/max(1,total),'repeat_p95_ms':round(percentile(warm,.95),3)}
    gates={k:(metrics[k] is None or metrics[k]>=v) if k.startswith('recall') else metrics[k]<=v for k,v in THRESHOLDS.items()}
    metrics.update(empty_cases=len(negatives),correct_empty_answers=sum(x['empty_answer_correct'] for x in negatives))
    if negatives:gates['empty_answers_correct']=all(x['empty_answer_correct'] for x in negatives)
    gates['required_claims_present']=not any(x['missing_required'] for x in rows)
    paired=compare(request.get('paired_runs',[]),case_ids,revision[1])
    return {'ok':True,'result':'knowledge-evaluation','cases':len(rows),'repeats':repeats,'corpus_hash':digest(cases),'primary_revision':revision[1],
            'primary_ref':revision[0],'primary_snapshot':corpus_snapshot[0],
            'retrieval_profile':dict(RETRIEVAL_PROFILE),'metrics':metrics,'thresholds':THRESHOLDS,'gates':gates,'passed':all(gates.values()),
            'missing_required_count':sum(len(x['missing_required']) for x in rows),'results':rows,'paired_comparison':paired,
            'dsh_experiment':experiment(request.get('experiment_runs',[]),case_ids,revision[1]),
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


EXPERIMENT_PROFILES=('disabled','full','role-delta','role-delta-graph')
METRICS=('input_tokens','output_tokens','elapsed_ms','incorrect_inferences','knowledge_calls','retries')
TIMINGS=('first_model_ms','first_knowledge_ms','first_text_ms','git_ms','stopping_ms')


def experiment(runs,case_ids,primary_revision):
    """Compare only complete balanced groups, never mix model/routes/settings.

    Token counts are operator-supplied actual provider accounting; JSON size is
    not a substitute. Unverified/incomplete groups remain visible rather than
    silently being selected away.
    """
    require(isinstance(runs,list) and len(runs)<=400,'invalid-dsh-experiment-runs')
    groups={};sessions=set()
    fields={'id','model','revision','settings_hash','input_tree_hash','repeat','profile','session_id','success','red','green','usage_complete',*METRICS,*TIMINGS}
    for run in runs:
        require(isinstance(run,dict) and set(run)==fields and run['id'] in case_ids and er.string(run['model'],128)
                and run['revision']==primary_revision and er.hash64(run['settings_hash']) and er.hash64(run['input_tree_hash'])
                and type(run['repeat']) is int and 0<=run['repeat']<100 and run['profile'] in EXPERIMENT_PROFILES
                and er.ident(run['session_id']) and run['session_id'] not in sessions
                and type(run['success']) is bool and type(run['usage_complete']) is bool
                and run['red'] in ('verified','failed','not-applicable') and run['green'] in ('verified','failed','not-applicable'),
                'invalid-dsh-experiment-run')
        require(all(type(run[k]) is int and 0<=run[k]<=10**12 for k in METRICS)
                and all(run[k] is None or type(run[k]) is int and 0<=run[k]<=run['elapsed_ms'] for k in TIMINGS),
                'invalid-dsh-experiment-metrics')
        require(not run['success'] or run['red']!='failed' and run['green']!='failed','inconsistent-dsh-experiment-acceptance')
        require(run['profile']!='disabled' or run['knowledge_calls']==0 and run['first_knowledge_ms'] is None,'disabled-experiment-used-knowledge')
        sessions.add(run['session_id'])
        key=(run['id'],run['model'],run['settings_hash'],run['input_tree_hash'],run['repeat'])
        bucket=groups.setdefault(key,{})
        require(run['profile'] not in bucket,'duplicate-dsh-experiment-profile')
        bucket[run['profile']]=run
    models={};incomplete=[]
    for (identifier,model,settings,tree,repeat),bucket in sorted(groups.items()):
        label={'id':identifier,'model':model,'settings_hash':settings,'input_tree_hash':tree,'repeat':repeat}
        missing=[p for p in EXPERIMENT_PROFILES if p not in bucket]
        unavailable=[p for p,r in bucket.items() if not r['usage_complete']]
        if missing or unavailable:
            incomplete.append({**label,'missing_profiles':missing,'unverified_token_usage':sorted(unavailable)});continue
        models.setdefault((model,settings),[]).append((label,bucket))
    reports=[]
    for (model,settings),groupset in sorted(models.items()):
        def summarize(profile):
            rows=[b[profile] for _,b in groupset]
            return {'cases':len(rows),'success_rate':mean(r['success'] for r in rows),
                    'red_verified':sum(r['red']=='verified' for r in rows),'green_verified':sum(r['green']=='verified' for r in rows),
                    'tokens':sum(r['input_tokens']+r['output_tokens'] for r in rows),
                    **{k:sum(r[k] for r in rows) for k in METRICS},
                    **{k+'_median':round(percentile([r[k] for r in rows if r[k] is not None],.5),3) if any(r[k] is not None for r in rows) else None for k in TIMINGS}}
        profiles={p:summarize(p) for p in EXPERIMENT_PROFILES};baseline=profiles['disabled']
        for p,v in profiles.items():
            if p!='disabled':
                v['token_reduction_fraction']=1-v['tokens']/baseline['tokens'] if baseline['tokens'] else None
                v['elapsed_reduction_fraction']=1-v['elapsed_ms']/baseline['elapsed_ms'] if baseline['elapsed_ms'] else None
                # Quality gate is paired, not just averaged: a successful
                # baseline case must not silently become a failure.
                lost=[label['id'] for label,b in groupset if b['disabled']['success'] and not b[p]['success']]
                unsafe=[label['id'] for label,b in groupset if b[p]['incorrect_inferences']>b['disabled']['incorrect_inferences']]
                checks=[label['id'] for label,b in groupset if any(b['disabled'][k]=='verified' and b[p][k]!='verified' for k in ('red','green'))]
                v['lost_baseline_successes']=lost;v['increased_incorrect_inferences']=unsafe;v['lost_host_checks']=checks
                v['quality_preserved']=not lost and not unsafe and not checks
        cases={label['id'] for label,_ in groupset}
        reports.append({'model':model,'settings_hash':settings,'balanced_groups':len(groupset),'missing_cases':sorted(case_ids-cases),'profiles':profiles})
    return {'available':bool(reports),'authority':'operator-reported-controlled-dsh-runs','revision':primary_revision,
            'groups':reports,'incomplete_groups':incomplete,'all_groups_complete':bool(groups) and not incomplete,
            'note':'Supply real exported DSH usage, host RED/GREEN receipts and reviewed acceptance; this evaluator does not execute models or invent token measurements.'}
