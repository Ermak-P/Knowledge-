"""Provided Contract v1 validator; retained for semantic compatibility. Filesystem installer removed; semantic validation retained."""
from datetime import date, datetime
import json
import re
from .util import require


MANIFEST = {
    'format': 'universal-architecture-kb', 'format_version': '1.0.0',
    'schema_versions': {'claim': '1.0.0', 'evidence': '1.0.0', 'relationship': '1.0.0'},
    'capabilities': ['init', 'validate', 'check-scaffold', 'version'],
    'storage': {'manifest': 'JSON-compatible YAML 1.2', 'records': 'UTF-8 JSON, one object per file',
                'documentation': 'Markdown'},
}
SCHEMA_HASHES = {
    'claim': '43c3c811e9a9f2b32dfcbeba1519d5a4f0024ca36378b457aeafcbf63da9d2cc',
    'evidence': '984f980ab218359871f4fc8424b748cc093688c42b762d07e0e225170c768bcf',
    'relationship': '31ee6cb31d25adca58ece3bf8c6db08660f910c8eb040b84f24c39740be5d95a',
}
CONFLUENCE_EVIDENCE_SCHEMA='0fc053f3e500a90ac28c44c2922c8acd8900db8b7a042b124c83a7bc40bce8ed'
CONFLUENCE_STAGE2_SCHEMA='c3dbbcd09efd0f82e979b1a047c9941590f0b5d7d1a7838c65ce13eefca9c2c8'


def schema_errors(value, schema, location='$'):
    errors = []
    if 'anyOf' in schema:
        if not any(not schema_errors(value, option, location) for option in schema['anyOf']):
            errors.append(location + ': no allowed alternative matches')
        return errors
    types = {'object': dict, 'array': list, 'string': str, 'null': type(None),'integer':int}
    if schema.get('type')=='integer' and type(value) is not int:return [location+': expected integer']
    if 'type' in schema and not isinstance(value, types[schema['type']]):
        return [location + ': expected ' + schema['type']]
    if 'enum' in schema and value not in schema['enum']:
        errors.append(location + ': value outside enumeration')
    if type(value) is int and 'minimum' in schema and value<schema['minimum']:errors.append(location+': below minimum')
    if isinstance(value, dict):
        for key in schema.get('required', []):
            if key not in value:
                errors.append(location + ': missing ' + key)
        properties = schema.get('properties', {})
        for key in sorted(value):
            if key in properties:
                errors.extend(schema_errors(value[key], properties[key], location + '.' + key))
            elif schema.get('additionalProperties') is False:
                errors.append(location + ': unknown field ' + key)
    if isinstance(value, list):
        if schema.get('uniqueItems') and len({json.dumps(item, sort_keys=True) for item in value}) != len(value):
            errors.append(location + ': duplicate array entries')
        for index, item in enumerate(value):
            errors.extend(schema_errors(item, schema.get('items', {}), f'{location}[{index}]'))
    if isinstance(value, str):
        if len(value) < schema.get('minLength', 0):
            errors.append(location + ': string too short')
        if 'pattern' in schema and not re.search(schema['pattern'], value):
            errors.append(location + ': invalid string pattern')
        try:
            if schema.get('format') == 'date':
                if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', value):
                    raise ValueError()
                date.fromisoformat(value)
            if schema.get('format') == 'date-time':
                if not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})', value):
                    raise ValueError()
                datetime.fromisoformat(value.replace('Z', '+00:00'))
        except ValueError:
            errors.append(location + ': invalid ' + schema['format'])
    return errors


def check_schema(schema):
    if not isinstance(schema, dict):
        raise ValueError('schema must be an object')
    supported = {'$schema', 'type', 'required', 'properties', 'additionalProperties', 'enum',
                 'anyOf', 'items', 'uniqueItems', 'minLength', 'pattern', 'format','minimum'}
    if set(schema) - supported:
        raise ValueError('unsupported schema keywords: ' + ', '.join(sorted(set(schema) - supported)))
    if 'type' in schema and schema['type'] not in ['object', 'array', 'string', 'null','integer']:
        raise ValueError('unsupported schema type')
    if 'pattern' in schema:
        re.compile(schema['pattern'])
    for child in schema.get('properties', {}).values():
        check_schema(child)
    for child in schema.get('anyOf', []):
        check_schema(child)
    if 'items' in schema:
        check_schema(schema['items'])


def validate_graph(records, all_ids=None, *, active=None):
    """Common graph checks. V1 aggregates errors; V2 checks the active graph."""
    claims, evidence, relationships = (records[kind] for kind in ('claim', 'evidence', 'relationship'))
    errors = []
    legacy = active is None
    if legacy:
        active = set(claims) | set(relationships)

    def issue(identifier, message, code, details=None):
        if not legacy:
            require(False, code, details)
        errors.append(f'{all_ids[identifier]}: {identifier}: {message}')

    for identifier, item in evidence.items():
        for target in item['substantiates']:
            if target not in claims:
                issue(identifier, 'substantiates missing claim ' + target, 'orphan-evidence')
    for identifier, claim in claims.items():
        for field, targets in [('evidence', evidence), ('depends_on', claims), ('conflicts_with', claims)]:
            for target in claim[field]:
                if target not in targets:
                    issue(identifier, field + ' references missing identifier ' + target,
                          'orphan-claim-evidence' if field == 'evidence' else 'orphan-or-self-claim-reference')
                elif field != 'evidence' and target == identifier:
                    issue(identifier, field + ' prohibits self-reference ' + target, 'orphan-or-self-claim-reference')
                elif identifier in active and field == 'depends_on' and target not in active:
                    issue(identifier, 'inactive dependency ' + target, 'active-dependent-needs-reviewed-change', identifier)
                elif identifier in active and target in active and field == 'conflicts_with' and identifier not in claims[target]['conflicts_with']:
                    issue(identifier, 'asymmetric conflict with ' + target, 'asymmetric-current-conflict')
        if identifier in active and claim['status'] == 'CONFIRMED':
            allowed = ('direct-authoritative',) if claim['type'] == 'business_rule' else ('direct-authoritative', 'direct-technical')
            # V2 retains historical evidence and evaluates current freshness separately.
            sufficient = any(item['type'] in allowed and item.get('location') and identifier in item['substantiates']
                             and (not legacy or item['status'] == 'active')
                             for key in claim['evidence'] if (item := evidence.get(key)))
            if not sufficient:
                issue(identifier, 'CONFIRMED requires active, appropriate direct evidence with location and explicit substantiates link',
                      'confirmed-requires-support')
            if claim['last_verified'] is None:
                issue(identifier, 'CONFIRMED requires last_verified date', 'confirmed-requires-support')
    edges = set()
    for identifier, relation in relationships.items():
        start, end, kind = relation['from'], relation['to'], relation['type']
        if start not in claims or end not in claims:
            issue(identifier, f'relationship has missing claim: {start} -> {end}', 'orphan-or-self-relationship')
        elif start == end:
            issue(identifier, 'relationship prohibits self-reference ' + start, 'orphan-or-self-relationship')
        elif identifier in active:
            if start not in active or end not in active:
                issue(identifier, 'inactive relationship endpoint', 'active-relationship-needs-reviewed-change', identifier)
            elif end not in claims[start][kind]:
                issue(identifier, f'relationship must match claim {start}.{kind}: {end}', 'current-relationship-mismatch')
        if identifier not in active:
            continue
        edge = (kind, *sorted((start, end))) if kind == 'conflicts_with' else (kind, start, end)
        if edge in edges:
            issue(identifier, f'duplicate relationship {start} -> {end}', 'duplicate-current-relationship')
        edges.add(edge)
    pending = {key: set(value['depends_on']) & claims.keys() & active for key, value in claims.items() if key in active}
    # Kahn traversal: no recursion, and no repeated scan of all remaining nodes.
    dependents = {}
    ready = [key for key, dependencies in pending.items() if not dependencies]
    for key, dependencies in pending.items():
        for dependency in dependencies:
            dependents.setdefault(dependency, []).append(key)
    while ready:
        key = ready.pop()
        del pending[key]
        for dependent in dependents.get(key, ()):
            pending[dependent].remove(key)
            if not pending[dependent]:
                ready.append(dependent)
    if pending:
        if not legacy:
            require(False, 'dependency-cycle')
        errors.append('knowledge/claims: dependency cycle involving ' + ', '.join(sorted(pending)))
    warnings = []
    if legacy:
        warnings.append('Structural validation does not prove claim truth, source authority, or evidence freshness; human review is required.')
        for identifier, claim in claims.items():
            for target in claim['conflicts_with']:
                if target in claims and identifier < target:
                    warnings.append(f'{all_ids[identifier]}: unresolved conflict {identifier} <-> {target} ({all_ids[target]})')
    return errors, warnings
