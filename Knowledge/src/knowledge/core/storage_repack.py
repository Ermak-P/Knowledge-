"""Explicit, lossless physical compaction of large SQLite JSON cells.

No candidate/plan/receipt IDs, timestamps, decisions, audit links or evidence
change. Preview seals the exact selection and physical byte savings. A single
transaction verifies the original logical bytes after each write; optional
VACUUM returns freed pages only after the transaction commits.
"""
import hashlib
import sqlite3
from contextlib import closing
from time import perf_counter
from .plan_storage import own
from .store import Store
from .storage_codec import (pack, shared_pack, template, template_id, put_template,
                            TEMPLATE_PREFIX, SHARED_MAGIC)
from .util import canonical_json, fingerprint, require, loads

TABLES = {
    'queue': ('id','payload',''),
    'plans': ('id','payload',''),
    'scans': ('id','payload',''),
    'metadata': ('key','value'," AND (key LIKE 'capture-observation-v1:%' OR key LIKE 'candidate-refresh-v1:%')"),
    'history': ('sequence','payload',''),
    'receipts': ('plan','payload',''),
    'discovery_file_cache': ('path','payload',''),
    'discovery_snapshot_blocks': ('digest','payload',''),
}


def cells(db,table):
    key,col,filter_sql=TABLES[table]
    last=None
    while True:
        where='1=1' if last is None else key+'>?'
        batch=list(db.execute(
            f'SELECT {key},{col},length(CAST({col} AS BLOB)) FROM {table} WHERE {where}{filter_sql} ORDER BY {key} LIMIT 128',
            () if last is None else (last,)))
        if not batch:return
        yield from batch
        last=batch[-1][0]


def encoded_size(value):
    return len(value) if isinstance(value,bytes) else len(value.encode('utf-8'))


def templates_for_repack(db):
    """Pay for one shared immutable dictionary only when its chain benefits."""
    from .discovery_reconciliation import candidate_refreshes
    links=candidate_refreshes(db)
    endpoints=set(links)|{row['replacement'] for row in links.values()}
    present={k[len(TEMPLATE_PREFIX):] for k, in db.execute(
        'SELECT key FROM metadata WHERE key LIKE ?', (TEMPLATE_PREFIX+'%',))}
    groups={}
    def linked_cells():
        for identifier,text,size in cells(db,'queue'):
            if identifier in endpoints:yield text,size
        for identifier,text,size in cells(db,'metadata'):
            if identifier.startswith('capture-observation-v1:') and loads(text)['candidate'] in endpoints:
                yield text,size
    for text,size in linked_cells():
        dictionary=template(text)
        if not dictionary:continue
        proposed=shared_pack(text,dictionary)
        if not isinstance(proposed,bytes) or not proposed.startswith(SHARED_MAGIC):continue
        improvement=min(size,encoded_size(pack(text)))-len(proposed)
        if improvement<=0:continue
        key=template_id(dictionary)
        if key not in groups:groups[key]=[dictionary,0]
        groups[key][1]+=improvement
    result={}
    for key,(dictionary,saved) in groups.items():
        cost=0 if key in present else encoded_size(pack(dictionary.decode('utf-8')))
        if saved>cost+(0 if key in present else len(TEMPLATE_PREFIX+key)):
            result[key]=(dictionary,cost)
    return result


def repacked(table,text,templates):
    if table in ('queue','metadata') and templates:
        dictionary=template(text)
        if dictionary and template_id(dictionary) in templates:
            return shared_pack(text,dictionary)
    return pack(text)


def selection(db,project,vacuum,templates=None):
    if templates is None:templates=templates_for_repack(db)
    tables={name for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    result={};seal=hashlib.sha256()
    for key,(_,cost) in sorted(templates.items()):
        seal.update(canonical_json([key,cost]).encode()+b'\n')
    for table in TABLES:
        if table not in tables:continue
        count=saved=0
        for identifier,text,stored_bytes in cells(db,table):
            require(isinstance(text,str),'unsupported-repack-value',{'table':table,'id':identifier})
            packed=repacked(table,text,templates)
            if isinstance(packed,bytes) and len(packed)<stored_bytes:
                count+=1
                saved+=stored_bytes-len(packed)
                seal.update(canonical_json([table,identifier,hashlib.sha256(text.encode('utf-8')).hexdigest(),
                                            stored_bytes,len(packed)]).encode('utf-8')+b'\n')
        if count:result[table]={'rows':count,'saved_payload_bytes':saved}
    added=sum(cost for _,cost in templates.values())
    return {'version':1,'operation':'storage-repack','project':project,'vacuum':bool(vacuum),
            'tables':result,'selection_sha256':seal.hexdigest(),
            'new_templates':sum(cost>0 for _,cost in templates.values()),'template_payload_bytes_added':added,
            'saved_payload_bytes':sum(row['saved_payload_bytes'] for row in result.values())-added}


def preview(root,vacuum=False):
    store=Store(root)
    with own(store),store.connection() as db:
        value=selection(db,store.project.identity,vacuum)
        return {'ok':True,'preview':value,'fingerprint':fingerprint(value),
                'file_bytes':store.path.stat().st_size}


def _rewrite(db,value,templates):
    for dictionary,cost in templates.values():
        if cost:put_template(db,dictionary)
    changed=0
    for table in value['tables']:
        key,col,_=TABLES[table]
        for identifier,text,stored_bytes in cells(db,table):
            packed=repacked(table,text,templates)
            if not isinstance(packed,bytes) or len(packed)>=stored_bytes:continue
            db.execute(f'UPDATE {table} SET {col}=? WHERE {key}=?',(packed,identifier))
            require(db.execute(f'SELECT {col} FROM {table} WHERE {key}=?',(identifier,)).fetchone()==(text,),
                    'storage-repack-logical-mismatch')
            changed+=1
    require(changed==sum(row['rows'] for row in value['tables'].values()),'storage-repack-count-mismatch')
    require(db.execute('PRAGMA integrity_check').fetchall()==[('ok',)],'storage-repack-integrity-failed')
    return changed


def _compact(store,vacuum,expected=None,*,skip_unchanged=False):
    from . import maintenance_seal, storage_health
    timings={}
    def phase(name,start):
        timings[name]=round((perf_counter()-start)*1000,3)
    with own(store):
        before=store.path.stat().st_size
        if skip_unchanged and expected is None:
            started=perf_counter()
            # The exclusive lease covers both the proof check and any fallback.
            # Observation mode does not silently perform full receipt validation.
            with store.observation_connection() as db:
                from .repository_binding import guard
                guard(store,db)
                health=storage_health.space(db)
                unchanged=(not vacuum or health['free_bytes']==0) and maintenance_seal.matches(store,db,vacuum)
            phase('maintenance_proof',started)
            if unchanged:
                return {'ok':True,'state':'SKIPPED','reason':'verified-unchanged-storage',
                        'rows_repacked':0,'saved_payload_bytes':0,'file_bytes_before':before,
                        'file_bytes_after':store.path.stat().st_size,'timings_ms':timings}
        started=perf_counter()
        with store.connection(True) as db:
            phase('validation',started)
            started=perf_counter()
            templates=templates_for_repack(db)
            value=selection(db,store.project.identity,vacuum,templates)
            phase('selection',started)
            if expected is not None:
                require(value==expected,'stale-storage-repack-preview')
            started=perf_counter()
            changed=_rewrite(db,value,templates)
            storage_health.mark(db)
            phase('rewrite_and_integrity',started)
            started=perf_counter()
            proof=maintenance_seal.capture(store,db,value['vacuum'])
            phase('seal_capture',started)
        started=perf_counter()
        if value['vacuum']:
            with closing(sqlite3.connect(store.path.as_uri()+'?mode=rw',uri=True,timeout=.15)) as db:
                if storage_health.space(db)['free_bytes']:db.execute('VACUUM')
        phase('vacuum',started)
        started=perf_counter()
        sealed=maintenance_seal.publish(store,proof)
        phase('seal_publish',started)
        return {'ok':True,'state':'COMPLETED','reason':'full-repack',
                'maintenance_proof':'READY' if sealed else 'UNAVAILABLE',
                'rows_repacked':changed,'saved_payload_bytes':value['saved_payload_bytes'],
                'file_bytes_before':before,'file_bytes_after':store.path.stat().st_size,
                'approval':fingerprint(value),'timings_ms':timings}


def compact(store, *, vacuum=False, skip_unchanged=False):
    """Direct repack, or proof-checked routine maintenance under one lease."""
    return _compact(store,vacuum,skip_unchanged=skip_unchanged)


def apply(root,value,approval):
    require(isinstance(value,dict) and approval==fingerprint(value)
            and value.get('version')==1 and value.get('operation')=='storage-repack',
            'exact-storage-repack-approval-required')
    return _compact(Store(root),value.get('vacuum'),value)
