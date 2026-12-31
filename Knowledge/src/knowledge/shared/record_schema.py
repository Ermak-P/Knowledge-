"""Pure record schemas and graph validation, independent of SQLite.

A schema snapshot is scoped to one owned transaction; package files are
validated again on the next transaction rather than globally trusted.
"""
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
import hashlib
import json
from pathlib import Path
from . import validation
from .read_metrics import measured
from .util import canonical_json, loads, require

GROUPS = {'claims': 'knowledge/claims', 'evidence': 'evidence', 'relationships': 'knowledge/relationships'}
KINDS = {'claims': 'claim', 'evidence': 'evidence', 'relationships': 'relationship'}
SCHEMAS = Path(__file__).resolve().parents[1] / 'schemas'
_schema_snapshot=ContextVar('knowledge-validation-schema-snapshot',default=None)


@contextmanager
def validation_schemas():
    """Trusted package schemas read once per transaction, never across commits."""
    token=_schema_snapshot.set({})
    try:yield
    finally:_schema_snapshot.reset(token)


def empty():
    return {g: [] for g in GROUPS}


def shape(records):
    require(isinstance(records, dict) and set(records) == set(GROUPS), 'invalid-record-groups')
    ids = set()
    with validation_schemas() if _schema_snapshot.get() is None else nullcontext():
        cache = _schema_snapshot.get()
        for group, items in records.items():
            require(isinstance(items, list), 'invalid-record-list')
            kind = KINDS[group]
            path = SCHEMAS / (kind + '.schema.json')
            if path not in cache:
                schema = loads(path.read_text(encoding='utf-8'))
                hashed = hashlib.sha256(json.dumps(schema, sort_keys=True).encode()).hexdigest()
                supported = {validation.SCHEMA_HASHES[kind]}
                if kind == 'evidence':
                    supported.update((validation.CONFLUENCE_EVIDENCE_SCHEMA, validation.CONFLUENCE_STAGE2_SCHEMA))
                require(hashed in supported, 'invalid-dataset', [str(path) + ': unsupported schema'])
                validation.check_schema(schema)
                cache[path] = schema
            for item in items:
                issues = validation.schema_errors(item, cache[path])
                require(not issues, 'invalid-record', issues)
                require(item['id'] not in ids, 'duplicate-record-id')
                ids.add(item['id'])


@measured('graph_validation')
def validate_records(records):
    shape(records)
    indexed = {KINDS[group]: {item['id']:item for item in items} for group,items in records.items()}
    names = {item['id']:GROUPS[group]+'/'+str(index)+'.json' for group,items in records.items() for index,item in enumerate(items)}
    # Reject values that cannot be persisted as canonical UTF-8 JSON.
    canonical_json(records)
    errors, warnings = validation.validate_graph(indexed, names)
    require(not errors, 'invalid-dataset', errors)
    return warnings


