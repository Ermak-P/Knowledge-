"""Compact observational status; never validate, scan, import or modify a store."""
from . import discovery_source, lifecycle, publication
from .access import consumer_scope
from .store import Store
from .util import KnowledgeError


def _primary(db, root, revised):
    from .primary_remote import public_info
    ref, revision, _ = discovery_source.primary_head(root)
    result = {'state':'UNAVAILABLE' if revision is None else 'NOT_SCANNED',
              'branch':ref, 'local_remote_revision':revision, 'remote_checked':False,
              'snapshot_revision':None, 'snapshot_captured_at':None, 'coverage_complete':None,
              'comparison':'local-remote-tracking','last_successful_fetch':publication.fetch_info(db),
              'last_remote_check':public_info(db),
              'publication':{'state':'UNKNOWN','next_action':None}}
    if not revised:
        return result
    previous = publication.latest_scan(db,ref)
    if previous is None:
        return result
    snapshot = previous['snapshot']
    result.update(snapshot_revision=snapshot['revision'],snapshot_captured_at=previous['captured_at'],
                  coverage_complete=previous['complete'],publication=publication.summary(db,previous))
    if revision is not None:
        current = (revision==snapshot['revision'] and previous['extractor']==discovery_source.VERSION
                   and snapshot['policy']==discovery_source.inventory_policy(root))
        result['state'] = ('CURRENT' if previous['complete'] else 'CURRENT_WITH_GAPS') if current else 'STALE'
    return result


def _effective_status_sql(db):
    from .trust import DOCUMENT_PREFIX, INFERRED_METHODS, quote_matches
    db.create_function('knowledge_quote_matches', 2, quote_matches, deterministic=True)
    methods = tuple(sorted(INFERRED_METHODS))
    placeholders = ','.join('?' for _ in methods)
    # Use a binary prefix comparison (SQLite LIKE is normally case-insensitive).
    sql = f"""CASE WHEN json_extract(c.payload,'$.status')='CONFIRMED' AND (
        json_extract(c.payload,'$.provenance.method') IN ({placeholders}) OR
        (substr(json_extract(c.payload,'$.provenance.method'),1,?) = ? COLLATE BINARY
         AND NOT EXISTS (SELECT 1 FROM json_each(c.payload,'$.evidence') i
            JOIN records e ON e.id=i.value AND e.kind='evidence'
            WHERE json_extract(e.payload,'$.status')='active' AND
            knowledge_quote_matches(json_extract(c.payload,'$.statement'),
                                    json_extract(e.payload,'$.description'))))
        ) THEN 'INFERRED' ELSE json_extract(c.payload,'$.status') END"""
    return sql, (*methods, len(DOCUMENT_PREFIX), DOCUMENT_PREFIX)


def inspect(root):
    with consumer_scope():
        store=Store(root)
        result={'ok':True,'state':'COMPLETED','project':str(store.project.root),
                'database':{'present':store.path.exists(),'path':str(store.path)},
                'note':'Stored counts only; not a full integrity or evidence-freshness validation.'}
        if not store.path.exists():
            return {**result,'state':'SKIPPED','next_action':'/knowledge-init'}
        with store._telemetry_connection({'records','revisions','queue','plans','receipts','scans','confluence_pages','confluence_snapshots','confluence_candidates','json_each','operational_current'}) as db:
            size=store.path.stat().st_size
            result['database'].update(size_bytes=size,size_mib=round(size/1048576,2))
            revised=lifecycle.enabled(db)
            result['database']['revision_tracking']=revised
            records=dict(db.execute('SELECT kind,COUNT(*) FROM records GROUP BY kind'))
            status_sql, parameters = _effective_status_sql(db)
            if revised:
                groups=db.execute("SELECT "+status_sql+""",
                                            json_extract(r.payload,'$.lifecycle'),COUNT(*)
                                     FROM records c LEFT JOIN revisions r ON r.id=c.id AND r.revision=
                                       (SELECT MAX(revision) FROM revisions WHERE id=c.id)
                                     WHERE c.kind='claims' GROUP BY 1,2""",parameters)
            else:
                groups=db.execute("SELECT "+status_sql+",'legacy',COUNT(*) FROM records c WHERE kind='claims' GROUP BY 1",parameters)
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
            from .engineering_records import status as engineering_status
            result['engineering']=engineering_status(db)
            # Observational telemetry only; do not initialize extensions or read bodies.
            tables={name for name, in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            confluence={'pages':0,'snapshots':0,'analyzed_pages':0,'applied_pages':0,
                        'pages_needing_analysis':0,'pages_needing_apply':0,'status_totals':{},
                        'pending_candidates':0,'imported_candidates':0}
            if {'confluence_pages','confluence_snapshots'} <= tables:
                row=db.execute('''SELECT COUNT(*),
                    COALESCE(SUM(CASE WHEN json_extract(payload,'$.last_analyzed_version')=latest_version
                      AND json_extract(payload,'$.coverage_certified_hash') IS NOT NULL THEN 1 ELSE 0 END),0),
                    COALESCE(SUM(CASE WHEN json_extract(payload,'$.last_applied_version')=latest_version THEN 1 ELSE 0 END),0)
                    FROM confluence_pages''').fetchone()
                confluence.update(pages=row[0],analyzed_pages=row[1],applied_pages=row[2],
                    pages_needing_analysis=row[0]-row[1],
                    snapshots=db.execute('SELECT COUNT(*) FROM confluence_snapshots').fetchone()[0])
                confluence['status_totals']={status:count for status,count in db.execute(
                    "SELECT COALESCE(json_extract(payload,'$.processing_status'),'UNKNOWN'),COUNT(*) FROM confluence_pages GROUP BY 1")}
                from .confluence_schedule import status as schedule_status
                confluence.update(schedule_status(db))
                if 'confluence_candidates' in tables:
                    # Queue payloads can be compressed; use the existing native source index.
                    confluence['pages_needing_apply']=db.execute('''SELECT COUNT(DISTINCT c.source_id)
                        FROM confluence_candidates c JOIN confluence_pages p ON p.identity=c.source_id
                        JOIN queue q ON q.id=c.candidate WHERE q.status='pending' AND c.version=p.latest_version
                        AND NOT EXISTS (SELECT 1 FROM metadata WHERE key='candidate-refresh-v1:'||q.id)''').fetchone()[0]
                    for status,count in db.execute('SELECT q.status,COUNT(*) FROM confluence_candidates c JOIN queue q ON q.id=c.candidate GROUP BY q.status'):
                        if status in ('pending','imported'):confluence[status+'_candidates']=count
            from .storage_health import summary as storage_summary
            result['storage']=storage_summary(db,db.execute('SELECT COUNT(*) FROM revisions').fetchone()[0] if revised else 0,sum(queue.values()))
            result['confluence']=confluence
            result['user_rules']={'state':'DIRECT','status_totals':{}}
            if 'operational_current' in tables:
                result['user_rules']['status_totals']=dict(db.execute(
                    "SELECT json_extract(payload,'$.status'),COUNT(*) FROM operational_current "
                    "WHERE json_extract(payload,'$.kind')='instruction' GROUP BY 1"))
            if revised:
                try:result['manual_import_blocker']=publication.blocked_attempt(db,'manual')
                except (KnowledgeError,ValueError,KeyError,TypeError):result['manual_import_blocker']=None
            try:
                from .repository_binding import guard
                guard(store,db)
                result['primary_snapshot']=_primary(db,store.project.root,revised)
            except (KnowledgeError,OSError) as error:
                result['primary_snapshot']={'state':'UNKNOWN','remote_checked':False,
                                            'reason':getattr(error,'code','source-status-unavailable')}
        from .semantic_index import status as semantic_status
        result['semantic_index']=semantic_status(store,result['primary_snapshot'].get('local_remote_revision'))
        if not revised:
            result['next_action']='upgrade-required'
        elif result['primary_snapshot'].get('reason')=='repository-binding-required':
            result['next_action']='repository-bind-preview'
        elif result['primary_snapshot'].get('reason')=='repository-remote-unverified':
            result['next_action']='/knowledge-update'
        elif result['primary_snapshot']['state'] in ('STALE','NOT_SCANNED'):
            result['next_action']='/knowledge-update'
        elif result['primary_snapshot'].get('publication',{}).get('next_action')=='import':
            result['next_action']='/knowledge-update'
        elif result['primary_snapshot'].get('publication',{}).get('state')=='BLOCKED':
            result['next_action']=result['primary_snapshot']['publication']['next_action']
        elif result['confluence'].get('analysis_ready'):
            result['next_action']='/knowledge-confluence'
        elif result['confluence'].get('capture_required'):
            result['next_action']='fetch-confluence-content'
        elif result['confluence'].get('analysis_delayed'):
            result['next_action']='wait-confluence-retry'
        elif result['primary_snapshot'].get('publication',{}).get('state')=='REVIEW_REQUIRED':
            result['next_action']='review-candidates'
        elif result.get('manual_import_blocker'):
            result['next_action']='review-import-conflict'
        elif plans.get('COMMITTED',0):
            result['next_action']='recover-committed-plan'
        elif pending>replaced:
            # A hypothesis or explicit human decision can be queued without
            # making the verified primary snapshot incomplete.
            result['next_action']='/knowledge-update'
        elif result['primary_snapshot']['state']=='CURRENT_WITH_GAPS':
            result['next_action']='review-discovery-coverage'
        elif result['engineering'].get('capacity',{}).get('warning'):
            result['next_action']=result['engineering']['capacity']['next_action']
        elif result['storage']['recommended']:
            result['next_action']='/knowledge-update'
        else:
            result['next_action']=None
        return result
