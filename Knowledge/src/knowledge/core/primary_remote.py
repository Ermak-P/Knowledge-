"""Throttled checks of the remote primary between manual updates.

The check only advances the verified remote-tracking ref and records telemetry.
It never imports proposals, runs Discovery, compacts, or touches the checkout.
"""
from datetime import datetime, timezone

from . import discovery_source as git, repository_binding as binding, publication
from .access import require_maintainer
from .execution_lock import ProjectExecutionLock
from .util import canonical_json, loads, require, KnowledgeError

KEY = 'primary-remote-check-v1'


def info(db):
    row=db.execute('SELECT value FROM metadata WHERE key=?',(KEY,)).fetchone()
    if not row:return None
    try:data=loads(row[0])
    except (KnowledgeError,ValueError,TypeError):return None
    from .metadata_types import fetch_shape
    return data if fetch_shape(data,remote=True) else None


def public_info(db):
    value=info(db)
    fetched=publication.fetch_info(db)
    if value and fetched and fetched.get('at','')>value['at']:
        value={**fetched,'state':'VERIFIED'}
    return {k:v for k,v in value.items() if k!='remote'} if value else None


def recent(value,ref,revision,remote,interval_ms):
    if not value or value.get('branch')!=ref or value.get('revision')!=revision or value.get('remote')!=remote:
        return False
    try:
        age=(datetime.now(timezone.utc)-datetime.fromisoformat(value['at'])).total_seconds()*1000
        return 0<=age<interval_ms
    except (ValueError,TypeError,KeyError):
        return False


def reusable(db,root,enrolled,interval):
    """Reuse only an attempt bound to the current local ref and enrolled remote."""
    if not interval or not enrolled:return None
    ref,revision,_=git.primary_head(root)
    remote=binding.remote_key(root)
    if not remote or not ref or not revision or enrolled.get('remote')!=remote:return None
    binding.verify(root,enrolled,revision)
    fetched=publication.fetch_info(db,include_remote=True)
    if recent(fetched,ref,revision,remote,interval):
        return {'branch':ref,'revision':revision,'state':'VERIFIED','at':fetched['at'],'reason':'recent-verified-fetch'}
    previous=info(db)
    if recent(previous,ref,revision,remote,interval):
        return {**previous,'reason':'recent-remote-check'}
    return None


def record_attempt(store,ref,revision,remote,state):
    data={'at':datetime.now(timezone.utc).isoformat(),'branch':ref,'revision':revision,'remote':remote,'state':state}
    with store.connection_for_remote_check() as db:
        require(git.primary_head(store.project.root)[:2]==(ref,revision) and binding.remote_key(store.project.root)==remote,
                'repository-ref-changed-during-fetch')
        binding.guard(store,db)
        db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(KEY,canonical_json(data)))
    return data


def check(store,request):
    require_maintainer()
    require(isinstance(request,dict) and set(request)=={'interval_ms'} and type(request['interval_ms']) is int
            and 1000<=request['interval_ms']<=86400000,'invalid-primary-check-interval')
    if not store.path.is_file():
        return {'ok':True,'state':'SKIPPED','reason':'knowledge-store-absent'}
    root=store.project.root
    lease=ProjectExecutionLock(root).acquire()
    try:
        with store.observation_connection() as db:
            enrolled=binding.baseline(db)
            if enrolled is None or publication.latest_scan(db,git.primary_head(root)[0]) is None:
                return {'ok':True,'state':'SKIPPED','reason':'primary-snapshot-not-initialized'}
            binding.guard(store,db)
            ref,revision,_=git.primary_head(root)
            remote=binding.remote_key(root)
            if not remote or not ref or not revision:
                return {'ok':True,'state':'SKIPPED','reason':'primary-remote-unavailable'}
            cached=reusable(db,root,enrolled,request['interval_ms'])
            if cached:
                return {'ok':True,'state':'SKIPPED','reason':cached['reason'],'branch':ref,'revision':revision,
                        'remote_check':cached['state'],'checked_at':cached['at']}
        checked_ref,checked_revision,outcome=git.primary_head(root,refresh=True,binding=enrolled,expected_remote=remote)
        require(checked_ref==ref and binding.remote_key(root)==remote,'repository-remote-changed-during-fetch')
        state='VERIFIED' if outcome=='fetched' else 'UNAVAILABLE'
        if state=='VERIFIED':
            store.record_primary_fetch(ref,checked_revision,remote)
        # Keep the latest attempt distinct from last successful verification.
        # The latter must not advance during a failed fetch.
        data=record_attempt(store,ref,checked_revision,remote,state)
        return {'ok':True,'state':'COMPLETED' if state=='VERIFIED' else 'COMPLETED_WITH_GAPS',
                'reason':'remote-advanced' if checked_revision!=revision else 'remote-current' if state=='VERIFIED' else 'remote-unavailable',
                'branch':ref,'revision':checked_revision,'remote_check':state,'checked_at':data['at']}
    finally:
        lease.close()
