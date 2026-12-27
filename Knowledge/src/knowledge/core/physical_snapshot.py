"""Constant-memory physical identity for an owned rollback-journal read txn.

Only a byte digest establishes equivalence. File identity and timestamps are
race guards, not cache keys or authorization. Unsupported filesystems / WAL /
journal states fall back to the existing connection-owned SQLite hashing path.
"""
import hashlib
import os
import sqlite3
from .project import safe_path
from .util import KnowledgeError, require
from .read_metrics import measured

MIN_STREAM_BYTES=128*1024*1024
MAX_STREAM_BYTES=8*1024*1024*1024
CHUNK=1024*1024


def stamp(info):
    return (info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns)


def capture(path):
    try:
        i=safe_path(path).stat()
        return stamp(i) if i.st_ino else None
    except (OSError,ValueError):return None


def bind(db,path,before):
    # Opening metadata has already acquired the SQLite shared read lock.
    # Do not use a separately opened file if it cannot be tied to that open.
    if before is not None:
        require(capture(path)==before,'database-changed-during-read')
    db._physical_open=before


def raw_size(db):
    cur=sqlite3.Connection.cursor(db);cur.row_factory=None
    try:
        return cur.execute('PRAGMA page_count').fetchone()[0]*cur.execute('PRAGMA page_size').fetchone()[0]
    finally:cur.close()


@measured('physical_snapshot_stream')
def digest_file(path,db,size,before):
    if not (db.in_transaction and before is not None and MIN_STREAM_BYTES<=size<=MAX_STREAM_BYTES and before[2]==size):
        return None
    path=safe_path(path)
    if any(path.with_name(path.name+s).exists() for s in ('-journal','-wal','-shm')):return None
    require(capture(path)==before,'database-changed-during-read')
    try:
        with path.open('rb') as f:
            require(stamp(os.fstat(f.fileno()))==before,'database-changed-during-read')
            header=f.read(100)
            if not header.startswith(b'SQLite format 3\0') or header[18:20]!=b'\x01\x01':return None
            f.seek(0);sha=hashlib.sha256();remaining=size
            while remaining:
                data=f.read(min(CHUNK,remaining))
                require(bool(data),'database-changed-during-read')
                sha.update(data);remaining-=len(data)
            require(not f.read(1) and stamp(os.fstat(f.fileno()))==before and capture(path)==before,
                    'database-changed-during-read')
        # No raw file hashing across an observed journal state. A normal
        # SQLite writer cannot commit while our read transaction is held.
        if any(path.with_name(path.name+s).exists() for s in ('-journal','-wal','-shm')):return None
        return sha.digest()
    except OSError:
        return None
