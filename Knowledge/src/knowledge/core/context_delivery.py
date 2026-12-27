"""Bounded architectural view: graph references and honest exclusions.

Never promotes facts or executes guards. All budgets include actually returned
records, dependency closure, evidence and diagnostics. No historical statements
are copied into filtered diagnostics.
"""
from collections import Counter, deque

from . import lifecycle as life
from .retrieval import ContextEngine,tokenize,expand,STOPWORDS,entry,evidence_ref,conflict_ref,matches_source
from .util import canonical_json,canonical_source,digest,require

MAX_DEPTH=4
MAX_DIAGNOSTICS=8


def relevant(task,claim,evidence,query,source_paths):
    if source_paths and any(matches_source(evidence[i],source_paths) for i in claim['evidence'] if i in evidence):
        return True
    text=' '.join([claim['id'],claim['statement'],*[str(canonical_source(evidence[e]))+' '+str(evidence[e].get('description','')) for e in claim['evidence'] if e in evidence]])
    return claim['id'].casefold() in task.casefold() or bool(expand(tokenize(text))&query)


def documented_matches(records, evidence, task, query, source_paths, limit):
    """Return original current Confluence text alongside a search summary.

    A summary is never promoted into the confirmed claim list. The proof
    establishes what the registered document says, not runtime behavior.
    """
    from .confluence import is_binding
    from .discovery_freshness import CURRENT_EVIDENCE
    from .trust import DOCUMENT_PREFIX
    rows=[]
    claims={c['id']:c for c in records['claims']}
    order=records.get('_diagnostic_order',list(claims))
    for identifier in order:
        claim=claims.get(identifier)
        if claim is None:continue
        method=claim['provenance']['method']
        if claim['status']!='INFERRED' or not method.startswith(DOCUMENT_PREFIX):
            continue
        if not relevant(task,claim,evidence,query,source_paths):
            continue
        checks=claim.get('_revision_state',{}).get('freshness',{}).get('evidence',{})
        for identifier in claim['evidence']:
            proof=evidence.get(identifier)
            if (not proof or not is_binding(proof['source']) or proof['status']!='active'
                    or checks.get(identifier) not in CURRENT_EVIDENCE):
                continue
            rows.append({'claim_id':claim['id'], 'revision':claim['_revision_state']['revision'],
                         'status':'INFERRED', 'confirmed':False, 'search_summary':claim['statement'],
                         'quote':proof['description'], 'role':method[len(DOCUMENT_PREFIX):],
                         'authority':'registered-document-text', 'quote_verified':True, 'implementation_verified':False,
                         'evidence_id':identifier, 'source':proof['source'],
                         'content_hash':proof['content_hash'], 'location':proof['location'],
                         'freshness':checks[identifier]})
            if len(rows)>=limit:return rows
            break
    return rows


def prune(result):
    ids={i for claim in result['claims'] for i in claim['evidence_ids']}
    result['evidence']=[e for e in result['evidence'] if e['id'] in ids]
    selected={c['id'] for c in result['claims']}
    result['conflicts']=[c for c in result['conflicts'] if c['claim_id'] in selected]
    result['dependencies']['references']=[ref for ref in result['dependencies']['references'] if ref['from'] in selected]
    for ref in result['dependencies']['references']:
        if ref['id'] not in selected and ref.get('delivered'):
            ref.update(delivered=False,reason='byte-budget')
    result['dependencies']['complete']=not result['dependencies'].get('omitted',0) and all(ref['delivered'] for ref in result['dependencies']['references'])
    result['truncation'].update(returned=len(selected),dropped=max(0,result['truncation']['candidates']-len(selected)))


def context(store,task,max_bytes,max_items,include_unconfirmed,source_paths=(),*,primary=False):
    require(isinstance(task,str) and bool(task.strip()) and len(task)<=10000,'invalid-query')
    require(type(max_bytes) is int and 256<=max_bytes<=1000000,'invalid-byte-budget')
    require(type(max_items) is int and 1<=max_items<=100,'invalid-item-limit')
    require(type(include_unconfirmed) is bool,'invalid-status-policy')
    require(isinstance(source_paths,(list,tuple)) and len(source_paths)<=32,'invalid-source-path-hints')
    for hint in source_paths:
        require(isinstance(hint,str) and 0<len(hint)<=512,'invalid-source-path-hints')
        path, marker, line = hint.partition('#L')
        require(path.endswith(('.cs','.csproj')) and not any(ch in path for ch in '\\:<>"|?*~')
                and not any(ord(ch)<32 for ch in path)
                and all(part not in ('','.','..') and not part.endswith((' ','.')) for part in path.split('/'))
                and (not marker or (0<len(line)<=9 and line.isascii() and line.isdigit() and line[0]!='0')),
                'invalid-source-path-hints')
    source_paths=frozenset(source_paths)
    if not primary or not store.path.exists():
        return _context_once(store,task,max_bytes,max_items,include_unconfirmed,source_paths,primary=primary)
    from .discovery_source import primary_head
    # Pin the local tracking ref and immutable commit for the entire read,
    # including ranking, byte pruning and projection persistence. At most one
    # retry; a continuously moving ref never delivers the previous facts.
    for _ in range(2):
        pair=primary_head(store.project.root)[:2]
        result=_context_once(store,task,max_bytes,max_items,include_unconfirmed,source_paths,primary=True,pair=pair)
        latest=primary_head(store.project.root)[:2]
        if pair==latest:return result
    return changed_primary(latest,max_bytes)


def changed_primary(latest,max_bytes):
    result={'ok':True,'result':'primary-changed-during-read','claims':[],'evidence':[],'partial':True}
    scope={'kind':'primary-snapshot','state':'changed-during-read','branch':latest[0],'revision':latest[1]}
    detailed={**result,'diagnostics':{'verification_scope':scope,'next_action':'Retry knowledge_context on the current primary.'}}
    return detailed if len(canonical_json(detailed).encode())<=max_bytes-1 else result



def load_records(store, task, max_items, include_unconfirmed, source_paths, primary, pair):
    scope=None
    with store.canonical_connection() as db:
        canonical=store._records(db,copy=False)
        if primary:
            from .primary_context import select
            records,scope=select(store,db,canonical,task,max_items,include_unconfirmed,source_paths,pair=pair)
        if scope is None:
            records=life.active(store,db,canonical,diagnostics=True)
        if primary:
            from .read_snapshot import persist
            persist(store,db)
    return records, scope


def filtered_diagnostics(records, task, evidence, excluded, query, source_paths, include_unconfirmed):
    filtered=[]
    for note in records.get('_excluded',[]):
        from .trust import effective_claim
        claim=effective_claim(note['claim'],evidence)
        if relevant(task,claim,evidence,query,source_paths):
            filtered.append({'id':claim['id'],'revision':note['revision'],'status':claim['status'],'lifecycle':note['lifecycle'],
                'reason':note['reason'],'freshness':note['freshness'],'depends_on':list(claim['depends_on']),
                'dependency_state':[{'id':i,'reason':excluded[i]['reason'],'freshness':excluded[i]['freshness'],'lifecycle':excluded[i]['lifecycle']} for i in claim['depends_on'][:4] if i in excluded],
                'source_refs':[evidence_ref(evidence[e]) for e in claim['evidence'][:4] if e in evidence],
                'next':'inspect claim/evidence; reverify with current source and normal review/approval'})
    if not include_unconfirmed:
        for claim in records['claims']:
            if claim['status']!='CONFIRMED' and relevant(task,claim,evidence,query,source_paths):
                filtered.append({'id':claim['id'],'revision':claim.get('_revision_state',{}).get('revision'),'status':claim['status'],'reason':'status-policy',
                                 'source_refs':[evidence_ref(evidence[i]) for i in claim['evidence'][:4] if i in evidence],
                                 'next':'review evidence; no automatic promotion'})
    return filtered


def attach_diagnostics(result, filtered, scope, source_paths):
    # Diagnostics identify why a matching record was withheld without
    # exposing historical statements as answers.
    reasons=Counter(note['reason'] for note in filtered)
    status_counts=Counter(note['status'] for note in filtered)
    result['delivery_version']=2
    result['diagnostics']={'store':'available','selection':'matches' if result['claims'] else 'filtered' if filtered else 'budget-exhausted' if result['truncation']['candidates'] else 'source-or-lexical-no-match' if source_paths else 'lexical-no-match',
        'filtered':filtered[:MAX_DIAGNOSTICS],'filtered_count':len(filtered),'omitted':max(0,len(filtered)-MAX_DIAGNOSTICS)}
    result['diagnostics']['excluded_reasons']=dict(reasons)
    result['diagnostics']['excluded_statuses']=dict(status_counts)
    if scope is not None and scope.get('diagnostic_candidates',0)>scope.get('diagnostic_checked',0):
        result['diagnostics']['unchecked_diagnostic_candidates']=scope['diagnostic_candidates']-scope['diagnostic_checked']
    if scope is not None:
        counts=scope.get('publication',{}).get('counts',{})
        if counts.get('pending'):
            result['diagnostics']['pending_primary_candidates']={'count':counts['pending'],'scope':'scan-wide; query relevance not checked'}
    if not result['claims'] and reasons.get('status-policy'):
        result['message']='Matching knowledge was withheld by confidence policy. Inspect the claim and verify its evidence; it is not a confirmed fact.'
        result['diagnostics']['next_action']='Inspect matching claims or use include_unconfirmed=true for hypotheses.'


def attach_scope(result, scope):
    control=None
    if scope is None:
        result['diagnostics']['verification_scope']={'kind':'working-tree','state':'working-tree',
            'comparison':'working-tree-and-registered-documents'}
    else:
        pub=scope.get('publication',{})
        control={'action':'refresh' if scope['state']=='refresh-required' else
                 'import' if pub.get('next_action')=='import' else 'none',
                 'reason':'stale-snapshot' if scope['state']=='refresh-required' else pub.get('state','UNKNOWN').lower(),
                 'revision':scope['revision']}
        if control['action']=='import':control['scan']=pub['scan_id']
        # The scan ID already commits to its ref. A refresh has no scan yet,
        # so carry a fixed-size digest of the expected ref even in tiny replies.
        if control['action']=='refresh':control['ref']=digest(scope['branch'])
        if pub.get('state')=='BLOCKED' and control['action']=='none':
            control['reason']=next(iter(pub.get('reasons',{})), 'blocked')
        result['maintenance']=control
        result['diagnostics']['verification_scope']=scope
        if (scope.get('last_remote_check') or {}).get('state')=='UNAVAILABLE':
            result['diagnostics']['remote_check']={'state':'UNAVAILABLE','note':'Remote could not be verified; local tracked snapshot only.'}
        result['knowledge_base']['fingerprint_scope']='verified-shortlist'
        if scope['state']=='refresh-required':
            result['diagnostics']['selection']='primary-snapshot-refresh-required'
            result['diagnostics']['next_action']='Run /knowledge-update to refresh verified primary knowledge.'
            result['message']='Verified primary snapshot is not current; run /knowledge-update.'
        else:
            publication=scope.get('publication',{})
            state=publication.get('state')
            if state in ('PENDING','COMMITTED','BLOCKED','REVIEW_REQUIRED','UNKNOWN'):
                result['diagnostics']['next_action']=publication.get('next_action')
                result['message']='Primary source is verified; publication state: '+state+'. Do not treat missing claims as proof of absence.'
    return control


def expand_dependencies(result, available, excluded, evidence, max_items, include_unconfirmed):
    result['dependencies']={'version':1,'max_depth':MAX_DEPTH,'complete':True,'references':[],'max_references':128,'omitted':0}
    selected={c['id'] for c in result['claims']};queue=deque((c['id'],0) for c in result['claims']);expanded=set(selected)
    references=[];visited=set()
    while queue and len(visited)<max_items+MAX_DIAGNOSTICS:
        child,depth=queue.popleft()
        if child in visited:continue
        visited.add(child)
        parents=available[child]['depends_on'];remaining=max(0,128-len(references))
        result['dependencies']['omitted']+=max(0,len(parents)-remaining)
        for parent in parents[:remaining]:
            ref={'from':child,'id':parent,'delivered':parent in selected,'reason':None}
            if parent not in selected:
                claim=available.get(parent)
                if not claim:ref['reason']=excluded[parent]['reason'] if parent in excluded else 'missing-dependency'
                elif claim['status']!='CONFIRMED' and not include_unconfirmed:ref['reason']='status-policy'
                elif depth>=MAX_DEPTH:ref['reason']='depth-budget'
                elif len(selected)>=max_items:ref['reason']='item-budget'
                else:
                    result['claims'].append(entry(claim));selected.add(parent);expanded.add(parent);ref['delivered']=True
                    new={e['id'] for e in result['evidence']}
                    result['evidence'].extend(evidence_ref(evidence[e]) for e in claim['evidence'] if e in evidence and e not in new)
                    queue.append((parent,depth+1))
            if parent in available:expanded.add(parent)
            references.append(ref)
    result['dependencies']['references']=references
    result['dependencies']['complete']=not result['dependencies']['omitted'] and all(ref['delivered'] for ref in references)
    return expanded


def attach_conflicts(result, available, excluded, include_unconfirmed):
    # Preserve graph edges; withhold the statement of any filtered partner.
    conflicts=[];pairs=set()
    for claim in result['claims']:
        for partner in claim['conflicts_with']:
            pair=tuple(sorted((claim['id'],partner)))
            if pair in pairs:continue
            pairs.add(pair);other=available.get(partner);hidden=excluded.get(partner)
            visible=other if include_unconfirmed or not other or other['status']=='CONFIRMED' else None
            ref=conflict_ref(claim['id'],partner,visible)
            if other and visible is None:
                ref['partner_status']=other['status']
            if hidden and not other:ref['partner_status']=hidden['claim']['status']
            ref.update(partner_current=visible is not None,
                note='unresolved conflict; independent review required' if visible else 'partner context withheld: '+(hidden['reason'] if hidden else 'status-policy' if other else 'missing'))
            conflicts.append(ref)
    result['conflicts']=conflicts


def classify_result(result, filtered, scope):
    result['partial']=bool(result['diagnostics'].get('remote_check') or filtered or not result['dependencies']['complete'] or result['truncation']['dropped'] or (scope and (scope['unchecked'] or scope.get('diagnostic_candidates',0)>scope.get('diagnostic_checked',0) or scope['state']!='verified' or scope.get('publication',{}).get('state') in ('PENDING','COMMITTED','BLOCKED','REVIEW_REQUIRED','UNKNOWN'))))
    if result['claims']:result['result']='matches-with-gaps' if result['partial'] else 'matches'
    elif scope and scope['state']=='refresh-required':
        result['result']='primary-snapshot-refresh-required'
    elif scope and scope.get('publication',{}).get('state') in ('PENDING','COMMITTED','BLOCKED','REVIEW_REQUIRED','UNKNOWN'):
        result['result']='primary-publication-'+scope['publication']['state'].lower().replace('_','-')
        result['diagnostics']['selection']=result['result']
    elif result.get('documented'):
        result['result']='documented-evidence'
        result['diagnostics']['selection']='documented-evidence'
        result['message']='Current registered document excerpts match the query. Search summaries remain inferred; implementation is unverified.'
    elif scope and scope['unchecked']:
        result['result']='insufficient-verified-evidence';result['diagnostics']['selection']='shortlist-exhausted'
    elif result['truncation']['candidates']:
        result['result']='budget-exhausted';result['diagnostics']['selection']='budget-exhausted'
    else:result['result']='insufficient-evidence'


def fit_budget(result, filtered, scope, control, max_bytes):
    prune(result)
    while True:
        classify_result(result, filtered, scope)
        size=len(canonical_json(result).encode())
        previous=result['budget']['estimated_tokens']
        estimate=max(1,size//4)
        result['budget']['estimated_tokens']=estimate
        if size+len(str(estimate))-len(str(previous))<=max_bytes-1:return result
        if result['diagnostics']['filtered']:
            result['diagnostics']['filtered'].pop();result['diagnostics']['omitted']+=1;continue
        if result.get('documented'):
            result['documented'].pop()
            if not result['documented']:
                del result['documented']
                if result['diagnostics']['selection']=='documented-evidence':
                    result['diagnostics']['selection']='filtered'
                    result['message']='Matching knowledge was withheld by confidence or byte budget.'
            continue
        if result['claims']:
            result['claims'].pop();result['truncation']['reason']='byte-budget';prune(result);continue
        if control is not None:
            # The control plane has priority over verbose evidence/diagnostics.
            # Even the minimum supported budget can carry a SHA-256 Git revision.
            name=result['result'] if control['action']!='none' or result['result'].startswith('primary-publication-') else 'budget-too-small'
            minimal={'ok':True,'result':name,'claims':[],'partial':True,'maintenance':dict(control)}
            if len(canonical_json(minimal).encode())>max_bytes-1:
                minimal['result']='budget-too-small'
                minimal['maintenance'].pop('reason',None)
            require(len(canonical_json(minimal).encode())<=max_bytes-1,'context-control-budget-exceeded')
            return minimal
        minimal={'ok':True,'result':'budget-too-small','claims':[],'evidence':[],'conflicts':[],'partial':True,
            'diagnostics':{'reason':'byte-budget'},'truncation':{'candidates':result['truncation']['candidates'],'returned':0,'dropped':result['truncation']['candidates']}}
        return minimal if len(canonical_json(minimal).encode())<=max_bytes-1 else {'ok':True,'result':'budget-too-small','claims':[],'partial':True}


def _context_once(store, task, max_bytes, max_items, include_unconfirmed, source_paths, *, primary=False, pair=None):
    if not store.path.exists():
        return {'ok':True,'result':'store-absent','claims':[],'evidence':[],'conflicts':[],'partial':True,'diagnostics':{'store':'absent','selection':'store-absent'}}
    records, scope = load_records(store, task, max_items, include_unconfirmed, source_paths, primary, pair)
    evidence = {e['id']: e for e in records['evidence']}
    available = {c['id']: c for c in records['claims']}
    excluded = {n['claim']['id']: n for n in records.get('_excluded', [])}
    query = expand(tokenize(task) - STOPWORDS)
    filtered = filtered_diagnostics(records, task, evidence, excluded, query, source_paths, include_unconfirmed)
    engine = ContextEngine()
    result = engine.assemble(records, task, max_tokens=max_bytes//4, max_items=max_items,
                             include_unconfirmed=include_unconfirmed, source_paths=source_paths,
                             rank_order=records.get('_rank_order'))
    attach_diagnostics(result, filtered, scope, source_paths)
    control = attach_scope(result, scope)
    expanded = expand_dependencies(result, available, excluded, evidence, max_items, include_unconfirmed)
    result['truncation']['candidates'] = max(len(engine.candidate_ids | expanded), scope['candidates'] if scope else 0)
    attach_conflicts(result, available, excluded, include_unconfirmed)
    # Document excerpts are additional evidence, not confirmed implementation facts.
    slots = min(8, max_items - len(result['claims']))
    if not include_unconfirmed and slots > 0:
        documented = documented_matches(records, evidence, task, query, source_paths, slots)
        if documented:
            result['documented'] = documented
    return fit_budget(result, filtered, scope, control, max_bytes)
