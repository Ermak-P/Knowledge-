"""Interpret source provenance without rewriting sealed historical records."""
from copy import deepcopy

MODEL_METHODS = frozenset(('harness-reviewed-source-v1', 'dsh-reviewed-source-v1'))
DOCUMENT_PREFIX = 'confluence-documentation-v1:'
HUMAN_METHOD = 'human-reviewed-source-v1'


def effective_claim(claim, evidence=None):
    method = claim['provenance']['method']
    inferred=method in MODEL_METHODS or method in (DOCUMENT_PREFIX+'implementation',DOCUMENT_PREFIX+'historical',DOCUMENT_PREFIX+'proposed')
    if method.startswith(DOCUMENT_PREFIX) and evidence is not None:
        # A model-selected quote confirms the document text, not a paraphrase.
        supported=any((proof:=evidence.get(i)) is not None and
                      proof['status']=='active' and proof['description'].strip()==claim['statement'].strip()
                      for i in claim['evidence'])
        inferred=inferred or not supported
    if claim['status'] == 'CONFIRMED' and inferred:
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
