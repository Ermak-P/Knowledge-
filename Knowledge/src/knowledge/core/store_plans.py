"""Plan preparation, approval, commit and acknowledgment.

Store owns the SQL transaction and canonical access boundary. This module owns
the import protocol; it never opens a database outside that boundary.
"""
from collections import Counter
import hashlib
import re
from . import lifecycle as life, plan_receipts
from .storage_codec import pack
from .sqlite_snapshot import view
from .util import canonical_json, digest, fingerprint, loads, require, KnowledgeError

def _preview(store, db, source_identity=None, progress=None, *, source_snapshot=None,
             reconcile_git=False, observe_source=None, primary_scan_id=None):
    tick=progress or (lambda *args,**kwargs:None)
    from .repository_binding import guard
    guard(store,db)
    tick('loading-canonical-knowledge')
    current = store._records(db)
    tick('loading-candidate-operations')
    queued=view(db,'validated-queue',lambda:store._check_control(db))
    pending = {cid:item for cid,status,raw,item in sorted(queued) if status=='pending'}
    tick('candidate-loading-complete', processed_candidates=len(pending), total_candidates=len(pending))
    from .discovery_reconciliation import candidate_refreshes
    refreshed=candidate_refreshes(db)
    skipped=[dict(candidate=cid,reason='source-refreshed',replacement=refreshed[cid]['replacement']) for cid in pending if cid in refreshed]
    pending={cid:item for cid,item in pending.items() if cid not in refreshed}
    overlap=[]
    if primary_scan_id is not None:
        from . import publication
        scan=publication.current_scan(store,db,primary_scan_id)
        info=publication.scope(db,scan)
        selected={cid:item for cid,item in pending.items() if cid in info['eligible']}
        skipped=[row for row in skipped if row['candidate'] in scan['candidates']]
        # An unrelated old pending proposal must not block publication,
        # but do not silently choose between overlapping reviewed edits.
        from .plan_deduplication import operations
        targets={op['id'] for item in selected.values() for op in operations(item)}
        if targets:
            overlap=[cid for cid,item in pending.items() if cid not in selected and
                     any(op['id'] in targets for op in operations(item))]
        pending=selected

    from . import lesson_review
    require(all(not lesson_review.protected(item) or
                (item.get('source') or {}).get('kind')=='primary-commit'
                for item in pending.values()),'exact-lesson-review-approval-required')
    from .confluence import pending_partition
    pending,source_skipped,blocked=pending_partition(db,pending)
    if overlap:blocked.append({'code':'pending-review-overlap','details':{'count':len(overlap),'next_action':'Review overlapping pending candidates before importing.'}})
    skipped.extend(source_skipped)
    primary={cid:item for cid,item in pending.items() if (item.get('source') or {}).get('kind')=='primary-commit'}
    if primary:
        from .discovery import current_primary_candidates
        valid=current_primary_candidates(store,db,primary)
        stale=primary.keys()-valid
        skipped.extend({'candidate':cid,'reason':'primary-source-drift','details':{'next_action':'Refresh automatic Discovery of the remote default.'}} for cid in sorted(stale))
        pending={cid:item for cid,item in pending.items() if cid not in stale}
        if stale and not pending:blocked.append({'code':'source-drift-before-commit-rescan-required','details':{'next_action':'Refresh automatic Discovery of the remote default.'}})
    if reconcile_git:
        from . import discovery_source, git_reconciliation
        if source_snapshot is None and any(git_reconciliation.local(item) for item in pending.values()):
            tick('verifying-current-source-inventory')
            source_snapshot = discovery_source.inventory(store.project.root)
        if source_snapshot is not None:
            if observe_source:
                observe_source(source_snapshot)
            tick('reconciling-git-sources', discovered_files=len(source_snapshot['files']),
                 total_candidates=len(pending))
            pending, deferred = git_reconciliation.partition(
                db, store.project.root, pending, source_snapshot, tick)
            skipped.extend(deferred)
            if deferred and not pending:
                blocked.append({'code': 'source-drift-before-commit-rescan-required',
                                'details': {'dispositions': dict(Counter(row['reason'] for row in deferred)),
                                            'next_action': 'Inspect plan dispositions to identify the required source refresh or review.'}})
    if db.execute("SELECT 1 FROM plans WHERE status='COMMITTED' LIMIT 1").fetchone():
        blocked=[{'code':'pending-acknowledgment-recover-first','details':None}]
    revisions = life.latest(db)
    resolved,diagnostic=dict.fromkeys(pending),{'counts':{},'groups':[]}
    try:
        if not blocked:
            from .providers import verify_semantic_bindings
            bindings=verify_semantic_bindings(db,pending)
            tick('validating-source-bindings', total_candidates=len(pending))
            verified = pending.values()
            if reconcile_git:
                verified = (item for item in verified if not git_reconciliation.local(item))
            life.verify_source_bindings(store,verified,db,git_identity=source_identity)
            from .plan_deduplication import reconcile
            from .persistence_identity import recovery_projection
            tick('loading-scan-artifacts')
            derived,preferred=recovery_projection(db,pending)
            from .trust import project_candidate
            evidence_by_id={e['id']:e for e in current['evidence']}
            derived={cid:project_candidate(value,evidence_by_id) for cid,value in derived.items()}
            resolved,diagnostic,conflicts=reconcile(current,derived,revisions,bindings,preferred=preferred,project=store.project.identity,progress=tick)
            blocked.extend(conflicts)
            if not blocked:
                tick('validating-operations',total_operations=diagnostic['counts']['proposed_operations'])
                life.simulate(store,db,{cid:v for cid,v in resolved.items() if v is not None},
                              check_source=False,records=current,revisions=revisions)
    except KnowledgeError as e:blocked=[{'code':e.code,'details':e.details}]
    base=fingerprint({'records':current, 'revisions':revisions})
    if not blocked and bindings:base=fingerprint({'canonical':base,'semantic_bindings':bindings})
    return {'version':2,'project':store.project.identity,'base':base,
            'candidates':pending,'included':list(pending) if not blocked else [],'skipped':skipped,'blocked':blocked,
            'resolved':resolved,'deduplication':diagnostic}


def prepare(store, _source_identity=None, progress=None, *, source_snapshot=None,
            reconcile_git=False, observe_source=None, primary_scan_id=None, track_import=False):
    tick=progress or (lambda *args,**kwargs:None)
    tick('loading-store')
    with store.connection(True) as db:
        require(life.enabled(db),'upgrade-required')
        preview = store._preview(db,_source_identity,tick,source_snapshot=source_snapshot,
                                reconcile_git=reconcile_git,observe_source=observe_source,primary_scan_id=primary_scan_id)
        tick('building-final-plan')
        tick('generating-fingerprint')
        payload = canonical_json(preview)
        pid = 'sha256:' + hashlib.sha256(payload.encode('utf-8')).hexdigest()
        tick('persisting-plan', total_candidates=len(preview['candidates']) + len(preview['skipped']))
        db.execute('INSERT OR IGNORE INTO plans VALUES (?,?,?)',(pid,pack(payload),'PREPARED'))
        if db.execute('SELECT status FROM plans WHERE id=?', (pid,)).fetchone() == ('PREPARED',):
            from .plan_storage import PREPARED_PREFIX, SERIES_PREFIX
            db.execute('INSERT OR IGNORE INTO metadata VALUES (?,?)',
                       (PREPARED_PREFIX + pid, str(life.now())))
            scope = 'primary-publication' if primary_scan_id is not None else 'git-reconciliation' if reconcile_git else 'canonical'
            if preview['blocked']:
                scope += '-blocked'
            if _source_identity:
                scope += '-' + digest(_source_identity)
            db.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value '
                       'WHERE value<>excluded.value', (SERIES_PREFIX + scope, pid))
        if primary_scan_id is not None or track_import:
            from .publication import record_attempt
            record_attempt(db,'primary' if primary_scan_id is not None else 'manual',pid,primary_scan_id,bool(preview['blocked']))
    tick('blocked' if preview['blocked'] else 'prepared')
    return {'ok':not preview['blocked'],'fingerprint':pid,**preview}


def duplicate_diagnostics(store,group=None):
    from .plan_deduplication import reconcile,operations
    from .providers import semantic_bindings
    from .discovery_reconciliation import candidate_refreshes
    with store.connection() as db:
        pending={cid:item for cid,status,raw,item in sorted(view(db,'validated-queue',lambda:store._check_control(db))) if status=='pending'}
        require(life.enabled(db),'upgrade-required')
        refreshed=candidate_refreshes(db)
        pending={cid:v for cid,v in pending.items() if cid not in refreshed}
        from .persistence_identity import recovery_projection
        derived,preferred=recovery_projection(db,pending)
        from .trust import project_candidate
        evidence_by_id={e['id']:e for e in store._records(db,copy=False)['evidence']}
        derived={cid:project_candidate(value,evidence_by_id) for cid,value in derived.items()}
        _,report,_=reconcile(store._records(db),derived,life.latest(db),semantic_bindings(db),preferred,store.project.identity)
        if group is None:return report['counts'],report['groups']
        found=next((g for g in report['groups'] if g['group']==group),None);require(found is not None,'unknown-duplicate-group')
        rows=[]
        for cid in found['candidates']:
            item=pending[cid];ops=operations(item);evidence={o['id']:o['payload'] for o in ops if o['kind']=='evidence' and o['payload']}
            for index,op in enumerate(ops):
                if op['kind']=='claims' and op['payload'] and digest(op['payload']['statement']) in found.get('statement_hashes',[found['statement_hash']]):
                    for eid in op['payload']['evidence']:
                        rows.append({'candidate':cid,'operation':index,'claim':op['id'],'evidence':eid,'source':evidence.get(eid,{}).get('source'),'group':group})
        return report['counts'],rows


def candidate_text(store,identifier,operation=None,plan=None):
    from .plan_deduplication import operations
    require(isinstance(identifier,str) and 0<len(identifier)<=256,'invalid-candidate-identifier')
    with store.connection() as db:
        if plan:
            value,_=store._plan(db,plan)
            require(identifier in value['candidates'],'unknown-plan-candidate')
            item=value.get('resolved',value['candidates'])[identifier]
        else:
            row=db.execute('SELECT payload FROM queue WHERE id=?',(identifier,)).fetchone()
            require(row is not None,'unknown-candidate',{'argument':'candidate','next_invocation':{'section':'candidates'}})
            item=loads(row[0])
        if operation is not None:
            require(type(operation) is int and operation>=0 and item is not None,'invalid-candidate-operation')
            items=operations(item)
            require(operation<len(items),'invalid-candidate-operation',{'argument':'operation','available_operations':len(items)})
            item=items[operation]
        return canonical_json(item)


def plan_dispositions(store, pid):
    with store._telemetry_connection({'plans'}) as db:
        plan, _ = store._plan(db, pid)
    included = set(plan['included'])
    resolved = plan.get('resolved', plan['candidates'])
    rows = [{'candidate': cid, 'disposition': ('blocked-by-plan' if cid not in included else
              'coalesced' if resolved[cid] is None else 'included')}
            for cid in plan['candidates']]
    rows.extend({**row, 'disposition': 'skipped'} for row in plan['skipped'])
    return rows


def _plan(store, db, pid):
    require(isinstance(pid,str) and re.fullmatch(r'sha256:[a-f0-9]{64}',pid), 'invalid-fingerprint')
    row = db.execute('SELECT payload,status FROM plans WHERE id=?',(pid,)).fetchone()
    require(row is not None, 'unknown-plan')
    value = loads(row[0])
    require(fingerprint(value) == pid, 'corrupt-plan')
    return value,row[1]


def apply(store, pid, approval, *, source_snapshot=None, reconcile_git=False, primary_scan_id=None, checkpoint):
    require(approval == pid, 'exact-approval-required')
    with store.connection(True) as db:
        require(life.enabled(db),'upgrade-required')
        plan,state = store._plan(db,pid)
        if state != 'PREPARED':
            return {'ok':True,'state':state,'fingerprint':pid,'result':'already-committed'}
        require(not plan['blocked'], 'blocked-plan')
        require(plan['version']==2,'stale-plan-prepare-again')
        preview=store._preview(db,source_snapshot=source_snapshot,reconcile_git=reconcile_git,primary_scan_id=primary_scan_id)
        require(preview == plan, 'stale-plan-prepare-again')
        for cid in plan['included']:
            value=plan['resolved'][cid]
            if value is not None:life.apply_item(store,db,value,pid)
        store._records(db)
        from .providers import verify_semantic_bindings
        verify_semantic_bindings(db,plan['candidates'])
        sources = plan['candidates'].values()
        if reconcile_git:
            from . import discovery_source, git_reconciliation
            sources = [item for item in sources if not git_reconciliation.local(item)]
            require(source_snapshot is not None or len(sources) == len(plan['candidates']),
                    'source-snapshot-required')
            if source_snapshot is not None:
                require(discovery_source.inventory(store.project.root)['identity'] == source_snapshot['identity'],
                        'source-drift-before-commit-rescan-required',
                        {'next_action': 'Prepare against the current source and review a new fingerprint.'})
        life.verify_source_bindings(store,sources,db)
        db.execute('INSERT INTO receipts VALUES (?,?)',(pid,plan_receipts.reference(pid)))
        db.execute("UPDATE plans SET status='COMMITTED' WHERE id=?",(pid,))
        from .plan_storage import APPROVAL_PREFIX, PREPARED_PREFIX
        db.executemany('DELETE FROM metadata WHERE key=?', ((prefix + pid,) for prefix in (PREPARED_PREFIX, APPROVAL_PREFIX)))
        # Keep the series head pointing to the last plan after commit. An
        # earlier preparation must not become active again by implication.
        from .confluence_sync import record_applied
        record_applied(db,plan,pid)
        db.execute('INSERT INTO history(payload) VALUES (?)',(pack(canonical_json({'event':'import','fingerprint':pid,'candidates':plan['included']})),))
    checkpoint('after-canonical-commit')
    return {'ok':True,'state':'COMMITTED','fingerprint':pid,'acknowledgment_required':True}


def acknowledge(store, pid, *, checkpoint):
    with store.connection(True) as db:
        plan,state = store._plan(db,pid)
        require(life.enabled(db),'upgrade-required')
        require(state in ('COMMITTED','ACKNOWLEDGED'), 'plan-not-committed')
        for cid in plan['included']:
            db.execute("UPDATE queue SET status='imported',binding=? WHERE id=?",(pid,cid))
        db.execute("UPDATE plans SET status='ACKNOWLEDGED' WHERE id=?",(pid,))
        checkpoint('acknowledgment-written')
    return {'ok':True,'state':'ACKNOWLEDGED','fingerprint':pid}


def recover(store):
    with store.connection() as db:
        store._records(db)
        pending = [r[0] for r in db.execute("SELECT id FROM plans WHERE status='COMMITTED' ORDER BY id")]
    # Each acknowledgment revalidates ownership under the write lock.
    return {'ok':True,'recovered':[store.acknowledge(pid) for pid in pending],
            'note':'Uncommitted SQLite mutations roll back on reopen; prepared plans remain unapplied.'}
