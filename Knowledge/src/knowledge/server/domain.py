"""Backend-neutral contracts. No filesystem, SQLite or DSH dependencies."""
from typing import Protocol
import re
from pathlib import PurePosixPath
from knowledge.core.record_schema import empty, shape, validate_records
from knowledge.core.util import canonical_json, digest, require, fit_read_response
from knowledge.core.trust import effective_claim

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
        from knowledge.core.lifecycle import validate_model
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


def context(records, request, generation, source=None, verified_ids=(), candidate_limit=False):
    value=request.get('task')
    task=bounded_text(value.strip() if isinstance(value,str) else value,10000,multiline=True)
    max_bytes = integer(request.get('max_bytes', 16000), 1024, 65536)
    max_items = integer(request.get('max_items', 10), 1, 50)
    words = set(re.findall(r'\w+',task.casefold()))
    evidence = {r['id']: r for r in records['evidence']}
    scored = []
    for raw in records['claims']:
        claim = effective_claim(raw, evidence)
        if (claim['status'] != 'CONFIRMED' or claim['id'] not in verified_ids) and request.get('include_unconfirmed',True) is not True:
            continue
        score = len(words & set(re.findall(r'\w+',claim['statement'].casefold())))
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
    seen = set()
    for _, _, claim in sorted(scored, key=lambda v: (-v[0], v[1])):
        if len(result['claims'])>=max_items:
            break
        # Do not present historical or model-proposed content as confirmed.
        item = claim if claim['id'] in verified_ids and claim['status']=='CONFIRMED' else dict(claim, status='NEEDS_HUMAN_CONFIRMATION', last_verified=None)
        proofs = [evidence[i] for i in claim['evidence'] if i in evidence and i not in seen]
        candidate = dict(result, claims=result['claims']+[item], evidence=result['evidence']+proofs)
        if len(canonical_json(candidate).encode()) > max_bytes:
            continue
        result = candidate
        seen.update(e['id'] for e in proofs)
    if not result['claims']:
        result['result'] = 'no-match'
    return fit_read_response(result, max_bytes)
