"""Bind automatic Knowledge to a verified Git history, independently of cwd."""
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


def guard(store, db):
    if getattr(store.project,'global_store',False):
        return
    binding=baseline(db)
    if binding is None:
        require_enrolled(store,db)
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
        head=git.git(root,'rev-parse','--verify','HEAD^{commit}') if remote else None
        if head:
            # CR-only repositories may have an origin and a checked-out commit
            # but no tracking default. Bind the local history without claiming
            # a primary snapshot. First verified primary must share its history.
            publish(db,head,remote,primary=False)


def require_enrolled(store, db):
    if not remote_key(store.project.root):
        return
    tables={name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for table in ('records','queue','scans','confluence_pages','operational_current'):
        if table in tables and db.execute('SELECT 1 FROM '+table+' LIMIT 1').fetchone():
            require(False,'repository-binding-required',{'next_action':
                'Use repository-bind-preview and repository-bind-apply to explicitly bind legacy data after verifying its origin.'})


def _enrollment(store, db):
    require(baseline(db) is None,'repository-already-bound')
    root=store.project.root
    remote=remote_key(root)
    ref,revision,_=git.primary_head(root)
    primary=revision is not None
    if not primary:
        revision=git.git(root,'rev-parse','--verify','HEAD^{commit}')
    require(remote and revision,'repository-history-unavailable')
    verify(root,{'revision':revision,'remote':None,'primary':primary},revision)
    # Never automatically reset an existing binding, even on force-push.
    from . import lifecycle as life
    state={'records':store._records(db),'queue':store._queue_rows(db),
           'revisions':life.latest(db) if life.enabled(db) else {}}
    value={'project':store.project.identity,'remote':remote,'ref':ref,'revision':revision,
           'primary':primary,'legacy_state':fingerprint(state)}
    return {'ok':True,'preview':value,'fingerprint':fingerprint(value)}


def enrollment_preview(store):
    with store.connection() as db:
        return _enrollment(store,db)


def enroll(store, approval):
    with store.connection(True) as db:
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
