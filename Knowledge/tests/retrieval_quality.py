"""Private, read-only retrieval evaluation. Gold labels never enter requests."""
from collections import Counter
import math
import random
import re
import statistics
from pathlib import PurePosixPath
from knowledge.shared.util import canonical_json, digest, normalized, require
from knowledge.server.domain import integer

CATEGORIES={'exact','architecture','business','test-impact','multi-source','negative'}
ACTIONS={'context','source_context','symbols','impact','tests','architecture',
         'document_search','decisions','traceability','dictionary','runtime','test_runs'}
AUTHORITIES={'confirmed-claim','advisory-claim','active-evidence','lexical-source',
             'offline-roslyn-pilot','offline-roslyn-evaluated',
             'registered-document-text','engineering-record'}
KINDS={'claim','evidence','source','symbol','relationship','document','engineering','di','component'}
HEX64=re.compile('[a-f0-9]{64}')
HEX40=re.compile('[a-f0-9]{40}')


def hex_value(value, pattern=HEX64):
    return isinstance(value,str) and pattern.fullmatch(value) is not None


def text(value):
    return isinstance(value,str) and bool(value.strip()) and value==value.strip()


def validate_dataset(data):
    require(isinstance(data,dict) and set(data)=={'version','synthetic','projects','catalog','cases'}
            and data['version']==1 and type(data['synthetic']) is bool,'quality-invalid-dataset')
    projects,catalog,cases=data['projects'],data['catalog'],data['cases']
    require(isinstance(projects,dict) and projects and isinstance(catalog,dict)
            and isinstance(cases,list) and 0<len(cases)<=10000,'quality-invalid-dataset')
    for project, scope in projects.items():
        require(text(project) and isinstance(scope,dict) and set(scope)=={'commit','source_identity','target','configuration'}
                and hex_value(scope['commit'],HEX40) and hex_value(scope['source_identity'])
                and text(scope['target']) and text(scope['configuration']),'quality-invalid-snapshot')
    for key,ref in catalog.items():
        require(text(key) and isinstance(ref,dict) and set(ref)=={'project','commit','kind','authority','locator'}
                and ref['project'] in projects and ref['commit']==projects[ref['project']]['commit']
                and ref['kind'] in KINDS and ref['authority'] in AUTHORITIES,'quality-invalid-reference')
        loc=ref['locator']
        require(isinstance(loc,dict),'quality-invalid-locator')
        if ref['kind']=='source':
            require(set(loc)=={'path','line','content_hash'} and text(loc['path'])
                    and '\\' not in loc['path'] and ':' not in loc['path']
                    and not PurePosixPath(loc['path']).is_absolute()
                    and all(p not in ('','.','..') for p in loc['path'].split('/'))
                    and type(loc['line']) is int and loc['line']>=1 and hex_value(loc['content_hash'])
                    and ref['authority']=='lexical-source','quality-invalid-source-locator')
        else:
            keys={'digest','id'} if ref['kind'] in {'claim','evidence','document'} else {'digest'}
            require(set(loc)==keys and hex_value(loc['digest']) and ('id' not in keys or text(loc['id'])),'quality-invalid-record-locator')
        if ref['kind']=='claim':require(ref['authority'] in {'confirmed-claim','advisory-claim'},'quality-invalid-authority')
        if ref['kind']=='evidence':require(ref['authority']=='active-evidence','quality-invalid-authority')
        if ref['kind'] in {'symbol','relationship','di','component'}:
            require(ref['authority'].startswith('offline-roslyn-'),'quality-invalid-authority')
        if ref['kind']=='document':require(ref['authority']=='registered-document-text','quality-invalid-authority')
        if ref['kind']=='engineering':require(ref['authority']=='engineering-record','quality-invalid-authority')
    require(len({digest(ref) for ref in catalog.values()})==len(catalog),'quality-duplicate-reference')
    ids=set(); questions=set(); families={}; reference_splits={}; fact_splits={}
    fields={'case_id','family','split','project','commit','target','configuration','question','category',
            'action','request','expected_fact_ids','required_evidence_groups','useful_evidence','expected_answerability'}
    for case in cases:
        require(isinstance(case,dict) and set(case)==fields,'quality-invalid-case')
        i,project,split=case['case_id'],case['project'],case['split']
        require(text(i) and i not in ids and text(case['family']) and split in ('dev','holdout')
                and project in projects and text(case['question']) and case['category'] in CATEGORIES,
                'quality-duplicate-or-invalid-case')
        ids.add(i)
        q=(project,normalized(case['question']))
        require(q not in questions,'quality-duplicate-question');questions.add(q)
        family=(project,case['family'])
        require(families.setdefault(family,split)==split,'quality-family-leak')
        require(all(case[k]==projects[project][k] for k in ('commit','target','configuration')),'quality-stale-case')
        action,request=case['action'],case['request']
        require(action in ACTIONS and isinstance(request,dict),'quality-invalid-read-action')
        # No expected IDs/facts, known cache, or private trace may be supplied as request hints.
        allowed={'max_items','max_bytes','include_unconfirmed','use_dictionary','source_paths','source_path',
                 'project','solution','direction','depth','configuration','target','query'}
        require(set(request)<=allowed and 'known' not in request,'quality-invalid-request')
        if 'query' in request:require(action not in {'context','source_context','document_search'} and text(request['query']),'quality-invalid-query')
        if 'max_items' in request:integer(request['max_items'],1,50)
        if 'max_bytes' in request:integer(request['max_bytes'],1024,65536)
        require(all(request.get(k,case[k])==case[k] for k in ('target','configuration')),'quality-request-scope-mismatch')
        groups, useful, facts=case['required_evidence_groups'],case['useful_evidence'],case['expected_fact_ids']
        require(isinstance(groups,list) and isinstance(useful,list) and isinstance(facts,list)
                and all(text(x) for x in facts) and len(facts)==len(set(facts))
                and type(case['expected_answerability']) is bool,'quality-invalid-groups')
        for fact in facts:require(fact_splits.setdefault((project,fact),split)==split,'quality-fact-leak')
        require(bool(groups)==case['expected_answerability'] and bool(facts)==case['expected_answerability'],'quality-invalid-answerability')
        seen=set()
        for group in groups:
            require(isinstance(group,list) and group and all(text(x) for x in group)
                    and len(group)==len(set(group)) and not seen.intersection(group),'quality-invalid-group')
            seen.update(group)
        require(case['category']!='multi-source' or len(groups)>=2,'quality-multi-source-needs-groups')
        require(all(text(x) for x in useful) and len(useful)==len(set(useful)),'quality-invalid-useful-evidence')
        for ref in seen|set(useful):
            require(ref in catalog and catalog[ref]['project']==project and catalog[ref]['commit']==case['commit'],
                    'quality-cross-project-or-stale-reference')
            require(reference_splits.setdefault(ref,split)==split,'quality-reference-leak')
        require(not(set(useful)&seen),'quality-redundant-useful-evidence')
        # Gold labels must not be copied as transport inputs. A real user
        # question can naturally mention the same symbol or identifier.
        canonical_json(request)
    return data


def record_ref(project, commit, kind, authority, item):
    loc={'digest':digest(item)}
    if kind in {'claim','evidence'}:loc['id']=item['id']
    if kind=='document':loc['id']=item['metadata']['identity']
    return dict(project=project,commit=commit,kind=kind,authority=authority,locator=loc)


def source_ref(project,commit,item):
    return dict(project=project,commit=commit,kind='source',authority='lexical-source',
                locator={'path':item.get('path'),'line':item.get('line'),
                         'content_hash':item['content_hash'].removeprefix('sha256:')})


def observed_refs(case,result):
    """Extract only evidence actually delivered; authority never inferred from text."""
    if not result.get('ok'):return []
    project,commit=case['project'],case['commit']
    action=case['action']; refs=[]
    scope=result.get('diagnostics',{}).get('source',result.get('source',{}))
    current=isinstance(scope,dict) and scope.get('state')=='captured' and scope.get('revision')==commit
    def add(kind,authority,item):
        refs.append(record_ref(project,commit,kind,authority,item))
    if action=='context':
        proofs={e['id']:e for e in result.get('evidence',[])}
        for claim in result.get('claims',[]):
            add('claim','confirmed-claim' if current and claim.get('status')=='CONFIRMED' else 'advisory-claim',claim)
            for i in claim.get('evidence',[]):
                proof=proofs.get(i)
                if proof and proof.get('status')=='active':add('evidence','active-evidence',proof)
        for item in result.get('source_observations',[]):
            if current:refs.append(source_ref(project,commit,item))
    elif action=='source_context':
        if current:
            refs.extend(source_ref(project,commit,x) for x in result.get('observations',[]))
    elif action in {'symbols','impact','tests','architecture'}:
        authority=result.get('authority')
        if (result.get('revision')==commit and authority in {'offline-roslyn-pilot','offline-roslyn-evaluated'}
                and result.get('target',case['target'])==case['target']
                and result.get('configuration',case['configuration'])==case['configuration']):
            for key,kind in [('symbols','symbol'),('relationships','relationship'),('di','di'),('components','component')]:
                for item in result.get(key,[]):add(kind,authority,item)
    elif action=='document_search':
        for item in result.get('items',[]):
            if item.get('state')=='available':add('document','registered-document-text',item)
    else:
        for key in ('items','decisions','links','terms','observations','runs'):
            for item in result.get(key,[]):add('engineering','engineering-record',item)
    return refs


def identify(refs,catalog):
    labels={digest(value):key for key,value in catalog.items()}
    keys=[]
    for ref in refs:
        h=digest(ref)
        key=labels.get(h,'unlabelled:'+h)
        if key not in keys:keys.append(key)
    return keys


def evaluate(case,candidates,delivered):
    groups=case['required_evidence_groups']
    expected={i for group in groups for i in group}
    delivered=list(dict.fromkeys(delivered))
    useful=expected|set(case['useful_evidence'])
    def recall(items):return sum(bool(set(items)&set(g)) for g in groups)/len(groups) if groups and items is not None else None
    drec=recall(delivered);crec=recall(candidates)
    rank=next((i for i,k in enumerate(delivered,1) if k in expected),None)
    return {'case_id':case['case_id'],'project':case['project'],'category':case['category'],
            'multi_source':len(groups)>1,'answerable':case['expected_answerability'],
            'candidate_recall':crec,'delivered_recall':drec,'complete':drec==1 if groups else None,
            'hit@1':rank==1 if groups else None,'hit@5':bool(rank and rank<=5) if groups else None,
            'hit@10':bool(rank and rank<=10) if groups else None,'mrr':(1/rank if rank else 0) if groups else None,
            'precision':sum(k in useful for k in delivered)/len(delivered) if delivered else None,
            'negative_retrieval_empty':not delivered if not case['expected_answerability'] else None,
            'expected_groups':len(groups),'delivered_count':len(delivered),
            'group_matches':[bool(set(delivered)&set(g)) for g in groups],
            'candidate_group_matches':[bool(set(candidates)&set(g)) for g in groups] if candidates is not None else None}


METRICS=('hit@1','hit@5','hit@10','mrr','candidate_recall','ranked_recall','delivered_recall','complete','precision',
         'answer_correct','grounded_answer','false_answer','false_refusal','correct_refusal','negative_retrieval_empty')
def percentile(values,p):
    return sorted(values)[max(0,math.ceil(len(values)*p)-1)] if values else None


def summarize(rows):
    if not rows:return {'cases':0}
    out={'cases':len(rows)}
    for key in METRICS:
        values=[r[key] for r in rows if r.get(key) is not None]
        out[key]={'mean':statistics.mean(values) if values else None,'n':len(values)}
    for key in ('latency_ms','response_bytes','prompt_tokens','total_tokens','total_duration_ms','sql_calls','sql_execute_ms'):
        vals=[r[key] for r in rows if r.get(key) is not None]
        out[key]={'p50':percentile(vals,.5),'p95':percentile(vals,.95),'n':len(vals)}
    graded=[r for r in rows if r.get('answer_correct') is not None and r.get('total_tokens') is not None]
    correct=sum(r['answer_correct'] for r in graded)
    out['tokens_per_correct_answer']=sum(r['total_tokens'] for r in graded)/correct if correct else None
    return out


def compare(a,b):
    keys=('dataset_digest','split','mode','transport','model_config_digest','evaluation_config_digest','runner_config')
    require(all(k in a and k in b and a[k]==b[k] for k in keys),'quality-incompatible-runs')
    require(a.get('project_scopes')==b.get('project_scopes') and
            [p.get('snapshot_generations') for p in a.get('profiles',[])]==[p.get('snapshot_generations') for p in b.get('profiles',[])],
            'quality-incompatible-snapshots')
    left,right=({r['case_id']:r for r in run['rows']} for run in (a,b))
    require(left.keys()==right.keys() and len(left)==len(a['rows'])==len(b['rows']),'quality-incompatible-cases')
    rng=random.Random(822)
    output={}
    for metric in (*METRICS,'latency_ms','response_bytes','prompt_tokens','total_tokens','total_duration_ms','sql_calls','sql_execute_ms'):
        pairs=[(left[k][metric],right[k][metric]) for k in sorted(left) if left[k].get(metric) is not None and right[k].get(metric) is not None]
        if not pairs:continue
        ds=[y-x for x,y in pairs];n=len(ds)
        lower_is_better=metric in ('false_answer','false_refusal','latency_ms','response_bytes','prompt_tokens','total_tokens','total_duration_ms','sql_calls','sql_execute_ms')
        gains=sum(x<0 if lower_is_better else x>0 for x in ds)
        losses=sum(x>0 if lower_is_better else x<0 for x in ds)
        samples=[statistics.mean(rng.choices(ds,k=n)) for _ in range(1000)]
        p=min(1.,2*sum(math.comb(gains+losses,i) for i in range(min(gains,losses)+1))/2**(gains+losses)) if gains+losses else 1.
        output[metric]={'paired_n':n,'delta':statistics.mean(ds),'improved':gains,'regressed':losses,
                        'ci95':[percentile(samples,.025),percentile(samples,.975)],'sign_test_p':p,
                        'changed_cases':[k for k in sorted(left) if left[k].get(metric) is not None and right[k].get(metric) is not None and left[k][metric]!=right[k][metric]]}
    output['load_profiles']=[
        {'workers':x['workers'],'baseline_warm_p95_ms':x['warm_p95_ms'],'variant_warm_p95_ms':y['warm_p95_ms'],
         'delta_percent':100*(y['warm_p95_ms']/x['warm_p95_ms']-1) if x['warm_p95_ms'] and y['warm_p95_ms'] is not None else None}
        for x,y in zip(a.get('profiles',[]),b.get('profiles',[]))]
    return output


def synthetic_fixture():
    """32 deterministic questions, two invented projects; assembly pilot only."""
    from server_fixtures import record_addition
    from knowledge.shared.record_schema import empty
    projects={};catalog={};cases=[];corpus={}
    for index,project in enumerate(('SyntheticAlpha','SyntheticBeta')):
        commit=digest(project)[:40];identity=digest([project,commit])
        projects[project]=dict(commit=commit,source_identity=identity,target='net10.0',configuration='Debug')
        records=empty();corpus[project]=records
        for n in range(16):
            split='dev' if n<10 else 'holdout'
            stem=f'{project}Feature{n:02}'
            kind='multi-source' if n==14 else ('exact','architecture','business','test-impact','multi-source','negative')[n%6]
            groups=[];facts=[];useful=[]
            if kind!='negative':
                for suffix in ('Rule','Dependency') if kind=='multi-source' else ('Rule',):
                    name=f'{stem}.{suffix}'
                    patch=record_addition(name,f'{stem} {suffix}',status='CONFIRMED')['records']
                    for key in records:records[key]+=patch[key]
                    proof=patch['evidence'][0]
                    label=f'{name}.proof'
                    catalog[label]=record_ref(project,commit,'evidence','active-evidence',proof)
                    groups.append([label]);facts.append(name)
                    key=f'{name}.claim'
                    catalog[key]=record_ref(project,commit,'claim','confirmed-claim',patch['claims'][0]);useful.append(key)
            cases.append(dict(case_id=f'{project}-{n:02}',family=stem,split=split,project=project,commit=commit,
                              target='net10.0',configuration='Debug',question=stem,category=kind,action='context',
                              request={'include_unconfirmed':True,'max_items':1 if n==4 else 10,'max_bytes':1024 if n==10 else 16000},
                              expected_fact_ids=facts,required_evidence_groups=groups,useful_evidence=useful,
                              expected_answerability=bool(groups)))
    return dict(version=1,synthetic=True,projects=projects,catalog=catalog,cases=cases),corpus
