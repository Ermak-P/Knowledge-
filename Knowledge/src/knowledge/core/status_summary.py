"""Compact observational status; never validate, scan, import or modify a store."""
from . import discovery_history, discovery_source, lifecycle
from .access import consumer_scope
from .store import Store
from .util import KnowledgeError


def _primary(db, root, revised):
    ref, revision, _ = discovery_source.primary_head(root)
    result = {'state':'UNAVAILABLE' if revision is None else 'NOT_SCANNED',
              'branch':ref, 'local_remote_revision':revision, 'remote_checked':False,
              'snapshot_revision':None, 'snapshot_captured_at':None, 'coverage_complete':None}
    if not revised:
        return result
    previous = next((state for _,state in discovery_history.scan_rows(db,newest=True,header_only=True)
                     if state['source_verified'] and state['snapshot']['primary_ref']==ref
                     and ref is not None and state['snapshot']['snapshot_kind']=='primary-commit'),None)
    if previous is None:
        return result
    snapshot = previous['snapshot']
    result.update(snapshot_revision=snapshot['revision'],snapshot_captured_at=previous['captured_at'],
                  coverage_complete=previous['complete'])
    if revision is not None:
        current = (revision==snapshot['revision'] and previous['extractor']==discovery_source.VERSION
                   and snapshot['policy']==discovery_source.inventory_policy(root))
        result['state'] = ('CURRENT' if previous['complete'] else 'CURRENT_WITH_GAPS') if current else 'STALE'
    return result


def inspect(root):
    with consumer_scope():
        store=Store(root)
        result={'ok':True,'state':'COMPLETED','project':str(store.project.root),
                'database':{'present':store.path.exists(),'path':str(store.path)},
                'note':'Stored counts only; not a full integrity or evidence-freshness validation.'}
        if not store.path.exists():
            return {**result,'state':'SKIPPED','next_action':'/knowledge-init'}
        with store._telemetry_connection({'records','revisions','queue','plans','scans'}) as db:
            size=store.path.stat().st_size
            result['database'].update(size_bytes=size,size_mib=round(size/1048576,2))
            revised=lifecycle.enabled(db)
            result['database']['revision_tracking']=revised
            records=dict(db.execute('SELECT kind,COUNT(*) FROM records GROUP BY kind'))
            if revised:
                groups=db.execute("""SELECT json_extract(c.payload,'$.status'),
                                            json_extract(r.payload,'$.lifecycle'),COUNT(*)
                                     FROM records c LEFT JOIN revisions r ON r.id=c.id AND r.revision=
                                       (SELECT MAX(revision) FROM revisions WHERE id=c.id)
                                     WHERE c.kind='claims' GROUP BY 1,2""")
            else:
                groups=db.execute("SELECT json_extract(payload,'$.status'),'legacy',COUNT(*) FROM records WHERE kind='claims' GROUP BY 1")
            counts=list(groups)
            active=sum(n for _,state,n in counts if state=='active')
            confirmed=sum(n for status,state,n in counts if status=='CONFIRMED' and state=='active')
            last_revision=db.execute("SELECT MAX(json_extract(payload,'$.captured_at')) FROM revisions").fetchone()[0] if revised else None
            result['knowledge']={'claims':records.get('claims',0),'active_claims':active if revised else None,
                                 'confirmed_active':confirmed if revised else None,
                                 'status_totals':{status:sum(n for s,_,n in counts if s==status)
                                                  for status in sorted({s for s,_,_ in counts if isinstance(s,str)})},
                                 'evidence':records.get('evidence',0),'relationships':records.get('relationships',0),
                                 'last_canonical_revision_at':last_revision}
            # Same exclusion as manual import, without loading any candidate payload.
            rows=list(db.execute("""SELECT status,COUNT(*),
                                    SUM(CASE WHEN status='pending' AND EXISTS
                                      (SELECT 1 FROM metadata WHERE key='candidate-refresh-v1:'||q.id)
                                      THEN 1 ELSE 0 END)
                                    FROM queue q GROUP BY status"""))
            queue={status:count for status,count,_ in rows}
            replaced=sum(n for _,_,n in rows)
            pending=queue.get('pending',0)
            plans=dict(db.execute('SELECT status,COUNT(*) FROM plans GROUP BY status'))
            result['candidates']={'pending':pending,'pending_unreplaced':pending-replaced,
                                  'pending_replaced':replaced,'imported':queue.get('imported',0),
                                  'deferred':queue.get('deferred',0),'rejected':queue.get('rejected',0),
                                  'total':sum(queue.values()),'committed_plans_waiting_ack':plans.get('COMMITTED',0)}
            try:
                result['primary_snapshot']=_primary(db,store.project.root,revised)
            except (KnowledgeError,OSError) as error:
                result['primary_snapshot']={'state':'UNKNOWN','remote_checked':False,
                                            'reason':getattr(error,'code','source-status-unavailable')}
        if not revised:
            result['next_action']='upgrade-required'
        elif pending>replaced or plans.get('COMMITTED',0) or result['primary_snapshot']['state'] in ('STALE','NOT_SCANNED'):
            result['next_action']='/knowledge-update'
        elif result['primary_snapshot']['state']=='CURRENT_WITH_GAPS':
            result['next_action']='review-discovery-coverage'
        else:
            result['next_action']=None
        return result
