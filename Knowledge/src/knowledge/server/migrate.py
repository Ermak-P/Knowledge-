"""Offline, nondestructive migration of one exact SQLite snapshot.

All legacy rows are preserved, including queues and control-plane receipts.
Only canonical records are activated in the new server; old jobs are archive
data, never silently replayed under the new authority model.
"""
import base64
import hashlib
import sqlite3
import tempfile
from itertools import zip_longest
from contextlib import contextmanager, closing
from types import SimpleNamespace
from pathlib import Path
from knowledge.core.record_schema import empty, validate_records
from knowledge.core.lifecycle import validate_model
from knowledge.core.store import Store, candidate
from knowledge.core.store_control import ControlValidator
from knowledge.core.record_schema import validation_schemas
from knowledge.core.sqlite_snapshot import Connection
from knowledge.core.storage_codec import row
from .indexes import insert_rows
from knowledge.core.util import canonical_json, digest, loads, require


def quote(identifier):
    return '"' + identifier.replace('"','""') + '"'


def encoded(value):
    if isinstance(value, bytes):
        return {'blob_base64':base64.b64encode(value).decode('ascii')}
    return value


@contextmanager
def snapshot(path):
    path=Path(path).resolve(strict=True)
    require(path.is_file(),'invalid-legacy-database')
    with tempfile.TemporaryDirectory(prefix='knowledge-migrate-') as tmp:
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)) as src, closing(sqlite3.connect(str(Path(tmp)/'snapshot.sqlite3'),factory=Connection)) as db:
            db.row_factory=None  # archive raw bytes, decode only during canonical validation
            src.backup(db)
            require(db.execute('PRAGMA integrity_check').fetchall()==[('ok',)],'sqlite-integrity-failure')
            require(not db.execute('PRAGMA foreign_key_check').fetchone(),'sqlite-foreign-key-failure')
            db.execute('PRAGMA query_only=ON')
            db.execute('BEGIN')
            yield db


@contextmanager
def decoded(db):
    previous=db.row_factory
    db.row_factory=row
    try:
        yield db
    finally:
        db.row_factory=previous


def read_records(db, expected_identity):
    with decoded(db):
        return _read_records(db,expected_identity)


def _read_records(db, expected_identity):
    metadata=dict(db.execute('SELECT key,value FROM metadata'))
    require(metadata.get('format')=='knowledge-sqlite-v1' and metadata.get('project')==expected_identity,'legacy-project-mismatch')
    require(metadata.get('p1') in (None,'1'),'unsupported-extension-version')
    # Use the same control and evidence validators as Store on the exact
    # read-only backup. No path-dependent Store initialization or writes.
    validator=object.__new__(Store)
    validator.project=SimpleNamespace(identity=expected_identity)
    with validation_schemas():
        ControlValidator(validator,db,candidate,streaming=True).validate()
        from knowledge.core.confluence import integrity
        integrity(db)
        validator._records(db,copy=False)
    records=empty()
    for identifier,kind,payload in db.execute('SELECT id,kind,payload FROM records ORDER BY id'):
        record=loads(payload)
        require(kind in records and record.get('id')==identifier,'invalid-legacy-record')
        records[kind].append(record)
    states=None
    if metadata.get('p1')=='1':
        states={i:loads(p) for i,p in db.execute('SELECT id,payload FROM revisions r WHERE revision=(SELECT MAX(revision) FROM revisions WHERE id=r.id)')}
        for group in records:
            for record in records[group]:
                state=states.get(record['id'])
                require(state and state.get('record')==record and state.get('kind')==group,'legacy-revision-mismatch')
        validate_model(records,states)
    else:
        validate_records(records)
        states={r['id']:{'lifecycle':'active','successor':None} for group in records for r in records[group]}
    return records,states


def archive_rows(db):
    tables=db.execute("SELECT name,sql FROM sqlite_master WHERE type='table' AND (name NOT LIKE 'sqlite_%' OR name='sqlite_sequence') ORDER BY name").fetchall()
    # Preserve definitions including indexes and triggers, not just row values.
    for ordinal,row in enumerate(db.execute('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name')):
        yield '@schema',ordinal,canonical_json([encoded(v) for v in row])
    for name,_ in tables:
        columns=db.execute('PRAGMA table_info('+quote(name)+')').fetchall()
        order=[r[1] for r in sorted(columns,key=lambda r:r[5]) if r[5]]
        # All tables must have deterministic ordering, including legacy tables
        # without a primary key. Equal duplicate rows are indistinguishable.
        order += [r[1] for r in columns if r[1] not in order]
        sql='SELECT * FROM '+quote(name)+' ORDER BY '+','.join(quote(v) for v in order)
        for ordinal,row in enumerate(db.execute(sql)):
            yield name,ordinal,canonical_json([encoded(v) for v in row])


def manifest(rows):
    count=0
    hashed=hashlib.sha256()
    for table,ordinal,payload in rows:
        hashed.update(canonical_json([table,ordinal,hashlib.sha256(payload.encode()).hexdigest()]).encode()+b'\n')
        count+=1
    return count,hashed.hexdigest()


def migrate(storage,path,identity,project,token,apply=False,expected_digest=None):
    with snapshot(path) as db:
        records,states=read_records(db,identity)
        count,hashed=manifest(archive_rows(db))
        result={'ok':True,'records':{g:len(v) for g,v in records.items()},'archive_rows':count,'digest':hashed,'applied':False}
        result.update(source_identity=identity,target_project=project)
        if not apply:
            return result
        require(expected_digest==hashed,'migration-preview-digest-mismatch')
        with storage.transaction() as c:
            pid,_,generation,actor=storage.authorize(c,token,project,'admin',True)
            binding=c.execute('SELECT source_identity FROM kn.migration_bindings WHERE project_id=?',pid).fetchone()
            require(binding and binding[0]==identity,'migration-project-not-bound')
            def readback():
                for table,ordinal,payload,row_digest in c.execute('SELECT table_name,ordinal,payload,digest FROM kn.legacy_rows WHERE project_id=? ORDER BY table_name,ordinal',pid):
                    require(hashlib.sha256(payload.encode()).hexdigest()==row_digest,'archive-integrity-failure')
                    yield table,ordinal,payload
            previous=c.execute('SELECT digest,row_count FROM kn.migrations WHERE project_id=?',pid).fetchone()
            if previous:
                require(tuple(previous)==(hashed,count),'migration-already-exists')
                require(manifest(readback())==(count,hashed),'migration-integrity-failure')
                from .legacy_inbox import activate
                activate(c,pid,db,hashed)
                from .engineering import activate as activate_engineering
                activate_engineering(c,pid,db,hashed)
                return dict(result,applied=True,duplicate=True)
            require(generation==0 and not any(storage.records(c,pid).values()),'migration-target-not-empty')
            for table in ('proposals','review_batches','jobs','rules','source_snapshots','source_files','legacy_rows','documents','document_scopes','engineering_current','legacy_inbox'):
                require(not c.execute('SELECT TOP (1) project_id FROM kn.'+table+' WHERE project_id=?',pid).fetchone(),'migration-target-not-empty')
            insert_rows(c,'legacy_rows',('project_id','table_name','ordinal','payload','digest'),
                        ((pid,table,ordinal,payload,hashlib.sha256(payload.encode()).hexdigest())
                         for table,ordinal,payload in archive_rows(db)))
            require(manifest(readback())==(count,hashed),'migration-integrity-failure')
            generation=storage.publish(c,pid,actor,generation,empty(),records,states)
            require(digest(storage.records(c,pid))==digest({g:sorted(v,key=lambda r:r['id']) for g,v in records.items()}),'migration-record-mismatch')
            if db.execute("SELECT value FROM metadata WHERE key='p1'").fetchone()==('1',):
                def history():
                    with decoded(db):
                        for identifier,revision,payload in db.execute('SELECT id,revision,payload FROM revisions ORDER BY id,revision'):
                            state=loads(payload);record=state['record']
                            require(state['id']==identifier and state['revision']==revision and record['id']==identifier,'legacy-revision-mismatch')
                            yield pid,identifier,revision,canonical_json(record),digest(record),actor,payload
                insert_rows(c,'revisions',('project_id','id','revision','payload','digest','actor','legacy_payload'),history())
                # Stream the actual history back and compare the normalized
                # record and the original decoded historical envelope.
                with decoded(db):
                    expected=db.execute('SELECT id,revision,payload FROM revisions ORDER BY id,revision')
                    actual=c.execute('SELECT id,revision,payload,digest,legacy_payload FROM kn.revisions WHERE project_id=? ORDER BY id,revision',pid)
                    for left,right in zip_longest(expected,actual):
                        require(left is not None and right is not None,'migration-revision-count-mismatch')
                        identifier,revision,payload=left
                        legacy=loads(payload);record=legacy['record']
                        require(right[0]==identifier and right[1]==revision and loads(right[2])==record
                                and right[3]==digest(record) and loads(right[4])==legacy,'migration-revision-mismatch')
                current={i:v for i,v in c.execute('SELECT id,revision FROM kn.records WHERE project_id=?',pid)}
                require(current=={i:state['revision'] for i,state in states.items()},'migration-revision-mismatch')
            require(storage.states(c,pid)=={i:{'lifecycle':v['lifecycle'],'successor':v.get('successor')} for i,v in states.items()},'migration-lifecycle-mismatch')
            from .legacy_inbox import activate
            activate(c,pid,db,hashed)
            from .engineering import activate as activate_engineering
            activate_engineering(c,pid,db,hashed)
            c.execute('INSERT INTO kn.migrations VALUES(?,?,?)',pid,hashed,count)
            storage.audit(c,pid,actor,'migration',hashed)
        return dict(result,applied=True,generation=generation)
