"""Process-local verified SQLite snapshots for the native context reader.

The cache never accepts a caller's fingerprint or a persisted validation flag.
A new readonly SQL transaction is opened for each request. Only an exact
SQLite image and exact package schema bytes may reuse prior validation.
Git, repository binding and source freshness are checked anew. Derived
publication and identity indexes are reused only for that same SQL image.
"""
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
from pathlib import Path
import sqlite3

from .read_metrics import measured

MAX_DATABASE_BYTES = 192 * 1024 * 1024
_CACHE = ContextVar('knowledge_read_snapshot', default=None)
# Only database-owned structural views, never source/freshness results.
KEYS = ('canonical-rows', 'validated-records', 'latest-revisions',
        'historical-revisions', 'receipt-plans')


class ReadSnapshot:
    def __init__(self):
        self.identity = None
        self.views = {}
        self.derived = {}

    def clear(self):
        self.identity = None
        self.views = {}
        self.derived = {}

    @contextmanager
    def activate(self):
        token = _CACHE.set(self)
        try:
            yield
        finally:
            _CACHE.reset(token)


@measured('snapshot_digest')
def identity(store, db):
    # serialize() uses this very connection and read transaction. No stat-only
    # identity, mtime, row count or data_version from a different connection.
    # Bound allocation even on unusually large or sparse databases.
    try:
        # Read raw SQLite scalar values, not the packed-payload row factory.
        with_cursor = sqlite3.Connection.cursor(db)
        with_cursor.row_factory = None
        try:
            size = with_cursor.execute('PRAGMA page_count').fetchone()[0] * with_cursor.execute('PRAGMA page_size').fetchone()[0]
        finally:
            with_cursor.close()
        if size > MAX_DATABASE_BYTES:
            return None
        image = db.serialize()
        if len(image) > MAX_DATABASE_BYTES:
            return None
        schemas = tuple((p.name, hashlib.sha256(p.read_bytes()).digest())
                        for p in sorted((Path(__file__).resolve().parents[1] / 'schemas').glob('*.json')))
        return (str(store.path), store.project.identity, hashlib.sha256(image).digest(), schemas)
    except (AttributeError, sqlite3.Error, OSError, MemoryError):
        return None


def validate(store, db):
    cache = _CACHE.get()
    if cache is None:
        store._check_control(db, canonical_only=True)
        return
    stamp = identity(store, db)
    if stamp is not None and stamp == cache.identity:
        db._snapshot.update(cache.views)
        return
    cache.clear()
    store._check_control(db, canonical_only=True)
    if stamp is not None and all(key in db._snapshot for key in KEYS):
        cache.identity = stamp
        cache.views = {key: db._snapshot[key] for key in KEYS}


def derived(db, key, build):
    """Reuse only an index built from the currently validated canonical view."""
    cache = _CACHE.get()
    if cache is None or cache.identity is None or db._snapshot.get('validated-records') is not cache.views.get('validated-records'):
        return build()
    if key not in cache.derived:
        if len(cache.derived) >= 8:
            cache.derived.clear()
        cache.derived[key] = build()
    return cache.derived[key]
