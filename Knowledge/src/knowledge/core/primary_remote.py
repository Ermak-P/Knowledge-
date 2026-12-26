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
    if not isinstance(data,dict) or set(data)!={'at','branch','revision','remote','state'} or data['state'] not in ('VERIFIED','UNAVAILABLE'):
        return None
    if not all(isinstance(data[k],str) for k in ('at','branch','revision','remote')):return None
    return data


def public_info(db):
    value=info(db)
    fetched=publication.fetch_info(db)
    if value and fetched and fetched.get('at','')>value['at']:
        value={**fetched,'state':'VERIFIED'}
    return {k:v for k,v in value.items() if k!='remote'} if value else None


def recent(value,ref,revision,remote,interval_ms):
    if not value or value.get('branch')!=ref or value.get('revision')!=revision or value.get('remote',remote)!=remote:
        return False
    try:
        age=(datetime.now(timezone.utc)-datetime.fromisoformat(value['at'])).total_seconds()*1000
        return 0<=age<interval_ms
    except (ValueError,TypeError,KeyError):
        return False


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
            interval=request['interval_ms']
            previous=info(db)
            # A recent successful full/manual scan is also a remote check.
            fetched=publication.fetch_info(db)
            if recent(fetched,ref,revision,remote,interval) and enrolled.get('remote')==remote:
                return {'ok':True,'state':'SKIPPED','reason':'recent-verified-fetch','branch':ref,'revision':revision,
                        'remote_check':'VERIFIED','checked_at':fetched['at']}
            if recent(previous,ref,revision,remote,interval):
                return {'ok':True,'state':'SKIPPED','reason':'recent-remote-check','branch':ref,'revision':revision,
                        'remote_check':previous['state'],'checked_at':previous['at']}
        checked_ref,checked_revision,outcome=git.primary_head(root,refresh=True,binding=enrolled,expected_remote=remote)
        require(checked_ref==ref and binding.remote_key(root)==remote,'repository-remote-changed-during-fetch')
        state='VERIFIED' if outcome=='fetched' else 'UNAVAILABLE'
        if state=='VERIFIED':
            store.record_primary_fetch(ref,checked_revision,remote)
        # Keep the latest attempt distinct from last successful verification.
        # The latter must not advance during a failed fetch.
        data={'at':datetime.now(timezone.utc).isoformat(),'branch':ref,'revision':checked_revision,'remote':remote,'state':state}
        with store.connection_for_remote_check() as db:
            require(git.primary_head(root)[:2]==(ref,checked_revision) and binding.remote_key(root)==remote,
                    'repository-ref-changed-during-fetch')
            binding.guard(store,db)
            db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(KEY,canonical_json(data)))
        return {'ok':True,'state':'COMPLETED' if state=='VERIFIED' else 'COMPLETED_WITH_GAPS',
                'reason':'remote-advanced' if checked_revision!=revision else 'remote-current' if state=='VERIFIED' else 'remote-unavailable',
                'branch':ref,'revision':checked_revision,'remote_check':state,'checked_at':data['at']}
    finally:
        lease.close()
