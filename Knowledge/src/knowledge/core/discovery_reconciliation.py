"""Reviewed source reconciliation, candidate identity and capture receipts."""
import re
from .util import canonical_json, digest, loads, require, KnowledgeError
from .sqlite_snapshot import view
from . import lifecycle as life
from . import source_reader, discovery_source, discovery_freshness
from .discovery_source import VERSION
from .discovery_freshness import LEGACY_METHODS, DISCOVERY_METHODS, CURRENT_EVIDENCE
from . import discovery_cache as file_cache
from . import discovery_history as scan_history

REFRESH_PREFIX='candidate-refresh-v1:'
CAPTURE_RECEIPT='capture-observation-v1:'


def proposal(store,db,obs,snapshot,captured,records,states,scope=None):
    from .persistence_identity import describe, canonical_match
    if scope is not None:
        scope = discovery_freshness.identity_scope(scope, records)
    if scope is not None and obs['category']=='persistence' and obs.get('identity_policy')=='project-presence-v1':
        locations={}
        for other in scope['_observations_by_id'].get(obs['id'], ()):
            if discovery_source.equivalent_occurrence(obs,other):
                for location in (other['occurrences'] if 'occurrences' in other else [discovery_source.occurrence(other)]):locations[(location['path'],location['line'],location['anchor'],location['content_hash'])]=location
        if locations:obs={**obs,'occurrences':[v for _,v in sorted(locations.items())]}
    current=scope['_claims_by_id'] if scope is not None else {r['id']:r for r in records['claims']}
    existing=scope['_evidence_by_id'] if scope is not None else {e['id']:e for e in records['evidence']}
    known=current.get(obs['id'])
    if known is None and describe(obs) is not None:
        known=scope['_canonical_index'].match(obs) if scope is not None else canonical_match(obs,records)
    def documented(c):
        if c['statement']!=obs['statement'] or c['type']!='technical_fact':return False
        return any(isinstance(e['source'],dict) and e['source'].get('kind')=='confluence' and e['source'].get('role')=='implementation'
                   for i in c['evidence'] if (e:=existing.get(i)) is not None)
    if known is None:
        candidates=scope['_claims_by_statement'].get(obs['statement'], ()) if scope is not None else records['claims']
        matches=[c for c in candidates if states[c['id']]['lifecycle']=='active' and documented(c)]
        require(len(matches)<=1,'ambiguous-shared-confluence-claim')
        if matches:known=matches[0]
    shared=bool(known and documented(known))
    identifier=known['id'] if known else obs['id']
    if known and (not shared and not discovery_owned(db,known,records,scope)):
        # A reviewed meaning is not automatically overwritten by a lexical re-observation.
        return None
    if known and states[identifier]['lifecycle']=='superseded':return None
    proofs=[]
    signatures={(e['source'],e['location'],e['content_hash'],e['description']):e for i in (known['evidence'] if known else ())
                if (e:=existing.get(i)) is not None and e['status']=='active' and e['substantiates']==[identifier]
                and e['provenance']==dict(actor='deterministic-discovery',method=VERSION)}
    for index,location in enumerate(obs['occurrences'] if 'occurrences' in obs else [discovery_source.occurrence(obs)]):
        source=location['path'];anchor=location['anchor'];line=source+'#L'+str(location['line']);raw=location['content_hash']
        evidence=signatures.get((source,line,raw,anchor))
        if evidence is None:
            eid='evidence.'+digest([identifier,source,raw,anchor] if index==0 else ['occurrence-v1',identifier,source,raw,line,anchor])
            evidence=existing.get(eid) or dict(id=eid,type='direct-technical',status='active',source=source,location=line,content_hash=raw,
                      description=anchor,substantiates=[identifier],captured_at=captured,provenance=dict(actor='deterministic-discovery',method=VERSION))
        if evidence['id'] not in {e['id'] for e in proofs}:proofs.append(evidence)
    claim=dict(id=identifier,statement=obs['statement'],type='technical_fact',status='CONFIRMED',evidence=[e['id'] for e in proofs],
               provenance=dict(actor='deterministic-discovery',method=VERSION),last_verified=captured[:10],depends_on=[],conflicts_with=[])
    if known:
        # Re-observation does not authorize promotion or loss of reviewed graph state.
        claim.update(status=known['status'],type=known['type'],depends_on=list(known['depends_on']),
                     conflicts_with=list(known['conflicts_with']),provenance=dict(known['provenance']))
        if known['status']!='CONFIRMED':claim['last_verified']=known['last_verified']
        claim['evidence'].extend(i for i in known['evidence'] if existing[i]['provenance']['method'] not in DISCOVERY_METHODS)
    if known and states[identifier]['lifecycle']=='active' and set(known['evidence'])==set(claim['evidence']) and discovery_freshness.freshness(store.project.root,known,records,scope,db=db)['trusted']:return None
    ops=[life.op('add','evidence',e['id'],0,e) for e in proofs if e['id'] not in existing]
    ops.append(life.op('reactivate' if known and states[identifier]['lifecycle']=='retired' else 'update' if known else 'add','claims',identifier,states[identifier]['revision'] if known else 0,claim))
    return life.batch(ops,'Source-backed lexical observation; not runtime or business semantics',{'identity':snapshot['identity'],'revision':snapshot['revision'],'kind':snapshot['snapshot_kind']})


def _prepare_completion(store, db, state, by_file, records, states, scope):
    snap = state['snapshot']
    incremental = state.get('incremental', False)
    state['impact'] = _scan_impact(store, db, state, records, scope)
    state['semantic_coverage_complete']=False
    state['limits']=['No runtime/deployment proof or business rationale','C# lexical matches are partial, not compiler analysis','Non-code files are content inventory only','Untracked permitted source is included with dirty hashes; Git dirty state is separate from committed HEAD']
    # After all chunks, positive source-backed proposals may survive unrelated
    # file failures. Never guess identity in a partition with unexamined code.
    new_queue = []
    receipts = []
    refreshes = []
    candidate_index=CandidateIndex(db, store._queue_rows(db))
    state['compatibility']=[]
    state['reintroductions']=[]
    state['review_required']=[]
    incomplete_projects={e['partition'] for p,e in state['coverage'].items()
                          if p.endswith(('.cs','.csproj')) and (e['status'] in ('not-analyzed','blocked')
                          or e.get('processing_status')=='partial')}
    known_claims={c['id']:c for c in records['claims']}
    legacy_claims=[c for c in records['claims'] if c['provenance']['method'] in LEGACY_METHODS and states[c['id']]['lifecycle']=='active']
    added=set(state['candidates'])
    for obs in state['observations']:
        if incremental and (not scope['complete'] or obs['id'] in scope['ambiguous']):continue
        if obs['project'] in incomplete_projects:continue
        if snap.get('coverage_errors'):continue
        known=known_claims.get(obs['id'])
        if known and (states[known['id']]['lifecycle']=='superseded' or not discovery_owned(db,known,records,scope)):
            state['review_required'].append({'id':known['id'],'reason':'supersession or reviewed assertion ownership requires manual review; no automatic overwrite/reactivation'})
        legacy=[c for c in legacy_claims if c['id']==obs['legacy_id'] or c['statement']==obs['statement']]
        if legacy:
            state['compatibility'].append({'observation':obs,'legacy_ids':[c['id'] for c in legacy],'reason':'identity-v3 requires explicit reviewed migration; no automatic reassignment'})
            continue
        value=proposal(store,db,obs,snap,state['captured_at'],records,states,scope)
        if value:
            if any(o['action']=='reactivate' for o in value['operations']):
                state['reintroductions'].append({'id':obs['id'],'expected_revision':states[obs['id']]['revision'],
                    'relationships':[r['id'] for r in records['relationships'] if obs['id'] in (r['from'],r['to'])],
                    'policy':'explicit fresh approval required; relationships and superseded successors are not automatically restored'})
            cid=digest(value)
            # Equivalent decided observations retain their disposition.
            # Pending old snapshots get a new, separately approved binding.
            if equivalent_candidate(db,value,candidate_index) is None:
                if cid in candidate_index.ids:
                    exact=next((item for identifier,item,_ in candidate_index.groups.get(proposal_identity(value),()) if identifier==cid),None)
                    if exact is None:
                        row=db.execute('SELECT payload FROM queue WHERE id=?',(cid,)).fetchone()
                        exact=loads(row[0]) if row else None
                    require(exact==value,'candidate-identity-conflict')
                    if cid in candidate_index.links:
                        continue
                else:
                    new_queue.append((cid, canonical_json(value), 'pending'))
                candidate_index.add(cid,value,'pending')
                refresh_pending(db,cid,value,candidate_index,staged=refreshes)
                if not state['complete']:
                    receipt=dict(version=1,extractor=VERSION,observation=obs,candidate=cid,source=snap['identity'])
                    receipts.append((CAPTURE_RECEIPT + digest(receipt), canonical_json(receipt)))
                if cid not in added:
                    added.add(cid);state['candidates'].append(cid)


    # Reviewed lessons are not lexical extractor outputs. Rebind only positive
    # pending observations whose exact primary source still proves the claim.
    if snap.get('primary_ref'):
        from .learning import reviewed_proof
        for old,status,_,prior in store._queue_rows(db):
            if status!='pending' or old in candidate_index.links or old in candidate_index.owned or old in candidate_index.semantic:continue
            source=prior.get('source') or {}
            if source.get('kind')!='primary-commit' or source['identity']==snap['identity']:continue
            if not reviewed_proof(store.project.root,prior,snap):continue
            value={**prior,'source':{'kind':'primary-commit','identity':snap['identity'],'revision':snap['revision']}}
            if equivalent_candidate(db,value,candidate_index) is not None:continue
            cid=digest(value)
            if cid not in candidate_index.ids:new_queue.append((cid,canonical_json(value),'pending'))
            candidate_index.add(cid,value,'pending')
            refresh_pending(db,cid,value,candidate_index,staged=refreshes)
            if cid not in added:added.add(cid);state['candidates'].append(cid)

    cacheable = {p: observations for p, observations in by_file.items()
                 if file_cache.code_file(p) and file_cache.verified(state['coverage'][p])}
    cacheable.update(scope.get('recovery_cache_sources', {}))
    cache_rows = None
    if not snap.get('coverage_errors') and (cacheable or scope.get('cached_sources')):
        if not file_cache.exists(db):
            cacheable = {**scope.get('cached_sources', {}), **cacheable}
        cache_rows = file_cache.rows(db, store.project.identity, snap,
                                    scope.get('cache_context') or file_cache.configuration(snap), cacheable)
    return new_queue, receipts, refreshes, cache_rows


def _scan_impact(store, db, state, records, scope):
    changed={e['id'] for e in records['evidence'] if discovery_freshness.fresh_evidence(store.project.root,e,scope,db=db) not in CURRENT_EVIDENCE}
    owners={c['id'] for c in records['claims'] if changed.intersection(c['evidence'])}
    reverse = scope['_dependents']
    closure = set(owners)
    pending = list(owners)
    while pending:
        for dependent in reverse.get(pending.pop(), ()):
            if dependent not in closure:
                closure.add(dependent)
                pending.append(dependent)
    return {'changed_or_unverifiable_evidence':sorted(changed),'direct_claims':sorted(owners),
                     'dependent_claims':sorted(closure-owners),
                     'relationships':[r['id'] for r in records['relationships'] if r['from'] in closure or r['to'] in closure],
                     'policy':('completed included scope reused' if state['complete'] else 'partial durable scope; unexamined discovery evidence is not freshly verified')+'; impact is a review request, not retirement'}


def _reconcile(store, db, scan, records, states, scope):
    out = []
    observed={o['id']:o for o in scan['observations']}
    for c in records['claims']:
        fresh=discovery_freshness.freshness(store.project.root,c,records,scope,db=db)
        classification='unchanged' if fresh['trusted'] else 'not-verifiable'
        if states[c['id']]['lifecycle']!='active':classification='historical'
        elif not fresh['trusted'] and c['id'] in observed:classification='changed'
        elif scan['complete'] and not fresh['trusted'] and c['provenance']['method'] in DISCOVERY_METHODS:classification='suspected-obsolete'
        dependents=scope['_dependents'].get(c['id'],[])
        out.append(dict(id=c['id'],classification=classification,freshness=fresh,lifecycle=states[c['id']]['lifecycle'],dependents=dependents,
                        retirement_proposed=False,reason='Retirement requires reviewed positive corroboration; lexical absence alone is insufficient.'))
    retirement=[]
    current={c['id']:c for c in records['claims']}
    negative_gaps=discovery_source.negative_coverage_gaps(scan['snapshot'])
    negative_gaps.extend({'project':e['partition'],'path':p,'reason':e.get('reason_code') or e.get('reason','incomplete extraction')}
                         for p,e in scan['coverage'].items() if e['status'] in ('blocked','excluded') or e.get('processing_status')=='partial')
    delta=scan['snapshot'].get('delta')
    if scan['complete'] and not scan.get('incremental') and delta and not scan.get('gaps'):
        before={}
        for _, old in scan_history.scan_rows(db, revision=delta['base'], complete=True):
            before.update({o['id']:(o,old['snapshot']) for o in old['observations']})
        # Search one bounded source at a time; do not concatenate an entire
        # repository into memory for negative proof.
        def referenced(subject):
            pattern=re.compile(r'(?<![A-Za-z0-9_])'+re.escape(subject)+r'(?![A-Za-z0-9_])')
            for path,entry in scan['coverage'].items():
                if entry['status'] in ('blocked','excluded') or entry.get('processing_status')=='partial':return True
                try:text,_=source_reader.read(store.project.root,path,entry,scan['snapshot']['policy'])
                except (KnowledgeError,OSError,UnicodeError):return True
                if pattern.search(text):return True
            return False
        for row in out:
            prior=before.get(row['id'])
            if not prior:continue
            old,old_snapshot=prior
            if row['id'] in observed or row['lifecycle']!='active':continue
            claim=current[row['id']]
            if old.get('method')!=VERSION or claim['provenance']!={'actor':'deterministic-discovery','method':VERSION} or claim['statement']!=old['statement']:
                row.update(classification='not-verifiable',reason='Current reviewed meaning/ownership does not match the source assertion; manual review required.')
                continue
            relevant=[g for g in negative_gaps if g['project'] in (old['project'],'.')]
            if relevant:
                row.update(classification='not-verifiable',reason='Excluded/unsupported source prevents negative evidence proof.',coverage_gaps=relevant)
                continue
            # Before/after exact source proof + complete lexical inventory + reference/consumer search.
            raw=discovery_source.git_process(store.project.root,'show',delta['base']+':'+old['path'])
            if raw.returncode or not discovery_source.base_source_matches(raw.stdout,old,old_snapshot):continue
            if referenced(old['subject']):continue
            row.update(classification='proposed-retirement',retirement_proposed=True,
                       reason='Verified base source contained this lexical declaration; current full lexical inventory and consumers no longer contain its subject. No claim about external deployment.')
            retirement.append(life.op('retire','claims',row['id'],states[row['id']]['revision']))
        retiring={o['id'] for o in retirement}
        for r in records['relationships']:
            if states[r['id']]['lifecycle']=='active' and (r['from'] in retiring or r['to'] in retiring):
                retirement.append(life.op('retire','relationships',r['id'],states[r['id']]['revision']))
    proposal=life.batch(retirement,'Reviewed source removal corroborated by before/after and consumer inventory',
                        {'identity':scan['snapshot']['identity'],'revision':scan['snapshot']['revision'],'kind':scan['snapshot']['snapshot_kind'],'delta':delta}) if retirement else None
    return {'ok':True,'scan':scan['id'],'complete':scan['complete'],'claims':out,'source':scan['snapshot'],'canonical_unchanged':True,'negative_evidence_gaps':negative_gaps,'proposal':proposal}


def candidate_refreshes(db, payloads=None, *, streaming=False):
    """Validate exact replacement links once per SQL snapshot, in linear time."""
    def build():
        links={}
        for key,payload in db.execute("SELECT key,value FROM metadata WHERE key LIKE 'candidate-refresh-v1:%'"):
            value=loads(payload)
            require(isinstance(value,dict) and set(value)=={'version','previous','replacement','at'} and type(value['version']) is int and value['version']==1 and isinstance(value['at'],str),'corrupt-candidate-refresh')
            old,new=value['previous'],value['replacement']
            require(isinstance(old,str) and isinstance(new,str) and old!=new and key==REFRESH_PREFIX+old,'corrupt-candidate-refresh')
            links[old]=value
        required=set(links)|{row['replacement'] for row in links.values()}
        if streaming:
            # Keep compact identities/signatures, not a second decoded queue.
            signatures={};sources={}
            ids=sorted(required)
            for offset in range(0,len(ids),500):
                batch=ids[offset:offset+500]
                for cid,raw in db.execute('SELECT id,payload FROM queue WHERE id IN ('+','.join('?' for _ in batch)+')',batch):
                    item=loads(raw)
                    if item['version']==2 and item['source'] is not None:
                        signatures[cid]=proposal_identity(item);sources[cid]=item['source']['identity']
            for old,row in links.items():
                new=row['replacement']
                require(old in signatures and new in signatures and signatures[old]==signatures[new] and sources[old]!=sources[new],'corrupt-candidate-refresh')
        else:
            if payloads is None:
                # Bulk-read each distinct endpoint once, not two SQL queries and
                # two JSON decodes per link.
                items={}
                ids=sorted(required)
                for offset in range(0,len(ids),500):
                    batch=ids[offset:offset+500]
                    items.update((cid,loads(raw)) for cid,raw in db.execute(
                        'SELECT id,payload FROM queue WHERE id IN ('+','.join('?' for _ in batch)+')',batch))
            else:items=payloads
            require(required<=items.keys(),'corrupt-candidate-refresh')
            signatures={cid:proposal_identity(items[cid]) for cid in required
                        if items[cid]['version']==2 and items[cid]['source'] is not None}
            for old,row in links.items():
                new=row['replacement'];first,second=items[old],items[new]
                require(old in signatures and new in signatures and signatures[old]==signatures[new]
                        and first['source']['identity']!=second['source']['identity'],'corrupt-candidate-refresh')
        from .confluence_sync import refresh_links
        links.update(refresh_links(db))
        visited=set()
        for old in links:
            path=set();current=old
            while current in links and current not in visited:
                require(current not in path,'corrupt-candidate-refresh-cycle')
                path.add(current);current=links[current]['replacement']
            visited.update(path)
        return links
    # Writers may add staged links to their own index; never mutate the cache.
    return dict(view(db,'candidate-refreshes',build))


class CandidateIndex:
    """One validated transaction-local index, incrementally updated by this writer.

    Avoid rescanning/decoding the whole queue for every extracted declaration.
    Human dispositions, committed plans and source refresh links keep the same
    precedence as the non-batch APIs. No schema or persistent index migration.
    """
    @staticmethod
    def operation_key(item):
        return tuple((o['kind'],o['id']) for o in item['operations'])

    def __init__(self,db,queue=None,*,operation_keys=None):
        self.operation_keys=operation_keys
        from .providers import semantic_bindings
        self.groups={};self.ids=set();self.links=candidate_refreshes(db);self.semantic=semantic_bindings(db)
        self.owned={cid for payload, in db.execute("SELECT payload FROM plans WHERE status='COMMITTED'") for cid in loads(payload)['included']}
        if queue is None:
            queue = ((cid,status,raw,loads(raw)) for cid,raw,status in db.execute('SELECT id,payload,status FROM queue ORDER BY id'))
        for cid,status,_,item in queue:
            self.add(cid,item,status,ordered=False)
        for group in self.groups.values():group.sort(key=lambda row:row[0])
    def add(self,cid,item,status,*,ordered=True):
        if cid in self.ids:return
        self.ids.add(cid)
        if item['version']==2 and not (status=='pending' and cid in self.links) and (self.operation_keys is None or self.operation_key(item) in self.operation_keys):
            group=self.groups.setdefault(proposal_identity(item),[])
            row=(cid,item,status)
            if ordered:
                from bisect import insort
                insort(group,row,key=lambda value:value[0])
            else:group.append(row)


def equivalent_candidate(db,value,index=None):
    if index is not None:
        matches=index.groups.get(proposal_identity(value),[])
        decided=next(((cid,status) for cid,item,status in matches if status in ('rejected','deferred','imported')),None)
        return decided or next(((cid,status) for cid,item,status in matches if cid not in index.links and item['source']==value['source']),None)
    signature=proposal_identity(value);links=candidate_refreshes(db);matches=[]
    for cid,payload,status in db.execute('SELECT id,payload,status FROM queue ORDER BY id'):
        item=loads(payload)
        if item['version']==2 and proposal_identity(item)==signature:matches.append((cid,item,status))
    # A deliberate human disposition is not a stale pending source binding.
    decided=next(((cid,status) for cid,item,status in matches if status in ('rejected','deferred','imported')),None)
    if decided:return decided
    return next(((cid,status) for cid,item,status in matches if cid not in links and item['source']==value['source']),None)


def refresh_pending(db,cid,value,index=None,staged=None):
    """Called only after a freshly observed replacement enters the durable queue."""
    if value['version']!=2 or value['source'] is None:return
    links=index.links if index else candidate_refreshes(db)
    require(cid not in links,'historical-candidate-refresh-requires-new-observation')
    owned=index.owned if index else {c for payload, in db.execute("SELECT payload FROM plans WHERE status='COMMITTED'") for c in loads(payload)['included']}
    signature=proposal_identity(value)
    from .providers import semantic_bindings
    semantic=index.semantic if index else semantic_bindings(db)
    rows=index.groups.get(signature,[])[:] if index else [(old,loads(payload),status) for old,payload,status in db.execute('SELECT id,payload,status FROM queue')]
    for old,prior,status in rows:
        if old==cid or old in links or old in owned or old in semantic or status!='pending' or prior['version']!=2 or prior['source'] is None:continue
        if prior['source']['identity']==value['source']['identity'] or proposal_identity(prior)!=signature:continue
        receipt=dict(version=1,previous=old,replacement=cid,at=life.now())
        if staged is None:
            _write_refreshes(db, [receipt])
        else:
            staged.append(receipt)
        if index is not None:index.links[old]=receipt
    if index is not None:
        index.groups[signature]=[row for row in index.groups.get(signature,[])
                                 if row[2]!='pending' or row[0] not in index.links]


def _write_refreshes(db, receipts):
    db.executemany('INSERT INTO metadata VALUES (?,?)',
                   ((REFRESH_PREFIX + row['previous'], canonical_json(row)) for row in receipts))
    db.executemany('INSERT INTO history(payload) VALUES (?)',
                   ((canonical_json(dict(event='candidate-refreshed', **row)),) for row in receipts))


def proposal_identity(value):
    # Hash only the immutable projection; never deepcopy nested evidence.
    operations=[{**change,'payload':{k:v for k,v in change['payload'].items() if k not in ('captured_at','last_verified')}}
                if change['payload'] else change for change in value['operations']]
    return digest(operations)


def discovery_owned(db, claim, records, scope=None):
    """A former ID/provenance alone does not own a later reviewed assertion."""
    if claim['provenance'] != {'actor':'deterministic-discovery','method':VERSION}:
        return False
    from .persistence_identity import CanonicalIndex, describe

    context = scope if scope is not None else {}
    if '_historical_ownership' not in context:
        canonical = context.get('_canonical_index') or CanonicalIndex(records)
        current = context.get('_claims_by_id') or {c['id']: c for c in records['claims']}
        index = {}
        for _, prior in scan_history.scan_rows(db, complete=True, extractor=VERSION, observations_only=True):
            for observation in prior['observations']:
                identifiers = {observation['id']}
                known = canonical.match(observation) if describe(observation) is not None else None
                if known is not None:
                    identifiers.add(known['id'])
                for identifier in identifiers & current.keys():
                    key = (identifier, observation['statement'])
                    index.setdefault(key, set()).add((observation['content_hash'], observation['path']))
        context['_historical_ownership'] = index
    evidence = context.get('_evidence_by_id') or {e['id']: e for e in records['evidence']}
    sources = context['_historical_ownership'].get((claim['id'], claim['statement']), set())
    if any(isinstance(evidence[i]['source'], str) and (evidence[i].get('content_hash'),evidence[i]['source']) in sources
           for i in claim['evidence']):
        return True
    return capture_owned(db,claim,records)


def validate_capture_receipt(key,receipt):
    require(isinstance(receipt,dict) and set(receipt)=={'version','extractor','observation','candidate','source'} and type(receipt['version']) is int and receipt['version']==1,'corrupt-capture-observation-receipt')
    observation=receipt['observation']
    require(isinstance(observation,dict) and all(isinstance(observation.get(k),str) for k in ('id','statement','path','content_hash','anchor')) and isinstance(receipt['extractor'],str),'corrupt-capture-observation-receipt')
    require(all(isinstance(receipt[k],str) and re.fullmatch('[a-f0-9]{64}',receipt[k]) for k in ('candidate','source')) and key==CAPTURE_RECEIPT+digest(receipt),'corrupt-capture-observation-receipt')


def validate_capture_receipts(db):
    receipts=[]
    for key,payload in db.execute("SELECT key,value FROM metadata WHERE key LIKE 'capture-observation-v1:%'"):
        receipt=loads(payload)
        validate_capture_receipt(key,receipt)
        receipts.append(receipt)
    return receipts


def capture_owned(db,claim,records):
    """Ownership requires verified observation AND the exact approved candidate.

    Unlike a completed scan this receipt proves only one positive observation;
    it never authorizes negative coverage/automatic retirement. Historical receipts
    remain useful after explicit retirement, but cannot own a different meaning.
    """
    from .persistence_identity import canonical_match
    from .plan_receipts import plans
    committed=view(db,'receipt-plans',lambda:list(plans(db)))
    if not committed:return False
    def receipt_index():
        indexed={}
        for receipt in view(db,'capture-receipts',lambda:validate_capture_receipts(db)):
            indexed.setdefault(receipt['observation']['statement'],[]).append(receipt)
        return indexed
    receipts=view(db,'capture-receipts-by-statement',receipt_index).get(claim['statement'],())
    if not receipts:return False
    revisions=view(db,'historical-revisions',lambda:{(i,n):loads(p) for i,n,p in db.execute('SELECT id,revision,payload FROM revisions')})
    evidence={e['id']:e for e in records['evidence']}
    for receipt in receipts:
        observation=receipt['observation']
        if receipt['extractor']!=VERSION or observation['statement']!=claim['statement']:continue
        if observation['id']!=claim['id']:
            match=canonical_match(observation,records)
            if match is None or match['id']!=claim['id']:continue
        if not any(evidence[i]['provenance']=={'actor':'deterministic-discovery','method':VERSION} and evidence[i]['content_hash']==observation['content_hash'] and evidence[i]['source']==observation['path'] and evidence[i]['description']==observation['anchor'] and claim['id'] in evidence[i]['substantiates'] for i in claim['evidence']):continue
        for pid,plan in committed:
            candidate=plan['candidates'].get(receipt['candidate'])
            if candidate is None or digest(candidate)!=receipt['candidate']:continue
            candidate=plan.get('resolved',plan['candidates']).get(receipt['candidate'])
            if candidate is None:continue
            for change in candidate.get('operations',[]):
                if change['kind']!='claims' or change['id']!=claim['id'] or change['payload'] is None:continue
                if change['payload']['statement']!=observation['statement']:continue
                saved=revisions.get((claim['id'],change['expected']+1))
                if saved and saved['plan']==pid and saved['record']==change['payload']:return True
    return False
