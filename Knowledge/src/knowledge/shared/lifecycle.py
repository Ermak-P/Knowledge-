"""Pure revision and graph validation contracts."""
from copy import deepcopy
from datetime import datetime, timezone
from .util import require

def now():
    return datetime.now(timezone.utc).isoformat()

def envelope(value):
    from .record_schema import shape, empty
    require(isinstance(value,dict) and set(value)=={'version','operation','operations','reason','source'}, 'invalid-candidate-envelope')
    require(type(value['version']) is int and value['version']==2 and value['operation']=='batch','unsupported-operation')
    require(isinstance(value['reason'],str) and bool(value['reason'].strip()),'reason-required')
    require(value['source'] is None or isinstance(value['source'],dict),'invalid-source-binding')
    if value['source'] is not None:
        import re
        source=value['source']
        from .confluence import is_binding,binding_shape
        if is_binding(source):binding_shape(source)
        else:require(set(source) in ({'identity','revision','kind'},{'identity','revision','kind','delta'}) and isinstance(source['identity'],str) and re.fullmatch('[a-f0-9]{64}',source['identity']) and (source['revision'] is None or isinstance(source['revision'],str)) and source['kind'] in ('committed','working-tree-with-hashes','filesystem-no-history','primary-commit'),'invalid-source-binding',{'expected_kinds':['committed','working-tree-with-hashes','filesystem-no-history','primary-commit','confluence']})
    require(isinstance(value['operations'],list) and 0<len(value['operations'])<=10000,'invalid-operations')
    value=deepcopy(value)
    seen=set()
    records=empty()
    for op in value['operations']:
        require(isinstance(op,dict) and set(op)=={'action','kind','id','expected','payload','successor'},'invalid-operation-fields')
        require(op['action'] in ('add','update','retire','supersede','reactivate') and op['kind'] in ('claims','evidence','relationships'),'unsupported-operation')
        require(isinstance(op['id'],str) and op['id'] not in seen,'ambiguous-operation-target');seen.add(op['id'])
        require(type(op['expected']) is int and op['expected']>=0,'invalid-expected-revision')
        if op['action']=='reactivate':require(op['kind'] in ('claims','relationships'),'unsupported-reactivation-kind')
        if op['action'] in ('add','update','reactivate'):
            require(op['successor'] is None and isinstance(op['payload'],dict) and op['payload'].get('id')==op['id'],'invalid-operation-payload')
            field='evidence' if op['kind']=='claims' else 'substantiates' if op['kind']=='evidence' else None
            if field and isinstance(op['payload'].get(field),list) and all(isinstance(i,str) for i in op['payload'][field]):
                op['payload'][field]=list(dict.fromkeys(op['payload'][field]))
            records[op['kind']].append(op['payload'])
        else:
            require(op['payload'] is None,'unexpected-operation-payload')
            require(op['kind'] in ('claims','relationships'),'unsupported-retirement-kind')
            require((op['action']=='supersede' and op['kind']=='claims' and isinstance(op['successor'],str) and op['successor']!=op['id']) or
                    (op['action']=='retire' and op['successor'] is None),'invalid-successor')
    shape(records)
    require(all(c['evidence'] for c in records['claims']),'candidate-requires-evidence')
    from .confluence import is_binding
    require(is_binding(value['source']) or not any(is_binding(e.get('source')) for e in records['evidence']),
            'confluence-requires-native-source-binding')
    return value

def op(action,kind,identifier,expected,payload=None,successor=None):
    return dict(action=action,kind=kind,id=identifier,expected=expected,payload=payload,successor=successor)

def batch(operations,reason,source=None):
    return envelope(dict(version=2,operation='batch',operations=operations,reason=reason,source=source))

def validate_model(records,states):
    """Validate full references and the current graph separately from historical edges."""
    from .record_schema import shape
    shape(records)
    claims={r['id']:r for r in records['claims']};evidence={r['id']:r for r in records['evidence']}
    require(set(states)=={r['id'] for rs in records.values() for r in rs},'revision-identity-mismatch')
    active={i for i,s in states.items() if s['lifecycle']=='active'}
    # Exact statements: case, whitespace and quoted values carry meaning.
    statements=[c['statement'] for i,c in claims.items() if i in active]
    require(len(statements)==len(set(statements)),'duplicate-statement')
    validate_successors(states,set(claims))
    from .validation import validate_graph
    validate_graph({'claim': claims, 'evidence': evidence,
                    'relationship': {r['id']: r for r in records['relationships']}}, active=active)
    return []

def validate_successors(states,claims):
    for identifier,state in states.items():
        if state['lifecycle']!='superseded':continue
        seen={identifier};target=state['successor']
        while True:
            require(target in claims,'successor-must-be-claim')
            require(target not in seen,'successor-cycle')
            seen.add(target);successor=states[target]
            if successor['lifecycle']=='active':break
            require(successor['lifecycle']=='superseded','inactive-successor-terminal')
            target=successor['successor']

def resulting_record(change,previous):
    """One transition definition for preview and commit; target checks stay upstream."""
    action=change['action']
    states={'add':'active','update':'active','reactivate':'active','retire':'retired','supersede':'superseded'}
    require(action in states,'unsupported-operation')
    payload=change['payload'] if action in ('add','update','reactivate') else previous
    require(payload is not None,'unknown-operation-target')
    return deepcopy(payload),states[action],change['successor']
