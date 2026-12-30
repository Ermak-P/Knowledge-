"""Offline, nondestructive migration of one exact SQLite snapshot.

All legacy rows are preserved, including queues and control-plane receipts.
Only canonical records are activated in the new server; old jobs are archive
data, never silently replayed under the new authority model.
"""
import base64
import hashlib
import sqlite3
import tempfile
from contextlib import contextmanager, closing
from pathlib import Path
from knowledge.core.record_schema import empty, validate_records
from knowledge.core.lifecycle import validate_model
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
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)) as src, closing(sqlite3.connect(str(Path(tmp)/'snapshot.sqlite3'))) as db:
            src.backup(db)
            require(db.execute('PRAGMA integrity_check').fetchall()==[('ok',)],'sqlite-integrity-failure')
            require(not db.execute('PRAGMA foreign_key_check').fetchone(),'sqlite-foreign-key-failure')
            yield db


def read_records(db, expected_identity):
    metadata=dict(db.execute('SELECT key,value FROM metadata'))
    require(metadata.get('format')=='knowledge-sqlite-v1' and metadata.get('project')==expected_identity,'legacy-project-mismatch')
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


def migrate(storage,path,identity,project,token,apply=False):
    with snapshot(path) as db:
        records,states=read_records(db,identity)
        count,hashed=manifest(archive_rows(db))
        result={'ok':True,'records':{g:len(v) for g,v in records.items()},'archive_rows':count,'digest':hashed,'applied':False}
        if not apply:
            return result
        with storage.transaction() as c:
            pid,_,generation,actor=storage.authorize(c,token,project,'admin',True)
            previous=c.execute('SELECT digest,row_count FROM kn.migrations WHERE project_id=?',pid).fetchone()
            if previous:
                require(tuple(previous)==(hashed,count),'migration-already-exists')
                return dict(result,applied=True,duplicate=True)
            require(generation==0 and not any(storage.records(c,pid).values()),'migration-target-not-empty')
            batch=[]
            size=0
            def flush():
                if batch:
                    placeholders=','.join('(?,?,?,?,?)' for _ in batch)
                    c.execute('INSERT INTO kn.legacy_rows VALUES '+placeholders,*(v for row in batch for v in row))
                    batch.clear()
            for table,ordinal,payload in archive_rows(db):
                if len(batch)>=100 or size+len(payload.encode())>4*1024*1024:
                    flush()
                    size=0
                batch.append((pid,table,ordinal,payload,hashlib.sha256(payload.encode()).hexdigest()))
                size+=len(payload.encode())
            flush()
            def readback():
                for table,ordinal,payload,row_digest in c.execute('SELECT table_name,ordinal,payload,digest FROM kn.legacy_rows WHERE project_id=? ORDER BY table_name,ordinal',pid):
                    require(hashlib.sha256(payload.encode()).hexdigest()==row_digest,'archive-integrity-failure')
                    yield table,ordinal,payload
            require(manifest(readback())==(count,hashed),'migration-integrity-failure')
            generation=storage.publish(c,pid,actor,generation,empty(),records,states)
            require(digest(storage.records(c,pid))==digest({g:sorted(v,key=lambda r:r['id']) for g,v in records.items()}),'migration-record-mismatch')
            if db.execute("SELECT value FROM metadata WHERE key='p1'").fetchone()==('1',):
                c.execute('DELETE FROM kn.revisions WHERE project_id=?',pid)
                for identifier,revision,payload in db.execute('SELECT id,revision,payload FROM revisions ORDER BY id,revision'):
                    state=loads(payload)
                    record=state['record']
                    require(state['id']==identifier and state['revision']==revision and record['id']==identifier,'legacy-revision-mismatch')
                    c.execute('INSERT INTO kn.revisions(project_id,id,revision,payload,digest,actor,legacy_payload) VALUES(?,?,?,?,?,?,?)',
                              pid,identifier,revision,canonical_json(record),digest(record),actor,payload)
                for identifier,state in states.items():
                    c.execute('UPDATE kn.records SET revision=? WHERE project_id=? AND id=?',state['revision'],pid,identifier)
            c.execute('INSERT INTO kn.migrations VALUES(?,?,?)',pid,hashed,count)
            storage.audit(c,pid,actor,'migration',hashed)
        return dict(result,applied=True,generation=generation)
