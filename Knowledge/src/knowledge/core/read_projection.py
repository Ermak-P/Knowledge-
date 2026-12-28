"""Authenticated, disposable read model in the trusted local user's cache.

The project/database is not a trusted place for a validation certificate.
Only installed Knowledge code, after full canonical validation in the same SQL
transaction, can issue a projection. The local OS account is the trust boundary
(the same account could already replace the installed Python package).
No project-controlled path, RPC argument, pickle, or executable serialization.
"""
import hashlib
import hmac
import json
import os
from pathlib import Path
import sqlite3
import stat
import struct
import tempfile

from .project import safe_path
from .read_metrics import measured
from .util import KnowledgeError

MAGIC = b'KnowledgeReadProjection-v1\0'
MAX_PROJECTION_BYTES = 192 * 1024 * 1024
MAX_LOGICAL_BYTES = 1024 * 1024 * 1024
# These observations are read live by their owning paths; none participates in graph,
# ownership, scan, publication or lexical-index validation.
TELEMETRY = ('publication-fetch-v1', 'primary-remote-check-v1')
# Only tables absent from the committed graph/ownership validator, or whose
# entire validation is independently repeated by Store._check_aux_control.
# All unknown tables, schema, archive, Confluence and template bytes stay bound.
VOLATILE_TABLES = frozenset(('scans','discovery_snapshot_blocks','discovery_file_cache',
    'discovery_runs','discovery_chunks','history','reviews','operational_current',
    'operational_history','operational_events'))
MAX_CACHE_BYTES = 512 * 1024 * 1024
MAX_CACHE_PROJECTS = 12


def cache_root():
    return Path.home() / '.knowledge-read-cache-v1'


def private(path, directory=False):
    safe_path(path)
    info=path.stat()
    if directory != stat.S_ISDIR(info.st_mode):
        raise OSError('invalid private cache object')
    if os.name != 'nt' and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise PermissionError('cache must be private to the local user')
    return path


def location(store, create=False):
    base=safe_path(cache_root().absolute())
    # No trust in a directory under the project checkout, including a project
    # rooted at the user's home or a drive root.
    if base.is_relative_to(store.project.root) or store.project.root.is_relative_to(base):
        raise PermissionError('cache inside project')
    if create:
        base.mkdir(mode=0o700,parents=False,exist_ok=True)
    private(base,directory=True)
    filename=hashlib.sha256(str(store.path).encode('utf-8')).hexdigest()+'.sealed'
    return base,base/filename


def signing_key(base, create=False):
    target=safe_path(base/'key')
    if create and not target.exists():
        try:
            fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        except FileExistsError:
            pass
        else:
            with os.fdopen(fd,'wb') as stream:
                stream.write(os.urandom(32))
                stream.flush()
                os.fsync(stream.fileno())
    private(target)
    with target.open('rb') as stream:
        key=stream.read(33)
    if len(key)!=32:raise OSError('invalid private cache key')
    return key


def release():
    # Content, not release labels or filesystem timestamps. A fresh process
    # never reuses a seal issued by different validator/codec/search code.
    package=Path(__file__).resolve().parents[1]
    result=hashlib.sha256()
    for path in sorted([*package.rglob('*.py'),*(package/'schemas').glob('*.json')]):
        result.update(path.relative_to(package).as_posix().encode());result.update(b'\0')
        result.update(hashlib.sha256(path.read_bytes()).digest())
    return result.hexdigest()


@measured('projection_logical_digest')
def logical_digest(db, *, authority=False):
    """Hash raw logical SQL rows and schema in the already owned transaction.

    The physical SQLite image is the fast common-case identity. This second
    identity survives only known telemetry changes and equivalent physical
    repacking; it binds all other tables and cells, including pending data,
    compressed payloads, revisions, metadata, and the schema itself.
    """
    raw=sqlite3.Connection.cursor(db);raw.row_factory=None
    sha=hashlib.sha256(b'knowledge-authority-read-v1\0' if authority else b'knowledge-logical-read-v1\0');size=0
    def add(value):
        nonlocal size
        if value is None:tag=b'n';data=b''
        elif isinstance(value,bytes):tag=b'b';data=value
        elif isinstance(value,str):tag=b's';data=value.encode('utf-8')
        elif type(value) is int:tag=b'i';data=str(value).encode()
        elif type(value) is float:tag=b'f';data=struct.pack('>d',value)
        else:raise ValueError('unsupported SQL cell')
        size+=len(data)+9
        if size>MAX_LOGICAL_BYTES:raise ValueError('logical snapshot too large')
        sha.update(tag);sha.update(struct.pack('>Q',len(data)));sha.update(data)
    try:
        # There may be an unacknowledged committed plan that owns a pending
        # row. Never issue or accept the graph-only proof during that window.
        if authority and raw.execute("SELECT 1 FROM plans NOT INDEXED WHERE status='COMMITTED' LIMIT 1").fetchone():return None
        schema=raw.execute('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').fetchall()
        for row in schema:
            sha.update(b'R')
            for value in row:add(value)
        for typ,name,_,sql in schema:
            if typ!='table':continue
            # Refuse virtual tables (their values can depend on external data).
            if sql and sql.lstrip().upper().startswith('CREATE VIRTUAL TABLE'):return None
            if authority and name in VOLATILE_TABLES:continue
            sha.update(b'T');add(name)
            quoted='"'+name.replace('"','""')+'"'
            query='SELECT * FROM '+quoted+' NOT INDEXED'
            if name=='metadata':
                query+=" WHERE key IS NULL OR (key COLLATE BINARY NOT IN (?,?) AND key NOT GLOB 'source-review-v1:*'"
                if authority:
                    query+=" AND key NOT GLOB 'capture-observation-v1:*' AND key NOT GLOB 'candidate-refresh-v1:*' AND key NOT GLOB 'publication-attempt-v1:*'"
                query+=')'
            elif authority and name=='plans':
                query+=" WHERE status!='PREPARED' OR status IS NULL"
            elif authority and name=='queue':
                # Same canonical ownership filter as Store._check_control;
                # no COMMITTED plan is present (see above).
                query+=" WHERE status='imported' OR binding IS NOT NULL"
            for row in raw.execute(query,TELEMETRY if name=='metadata' else ()):
                sha.update(b'R')
                for value in row:add(value)
            sha.update(b'E')
        return sha.hexdigest()
    except (ValueError,TypeError,UnicodeError,sqlite3.Error,MemoryError):
        return None
    finally:
        raw.close()


def verify_integrity(db):
    raw=sqlite3.Connection.cursor(db);raw.row_factory=None
    try:
        if raw.execute('PRAGMA integrity_check').fetchall()!=[('ok',)]:
            raise KnowledgeError('corrupt-database')
    except sqlite3.Error as error:
        raise KnowledgeError('corrupt-database') from error
    finally:
        raw.close()


@measured('projection_load')
def read(store,db,stamp):
    if stamp is None:return None
    try:
        base,path=location(store)
        key=signing_key(base)
        private(path)
        with path.open('rb') as stream:
            raw=stream.read(MAX_PROJECTION_BYTES+1)
        if len(raw)>MAX_PROJECTION_BYTES or not raw.startswith(MAGIC):return None
        offset=len(MAGIC)
        mac=raw[offset:offset+32]
        payload=memoryview(raw)[offset+32:]
        if not hmac.compare_digest(mac,hmac.digest(key,payload,'sha256')):return None
        # The authenticated, bounded header is decoded before allocating the
        # larger projection. No unauthenticated JSON or compression is parsed.
        n=struct.unpack('>I',payload[:4])[0]
        if not 0<n<=4096 or n+4>=len(payload):return None
        header=json.loads(bytes(payload[4:4+n]))
        if (header.get('project')!=store.project.identity or header.get('path')!=str(store.path)
                or header.get('release')!=release()):return None
        physical=stamp[2].hex() if stamp[4]=='physical' else None
        changed=physical is None or header.get('physical')!=physical
        graph_only=False
        if stamp[4]=='authority':
            if header.get('authority')!=stamp[2].hex():return None
            graph_only=True
        elif changed:
            logical=stamp[2].hex() if stamp[4]=='logical' else logical_digest(db)
            if logical is None or header.get('logical')!=logical:
                authority=logical_digest(db,authority=True)
                if authority is None or header.get('authority')!=authority:return None
                graph_only=True
            # Logical equivalence does not attest physical index pages. Do
            # not reuse a projection through a corrupted SQLite index.
            if stamp[4]!='logical':verify_integrity(db)
        body=payload[4+n:]
        result=json.loads(bytes(body))
        if changed and physical is not None and not graph_only:
            # Rebind the already authenticated model to the verified physical
            # image. An interrupted or concurrent write merely causes a miss.
            header['physical']=physical
            try:save(base,path,key,header,body)
            except (OSError,ValueError,TypeError,MemoryError,KnowledgeError):pass
        if graph_only:
            # The receipt/canonical graph bytes are unchanged, but controls,
            # scans and publication might have changed. Check all independent
            # validators live, discard derived primary/publication scope.
            store._check_aux_control(db)
            result['primary']=None
        return result,graph_only
    except KnowledgeError as error:
        if error.code=='corrupt-database':raise
        return None
    except (OSError,ValueError,TypeError,KeyError,AttributeError,struct.error,MemoryError,sqlite3.Error):
        return None


def save(base,path,key,header,body):
    temporary=None
    try:
        encoded=json.dumps(header,ensure_ascii=False,separators=(',',':')).encode('utf-8')
        if len(encoded)>4096 or len(body)+len(encoded)+len(MAGIC)+36>MAX_PROJECTION_BYTES:return False
        prefix=struct.pack('>I',len(encoded))+encoded
        mac=hmac.new(key,prefix,'sha256');mac.update(body)
        with tempfile.NamedTemporaryFile(dir=base,prefix='.projection-',delete=False) as stream:
            temporary=Path(stream.name);stream.write(MAGIC);stream.write(mac.digest())
            stream.write(prefix);stream.write(body);stream.flush();os.fsync(stream.fileno())
        safe_path(path)
        os.replace(temporary,path)
        prune(base,path)
        return True
    finally:
        if temporary is not None:
            try:temporary.unlink(missing_ok=True)
            except OSError:pass


def prune(base,current):
    """Bound disposable per-user data; never touch files outside this cache."""
    import re
    try:
        entries=[]
        for path in base.glob('*.sealed'):
            if not re.fullmatch(r'[a-f0-9]{64}\.sealed',path.name):continue
            try:
                info=private(path).stat()
                entries.append((info.st_mtime_ns,path,info.st_size))
            except (OSError,KnowledgeError):continue
        total=sum(v[2] for v in entries);count=len(entries)
        for _,path,size in sorted(entries):
            if count<=MAX_CACHE_PROJECTS and total<=MAX_CACHE_BYTES:break
            if path==current:continue
            try:path.unlink();total-=size;count-=1
            except OSError:pass
    except (OSError,KnowledgeError):pass


@measured('projection_save')
def write(store,db,stamp,projection):
    if stamp is None:return False
    try:
        logical=stamp[2].hex() if stamp[4]=='logical' else None if stamp[4]=='authority' else logical_digest(db)
        if logical is None and stamp[4]!='authority':return False
        header={'project':store.project.identity,'path':str(store.path),
            'release':release(),'physical':stamp[2].hex() if stamp[4]=='physical' else None,'logical':logical,'authority':stamp[2].hex() if stamp[4]=='authority' else logical_digest(db,authority=True)}
        body=json.dumps(projection,ensure_ascii=False,separators=(',',':'),allow_nan=False).encode('utf-8')
        base,path=location(store,create=True)
        key=signing_key(base,create=True)
        return save(base,path,key,header,body)
    except (OSError,ValueError,TypeError,KeyError,AttributeError,MemoryError,KnowledgeError):
        return False
