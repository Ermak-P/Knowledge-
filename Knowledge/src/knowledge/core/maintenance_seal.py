"""Host-authenticated, disposable proof of a completed lossless repack.

It authorizes only skipping a redundant physical maintenance pass, never
candidate approval or recovery. Bind raw SQL cells (including their encoding),
all tables/schema, project/path and the installed codec/validator release.
A Git SHA, row count, database size or project-local marker is not a proof.
"""
import hashlib
import hmac
import json
import sqlite3
import struct
import zlib

from . import read_projection
from .util import KnowledgeError

DOMAIN = 'knowledge-storage-maintenance-v1'
MAX_SEAL = 8192
CACHE_ERRORS = (OSError,ValueError,TypeError,KeyError,AttributeError,MemoryError,
                sqlite3.Error,struct.error,KnowledgeError)


def location(store,create=False):
    base,_=read_projection.location(store,create)
    name=hashlib.sha256((DOMAIN+'\0'+str(store.path)).encode()).hexdigest()+'.sealed'
    return base,base/name


def release():
    return [read_projection.release(),zlib.ZLIB_RUNTIME_VERSION,sqlite3.sqlite_version]


def capture(store,db,vacuum):
    """Call only after full validation, rewrite verification and health mark."""
    try:
        value=read_projection.logical_digest(db)
        if value is not None:
            return {'domain':DOMAIN,'project':store.project.identity,'path':str(store.path),
                    'release':release(),'logical':value,'vacuum':bool(vacuum)}
    except CACHE_ERRORS:
        pass
    return None


def publish(store,proof):
    """Never publish before commit and any requested VACUUM have succeeded."""
    if proof is None:return False
    try:
        base,path=location(store,True)
        key=read_projection.signing_key(base,True)
        return read_projection.save(base,path,key,proof,b'{}')
    except CACHE_ERRORS:
        return False


def matches(store,db,vacuum):
    try:
        base,path=location(store)
        key=read_projection.signing_key(base)
        read_projection.private(path)
        with path.open('rb') as stream:
            raw=stream.read(MAX_SEAL+1)
        magic=read_projection.MAGIC
        if len(raw)>MAX_SEAL or not raw.startswith(magic):return False
        offset=len(magic);mac=raw[offset:offset+32];payload=raw[offset+32:]
        if not hmac.compare_digest(mac,hmac.digest(key,payload,'sha256')):return False
        n=struct.unpack('>I',payload[:4])[0]
        if not 0<n<=4096 or payload[4+n:]!=b'{}':return False
        proof=json.loads(payload[4:4+n])
        if (proof.get('domain')!=DOMAIN or proof.get('path')!=str(store.path)
                or proof.get('project')!=store.project.identity
                or proof.get('release')!=release()
                or (vacuum and proof.get('vacuum') is not True)
                or not isinstance(proof.get('logical'),str)):
            return False
        # The digest intentionally excludes only the two live fetch/check
        # observations. Validate their shape independently; every other
        # cell, including pending and historical data, is bound byte-for-byte.
        from .metadata_types import validate
        for key,value in db.execute('SELECT key,value FROM metadata WHERE key IN (?,?)',
                                    read_projection.TELEMETRY):
            validate(key,value)
        if db.execute("SELECT 1 FROM plans WHERE status='COMMITTED' LIMIT 1").fetchone():return False
        if proof['logical']!=read_projection.logical_digest(db):return False
    except CACHE_ERRORS:
        return False
    # Logical equivalence does not cover index/free pages; never bypass the
    # physical integrity check even after an exact matching authenticated seal.
    read_projection.verify_integrity(db)
    return True
