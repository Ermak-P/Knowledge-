"""Inventory of persisted metadata types and their identity-transfer policy.

Only structural markers and host-local observations can belong to an empty
store. Unknown extensions are never silently moved or treated as empty.
Row-local validators complement the existing cross-table control validators.
"""
from dataclasses import dataclass
from datetime import datetime
import hashlib
import re
from .util import loads, require

HEX=re.compile(r'[a-f0-9]{64}\Z')
SHA=re.compile(r'[a-f0-9]{40}|[a-f0-9]{64}')
FINGERPRINT=re.compile(r'sha256:[a-f0-9]{64}\Z')


def need(ok):require(ok,'identity-invalid-metadata-value')

def hex64(value):return isinstance(value,str) and HEX.fullmatch(value) is not None

def stamp(value):
    try:
        parsed=datetime.fromisoformat(value)
        return parsed.tzinfo is not None and parsed.utcoffset() is not None
    except (ValueError,TypeError,OverflowError):return False


def literal(*options):return lambda key,value:need(value in options)

def obj(key,value):need(isinstance(loads(value),dict))

def hash_value(key,value):need(hex64(value))

def fingerprint_value(key,value):need(isinstance(value,str) and FINGERPRINT.fullmatch(value))

def timestamp(key,value):need(stamp(value))

def review_cache(key,value):need(hex64(key.rsplit(':',1)[-1]) and stamp(value))

def count(key,value):need(isinstance(value,str) and value.isascii() and value.isdecimal())

def fetch_shape(value,remote=False):
    fields={'at','branch','revision'}|({'remote','state'} if remote else set())
    return (isinstance(value,dict) and (set(value)==fields or not remote and set(value)==fields|{'remote'})
            and stamp(value['at']) and isinstance(value['branch'],str)
            and value['branch'].startswith('refs/remotes/origin/') and isinstance(value['revision'],str) and SHA.fullmatch(value['revision'])
            and ('remote' not in value or hex64(value['remote']))
            and (not remote or value['state'] in ('VERIFIED','UNAVAILABLE')))


def fetch(key,value):need(fetch_shape(loads(value)))

def remote(key,value):need(fetch_shape(loads(value),True))

def binding(key,value):
    from .repository_binding import validate_value
    validate_value(loads(value))

def storage(key,value):
    data=loads(value);fields={'at','allocated_bytes','used_bytes','free_bytes','free_fraction','revisions','candidates'}
    need(isinstance(data,dict) and set(data)==fields and stamp(data['at']) and all(type(data[k]) is int and data[k]>=0 for k in fields-{'at','free_fraction'})
         and type(data['free_fraction']) in (int,float) and 0<=data['free_fraction']<=1 and data['allocated_bytes']==data['used_bytes']+data['free_bytes'])

def attempt(key,value):
    row=loads(value);need(key.rsplit(':',1)[-1] in ('primary','manual') and isinstance(row,dict) and set(row)=={'plan','scan','stamp'}
        and isinstance(row['plan'],str) and FINGERPRINT.fullmatch(row['plan']) and (row['scan'] is None or hex64(row['scan']))
        and (row['stamp'] is None or isinstance(row['stamp'],list) and len(row['stamp'])==2 and hex64(row['stamp'][0]) and type(row['stamp'][1]) is int and row['stamp'][1]>=0))

def template(key,value):need(isinstance(value,str) and 0<len(value.encode())<=32768 and hashlib.sha256(value.encode()).hexdigest()==key.rsplit(':',1)[-1])

def capture(key,value):
    from .discovery_reconciliation import validate_capture_receipt
    validate_capture_receipt(key,loads(value))

def semantic(key,value):
    from .providers import validate_semantic_binding
    validate_semantic_binding(loads(value))

def transfer(key,value):
    from .transfers import validate
    data=loads(value);validate(data,key);require(data['phase']=='completed','identity-transfer-recovery-required',{'key':key})


@dataclass(frozen=True)
class MetadataType:
    project_data: bool
    migration: str
    validator: object


def schema(validator):return MetadataType(False,'recreate',validator)

def observation(validator):return MetadataType(False,'archive-reset',validator)

def project(validator,policy='archive-only'):return MetadataType(True,policy,validator)


EXACT={
    'format':schema(literal('knowledge-sqlite-v1')),'project':schema(hash_value),'p1':schema(literal('1')),
    'operations':schema(literal('1')),'confluence-schema':schema(literal('1','2')),
    'confluence-sync-schema':schema(literal('1')),'confluence-command-schema':schema(literal('1')),
    'publication-fetch-v1':observation(fetch),'primary-remote-check-v1':observation(remote),
    'storage-repack-observation-v1':observation(storage),'confluence-analysis-cursor-v1':project(hash_value,'archive-reset'),
    'confluence-gc-registrations':project(count,'archive-reset'),'repository-binding-v1':project(binding,'preserve'),
    'migration':project(obj),'sqlite-identity-migration-v1':project(obj,'prior-archive-unsupported'),
}
PREFIX={
    'source-review-v1:':observation(review_cache),'update-by-cr:':project(obj),'operational-transfer:':project(transfer),
    'candidate-refresh-v1:':project(obj),'capture-observation-v1:':project(capture),
    'semantic-provider-v1:':project(semantic),'candidate-template-v1:':project(template),
    'engineering-v1:':project(obj),'engineering-archive-v1:':project(obj),'publication-attempt-v1:':project(attempt,'archive-reset'),
    'lesson-review-v1:':project(fingerprint_value),'confluence-refresh-v1:':project(obj),
    'plan-approval-intent-v1:':project(literal('approved')),'plan-maintenance-v1:':project(obj),
    'plan-prepared-at-v1:':project(timestamp),'plan-preparation-series-v1:':project(fingerprint_value),
}


def kind(key):
    return EXACT.get(key) or next((value for prefix,value in PREFIX.items() if key.startswith(prefix) and len(key)>len(prefix)),None)


def belongs_to_project(key):
    entry=kind(key)
    return entry is None or entry.project_data


def validate(key,value):
    entry=kind(key);require(entry is not None,'identity-unknown-metadata-extension',{'key':key})
    require(entry.migration!='prior-archive-unsupported','identity-prior-archive-requires-separate-migration')
    entry.validator(key,value)
    return entry.migration
