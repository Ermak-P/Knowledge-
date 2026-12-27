"""Authorized initialization and maintenance, shared by CLI and DSH."""
from collections import Counter
import sqlite3
from time import perf_counter

from . import discovery, storage_repack
from .access import require_maintainer
from .plan_storage import own
from .util import KnowledgeError, digest, require


def import_candidates(store):
    """The explicit command authorizes
    one exact, eligible plan.

    Do not approve a replacement plan if source/canonical state drifts. An
    interrupted COMMITTED import can be acknowledged without approving again.
    """
    with own(store):
        started=perf_counter()
        with store.observation_connection() as db:
            interrupted = db.execute("SELECT 1 FROM plans WHERE status='COMMITTED' LIMIT 1").fetchone()
        recovered = len(store.recover()['recovered']) if interrupted else 0
        recovery_ms=round((perf_counter()-started)*1000,3)
        with store.observation_connection() as db:
            # Historical primary refresh predecessors remain pending for audit.
            # Do not generate enormous empty plans when only those remain.
            pending = db.execute(
                "SELECT 1 FROM queue WHERE status='pending' AND NOT EXISTS "
                "(SELECT 1 FROM metadata WHERE key='candidate-refresh-v1:'||queue.id) LIMIT 1"
            ).fetchone()
        if not pending:
            return {'state':'SKIPPED','reason':'no-unreplaced-pending','imported':0,'recovered':recovered,'recovery_ms':recovery_ms}
        snapshot = None

        def observe(value):
            nonlocal snapshot
            snapshot = value

        plan = store.prepare(reconcile_git=True, observe_source=observe,track_import=True)
        report = {'fingerprint':plan['fingerprint'],'imported':0,'recovered':recovered,'recovery_ms':recovery_ms,
                  'skipped':dict(Counter(row['reason'] for row in plan['skipped'])),
                  'eligible':len(plan['candidates'])}
        if not plan['ok']:
            return {**report,'state':'BLOCKED','blocked':dict(Counter(row['code'] for row in plan['blocked']))}
        if not plan['included']:
            return {**report,'state':'SKIPPED','reason':'no-eligible-candidates'}
        pid = plan['fingerprint']
        store.apply(pid, pid, source_snapshot=snapshot, reconcile_git=True)
        store.acknowledge(pid)
        return {**report,'state':'ACKNOWLEDGED','imported':len(plan['included'])}


def run(store, *, initialize, force_repack=False):
    require_maintainer()
    require(not (initialize and force_repack),'force-repack-requires-manual-update')
    created = not store.path.exists()
    if initialize:
        store.init()
    else:
        require(not created,'knowledge-store-absent')
    before = store.path.stat().st_size
    timings={}
    started=perf_counter()
    scan = discovery.automatic_scan(store)
    timings['discovery']=round((perf_counter()-started)*1000,3)
    started=perf_counter()
    imported = import_candidates(store)
    timings['import_and_recovery']=round((perf_counter()-started)*1000,3)
    result = {'ok':True,'state':'COMPLETED','created':created,'discovery':scan,'import':imported,
              'file_bytes_before':before}
    if not initialize:
        # Update authorizes lossless compaction, including configured DSH maintenance.
        # The preview and write share one exclusive transaction.
        started=perf_counter()
        try:
            result['storage'] = storage_repack.compact(store, vacuum=True,
                skip_unchanged=not force_repack and imported['state']!='BLOCKED')
        except (KnowledgeError,OSError,sqlite3.DatabaseError) as error:
            # Import/acknowledgment is already durable. Report it even when
            # compaction or the post-commit VACUUM failed; never retry implicitly.
            result['storage'] = {'ok':False,'error':getattr(error,'code','storage-repack-failed')}
        timings['storage']=round((perf_counter()-started)*1000,3)
    result['file_bytes_after'] = store.path.stat().st_size
    if (scan['state']=='COMPLETED_WITH_GAPS' or scan.get('reason')=='primary-branch-unavailable'
            or imported['state']=='BLOCKED' or not result.get('storage',{}).get('ok',True)):
        result['state']='COMPLETED_WITH_GAPS'
    from .read_snapshot import prime
    started=perf_counter()
    result['read_projection']='READY' if prime(store) else 'UNAVAILABLE'
    timings['read_projection']=round((perf_counter()-started)*1000,3)
    result['timings_ms']=timings
    return result



def import_primary(store,scan_id,revision):
    """Publish only eligible observations owned by the exact current scan."""
    from . import publication
    with own(store):
        with store.observation_connection() as db:
            scan=publication.current_scan(store,db,scan_id)
            require(scan['snapshot']['revision']==revision,'primary-publication-source-changed')
            info=publication.scope(db,scan)
            recover=publication.recoverable(db,info)
        for pid in recover:store.acknowledge(pid)
        with store.observation_connection() as db:
            scan=publication.current_scan(store,db,scan_id)
            state=publication.summary(db,scan)
        report={'imported':0,'recovered':len(recover),'publication':state}
        if state['state']=='BLOCKED':
            return {**report,'state':'BLOCKED','blocked':state['reasons']}
        if state['state']!='PENDING':
            return {**report,'state':'SKIPPED','reason':state['state'].lower()}
        plan=store.prepare(primary_scan_id=scan_id)
        report.update(fingerprint=plan['fingerprint'],eligible=len(plan['candidates']),
                      skipped=dict(Counter(row['reason'] for row in plan['skipped'])))
        if not plan['ok']:
            return {**report,'state':'BLOCKED','blocked':dict(Counter(row['code'] for row in plan['blocked']))}
        if not plan['included']:
            return {**report,'state':'SKIPPED','reason':'no-eligible-candidates'}
        pid=plan['fingerprint']
        store.apply(pid,pid,primary_scan_id=scan_id)
        store.acknowledge(pid)
        return {**report,'state':'ACKNOWLEDGED','imported':len(plan['included'])}


def automatic(store,request):
    """Read-driven maintenance never approves all pending candidates or compacts."""
    from . import publication, discovery_source
    require_maintainer()
    require(store.path.exists(),'knowledge-store-absent')
    require(isinstance(request,dict) and request.get('action') in ('refresh','import')
            and isinstance(request.get('revision'),str)
            and (set(request)=={'action','revision','scan'} and isinstance(request['scan'],str)
                 if request['action']=='import' else set(request) in ({'action','revision','ref'},{'action','revision'})),
            'invalid-primary-publication-request')
    ref,revision,_=discovery_source.primary_head(store.project.root)
    require(ref and revision and revision==request['revision'],'primary-publication-source-changed')
    if request['action']=='refresh':
        # Old directives without ref proof cannot authorize publication after
        # a default-branch switch at the same SHA. Ask for a fresh context.
        require(request.get('ref')==digest(ref),'primary-publication-source-changed')
        scan=discovery.automatic_scan(store,expected_primary=(ref,revision))
        if not scan.get('scan_id'):
            return {'ok':True,'state':'COMPLETED_WITH_GAPS','discovery':scan}
        require((scan['branch'],scan['revision'])==(ref,revision),'primary-publication-source-changed')
        scan_id=scan['scan_id']
    else:
        with store.observation_connection() as db:
            current=publication.current_scan(store,db,request['scan'])
            require(current['snapshot']['revision']==revision,'primary-publication-source-changed')
            scan_id=current['id']
        scan={'state':'SKIPPED','reason':'already-scanned','scan_id':scan_id,'revision':revision}
    require(discovery_source.primary_head(store.project.root)[:2]==(ref,revision),
            'primary-publication-source-changed')
    imported=import_primary(store,scan_id,revision)
    with store.observation_connection() as db:
        current=publication.current_scan(store,db,scan_id)
        state=publication.summary(db,current)
    from .read_snapshot import prime
    projection=prime(store)
    return {'ok':True,'read_projection':'READY' if projection else 'UNAVAILABLE','state':'COMPLETED_WITH_GAPS' if imported['state']=='BLOCKED' or
            state['state'] in ('UNKNOWN','PENDING','COMMITTED','BLOCKED','REVIEW_REQUIRED') or scan['state']=='COMPLETED_WITH_GAPS' else 'COMPLETED',
            'discovery':scan,'import':{k:v for k,v in imported.items() if k!='publication'},'publication':state}
