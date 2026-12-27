"""Bind automatic Knowledge to a verified Git history, independently of cwd."""
import hashlib
import re
from .util import canonical_json, digest, fingerprint, loads, require
from . import discovery_source as git

KEY = 'repository-binding-v1'


def remote_key(root):
    # Only a digest is persisted; no remote URL or credentials in diagnostics.
    url = git.git(root, 'remote', 'get-url', 'origin')
    if url:
        url = re.sub(r'(?<=://)[^/@]+@', '', url)
    return digest(url) if url else None


def baseline(db):
    row = db.execute('SELECT value FROM metadata WHERE key=?', (KEY,)).fetchone()
    if row:
        value = loads(row[0])
        require(isinstance(value,dict) and set(value) in ({'revision','remote'},{'revision','remote','primary'}) and
                type(value.get('primary',True)) is bool and
                isinstance(value['revision'],str) and re.fullmatch('[0-9a-f]{40}|[0-9a-f]{64}',value['revision']) and
                (value['remote'] is None or isinstance(value['remote'],str) and re.fullmatch('[0-9a-f]{64}',value['remote'])),
                'repository-binding-corrupt')
        return value
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scans'").fetchone():
        return None
    # Existing databases already have a trusted historical primary commit.
    from .discovery_history import scan_rows
    prior = next((s['snapshot'] for _,s in scan_rows(db,newest=True,header_only=True)
                  if s.get('source_verified') and s['snapshot'].get('primary_ref')), None)
    return {'revision':prior['revision'],'remote':None} if prior else None


def check_history(root, anchor, revision, *, primary):
    if revision == anchor:
        return
    require(revision is not None and git.has_git(root),'repository-history-unavailable')
    args = ('merge-base','--is-ancestor',anchor,revision) if primary else ('merge-base',anchor,revision)
    result = git.git_process(root,*args)
    require(result.returncode==0,
            'repository-history-conflict' if result.returncode==1 else 'repository-history-unavailable',
            {'next_action':'Inspect repository history. Preserve the database; do not initialize over it.'})


def verify(root, binding, revision=None, *, allow_remote_change=False):
    if binding is None:
        return
    anchor = binding['revision']
    head = git.git(root,'rev-parse','--verify','HEAD^{commit}')
    check_history(root,anchor,head,primary=False)
    if revision is None:
        _,revision,_ = git.primary_head(root)
    if revision is not None or binding.get('primary',True):
        check_history(root,anchor,revision,primary=binding.get('primary',True))
    if not allow_remote_change and binding['remote'] is not None:
        require(remote_key(root)==binding['remote'],'repository-remote-unverified',
                {'next_action':'Run knowledge-update to verify the remote history before using this database.'})


def guard(store, db, *, bind_empty=False):
    if getattr(store.project,'global_store',False):
        return
    binding=baseline(db)
    if binding is None:
        require_enrolled(store,db)
        if bind_empty:
            initial(db,store.project.root)
            binding=baseline(db)
    verify(store.project.root,binding)


def publish(db, revision, remote, *, primary=True):
    db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',
               (KEY,canonical_json({'revision':revision,'remote':remote,'primary':primary})))


def initial(db, root):
    # Establish an anchor before the first data write, not after first import.
    _,revision,_=git.primary_head(root)
    if revision:
        verify(root,{'revision':revision,'remote':None},revision)
        publish(db,revision,remote_key(root))
    else:
        remote=remote_key(root)
        head=git.git(root,'rev-parse','--verify','HEAD^{commit}')
        if head:
            # CR-only repositories may have an origin and a checked-out commit
            # but no tracking default. Bind the local history without claiming
            # a primary snapshot. First verified primary must share its history.
            publish(db,head,remote,primary=False)


# Schema and observational metadata alone cannot identify a previous project.
# Anything else (including all engineering revisions and future extensions)
# requires explicit enrollment when an existing store acquires a Git history.
EMPTY_KEYS=frozenset(('format','project','p1','operations','confluence-schema',
    'confluence-sync-schema','confluence-command-schema','publication-fetch-v1',
    'primary-remote-check-v1','storage-repack-observation-v1'))

def require_enrolled(store, db):
    root=store.project.root
    if not (git.git(root,'rev-parse','--verify','HEAD^{commit}') or remote_key(root)):
        return
    tables={name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    def needs_binding():
        for table in sorted(tables-{'metadata','sqlite_sequence'}):
            if db.execute('SELECT 1 FROM "'+table.replace('"','""')+'" LIMIT 1').fetchone():
                return True
        return any(key not in EMPTY_KEYS for key, in db.execute('SELECT key FROM metadata'))
    require(not needs_binding(),'repository-binding-required',{'next_action':
        'Use repository-bind-preview and repository-bind-apply to explicitly bind legacy data after verifying its origin.'})


def legacy_fingerprint(db):
    """Bind the approval to every persisted table, including extension history.

    Stream raw rows in deterministic order so large snapshots are not all held
    in memory and unknown metadata is never silently omitted from the approval.
    """
    import sqlite3
    cursor=sqlite3.Connection.cursor(db);cursor.row_factory=None
    hashed=hashlib.sha256(b'knowledge-repository-enrollment-v2\0')
    try:
        tables=cursor.execute("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
        for table,ddl in tables:
            hashed.update(canonical_json([table,ddl]).encode());hashed.update(b'\n')
            quoted='"'+table.replace('"','""')+'"'
            columns=cursor.execute('PRAGMA table_info('+quoted+')').fetchall()
            keys=sorted((col[5],col[1]) for col in columns if col[5])
            order=','.join('"'+name.replace('"','""')+'"' for _,name in keys) or 'rowid'
            for row in cursor.execute('SELECT * FROM '+quoted+' ORDER BY '+order):
                for cell in row:
                    raw=cell if isinstance(cell,bytes) else canonical_json(cell).encode()
                    hashed.update(b'B' if isinstance(cell,bytes) else b'J')
                    hashed.update(len(raw).to_bytes(8,'big'));hashed.update(raw)
                hashed.update(b'R')
        return 'sha256:'+hashed.hexdigest()
    finally:cursor.close()


def _enrollment(store, db):
    require(baseline(db) is None,'repository-already-bound')
    root=store.project.root
    remote=remote_key(root)
    ref,revision,_=git.primary_head(root)
    primary=revision is not None
    if not primary:
        revision=git.git(root,'rev-parse','--verify','HEAD^{commit}')
    require(revision,'repository-history-unavailable')
    verify(root,{'revision':revision,'remote':None,'primary':primary},revision)
    # Never automatically reset an existing binding, even on force-push.
    value={'project':store.project.identity,'remote':remote,'ref':ref,'revision':revision,
           'primary':primary,'legacy_state':legacy_fingerprint(db)}
    return {'ok':True,'preview':value,'fingerprint':fingerprint(value)}


def enrollment_preview(store):
    with store.connection() as db:
        return _enrollment(store,db)


def enroll(store, approval):
    with store.connection(True, repository_guard=False) as db:
        result=_enrollment(store,db)
        require(result['fingerprint']==approval,'exact-repository-binding-approval-required')
        value=result['preview']
        root=store.project.root
        ref,revision,_=git.primary_head(root)
        if not value['primary'] and revision is None:
            revision=git.git(root,'rev-parse','--verify','HEAD^{commit}')
        require(remote_key(root)==value['remote'] and (ref,revision)==(value['ref'],value['revision']),
                'repository-changed-during-binding')
        publish(db,value['revision'],value['remote'],primary=value['primary'])
        return {'ok':True,'state':'BOUND','binding':value}
