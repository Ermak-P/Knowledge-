"""Interpret source provenance without rewriting sealed historical records."""
from copy import deepcopy

MODEL_METHODS = frozenset(('harness-reviewed-source-v1', 'dsh-reviewed-source-v1'))
DOCUMENT_PREFIX = 'confluence-documentation-v1:'
HUMAN_METHOD = 'human-reviewed-source-v1'

INFERRED_DOCUMENT_ROLES = frozenset(('implementation', 'historical', 'proposed'))
INFERRED_METHODS = MODEL_METHODS | frozenset(DOCUMENT_PREFIX + role for role in INFERRED_DOCUMENT_ROLES)


def document_method(role):
    return DOCUMENT_PREFIX + role


def quote_matches(statement, quote):
    """Compare exact document text after trimming Python Unicode whitespace."""
    return isinstance(statement, str) and isinstance(quote, str) and statement.strip() == quote.strip()


def document_is_inferred(role, statement, quote):
    return role in INFERRED_DOCUMENT_ROLES or not quote_matches(statement, quote)


def effective_claim(claim, evidence=None):
    if claim['status'] != 'CONFIRMED':
        return claim
    method = claim['provenance']['method']
    if method in INFERRED_METHODS:
        return dict(claim, status='INFERRED', last_verified=None)
    if method.startswith(DOCUMENT_PREFIX) and evidence is not None:
        # A model-selected quote confirms the document text, not a paraphrase.
        supported = any(
            (proof := evidence.get(i)) is not None
            and proof['status'] == 'active'
            and quote_matches(claim['statement'], proof['description'])
            for i in claim['evidence']
        )
        if not supported:
            return dict(claim, status='INFERRED', last_verified=None)
    return claim


def project_candidate(value,evidence=None):
    """Apply current confidence policy to a derived plan, not to original CIDs."""
    from collections import ChainMap
    evidence=evidence or {}
    if value.get('version') != 2:
        if value.get('version')!=1:return value
        evidence=ChainMap({e['id']:e for e in value['records']['evidence']},evidence)
        return {**value,'records':{**value['records'],'claims':[effective_claim(c,evidence) for c in value['records']['claims']]}}
    evidence=ChainMap({op['id']:op['payload'] for op in value['operations'] if op['kind']=='evidence' and op.get('payload')},evidence)
    result = None
    for index, op in enumerate(value['operations']):
        claim = op.get('payload')
        if op['kind'] == 'claims' and claim is not None:
            projected = effective_claim(claim,evidence)
            if projected is not claim:
                if result is None:
                    result = deepcopy(value)
                result['operations'][index]['payload'] = projected
    return value if result is None else result
