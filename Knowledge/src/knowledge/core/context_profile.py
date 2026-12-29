"""Explicit client-held fingerprint delta protocol."""
from .util import canonical_json, digest, require
from . import engineering_records as er

def deliver(store,task,max_bytes,max_items,include_unconfirmed,source_paths,primary,known,use_dictionary):
    require(known is None or isinstance(known,dict) and len(known)<=100 and all(er.ident(k) and er.hash64(v) for k,v in known.items()),'invalid-context-known-fingerprints')
    require(type(use_dictionary) is bool,'invalid-context-dictionary-mode')
    aliases=[]
    if use_dictionary and store.path.is_file():
        from .engineering_intelligence import expand_terms
        aliases=expand_terms(store,task)
        task=(task+' '+ ' '.join(x['canonical'] for x in aliases))[:10000]
    # Profile/delta assembly happens after canonical context delivery. Keep a
    # boundary check here as well; do not extend the core's retry budget.
    from .discovery_source import primary_head
    profiled=known is not None or use_dictionary
    initial=primary_head(store.project.root)[:2] if primary and profiled and store.path.is_file() else None
    result=store.context(task,max_bytes,max_items,include_unconfirmed,source_paths=source_paths,primary=primary)
    if not profiled:return result
    # The canonical selection and its freshness checks are always rerun. A
    # fingerprint includes the returned claim, exact evidence, and scope.
    # No prior records are trusted or retained on the server.
    full_bytes=len(canonical_json(result).encode());claims=result.get('claims',[])
    scope=result.get('diagnostics',{}).get('verification_scope')
    stable_scope=[(scope or {}).get(k) for k in ('kind','branch','revision','snapshot_identity')]
    evidence={e['id']:e for e in result.get('evidence',[])}
    manifest={};unchanged=[];keep=[]
    for c in claims:
        ev=[evidence[i] for i in c.get('evidence_ids',[]) if i in evidence]
        # Include all evidence/closure-independent claim attributes. Never
        # elide uncertain or unresolved conflict context.
        fp=digest([stable_scope,c,ev])
        # digest returns raw hexadecimal SHA256.
        fp=fp.removeprefix('sha256:')
        manifest[c['id']]=fp
        if known and known.get(c['id'])==fp and c.get('confirmed') and c.get('current',{}).get('freshness',{}).get('trusted') and len(ev)==len(c.get('evidence_ids',[])) and not c.get('conflicts_with'):
            unchanged.append({'id':c['id'],'revision':c.get('revision'),'fingerprint':fp,'evidence_ids':c.get('evidence_ids',[])})
        else:keep.append(c)
    full_result=result
    result={**result,'claims':keep}
    if unchanged:
        needed={i for c in keep for i in c.get('evidence_ids',[])}
        removed={i for c in unchanged for i in c['evidence_ids']}
        result['evidence']=[e for e in result.get('evidence',[]) if e['id'] in needed or e['id'] not in removed]
    result['context_delivery']={'fingerprints':manifest,'unchanged':unchanged,
        'not_returned':sorted(set(known or {})-set(manifest)),
        'dictionary_aliases':aliases,'full_response_bytes':full_bytes,'full_claim_count':len(claims),'changed_count':len(keep),
        'note':'Unchanged references require the exact client-held claim and evidence. Not returned is not proof of retirement. Resolve IDs after compaction or if prior data is unavailable.'}
    if len(canonical_json(result).encode())>max_bytes:
        # Metadata cannot consume the mandatory source/maintenance budget.
        # Fail closed to full, non-delta delivery, not a truncated manifest.
        result=full_result
    if initial is not None and result.get('result')!='primary-changed-during-read':
        expected=(scope['branch'],scope['revision']) if scope and scope.get('kind')=='primary-snapshot' else initial
        latest=primary_head(store.project.root)[:2]
        if expected!=latest:
            from .context_delivery import changed_primary
            return changed_primary(latest,max_bytes)
    return result
