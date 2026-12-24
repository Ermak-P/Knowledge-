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
from .retrieval import ContextEngine
from .util import KnowledgeError, canonical_source

MAX_CHECKED = 512


@measured('git_snapshot')
def _scope(store, db):
    root=store.project.root
    ref,revision,_=discovery_source.primary_head(root)
    if revision is None:
        return None,None
    # Only the recorded terminal primary scan can supply the global identity
    # proof. No working-tree inventory, fetch or new extraction on this path.
    scan=next((state for _,state in discovery_history.scan_rows(
        db,revision=revision,extractor=discovery_source.VERSION,newest=True)
        if state.get('source_verified') and state['snapshot'].get('primary_ref')==ref),None)
    if scan is None:
        prior=next((state for _,state in discovery_history.scan_rows(
            db,extractor=discovery_source.VERSION,newest=True)
            if state.get('source_verified') and state['snapshot'].get('primary_ref')==ref),None)
        return (None,{'kind':'primary-snapshot','state':'refresh-required','branch':ref,
                      'revision':revision,'scanned_revision':prior['snapshot']['revision'],
                      'comparison':'local-remote-tracking','last_successful_fetch':publication.fetch_info(db),
                      'publication':publication.summary(db,prior)}) if prior else (None,None)
    snapshot=scan['snapshot']
    discovery_source._validate_snapshot(snapshot)
    if not discovery_source.primary_current(root,snapshot):
        return None,{'kind':'primary-snapshot','state':'refresh-required','branch':ref,
                     'revision':revision,'scanned_revision':snapshot['revision'],
                     'comparison':'local-remote-tracking','last_successful_fetch':publication.fetch_info(db),
                     'publication':publication.summary(db,scan)}
    scope=discovery._scan_scope(db,scan)
    return scope,{'kind':'primary-snapshot','state':'verified','branch':ref,'revision':revision,
                  'working_tree_verified':False,'comparison':'local-remote-tracking',
                  'last_successful_fetch':publication.fetch_info(db),'publication':publication.summary(db,scan)}


def _closure(records, ranked, limit):
    claims={c['id']:c for c in records['claims']}
    selected=set()
    pending=deque(ranked[:limit])
    while pending and len(selected)<MAX_CHECKED:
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


@measured('primary_selection')
def select(store,db,records,task,max_items,include_unconfirmed,source_paths):
    scope,reported=_scope(store,db)
    if reported is None:return None,None
    if scope is None:return {'claims':[],'evidence':[],'relationships':[],'_excluded':[]},{**reported,'candidates':0,'checked':0,'unchecked':0}
    states=life.latest(db,copy=False)
    from .trust import effective_claim
    evidence={e['id']:e for e in records['evidence']}
    eligible={**records,'claims':[effective_claim(c,evidence) for c in records['claims'] if states[c['id']]['lifecycle']=='active']}
    preliminary=ContextEngine().rank(eligible,task,include_unconfirmed,source_paths=source_paths,provisional=True,focus=True)
    ranked=[identifier for _,identifier,_ in preliminary]
    identifiers=_closure(records,ranked,min(256,max(40,4*max_items)))
    scope=discovery_freshness.identity_scope(scope,records)
    _prime_sources(store.project.root,scope,records,identifiers)
    verified=life.active(store,db,records,diagnostics=True,identifiers=identifiers,verified_scope=scope)
    needed={eid for c in records['claims'] if c['id'] in identifiers for eid in c['evidence']}
    verified['evidence']=[e for e in verified['evidence'] if e['id'] in needed]
    for claim in verified['claims']:
        freshness=claim['_revision_state']['freshness']
        freshness['verification_scope']='primary-snapshot'
    verified['_rank_order']=[identifier for identifier in ranked if identifier in identifiers]
    checked=len(verified['_rank_order'])
    return verified,{**reported,'candidates':len(ranked),'checked':checked,'unchecked':len(ranked)-checked,
                     'verified_graph_records':len(identifiers),'max_checked':MAX_CHECKED}
