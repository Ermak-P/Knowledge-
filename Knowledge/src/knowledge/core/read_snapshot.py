"""Verified SQLite snapshots and disposable, authenticated native read models.

The cache never accepts a caller's fingerprint or a project-local validation flag.
A new readonly SQL transaction is opened for each request. Reuse requires
an exact SQLite image or authenticated logical equivalence with integrity
and live control checks, as well as compatible validator code. Git, repository
binding and source freshness are checked anew. Derived publication and
identity indexes cannot survive a change in their underlying source data.
"""
from contextlib import contextmanager
from contextvars import ContextVar
import hashlib
from pathlib import Path
import sqlite3

from .read_metrics import measured

MAX_DATABASE_BYTES = 192 * 1024 * 1024
AUTHORITY_DATABASE_BYTES = 256 * 1024 * 1024
_CACHE = ContextVar('knowledge_read_snapshot', default=None)
# Only database-owned structural views, never source/freshness results.
KEYS = ('validated-records', 'latest-revisions')


class ReadSnapshot:
    def __init__(self, durable=False, force=False):
        self.durable = durable
        self.force = force
        self.pending = False
        self.identity = None
        self.views = {}
        self.derived = {}
        self.semantic = {}

    def clear(self):
        self.pending = False
        self.identity = None
        self.views = {}
        self.derived = {}
        self.semantic = {}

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
        schemas=tuple((p.name,hashlib.sha256(p.read_bytes()).digest())
                      for p in sorted((Path(__file__).resolve().parents[1] / 'schemas').glob('*.json')))
        base=(str(store.path),store.project.identity)
        # Read raw SQLite scalar values, not the packed-payload row factory.
        with_cursor=sqlite3.Connection.cursor(db);with_cursor.row_factory=None
        try:
            size=with_cursor.execute('PRAGMA page_count').fetchone()[0]*with_cursor.execute('PRAGMA page_size').fetchone()[0]
        finally:
            with_cursor.close()
        cache=_CACHE.get()
        if size>=AUTHORITY_DATABASE_BYTES and cache is not None and cache.durable and not cache.force:
            # Large stores dominated by unapproved observations need not hash
            # every provisional payload. Validate physical integrity and live
            # controls separately; only the canonical graph may be reused.
            from .read_projection import logical_digest,verify_integrity
            authority=logical_digest(db,authority=True)
            if authority is not None:
                verify_integrity(db)
                if getattr(db,'_physical_open',None) is not None:db._physical_streamed=True
                return (*base,bytes.fromhex(authority),schemas,'authority')
        from .physical_snapshot import digest_file
        streamed=digest_file(store.path,db,size,getattr(db,'_physical_open',None))
        if streamed is not None:
            db._physical_streamed=True
            return (*base,streamed,schemas,'physical')
        if size<=MAX_DATABASE_BYTES:
            try:
                image=db.serialize()
                if len(image)<=MAX_DATABASE_BYTES:
                    return (*base,hashlib.sha256(image).digest(),schemas,'physical')
            except (AttributeError,sqlite3.Error,MemoryError):
                pass
        cache=_CACHE.get()
        if cache is not None and cache.durable:
            # Oversize DBs and SQLite builds without serialize use a bounded
            # streaming logical identity, with physical index integrity
            # checked on every reuse. Never allocate the whole large image.
            from .read_projection import logical_digest,verify_integrity
            logical=logical_digest(db)
            if logical is not None:
                verify_integrity(db)
                return (*base,bytes.fromhex(logical),schemas,'logical')
        return None
    except (AttributeError,sqlite3.Error,OSError,MemoryError):
        return None


def validate(store, db):
    cache = _CACHE.get()
    if cache is None:
        store._check_control(db, canonical_only=True)
        return
    stamp = identity(store, db)
    if stamp is not None and stamp == cache.identity:
        if stamp[4]=='authority':
            store._check_aux_control(db)
            cache.derived={k:v for k,v in cache.derived.items() if k=='rank'}
            cache.semantic.clear()
        db._snapshot.update(cache.views)
        return
    cache.clear()
    if cache.durable and not cache.force and stamp is not None:
        from . import read_projection
        projection=read_projection.read(store,db,stamp)
        if projection is not None:
            value,graph_only=projection
            if restore(cache,db,stamp,value):
                cache.pending=graph_only and stamp[4]!='authority'
                return
    store._check_control(db, canonical_only=True)
    if stamp is not None and all(key in db._snapshot for key in KEYS):
        cache.identity = stamp
        cache.views = {key: db._snapshot[key] for key in KEYS}
        cache.pending = cache.durable


def restore(cache,db,stamp,value):
    from .primary_context import unpack_rank
    try:
        # Only the installed, authenticated projection producer writes this
        # shape. No historical-receipt views are reconstructed or exposed.
        records=value['records']
        by_id={r['id']:r for rows in records.values() for r in rows}
        states={i:{**state,'record':by_id[i]} for i,state in value['states'].items()}
        indexes=unpack_rank(value['rank'],records)
        extras={}
        if value['primary'] is not None:
            ref,revision,scope,pub=value['primary']
            extras[('compiled-primary',ref,revision)]=(scope,pub)
        cache.identity=stamp
        cache.views={'validated-records':records,'latest-revisions':states}
        cache.derived={'rank':indexes,**extras}
        db._snapshot.update(cache.views)
        return True
    except (KeyError,TypeError,ValueError,AttributeError,MemoryError):
        cache.clear()
        return False


def persist(store,db):
    """Seal a full validation or matching authority proof with live controls.

    Called by the dedicated native context route or the maintenance primer;
    never by a generic MCP handler or the application/approval write path.
    """
    cache=_CACHE.get()
    if cache is None or not cache.pending or cache.identity is None:return False
    if db._snapshot.get('validated-records') is not cache.views['validated-records']:return False
    cache.pending=False
    from . import primary_context, read_projection
    records=cache.views['validated-records'];states=cache.views['latest-revisions']
    try:
        scope,report=primary_context._scope(store,db)
        primary=None
        if scope is not None and report['state']=='verified':
            primary=[report['branch'],report['revision'],scope,report['publication']]
        indexes=derived(db,'rank',lambda:primary_context.rank_indexes(records,states))
        value={'records':records,'states':{i:{k:v for k,v in state.items() if k!='record'} for i,state in states.items()},
               'rank':primary_context.pack_rank(indexes),'primary':primary}
        return read_projection.write(store,db,cache.identity,value)
    except (OSError,ValueError,TypeError,KeyError,MemoryError):
        return False


def prime(store):
    """Optional acceleration; explicit maintenance remains reconstructible.

    A missing/unwritable host cache is never a reason to block maintenance.
    A fresh seal requires full validation or an authenticated identical
    committed graph plus independently revalidated live controls.
    """
    from .access import consumer_scope
    from .util import KnowledgeError
    cache=ReadSnapshot(durable=True)
    with consumer_scope(), cache.activate():
        try:
            with store.canonical_connection() as db:
                return persist(store,db) if cache.pending else cache.identity is not None
        except (OSError,ValueError,TypeError,KeyError,MemoryError,KnowledgeError):
            return False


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


@contextmanager
def native_cache():
    if _CACHE.get() is not None:
        yield
    else:
        with ReadSnapshot(durable=True).activate():
            yield
