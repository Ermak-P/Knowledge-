"""Authorized initialization and maintenance, shared by CLI and DSH."""
from collections import Counter
import sqlite3

from . import discovery, storage_repack
from .access import require_maintainer
from .plan_storage import own
from .util import KnowledgeError, require


def import_candidates(store):
    """The explicit command or configured DSH stale-snapshot update authorizes
    one exact, eligible plan.

    Do not approve a replacement plan if source/canonical state drifts. An
    interrupted COMMITTED import can be acknowledged without approving again.
    """
    with own(store):
        with store.observation_connection() as db:
            interrupted = db.execute("SELECT 1 FROM plans WHERE status='COMMITTED' LIMIT 1").fetchone()
        recovered = len(store.recover()['recovered']) if interrupted else 0
        with store.observation_connection() as db:
            # Historical primary refresh predecessors remain pending for audit.
            # Do not generate enormous empty plans when only those remain.
            pending = db.execute(
                "SELECT 1 FROM queue WHERE status='pending' AND NOT EXISTS "
                "(SELECT 1 FROM metadata WHERE key='candidate-refresh-v1:'||queue.id) LIMIT 1"
            ).fetchone()
        if not pending:
            return {'state':'SKIPPED','reason':'no-unreplaced-pending','imported':0,'recovered':recovered}
        snapshot = None

        def observe(value):
            nonlocal snapshot
            snapshot = value

        plan = store.prepare(reconcile_git=True, observe_source=observe)
        report = {'fingerprint':plan['fingerprint'],'imported':0,'recovered':recovered,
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


def run(store, *, initialize):
    require_maintainer()
    created = not store.path.exists()
    if initialize:
        store.init()
    else:
        require(not created,'knowledge-store-absent')
    before = store.path.stat().st_size
    scan = discovery.automatic_scan(store)
    imported = import_candidates(store)
    result = {'ok':True,'state':'COMPLETED','created':created,'discovery':scan,'import':imported,
              'file_bytes_before':before}
    if not initialize:
        # Update authorizes lossless compaction, including configured DSH maintenance.
        # The preview and write share one exclusive transaction.
        try:
            result['storage'] = storage_repack.compact(store, vacuum=True)
        except (KnowledgeError,OSError,sqlite3.DatabaseError) as error:
            # Import/acknowledgment is already durable. Report it even when
            # compaction or the post-commit VACUUM failed; never retry implicitly.
            result['storage'] = {'ok':False,'error':getattr(error,'code','storage-repack-failed')}
    result['file_bytes_after'] = store.path.stat().st_size
    if (scan['state']=='COMPLETED_WITH_GAPS' or scan.get('reason')=='primary-branch-unavailable'
            or imported['state']=='BLOCKED' or not result.get('storage',{}).get('ok',True)):
        result['state']='COMPLETED_WITH_GAPS'
    return result
