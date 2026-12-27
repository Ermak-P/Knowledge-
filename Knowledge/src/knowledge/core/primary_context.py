"""Bounded native retrieval against a verified, immutable primary snapshot.

The canonical graph and receipts are validated by the caller. Only ranked
claims, their dependency closure and relevant conflict partners undergo source
verification. An unexamined claim is never asserted current.
"""
from .read_metrics import measured
from collections import deque
from pathlib import Path

from . import discovery, discovery_history, discovery_source, discovery_freshness, publication
from . import lifecycle as life, source_reader
from .retrieval import ContextEngine, prepare_rank
from .util import KnowledgeError, canonical_source

MAX_CHECKED = 512


@measured('git_snapshot')
def _scope(store, db, pair=None):
    from .primary_remote import public_info
    root=store.project.root
    remote_check=public_info(db)
    ref,revision=discovery_source.primary_head(root)[:2] if pair is None else pair
    if revision is None:
        return None,None
    # Only the recorded terminal primary scan can supply the global identity
    # proof. No working-tree inventory, fetch or new extraction on this path.
    from .read_snapshot import derived
    compiled=derived(db,('compiled-primary',ref,revision),lambda:None)
    if compiled is not None:
        scope,pub=compiled
        snapshot=scope['snapshot']
        if (snapshot.get('snapshot_kind')=='primary-commit' and snapshot.get('primary_ref')==ref
                and snapshot.get('revision')==revision and snapshot['policy']==discovery_source.inventory_policy(root)):
            return scope,{'kind':'primary-snapshot','state':'verified','branch':ref,'revision':revision,
                          'snapshot_identity':snapshot['identity'],'working_tree_verified':False,'comparison':'local-remote-tracking',
                          'last_successful_fetch':publication.fetch_info(db),'last_remote_check':remote_check,'publication':pub}
    scan=derived(db,('scan',ref,revision),lambda:next((state for _,state in discovery_history.scan_rows(
        db,revision=revision,extractor=discovery_source.VERSION,newest=True)
        if state.get('source_verified') and state['snapshot'].get('primary_ref')==ref),None))
    if scan is None:
        # A previous primary binding is evidence of the primary-only contract,
        # even if the default ref or extractor has since changed. Never fall
        # through to the feature checkout on such a transition.
        prior=next((state for _,state in discovery_history.scan_rows(
            db,newest=True,header_only=True)
            if state.get('source_verified') and state['snapshot'].get('primary_ref')),None)
        if prior is None:return None,None
        return None,{'kind':'primary-snapshot','state':'refresh-required','branch':ref,
                     'revision':revision,'scanned_revision':prior['snapshot']['revision'],
                     'scanned_branch':prior['snapshot']['primary_ref'],
                     'comparison':'local-remote-tracking','last_successful_fetch':publication.fetch_info(db),
                     'last_remote_check':remote_check}
    snapshot=scan['snapshot']
    discovery_source._validate_snapshot(snapshot)
    if not discovery_source.primary_current(root,snapshot):
        return None,{'kind':'primary-snapshot','state':'refresh-required','branch':ref,
                     'revision':revision,'scanned_revision':snapshot['revision'],
                     'comparison':'local-remote-tracking','last_successful_fetch':publication.fetch_info(db),'last_remote_check':remote_check,
                     'publication':publication.summary(db,scan)}
    scope=derived(db,('scan-scope',ref,revision),lambda:discovery._scan_scope(db,scan))
    return scope,{'kind':'primary-snapshot','state':'verified','branch':ref,'revision':revision,
                  'snapshot_identity':snapshot['identity'],'working_tree_verified':False,'comparison':'local-remote-tracking',
                  'last_successful_fetch':publication.fetch_info(db),'last_remote_check':remote_check,'publication':derived(db,('publication',ref,revision),lambda:publication.summary(db,scan))}


def _closure(records, ranked, limit, max_checked=MAX_CHECKED):
    claims={c['id']:c for c in records['claims']}
    selected=set()
    pending=deque(ranked[:limit])
    while pending and len(selected)<max_checked:
        identifier=pending.popleft()
        if identifier in selected:continue
        claim=claims.get(identifier)
        if claim is None:continue
        selected.add(identifier)
        pending.extend(claim['depends_on'])
        pending.extend(claim['conflicts_with'])
    return selected


@measured('git_evidence')
def _prime_sources(root, scope, records, identifiers):
    wanted={eid for c in records['claims'] if c['id'] in identifiers for eid in c['evidence']}
    files=scope['snapshot']['files']
    entries={}
    for evidence in records['evidence']:
        if evidence['id'] not in wanted:continue
        source=canonical_source(evidence)
        if not isinstance(source,str):continue
        path=Path(source)
        if path.is_absolute() or '..' in path.parts:continue
        relative=path.as_posix()
        entry=files.get(relative)
        if entry and entry.get('primary_blob') and entry.get('hash') and entry['status']!='blocked':
            entries[relative]=entry
    # One or a few bounded Git batches, not one subprocess per supporting file.
    cache=scope['_evidence_sources']
    anchors=scope['_evidence_anchors']
    try:
        for path,raw in discovery_source.primary_blobs(root,entries):
            entry=entries[path]
            try:
                text,meta=source_reader.read(root,path,entry,scope['snapshot']['policy'],raw=raw)
                sought=anchors.get(path,())
                cache[path]='not-analyzed' if meta['partial'] else (
                    entry,{line for item in text.splitlines() if (line:=item.strip()) in sought})
            except (KnowledgeError,OSError,UnicodeError):
                cache[path]='not-verifiable'
    except (KnowledgeError,OSError,UnicodeError):
        # Preserve already verified blobs; missing objects are not proof.
        for path in entries:cache.setdefault(path,'not-verifiable')


def rank_indexes(records,states):
    from .trust import effective_claim
    evidence={e['id']:e for e in records['evidence']}
    active=[];inactive=[]
    for original in records['claims']:
        claim=effective_claim(original,evidence)
        (active if states[claim['id']]['lifecycle']=='active' else inactive).append(claim)
    return tuple(prepare_rank({**records,'claims':claims}) for claims in (active,inactive))


def pack_rank(indexes):
    # Duplicate claim/evidence bodies are not copied into the read model.
    return [[[[doc['claim']['id'], list(doc['id_tokens']),list(doc['statement_tokens']),
                list(doc['evidence_tokens'])] for doc in docs], frequency,
              {word:list(ordinals) for word,ordinals in postings.items()}]
            for docs,frequency,postings in indexes]


def unpack_rank(packed,records):
    from .trust import effective_claim
    evidence={e['id']:e for e in records['evidence']}
    claims={c['id']:effective_claim(c,evidence) for c in records['claims']}
    return tuple(([{'claim':claims[i], 'id_tokens':a,'statement_tokens':b,'evidence_tokens':c,
                    'category':i.split('.',1)[0], 'evidence_items':[evidence[e] for e in claims[i]['evidence'] if e in evidence]}
                   for i,a,b,c in docs],frequency,postings) for docs,frequency,postings in packed)


@measured('primary_selection')
def select(store,db,records,task,max_items,include_unconfirmed,source_paths,*,pair=None):
    scope,reported=_scope(store,db,pair)
    if reported is None:return None,None
    if scope is None:return {'claims':[],'evidence':[],'relationships':[],'_excluded':[]},{**reported,'candidates':0,'checked':0,'unchecked':0}
    states=life.latest(db,copy=False)
    from .read_snapshot import derived
    active_index,inactive_index=derived(db,'rank',lambda:rank_indexes(records,states))
    engine=ContextEngine()
    # Do not let retired claims change the original active corpus ranking.
    preliminary=engine.rank(records,task,True,source_paths=source_paths,
                           provisional=True,focus=True,prepared=active_index)
    ranked=[identifier for _,identifier,doc in preliminary if include_unconfirmed or doc['claim']['status']=='CONFIRMED']
    diagnostic=[identifier for _,identifier,doc in preliminary if not include_unconfirmed and doc['claim']['status']!='CONFIRMED']
    diagnostic.extend(identifier for _,identifier,_ in engine.rank(records,task,True,
        source_paths=source_paths,provisional=True,focus=True,prepared=inactive_index))
    limit=min(256,max(40,4*max_items))
    identifiers=_closure(records,ranked,limit,MAX_CHECKED-32 if diagnostic else MAX_CHECKED)
    # Reserve room for diagnostics even when a confirmed dependency closure
    # fills the first budget. Verification stays bounded by MAX_CHECKED.
    diagnostic_ids=diagnostic[:min(16,max_items+8)]
    # Process diagnostic dependency edges with the remaining budget.
    claims={c['id']:c for c in records['claims']}
    identifiers.update(diagnostic_ids)
    pending=deque(edge for i in diagnostic_ids for edge in claims[i]['depends_on']+claims[i]['conflicts_with'])
    while pending and len(identifiers)<MAX_CHECKED:
        identifier=pending.popleft()
        if identifier in identifiers or identifier not in claims:continue
        identifiers.add(identifier)
        pending.extend(claims[identifier]['depends_on'])
        pending.extend(claims[identifier]['conflicts_with'])
    scope=derived(db,('identity-scope',reported['branch'],reported['snapshot_identity']),lambda:discovery_freshness.identity_scope(scope,records))
    scope={**scope,'_evidence_sources':{}}
    _prime_sources(store.project.root,scope,records,identifiers)
    verified=life.active(store,db,records,diagnostics=True,identifiers=identifiers,verified_scope=scope)
    needed={eid for c in records['claims'] if c['id'] in identifiers for eid in c['evidence']}
    verified['evidence']=[e for e in verified['evidence'] if e['id'] in needed]
    for claim in verified['claims']:
        freshness=claim['_revision_state']['freshness']
        freshness['verification_scope']='primary-snapshot'
    verified['_diagnostic_order']=diagnostic
    verified['_rank_order']=[identifier for identifier in ranked if identifier in identifiers]
    checked=len(verified['_rank_order'])
    return verified,{**reported,'candidates':len(ranked),'checked':checked,'unchecked':len(ranked)-checked,
                     'diagnostic_candidates':len(diagnostic),
                     'diagnostic_checked':len(set(diagnostic)&identifiers),
                     'verified_graph_records':len(identifiers),'max_checked':MAX_CHECKED}
