"""K24/26–28: reviewed vocabulary, architecture, monitoring and gap inventory."""
from collections import Counter,defaultdict
from datetime import datetime
import math
import re
from . import engineering_records as er, engineering_analysis as ea, semantic_index as sem
from .util import canonical_json, digest, require, KnowledgeError
from . import discovery_source as git

def timestamp(value):
    if not isinstance(value,str) or len(value)>64:return None
    try:
        t=datetime.fromisoformat(value.replace('Z','+00:00'))
        return t if t.tzinfo else None
    except ValueError:return None

def user_source(source):
    return isinstance(source,dict) and set(source)=={'kind','reference'} and source['kind']=='user' and er.string(source['reference'])

def targets(value):
    require(isinstance(value,list) and len(value)<=16,'invalid-engineering-targets')
    for x in value:
        er.endpoint(x);require(x['kind'] in ('claim','confluence','symbol','source','test','decision'),'invalid-engineering-target')
    require(len({digest(x) for x in value})==len(value),'duplicate-engineering-target')


def validate(kind,data):
    if kind=='term':
        require(set(data)=={'canonical','aliases','definition','source','targets','status'} and er.string(data['canonical'],256)
                and er.strings(data['aliases'],32,256) and data['aliases'] and er.string(data['definition'],2048)
                and data['status'] in ('proposed','active','retired'),'invalid-domain-term')
        forms=[norm(x) for x in [data['canonical'],*data['aliases']]]
        require(all(forms) and len(set(forms))==len(forms),'duplicate-domain-alias')
        if not user_source(data['source']):
            er.endpoint(data['source']);require(data['source']['kind'] in ('claim','confluence','source'),'invalid-domain-source')
        targets(data['targets'])
    elif kind=='runtime':
        require(set(data)=={'revision','environment','window_start','window_end','source_system','query_reference','artifact_hash','measurements','targets'}
                and er.revision(data['revision']) and er.string(data['environment'],128)
                and er.string(data['source_system'],128) and er.string(data['query_reference'],512)
                and er.hash64(data['artifact_hash']),'invalid-runtime-observation')
        start=timestamp(data['window_start']);end=timestamp(data['window_end'])
        require(start and end and start<end,'invalid-runtime-window')
        require(isinstance(data['measurements'],list) and 0<len(data['measurements'])<=100,'invalid-runtime-measurements')
        for m in data['measurements']:
            require(isinstance(m,dict) and set(m)=={'metric','aggregation','value','unit','sample_count'}
                    and er.string(m['metric'],128) and m['aggregation'] in ('count','sum','mean','min','max','p50','p90','p95','p99','rate','instant')
                    and type(m['value']) in (int,float) and abs(m['value'])<=1e100 and math.isfinite(m['value'])
                    and er.string(m['unit'],64) and (m['sample_count'] is None or type(m['sample_count']) is int and 0<=m['sample_count']<=10**12),
                    'invalid-runtime-metric')
        targets(data['targets'])
    else:raise KnowledgeError('invalid-engineering-kind')


def norm(value):return ' '.join(re.findall(r'\w+',value.casefold(),re.UNICODE))

def term_source_current(value):
    return value['state']=='current' and (value.get('endpoint',{}).get('kind')!='claim' or value.get('status')=='CONFIRMED')

def review_write(store,db,resolver,kind,old,expected,data):
    if kind=='term' and data['status']=='active':
        if not user_source(data['source']):require(term_source_current(resolver.resolve(data['source'])),'dictionary-source-not-current')
        for t in data['targets']:require(resolver.resolve(t)['state']=='current','dictionary-target-not-current')
    elif kind=='runtime':
        require(old is None and expected==0,'immutable-runtime-observation')
        sha=data['revision'];require(git.git(store.project.root,'rev-parse','--verify',sha+'^{commit}',required=True)==sha,'runtime-revision-unavailable')
        for t in data['targets']:
            if t['kind'] in ('source','symbol','test'):require(t['revision']==sha,'runtime-target-revision-mismatch')
            require(resolver.resolve(t)['state']=='current','runtime-target-not-current')
        if resolver.loaded and resolver.snapshot is not None:require(git.primary_current(store.project.root,resolver.snapshot),'runtime-target-changed-during-write')


def term_rows(store,db,query,history=False,exact=False):
    needle=norm(query);resolver=er.Resolver(store,db);rows=[]
    for i,versions in er.all_records(db)['term'].items():
        row=versions[-1];d=row['data']
        forms=[norm(x) for x in [d['canonical'],*d['aliases']]]
        if needle and not any(' '+f+' ' in ' '+needle+' ' for f in forms) and (exact or not any(needle in f for f in forms)):continue
        if d['status']!='active' and not history:continue
        source={'state':'current','proof':'explicit-user-reference'} if user_source(d['source']) else resolver.resolve(d['source'])
        proofs=[resolver.resolve(t) for t in d['targets']]
        current=d['status']=='active' and term_source_current(source) and all(t['state']=='current' for t in proofs)
        rows.append({**row,'current':current,'source_state':source,'target_states':proofs,**({'history':versions} if history else {})})
    if resolver.loaded and resolver.snapshot is not None and not git.primary_current(store.project.root,resolver.snapshot):
        return []
    return rows


def dictionary(store,query='',*,history=False,max_items=20,max_bytes=16000):
    require(isinstance(query,str) and len(query)<=1024 and type(history) is bool,'invalid-dictionary-query')
    if not store.path.is_file():return ea.unavailable('knowledge-absent','terms')
    with store.canonical_connection() as db:
        rows=term_rows(store,db,query,history)
        aliases=defaultdict(set)
        for row in rows:
            if row['current']:
                d=row['data']
                for form in [d['canonical'],*d['aliases']]:aliases[norm(form)].add(row['id'])
        conflicts=[{'alias':a,'term_ids':sorted(ids)} for a,ids in aliases.items() if len(ids)>1][:20]
        return er.bounded({'ok':True,'result':'domain-dictionary','ambiguous_aliases':conflicts,'authority':'reviewed-project-local-vocabulary','partial':bool(conflicts),'absence_not_proven':True},'terms',rows,max_items,max_bytes)


def expand_terms(store,task):
    with store.canonical_connection() as db:
        # Match complete normalized aliases, never fuzzy synonyms or hypotheses.
        rows=term_rows(store,db,task,exact=True)
        owners=defaultdict(set)
        for r in rows:
            if r['current']:
                for alias in [r['data']['canonical'],*r['data']['aliases']]:owners[norm(alias)].add(r['id'])
        result=[]
        for r in rows:
            if not r['current']:continue
            d=r['data'];matched=[a for a in d['aliases'] if ' '+norm(a)+' ' in ' '+norm(task)+' ']
            if matched and all(len(owners[norm(a)])==1 for a in matched):
                result.append({'id':r['id'],'revision':r['revision'],'canonical':d['canonical'],'matched_aliases':matched})
        return result[:8]


def architecture(store,query='',*,configuration='Debug',target='net10.0',solution=None,scope='primary',max_items=30,max_bytes=24000):
    require(isinstance(query,str) and len(query)<=1024,'invalid-architecture-query')
    if not store.path.is_file():return ea.unavailable('knowledge-absent','components')
    with store.canonical_connection() as db:
        snap,g,reason=ea.graph(store,db,configuration,target,solution,scope)
        if g is None:return ea.unavailable(reason,'components')
        meta,nodes,edges=g;by_id={n['id']:n for n in nodes}
        counts=defaultdict(Counter);rel=defaultdict(list);project_nodes={};matched_projects=set()
        for n in nodes:
            counts[n['project']][n['kind']]+=1
            if query and query.casefold() in n['signature'].casefold():matched_projects.add(n['project'])
            if n['kind']=='project':project_nodes[n['project']]=n
        for e in edges:
            if e['kind']=='declares':continue
            a,b=by_id[e['from']],by_id[e['to']]
            if a['project']!=b['project']:rel[(a['project'],b['project'],e['kind'])].append(e)
        chosen=[p for p in sorted(counts) if not query or query.casefold() in p.casefold() or p in matched_projects]
        selected=set(chosen[:max_items]);links=[];proofs=[]
        for (a,b,kind),items in sorted(rel.items()):
            if a not in selected and b not in selected:continue
            if len(links)>=min(60,max_items*2):break
            evidence=[]
            for e in items[:2]:
                p=e['evidence'];proofs.append(e)
                evidence.append({**p,'content_hash':meta['proofs'][p['path']]['hash'],'revision':meta['revision'],'from_symbol':e['from'],'to_symbol':e['to']})
            links.append({'from':a,'to':b,'kind':kind,'count':len(items),'evidence':evidence})
        rows=[{'project':p,'declarations':dict(counts[p]),'project_symbol':ea.bind(meta,project_nodes[p]) if p in project_nodes else None} for p in chosen[:max_items]]
        try:ea.verify(store,snap,meta,[project_nodes[p] for p in selected if p in project_nodes],proofs,scope)
        except (KnowledgeError,OSError,ValueError,TypeError,KeyError):return ea.unavailable('semantic-index-invalid-or-stale','components')
        info={'ok':True,'result':'architecture-map','authority':'static-compiler-graph','graph_authority':meta['authority'],'graph_selection':meta.get('graph_selection'),'evaluated':bool(meta.get('evaluated')),'revision':meta['revision'],'scope':scope,'solution':meta['solution'],
              'project_count':len(counts),'cross_project_relationship_groups':len(rel),'relationships':links,
              'partial':not meta['complete'] or len(chosen)>len(selected) or len(links)<len(rel),'gaps':meta['gaps'][:8],'absence_not_proven':True,'runtime_verified':False}
        while links and len(canonical_json(info).encode())>max_bytes//2:links.pop();info['partial']=True
        return er.bounded(info,'components',rows,max_items,max_bytes)


def runtime(store,query='',*,max_items=20,max_bytes=16000):
    require(isinstance(query,str) and len(query)<=1024,'invalid-runtime-query')
    if not store.path.is_file():return ea.unavailable('knowledge-absent','observations')
    with store.canonical_connection() as db:
        resolver=er.Resolver(store,db);snap=resolver.primary();rows=[]
        for row in sorted(er.latest(db,'runtime').values(),key=lambda x:x['created_at'],reverse=True):
            d=row['data']
            if query and query.casefold() not in canonical_json(d).casefold():continue
            proofs=[resolver.resolve(t) for t in d['targets']]
            rows.append({**row,'same_primary_revision':bool(snap and snap['revision']==d['revision']),
                         'target_states':proofs,'authority':'operator-reported-monitoring-observation',
                         'independently_verified':False,'causation_proven':False})
        if snap and not git.primary_current(store.project.root,snap):return ea.unavailable('runtime-primary-changed-during-read','observations')
        return er.bounded({'ok':True,'result':'runtime-knowledge','absence_not_proven':True,
                           'note':'Window-scoped reported aggregates, not live monitoring or general proof of behavior.'},'observations',rows,max_items,max_bytes)


MAX_CLAIM_FRESHNESS_CHECKS=128

def gaps(store,query='',*,configuration='Debug',target='net10.0',solution=None,max_items=30,max_bytes=20000,cursor=None):
    require(isinstance(query,str) and len(query)<=1024,'invalid-gaps-query')
    if not store.path.is_file():return ea.unavailable('knowledge-absent','gaps')
    from . import gap_pagination as paging
    rows=[]
    def gap(kind,identifier,reason,next_action,priority='review',**details):
        row={'kind':kind,'id':identifier,'reason':reason,'next_action':next_action,'priority':priority,'absence_not_proven':True,**details}
        if not query or query.casefold() in canonical_json(row).casefold():rows.append(row)
    with store.canonical_connection() as db:
        resolver=er.Resolver(store,db)
        records=store._records(db,copy=False)
        from . import lifecycle as life, confluence
        from .trust import effective_claim
        states=life.latest(db,copy=False);evidence={e['id']:e for e in records['evidence']}
        source_version=paging.source_stamp(store,evidence)
        stamp=paging.version(store,db,source_version,[query,configuration,target,solution],MAX_CLAIM_FRESHNESS_CHECKS)
        start,gap_offset=paging.decode(cursor,stamp)
        # Active confirmed claims are a deterministic, exact traversal; a
        # specific query prioritizes matching IDs/statements, not exclusions.
        ordered=sorted((c for c in records['claims'] if states[c['id']]['lifecycle']=='active'),key=lambda c:(
            bool(query and query.casefold() not in (c['id']+' '+c['statement']).casefold()),c['id']))
        confirmed=[];unconfirmed=[]
        for c in ordered:
            (confirmed if effective_claim(c,evidence)['status']=='CONFIRMED' else unconfirmed).append(c)
        total=len(confirmed)
        require(start==0 or start<total and start%MAX_CLAIM_FRESHNESS_CHECKS==0,'invalid-gaps-cursor')
        batch=confirmed[start:start+MAX_CLAIM_FRESHNESS_CHECKS]
        checked_claims=len(batch);unchecked_claims=total-start-checked_claims
        # Non-claim and unconfirmed diagnostics belong to the first batch
        # only. A separate details cursor pages any truncated findings.
        snap,g,reason=ea.graph(store,db,configuration,target,solution,'primary')
        engineering=er.all_records(db)
        if start==0:
            if g is None:gap('architecture','semantic-index',reason,'Build or refresh knowledge-semantic-index','high')
            else:
                meta,nodes,edges=g
                for x in meta['gaps']:gap('architecture',x['project'],x['reason'],'Inspect compiler coverage and restore inputs','high')
                if meta['unindexed_calls']:gap('architecture','unindexed-calls',str(meta['unindexed_calls'])+' calls outside index','Inspect external/dynamic consumers')
                test_count=sum(bool((n.get('test') or {}).get('is_test')) for n in nodes)
                if not test_count:gap('tests','nunit-inventory','No bound NUnit test methods in selected graph','Check selected solution and package metadata')
                if not any(r[-1]['data']['revision']==meta['revision'] and r[-1]['data']['solution']==meta['solution'] and r[-1]['data']['configuration']==configuration and r[-1]['data']['target']==target for r in engineering['run'].values()):
                    gap('tests','execution-artifact','No imported execution result for selected build scope','Run NUnit and import XML')
        # All rows examined; detailed current-link checks use exact endpoints.
        index=er.TraceIndex(resolver,engineering['trace'])
        selected_solution=g[0]['solution'] if g is not None else solution
        for identifier,revisions in (engineering['trace'].items() if start==0 else ()):
            d=revisions[-1]['data']
            if d['status']!='active':continue
            row=index.resolve(identifier)
            if not er.in_build_scope(d,row['from_state'],row['to_state'],configuration,target,selected_solution):continue
            if not row['current']:
                gap('evidence',identifier,'Stale or unavailable reviewed link','Re-review endpoints and revise link','high');continue
            if d['relation']=='contradicts':gap('requirements',identifier,'Reviewed discrepancy','Resolve documented/code discrepancy','high')
        for c in (unconfirmed if start==0 else [])+batch:
            state=states[c['id']]
            if effective_claim(c,evidence)['status']!='CONFIRMED':
                gap('evidence',c['id'],'Claim is not confirmed','Review with current source evidence')
            else:
                state_check=resolver.resolve({'kind':'claim','id':c['id'],'revision':state['revision']})
                if state_check['state']!='current':gap('evidence',c['id'],'Current claim evidence could not be verified','Re-review source evidence','high')
            # Only Confluence-backed claims are requirement inventory; missing
            # explicit links do not establish lack of code/test implementation.
            docs=[evidence[i] for i in c['evidence'] if i in evidence and confluence.is_binding(evidence[i].get('source'))]
            if docs:
                for e in docs:
                    try:confluence.verify_evidence(db,e,fresh=True)
                    except KnowledgeError:gap('requirements',c['id'],'Confluence evidence changed or unavailable','Refresh document and review claim','high');break
                keys={digest({'kind':'claim','id':c['id'],'revision':state['revision']})}
                for e in docs:
                    source=e['source'];keys.add(digest({'kind':'confluence','identity':source['identity'],'revision':source['revision'],'snapshot':source['snapshot'],'quote':e['description']}))
                coverage=index.coverage(keys,(configuration,target,selected_solution))
                review=set(coverage['test_execution_review_links'])
                if review:
                    observations=[r for r in coverage['test_execution_observations'] if r['link'] in review and not r['superseded']]
                    outcomes=sorted({r['outcome'] for r in observations})
                    reason='Reviewed NUnit execution requires review: '+(', '.join(outcomes) if outcomes else 'method identity or source unavailable')
                    gap('tests',c['id'],reason,'Inspect non-passing or ambiguous test results and re-review the links','high',
                        execution_links=sorted(review),run_ids=sorted({r['run'] for r in observations}))
                if not coverage['implementation_links']:gap('implementation',c['id'],'No current reviewed implementation link','Inspect C#/SQL/config and review implements link')
                if not coverage['test_links']:gap('tests',c['id'],'No current reviewed test link','Inspect NUnit tests and review verified_by link')
                elif coverage['implementation_links'] and not coverage['compatible_build_coverage'] and not review:
                    gap('tests',c['id'],'Reviewed implementation and tests have no compatible build scope','Review links in the selected solution/configuration/target')
        if start==0:
            if confluence.validate_control(db):
                from .confluence_sync import review_gaps
                for identifier,why,action in review_gaps(db):
                    gap('requirements',identifier,why,action)
            if not any(r['current'] for r in term_rows(store,db,'')):
                gap('dictionary','domain-terms','No usable active project vocabulary backed by current sources and targets','Review or record project-specific terminology')
            if not engineering['runtime']:gap('runtime','monitoring','No reported runtime observations','Import scoped monitoring aggregates')
        if snap and not sem.snapshot_current(store,snap,'primary'):return ea.unavailable('gaps-primary-changed-during-read','gaps')
        if resolver.loaded and resolver.snapshot and not git.primary_current(store.project.root,resolver.snapshot):return ea.unavailable('gaps-primary-changed-during-read','gaps')
        if source_version!=paging.source_stamp(store,evidence):return ea.unavailable('gaps-source-changed-during-read','gaps')
    rows.sort(key=lambda r:(r['priority']!='high',r['kind'],r['id'],r['reason']))
    return paging.result({'ok':True,'result':'knowledge-gaps','counts_by_kind':dict(Counter(r['kind'] for r in rows)),
        'checked_claims':checked_claims,'unchecked_claims':unchecked_claims,'total_confirmed_claims':total,
        'claim_offset':start,'next_claim_offset':start+checked_claims,'absence_not_proven':True,
        'note':'Counts describe this batch. Follow next_cursor for freshness and details_cursor for omitted findings. Not proof of missing implementation or prior verification.'},
        rows,stamp,start,gap_offset,total,MAX_CLAIM_FRESHNESS_CHECKS,max_items,max_bytes)

def import_runtime(store,path):
    """Import exact normalized monitoring JSON bytes; verify hash locally.
    The measurement/deployment association is still operator-provided."""
    from pathlib import Path
    import hashlib
    from .project import safe_path
    from .util import loads
    from .access import require_maintainer
    require_maintainer()
    require(isinstance(path,(str,Path)) and str(path),'invalid-runtime-artifact')
    p=safe_path(Path(path).absolute())
    require(p.is_file() and p.stat().st_size<=65536,'invalid-runtime-artifact')
    raw=p.read_bytes()
    require(len(raw)<=65536,'invalid-runtime-artifact')
    data=loads(raw.decode('utf-8-sig'))
    require(isinstance(data,dict) and 'artifact_hash' not in data,'invalid-runtime-artifact')
    hashed=hashlib.sha256(raw).hexdigest();data={**data,'artifact_hash':hashed}
    validate('runtime',data)
    identifier='runtime-'+hashed
    with store.canonical_connection() as db:
        prior=er.latest(db,'runtime').get(identifier)
        if prior:
            require(prior['data']==data,'runtime-artifact-collision')
            return {'ok':True,'state':'EXISTING','record':prior,'artifact_hash':hashed}
    return er.manage(store,{'action':'runtime','id':identifier,'expected_revision':0,'data':data})
