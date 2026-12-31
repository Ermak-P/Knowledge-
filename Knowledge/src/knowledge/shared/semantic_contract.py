"""Pure, bounded Roslyn analyzer output protocol validation.

Validating the analyzer's structure does not publish an index or establish
runtime behavior. The caller independently binds source and compilation scope.
"""
import hashlib
import re
from .util import require

VERSION=1
MAX_OUTPUT=96*1024*1024
MAX_NODES=100000
MAX_EDGES=200000
EDGES={'project_reference','declares','inherits','implements','implements_member','overrides','calls','references','di_registration'}
KINDS={'project','class','struct','record','record_struct','interface','enum','delegate','method','constructor','property','field','event'}


def identifier(project,target,configuration,doc):
    return 'sym.'+hashlib.sha256('\0'.join((project,target,configuration,doc)).encode()).hexdigest()


def text(value,limit=4096):
    return isinstance(value,str) and 0<len(value)<=limit and not any(ord(c)<32 for c in value)


def validate_header(result, request):
    require(isinstance(result,dict) and set(result)=={'version','input_id','compiler','projects','gaps','symbols','edges','di','unindexed_calls'}
            and result['version']==VERSION and result['input_id']==request['input_id'] and text(result['compiler'],100),
            'invalid-semantic-output')
    require(all(isinstance(result[k],list) for k in ('projects','gaps','symbols','edges','di'))
            and len(result['symbols'])<=MAX_NODES and len(result['edges'])<=MAX_EDGES and len(result['di'])<=MAX_EDGES
            and type(result['unindexed_calls']) is int and result['unindexed_calls']>=0,'invalid-semantic-output')


def compiled_projects(result, request):
    models={p['path']:p for p in request['projects']}
    success={}
    for row in result['projects']:
        require(isinstance(row,dict) and set(row)=={'project','reference_packs'} and row['project'] in models
                and row['project'] not in success and isinstance(row['reference_packs'],list)
                and 0<len(row['reference_packs'])<=4 and all(text(p,200) for p in row['reference_packs']),
                'invalid-semantic-compiled-project')
        success[row['project']]=row
    failed={}
    for row in result['gaps']:
        require(isinstance(row,dict) and set(row)=={'project','reason','diagnostics'}
                and row['project'] in models and row['project'] not in success and row['project'] not in failed
                and text(row['reason'],100) and (row['diagnostics'] is None or
                isinstance(row['diagnostics'],list) and len(row['diagnostics'])<=32 and all(re.fullmatch(r'[A-Z]+\d+',v) for v in row['diagnostics'])),
                'invalid-semantic-gap')
        failed[row['project']]=row
    require(set(success)|set(failed)==set(models),'semantic-project-coverage-mismatch')
    return models, success


def validate_proof(value, proofs, paths=None):
    require(isinstance(value,dict) and set(value)=={'path','line','column'} and value['path'] in proofs
            and (paths is None or value['path'] in paths) and type(value['line']) is int
            and 1<=value['line']<=proofs[value['path']]['lines'] and type(value['column']) is int
            and 1<=value['column']<=1000000,'invalid-semantic-evidence')


def validate_symbols(result, prepared, success, allowed, proofs):
    symbols={}
    for row in result['symbols']:
        require(isinstance(row,dict) and {'id','project','target','configuration','documentation_id','name','signature','kind','evidence'}<=set(row)<=
                    {'id','project','target','configuration','documentation_id','name','signature','kind','evidence','accessibility','test'}
                and row['project'] in success and row['target']==prepared['target'] and row['configuration']==prepared['configuration']
                and text(row['documentation_id']) and row['id']==identifier(row['project'],row['target'],row['configuration'],row['documentation_id'])
                and row['id'] not in symbols and text(row['name']) and text(row['signature']) and row['kind'] in KINDS
                and isinstance(row['evidence'],list) and 0<len(row['evidence'])<=1024,'invalid-semantic-symbol')
        if 'accessibility' in row:require(row['accessibility'] in ('NotApplicable','Private','ProtectedAndInternal','Protected','Internal','ProtectedOrInternal','Public'),'invalid-semantic-accessibility')
        test=row.get('test')
        if test is not None:
            require(isinstance(test,dict) and set(test)=={'framework','full_name','attributes','is_test','is_lifecycle'}
                    and test['framework']=='NUnit' and text(test['full_name']) and isinstance(test['attributes'],list)
                    and len(test['attributes'])<=64 and all(text(a,128) for a in test['attributes'])
                    and type(test['is_test']) is bool and type(test['is_lifecycle']) is bool,'invalid-semantic-test')
        if row['kind']=='project':require(row['documentation_id']=='P:'+row['project'],'invalid-semantic-project-symbol')
        for source in row['evidence']:validate_proof(source, proofs, allowed[row['project']])
        symbols[row['id']]=row
    require(all(identifier(p,prepared['target'],prepared['configuration'],'P:'+p) in symbols for p in success),
            'semantic-project-symbol-missing')
    return symbols


def validate_edges(result, models, symbols, allowed, proofs):
    for edge in result['edges']:
        require(isinstance(edge,dict) and set(edge)=={'from','to','kind','evidence'}
                and edge['from'] in symbols and edge['to'] in symbols and edge['kind'] in EDGES,'invalid-semantic-edge')
        validate_proof(edge['evidence'], proofs)
        if edge['kind']=='project_reference':
            left,right=symbols[edge['from']],symbols[edge['to']]
            location=models[left['project']]['reference_locations'].get(right['project'])
            require(left['kind']==right['kind']=='project' and location and
                    edge['evidence']=={'path':left['project'],**location},'invalid-semantic-project-reference')
        if edge['kind'] not in ('di_registration','implements_member'):
            require(edge['evidence']['path'] in allowed[symbols[edge['from']]['project']],'invalid-semantic-edge-source')


def validate_registrations(result, symbols, proofs):
    for row in result['di']:
        require(isinstance(row,dict) and set(row)=={'caller','name','resolved','service','implementation','evidence'}
                and row['name'] in ('AddScoped','AddSingleton','AddTransient') and type(row['resolved']) is bool
                and all(row[k] is None or row[k] in symbols for k in ('caller','service','implementation'))
                and (row['resolved'] or row['service'] is None and row['implementation'] is None),'invalid-semantic-di')
        validate_proof(row['evidence'], proofs)


def validate_output(result, request, prepared):
    validate_header(result, request)
    models, success = compiled_projects(result, request)
    allowed={p:{p,*[f['path'] for f in models[p]['files']]} for p in success}
    proofs={p:prepared['proofs'][p] for paths in allowed.values() for p in paths}
    symbols = validate_symbols(result, prepared, success, allowed, proofs)
    validate_edges(result, models, symbols, allowed, proofs)
    validate_registrations(result, symbols, proofs)
    return proofs
