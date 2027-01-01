"""Backend-neutral contracts. No filesystem, SQLite or DSH dependencies."""
from typing import Protocol
import re
from pathlib import PurePosixPath
from knowledge.shared.record_schema import empty, shape, validate_records
from knowledge.shared.util import canonical_json,JsonBudget, digest, require, fit_read_response
from knowledge.shared.trust import effective_claim
from . import retrieval_diagnostics as rd

ROLES = {'reader': 0, 'contributor': 1, 'reviewer': 2, 'admin': 3}


class Storage(Protocol):
    def execute(self, token: str, project: str, action: str, request: dict) -> dict: ...


def bounded_text(value, limit=128, *, multiline=False):
    require(isinstance(value, str) and 0 < len(value.encode('utf-16-le',errors='surrogatepass'))//2 <= limit and value == value.strip()
            and not any(ord(c) < 32 and not (multiline and c in "\r\n\t") for c in value), 'invalid-text')
    canonical_json(value)
    return value


def integer(value, minimum, maximum):
    require(type(value) is int and minimum <= value <= maximum, 'invalid-integer')
    return value


def proposal_records(records):
    # A remote client cannot assert independent verification. Review does not
    # turn a client assertion into verified-source evidence.
    shape(records)
    require(sum(map(len,records.values())) in range(1,1001), 'invalid-proposal-size')
    for claim in records['claims']:
        require(claim['status'] != 'CONFIRMED', 'server-source-verification-required')
    return records


def merged_records(existing, patch, states=None):
    combined = empty()
    kinds = {}
    for group in combined:
        items = {r['id']: r for r in existing[group]}
        for r in patch[group]:
            if states is not None and r['id'] in items:
                require(group=='claims' and items[r['id']]['status']!='CONFIRMED','verified-or-source-record-requires-native-review')
            require(r['id'] not in kinds or kinds[r['id']] == group, 'duplicate-record-id')
            items[r['id']] = r
        combined[group] = list(items.values())
        kinds.update((i, group) for i in items)
    if states is None:
        validate_records(combined)
    else:
        from knowledge.shared.lifecycle import validate_model
        new_states = dict(states)
        for group in patch:
            for record in patch[group]:
                identifier=record['id']
                require(identifier not in states or states[identifier]['lifecycle']=='active','inactive-record')
                new_states[identifier]={'lifecycle':'active','successor':None}
        validate_model(combined,new_states)
    return combined


def links(group, record):
    fields = {'claims': ['evidence', 'depends_on', 'conflicts_with'],
              'evidence': ['substantiates'], 'relationships': ['from', 'to']}[group]
    for field in fields:
        values = record.get(field, [])
        for target in values if isinstance(values, list) else [values]:
            yield target, field


def verified_patch(patch, existing, source_entry, actor, date):
    """Reviewer attests the meaning; server verifies the exact source hash.

    No contributor can promote a claim. This check is scoped to an immutable
    server-captured Git revision, never an assertion of live worktree truth.
    """
    evidence={e['id']:e for e in existing['evidence']+patch['evidence']}
    output={**patch,'claims':[]}
    for claim in patch['claims']:
        allowed={'direct-authoritative'} if claim['type']=='business_rule' else {'direct-authoritative','direct-technical'}
        sufficient=False
        for identifier in claim['evidence']:
            proof=evidence.get(identifier)
            if not proof or proof['type'] not in allowed or proof['status']!='active' or claim['id'] not in proof['substantiates']:
                continue
            path=proof['source']
            if isinstance(path,dict):continue
            if '\\' in path or PurePosixPath(path).is_absolute() or '..' in PurePosixPath(path).parts:continue
            location=proof.get('location')
            if isinstance(location,dict):location=location.get('reference')
            if not isinstance(location,str) or not re.fullmatch(re.escape(path)+r'#L[1-9]\d*(?:-L[1-9]\d*)?',location):continue
            entry=source_entry(path)
            if entry and entry.get('hash') and proof.get('content_hash')==entry['hash'] and entry.get('status')!='blocked':
                sufficient=True
        require(sufficient,'server-source-verification-required',claim['id'])
        output['claims'].append(dict(claim,status='CONFIRMED',last_verified=date,
                                     provenance={'actor':str(actor),'method':'human-reviewed-source-v1'}))
    require(bool(output['claims']),'no-claims-to-confirm')
    shape(output)
    return output


def source_hints(request):
    paths=request.get('source_paths') or []
    require(isinstance(paths,list) and len(paths)<=32,'invalid-source-path-hints')
    result=[]
    for hint in paths:
        path=bounded_text(hint,512).split('#L',1)[0]
        require(path.endswith(('.cs','.csproj','.props','.targets')) and not PurePosixPath(path).is_absolute() and '\\' not in path and ':' not in path and all(p not in ('','.','..') for p in path.split('/')),'invalid-source-path-hints')
        result.append(path)
    return sorted(set(result))


def delta(result,request,source,max_bytes):
    known=request.get('known')
    if known is None:return result
    require(isinstance(known,dict) and len(known)<=100 and all(isinstance(k,str) and len(k)<=300 and isinstance(v,str) and re.fullmatch('[a-f0-9]{64}',v) for k,v in known.items()),'invalid-context-known-fingerprints')
    evidence={e['id']:e for e in result['evidence']};manifest={};unchanged=[];keep=[]
    for claim in result['claims']:
        proofs=[evidence[i] for i in claim['evidence'] if i in evidence]
        fp=digest([(source or {}).get('identity'),claim,proofs]);manifest[claim['id']]=fp
        if known.get(claim['id'])==fp and claim['status']=='CONFIRMED' and len(proofs)==len(claim['evidence']) and not claim['conflicts_with']:
            unchanged.append({'id':claim['id'],'fingerprint':fp,'evidence_ids':claim['evidence']})
        else:keep.append(claim)
    needed={i for claim in keep for i in claim['evidence']}
    response={**result,'claims':keep,'evidence':[e for e in result['evidence'] if e['id'] in needed],
              'context_delivery':{'fingerprints':manifest,'unchanged':unchanged,'not_returned':sorted(set(known)-set(manifest)),
                                  'full_claim_count':len(result['claims']),'changed_count':len(keep),
                                  'note':'Reuse only exact client-held claim and evidence; not returned is not proof of retirement.'}}
    return response if len(canonical_json(response).encode())<=max_bytes else result


def context(records, request, generation, source=None, verified_ids=(), candidate_limit=False):
    value=request.get('task')
    task=bounded_text(value.strip() if isinstance(value,str) else value,10000,multiline=True)
    max_bytes = integer(request.get('max_bytes', 16000), 1024, 65536)
    max_items = integer(request.get('max_items', 10), 1, 50)
    require(type(request.get('include_unconfirmed',True)) is bool,'invalid-status-policy')
    require(not request.get('use_dictionary',False),'server-dictionary-unavailable')
    paths=set(source_hints(request))
    words = set(re.findall(r'\w+',task.casefold()))
    evidence = {r['id']: r for r in records['evidence']}
    scored = []
    observed=rd.active.get()
    raw_status={r['id']:r['status'] for r in records['claims']} if observed is not None else {}
    if observed is not None:
        rd.count('materialized_claims',len(records['claims']))
        if not source or source.get('state')!='captured':rd.count('source_unavailable')
        if candidate_limit:rd.count('candidate_cap_reached')
        rd.private_record('source',source)
        if observed.private:observed.verified_ids=set(verified_ids)
    for raw in records['claims']:
        claim = effective_claim(raw, evidence)
        confirmed=claim['status']=='CONFIRMED' and claim['id'] in verified_ids
        if observed is not None:
            rd.count('missing_proof',sum(i not in evidence for i in claim['evidence']))
            rd.count('inactive_proof',sum(i in evidence and evidence[i].get('status')!='active' for i in claim['evidence']))
        if not confirmed and request.get('include_unconfirmed',True) is not True:
            if observed is not None:rd.count('authority_filtered')
            continue
        score = len(words & set(re.findall(r'\w+',claim['statement'].casefold())))
        score+=128*any(isinstance(evidence[i]['source'],str) and evidence[i]['source'] in paths for i in claim['evidence'] if i in evidence)
        if score:
            # Server cannot attest freshness without a verified checkout.
            scored.append((score, claim['id'], claim))
    result = {'ok': True, 'result': 'matches-with-gaps' if scored else 'no-match',
              'generation': generation, 'partial': True, 'claims': [], 'evidence': [],
              'diagnostics': {'freshness': 'server-source-not-verified',
                              'next_action': 'Verify source code; historical records are not current proof.'}}
    if source is not None:
        result['diagnostics']['source']=source
    if candidate_limit:
        result['diagnostics']['candidate_limit']=True
    if verified_ids:
        result['diagnostics']['verification_scope']='reviewed-against-captured-git-revision'
        result['diagnostics']['freshness']='captured-revision-only'
    ranked=sorted(scored,key=lambda v: (-v[0],v[1]))
    if observed is not None:
        rd.count('ranked_claims',len(ranked))
        if not ranked:rd.count('no_ranked_claim')
        if observed.private:
            rd.private_record('ranked',[{
                'claim':claim if claim['id'] in verified_ids and claim['status']=='CONFIRMED' else dict(claim,status='NEEDS_HUMAN_CONFIRMATION',last_verified=None),
                'evidence':[evidence[i] for i in claim['evidence'] if i in evidence]
            } for _,_,claim in ranked])
    seen = set()
    tracker=JsonBudget(result,max_bytes)
    for position,(_, _, claim) in enumerate(ranked):
        if len(result['claims'])>=max_items:
            if observed is not None:rd.count('item_limit',len(ranked)-position)
            break
        # Do not present historical or model-proposed content as confirmed.
        item = claim if claim['id'] in verified_ids and claim['status']=='CONFIRMED' else dict(claim, status='NEEDS_HUMAN_CONFIRMATION', last_verified=None)
        proofs = [evidence[i] for i in claim['evidence'] if i in evidence and i not in seen]
        if not tracker.extend({'claims':[item],'evidence':proofs}):
            if observed is not None:rd.count('byte_limit')
            continue
        if observed is not None and item['status']!=raw_status.get(claim['id'],claim['status']):
            rd.count('authority_downgrade')
        seen.update(e['id'] for e in proofs)
    if not result['claims']:
        result['result'] = 'no-match'
    delivered=fit_read_response(delta(result,request,source,max_bytes),max_bytes)
    if observed is not None:
        rd.count('selected_claims',len(result['claims']))
        rd.count('selected_evidence',len(result['evidence']))
        rd.count('delta_reused',len(delivered.get('context_delivery',{}).get('unchanged',[])))
        if not delivered.get('ok'):rd.count('response_budget_exceeded')
    return delivered
