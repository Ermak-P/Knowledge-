"""Single and atomic batch candidate admission under the Store write boundary."""
from . import lifecycle as life
from .util import canonical_json, digest, require, KnowledgeError, loads
from .storage_codec import pack, pack_candidate

GIT_BATCH_LIMIT = 100

def submit(store, value, semantic_binding=None, *, review_approval=None, checkpoint, candidate):
    item = candidate(value)
    from . import lesson_review
    if lesson_review.protected(item):
        require(review_approval==lesson_review.approval_for(store,item),'exact-lesson-review-approval-required')
    else:
        require(review_approval is None,'invalid-lesson-review-approval')
    if semantic_binding is not None:
        from .providers import validate_semantic_binding
        validate_semantic_binding(semantic_binding)
    cid = digest(item)
    with store.connection(True) as db:
        require(life.enabled(db),'upgrade-required')
        from .repository_binding import guard
        guard(store,db)
        store._records(db)
        from .confluence import is_binding,validate_candidate
        if is_binding(item.get('source')):validate_candidate(db,item)
        # _check_control has checked every row in this same snapshot. Keep
        # the old table traversal order and exact raw TEXT equality, including
        # predecessor IDs/noncanonical JSON; a digest never replaces equality.
        queued=store._queue_rows(db)
        serialized=canonical_json(item)
        row=next((r for r in queued if r[0]==cid or r[2]==serialized),None)
        if row:
            if review_approval is not None:
                db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(lesson_review.RECEIPT+cid,review_approval))
            require(row[3]==item,'candidate-identity-conflict')
            if semantic_binding is not None:
                from .providers import semantic_bindings
                require(semantic_bindings(db).get(row[0])==semantic_binding,'candidate-semantic-binding-conflict')
            return {'ok':True,'candidate':row[0],'result':'duplicate','status':row[1]}
        db.execute('INSERT INTO queue VALUES (?,?,?,NULL)', (cid,pack(canonical_json(item)),'pending'))
        if review_approval is not None:
            db.execute('INSERT INTO metadata VALUES (?,?)',(lesson_review.RECEIPT+cid,review_approval))
        from .confluence_sync import note_candidate
        note_candidate(db,cid,item)
        if semantic_binding is not None:
            from .providers import SEMANTIC_PREFIX
            db.execute('INSERT INTO metadata VALUES (?,?)',(SEMANTIC_PREFIX+cid,canonical_json(semantic_binding)))
            checkpoint('semantic-candidate-written')
        if item['source'] is not None and not is_binding(item['source']):
            from .discovery_source import inventory
            from .discovery_reconciliation import proposal_identity,refresh_pending
            signature=proposal_identity(item)
            if any(status=='pending' and prior.get('source') is not None
                   and prior['source']['identity']!=item['source']['identity'] and proposal_identity(prior)==signature
                   for _,status,_,prior in queued):
                if item['source']['kind']=='primary-commit':
                    from .discovery import current_primary_candidates
                    current=cid in current_primary_candidates(store,db,{cid:item})
                else:current=inventory(store.project.root)['identity']==item['source']['identity']
                if current:refresh_pending(db,cid,item)
        checkpoint('queue-written')
        return {'ok':True,'candidate':cid,'result':'submitted','status':'pending'}


def submit_git_batch(store, values, *, checkpoint, candidate):
    """Atomically admit bounded Git observations for one source snapshot.

    Receipts follow input order, including duplicates. The caller can
    replay the original payloads if delivery acknowledgments were lost.
    """
    from .confluence import is_binding
    from .discovery_source import inventory
    from .discovery_reconciliation import CandidateIndex, refresh_pending, _write_refreshes

    require(isinstance(values, list) and 1 <= len(values) <= GIT_BATCH_LIMIT, 'invalid-git-candidate-batch-size')
    items = []
    identity = None
    for index, value in enumerate(values):
        try:
            item = candidate(value)
            from .lesson_review import protected
            require(not protected(item),'exact-lesson-review-approval-required')
            source = item.get('source')
            require(source is not None and not is_binding(source),
                    'incompatible-git-candidate-batch')
            if identity is None:
                identity = source['identity']
            require(source['identity']==identity, 'incompatible-git-candidate-batch')
        except KnowledgeError as error:
            raise KnowledgeError(error.code, {'index': index, 'details': error.details}) from error
        items.append(item)

    with store.discovery_completion_connection() as db:
        require(life.enabled(db), 'upgrade-required')
        from .repository_binding import guard
        guard(store,db)
        store._records(db)
        queue = store._queue_rows(db)
        by_id = {}
        by_payload = {}
        for position, (cid, status, raw, item) in enumerate(queue):
            row = (position, cid, status, item)
            by_id[cid] = row
            by_payload.setdefault(raw, row)
        pending = []
        receipts = []
        for item in items:
            cid = digest(item)
            serialized = canonical_json(item)
            matches = [row for row in (by_id.get(cid), by_payload.get(serialized)) if row is not None]
            if matches:
                _, existing, status, registered = min(matches, key=lambda row: row[0])
                require(registered==item, 'candidate-identity-conflict')
                receipts.append({'ok':True,'candidate':existing,'result':'duplicate','status':status})
                continue
            row = (len(queue)+len(pending), cid, 'pending', item)
            by_id[cid] = by_payload[serialized] = row
            pending.append((cid, serialized, item))
            receipts.append({'ok':True,'candidate':cid,'result':'submitted','status':'pending'})
        if pending:
            index = CandidateIndex(db, (row for row in queue if row[3].get('source') is not None))
            refreshes = []
            for cid, _, item in pending:
                refresh_pending(db,cid,item,index,staged=refreshes)
            require(inventory(store.project.root)['identity']==identity, 'source-changed-before-candidate-batch')
            replacements={row['replacement'] for row in refreshes}
            db.executemany('INSERT INTO queue VALUES (?,?,?,NULL)',
                           ((cid,pack_candidate(db,raw,cid in replacements),'pending') for cid,raw,_ in pending))
            _write_refreshes(db, refreshes)
            checkpoint('queue-written')
    return receipts


def submit_reviewed_batch(store, values, snapshot, *, candidate, checkpoint):
    """Admit source-reviewed proposals in one fully validated write snapshot."""
    from .learning import REVIEW_PROVENANCES, reviewed_proof
    from .discovery_reconciliation import CandidateIndex, equivalent_candidate, refresh_pending
    from .discovery_source import primary_current, VERSION
    from .discovery_history import scan_rows
    from .util import normalized
    from .read_metrics import span
    from .confluence_sync import note_candidate
    items=[candidate(value) for value in values]
    require(0<len(items)<=8,'invalid-reviewed-batch-size')
    with store.connection(True) as db:
        require(life.enabled(db),'upgrade-required')
        db.execute('CREATE INDEX IF NOT EXISTS queue_status_id ON queue(status,id)')
        db.execute('CREATE INDEX IF NOT EXISTS queue_binding ON queue(binding) WHERE binding IS NOT NULL')
        require(primary_current(store.project.root,snapshot),'primary-publication-source-changed')
        require(any(scan.get('source_verified') and scan['snapshot'].get('primary_ref')==snapshot['primary_ref']
                    for _,scan in scan_rows(db,sources={snapshot['identity']},revision=snapshot['revision'],extractor=VERSION,header_only=True)),
                'primary-snapshot-unavailable')
        with span('learning_dedup'):
            claims=store._records(db)['claims']
            ids={c['id'] for c in claims}
            statements={normalized(c['statement']) for c in claims}
            queue=store._queue_rows(db)
            target_keys={CandidateIndex.operation_key(item) for item in items}
            target_ids={digest(item) for item in items}
            target_claims={op['id'] for item in items for op in item['operations'] if op['kind']=='claims'}
            index=CandidateIndex(db,queue,operation_keys=target_keys)
            history={}
            exact={}
            # Canonical queue IDs already bind the complete payload by digest.
            # Only explicitly migrated IDs need an additional raw-byte alias.
            migration=db.execute("SELECT value FROM metadata WHERE key='migration'").fetchone()
            legacy={entry['id'] for entry in loads(migration[0]).get('legacy_queue',[]) if isinstance(entry,dict) and 'id' in entry} if migration else set()
            for cid,status,raw,prior in queue:
                if cid in target_ids:exact.setdefault(cid,(cid,prior))
                if cid in legacy and CandidateIndex.operation_key(prior) in target_keys:exact.setdefault(raw,(cid,prior))
                if prior['version']==2 and prior['reason'] in REVIEW_PROVENANCES:
                    for op in prior['operations']:
                        if op['kind']=='claims' and op['id'] in target_claims:
                            history.setdefault(op['id'],[]).append((cid,status,prior['source']))
            pending=[];proof_cache={}
            for item in items:
                require(item['source']=={'identity':snapshot['identity'],'revision':snapshot['revision'],'kind':'primary-commit'}
                        and reviewed_proof(store.project.root,item,snapshot,source_cache=proof_cache),'lesson-evidence-unverified')
                claim=item['operations'][1]['payload']
                identifier=claim['id']
                if identifier in ids or normalized(claim['statement']) in statements or equivalent_candidate(db,item,index):continue
                if any(status in ('rejected','deferred','imported') or
                       (status=='pending' and cid not in index.links and source==item['source'])
                       for cid,status,source in history.get(identifier,[])):continue
                cid=digest(item);raw=canonical_json(item)
                existing=exact.get(cid) or exact.get(raw)
                if existing:
                    require(existing[1]==item,'candidate-identity-conflict')
                    continue
                pending.append((cid,raw,item))
                exact[cid]=exact[raw]=(cid,item)
                index.add(cid,item,'pending')
                history.setdefault(identifier,[]).append((cid,'pending',item['source']))
        with span('learning_write'):
            for cid,raw,item in pending:
                db.execute('INSERT INTO queue VALUES (?,?,?,NULL)',(cid,pack(raw),'pending'))
                note_candidate(db,cid,item)
                refresh_pending(db,cid,item,index)
            require(primary_current(store.project.root,snapshot),'primary-publication-source-changed')
            if pending:checkpoint('queue-written')
        return len(pending)
