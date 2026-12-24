"""Explicit, revision-bound human decisions on model interpretations."""
from . import lifecycle as life, source_reader
from .trust import MODEL_METHODS, HUMAN_METHOD
from .util import require, loads, fingerprint, digest, KnowledgeError
from . import operations

PREFIX = 'Human source review: '
RECEIPT = 'lesson-review-v1:'


def decision_value(claim, revision, snapshot, decision, reason, verified_date):
    require(claim['provenance']['method'] in MODEL_METHODS,'not-a-model-lesson')
    if decision=='confirm':
        change=life.op('update','claims',claim['id'],revision,
                       dict(claim,status='CONFIRMED',last_verified=verified_date,
                            provenance={'actor':'human-review','method':HUMAN_METHOD}))
    else:
        require(decision=='reject','invalid-lesson-review-decision')
        change=life.op('retire','claims',claim['id'],revision)
    return life.batch([change],PREFIX+reason,{'kind':'primary-commit','identity':snapshot['identity'],'revision':snapshot['revision']})


def proof(store, db, candidate, snapshot, verified_date, *, authorized=True):
    """Validate the exact proposed revision and current evidence, even after apply."""
    if not candidate['reason'].startswith(PREFIX) or len(candidate['operations'])!=1:
        return False
    try:
        if authorized:
            row=db.execute('SELECT value FROM metadata WHERE key=?',(RECEIPT+digest(candidate),)).fetchone()
            require(row and row[0]==approval_for(store,candidate),'exact-lesson-review-approval-required')
        change=candidate['operations'][0]
        require(change['kind']=='claims' and change['action'] in ('update','retire'),'invalid-lesson-review')
        row=db.execute('SELECT payload FROM revisions WHERE id=? AND revision=?',(change['id'],change['expected'])).fetchone()
        require(row is not None,'stale-lesson-review')
        previous=loads(row[0])
        require(previous['lifecycle']=='active','inactive-lesson-review')
        claim=previous['record']
        decision='confirm' if change['action']=='update' else 'reject'
        require(candidate==decision_value(claim,change['expected'],snapshot,decision,
                candidate['reason'][len(PREFIX):],verified_date),'invalid-lesson-review')
        require(bool(candidate['reason'][len(PREFIX):].strip()),'lesson-review-reason-required')
        # Retiring an untrusted interpretation does not require it to be true.
        if decision=='reject':return True
        for identifier in claim['evidence']:
            row=db.execute("SELECT payload FROM records WHERE id=? AND kind='evidence'",(identifier,)).fetchone()
            require(row is not None,'lesson-evidence-unverified')
            e=loads(row[0]);path=e['source']
            require(isinstance(path,str) and e['status']=='active' and e['provenance']['method'] in MODEL_METHODS,
                    'lesson-evidence-unverified')
            entry=snapshot['files'].get(path)
            require(entry and entry.get('hash')==e.get('content_hash'),'lesson-evidence-unverified')
            text,meta=source_reader.read(store.project.root,path,entry,snapshot['policy'])
            prefix=path+'#L'
            require(isinstance(e['location'],str) and e['location'].startswith(prefix),'lesson-evidence-unverified')
            line=int(e['location'][len(prefix):]);lines=text.splitlines()
            require(not meta['partial'] and 0<line<=len(lines) and lines[line-1].strip()==e['description'],'lesson-evidence-unverified')
        return bool(claim['evidence'])
    except (KnowledgeError,ValueError,TypeError,KeyError,OSError):
        return False


def preview(store, identifier, expected_revision, decision, reason):
    from .learning import primary_scan
    require(type(expected_revision) is int and expected_revision>0,'expected-lesson-revision-required')
    reason=operations.clean_text(reason)
    require(bool(reason.strip()),'lesson-review-reason-required')
    scan=primary_scan(store)
    require(scan is not None,'primary-snapshot-unavailable')
    with store.canonical_connection() as db:
        states=life.latest(db)
        state=states.get(identifier)
        require(state is not None and state['kind']=='claims' and state['lifecycle']=='active'
                and state['revision']==expected_revision,'stale-lesson-review')
        candidate=decision_value(state['record'],expected_revision,scan['snapshot'],decision,reason,scan['captured_at'][:10])
        require(proof(store,db,candidate,scan['snapshot'],scan['captured_at'][:10],authorized=False),'lesson-evidence-unverified')
    value={'project':store.project.identity,'candidate':candidate}
    return {'ok':True,'preview':value,'fingerprint':fingerprint(value)}


def submit(store, identifier, expected_revision, decision, reason, approval):
    plan=preview(store,identifier,expected_revision,decision,reason)
    require(approval==plan['fingerprint'],'exact-lesson-review-approval-required')
    return store.submit(plan['preview']['candidate'],review_approval=approval)


def approval_for(store,candidate):
    return fingerprint({'project':store.project.identity,'candidate':candidate})


def protected(candidate):
    if candidate['version']==1:
        return any(c['provenance']['method']==HUMAN_METHOD for c in candidate['records']['claims'])
    if candidate['reason'].startswith(PREFIX):
        return True
    return any(op['kind']=='claims' and op.get('payload') and
               op['payload']['provenance']['method']==HUMAN_METHOD for op in candidate['operations'])
