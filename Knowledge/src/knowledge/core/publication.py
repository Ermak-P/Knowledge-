"""Read publication state independently of source freshness.

Scan manifests, queue dispositions and committed receipts remain authoritative.
The optional attempt record is just a diagnostic for an unchanged blocked plan.
It never authorizes a write or makes an unverified claim current.
"""
from collections import Counter
from . import discovery_history, discovery_source, lifecycle as life
from .util import canonical_json, digest, fingerprint, loads, require, KnowledgeError

FETCH_KEY = 'publication-fetch-v1'
ATTEMPT_PREFIX = 'publication-attempt-v1:'
LEXICAL_REASON = 'Source-backed lexical observation; not runtime or business semantics'


def latest_scan(db, ref):
    if not ref or not life.enabled(db):
        return None
    return next((scan for _,scan in discovery_history.scan_rows(db,newest=True,header_only=True)
                 if scan.get('source_verified') and scan['snapshot'].get('primary_ref')==ref
                 and scan['snapshot'].get('snapshot_kind')=='primary-commit'),None)


def current_scan(store,db,expected=None):
    from .repository_binding import guard
    guard(store,db)
    ref,revision,_=discovery_source.primary_head(store.project.root)
    scan=latest_scan(db,ref)
    require(scan and revision and scan['snapshot']['revision']==revision
            and scan['extractor']==discovery_source.VERSION
            and scan['snapshot']['policy']==discovery_source.inventory_policy(store.project.root)
            and (expected is None or scan['id']==expected),'primary-publication-source-changed')
    return scan


def auto_eligible(item,scan):
    snapshot=scan['snapshot']
    return (item.get('version')==2 and item.get('reason')==LEXICAL_REASON
            and item.get('source')=={'kind':'primary-commit','identity':snapshot['identity'],'revision':snapshot['revision']}
            and all(op['action'] in ('add','update') for op in item['operations']))


def _chunks(ids):
    ids=sorted(ids)
    for i in range(0,len(ids),400):yield ids[i:i+400]


def _rows(db,ids):
    result={}
    for batch in _chunks(ids):
        result.update((i,(status,binding)) for i,status,binding in
                      db.execute('SELECT id,status,binding FROM queue WHERE id IN ('+','.join('?' for _ in batch)+')',batch))
    return result


def _payloads(db,ids):
    result={}
    for batch in _chunks(ids):
        result.update((i,loads(payload)) for i,payload in
                      db.execute('SELECT id,payload FROM queue WHERE id IN ('+','.join('?' for _ in batch)+')',batch))
    return result


def _committed(db):
    result={}
    for pid,payload,receipt in db.execute("SELECT p.id,p.payload,r.payload FROM plans p LEFT JOIN receipts r ON r.plan=p.id WHERE p.status='COMMITTED'"):
        from .plan_receipts import matches
        plan=loads(payload)
        require(fingerprint(plan)==pid and receipt is not None and matches(pid,receipt,plan),'receipt-plan-mismatch')
        result[pid]=plan
    return result


def _pending_stamp(db):
    # IDs bind exact payloads. Dispositions and replacements change this set;
    # canonical revision count changes on every authoritative graph mutation.
    rows=[i for i, in db.execute("SELECT id FROM queue q WHERE status='pending' AND NOT EXISTS "
           "(SELECT 1 FROM metadata WHERE key='candidate-refresh-v1:'||q.id) ORDER BY id")]
    return [digest(rows),db.execute('SELECT COUNT(*) FROM revisions').fetchone()[0]]


def record_attempt(db,kind,pid,scan_id,blocked):
    value={'plan':pid,'scan':scan_id,'stamp':_pending_stamp(db) if blocked else None}
    db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(ATTEMPT_PREFIX+kind,canonical_json(value)))


def attempt(db,kind):
    row=db.execute('SELECT value FROM metadata WHERE key=?',(ATTEMPT_PREFIX+kind,)).fetchone()
    if not row:return None
    value=loads(row[0])
    require(isinstance(value,dict) and set(value)=={'plan','scan','stamp'},'publication-attempt-invalid')
    return value


def blocked_attempt(db,kind,scan=None,eligible=None):
    value=attempt(db,kind)
    if not value or value['stamp'] is None or (scan and value['scan']!=scan):return None
    row=db.execute("SELECT payload FROM plans WHERE id=? AND status='PREPARED'",(value['plan'],)).fetchone()
    if not row:return None
    plan=loads(row[0])
    require(fingerprint(plan)==value['plan'],'corrupt-plan')
    if not plan['blocked'] or (eligible is not None and set(plan['candidates'])!=set(eligible)):return None
    if value['stamp']!=_pending_stamp(db):return None
    return {'plan':value['plan'],'reasons':dict(Counter(b['code'] for b in plan['blocked'])),
            'next_action':'review-import-conflict'}


def scope(db,scan):
    """Only this captured scan's unresolved candidates (follow exact refresh links).

    Telemetry reads dispositions/links for this scan, not the entire old queue.
    The full writer additionally validates the graph, refresh links and source.
    """
    captured=set(scan['candidates'])
    frontier=set(captured);rows={};links={}
    while frontier:
        found=_rows(db,frontier)
        require(found.keys()==frontier,'publication-candidate-missing')
        rows.update(found)
        pending=[i for i,(status,_) in found.items() if status=='pending']
        for batch in _chunks(pending):
            for key,raw in db.execute("SELECT key,value FROM metadata WHERE key IN ("+', '.join('?' for _ in batch)+')',
                                      ['candidate-refresh-v1:'+i for i in batch]):
                value=loads(raw);old=key.removeprefix('candidate-refresh-v1:')
                require(isinstance(value,dict) and value.get('previous')==old and isinstance(value.get('replacement'),str),
                        'corrupt-candidate-refresh')
                links[old]=value['replacement']
        frontier=set(links.values())-rows.keys()
    terminals=set()
    for i in captured:
        visited=set()
        while i in links:
            require(i not in visited,'corrupt-candidate-refresh-cycle')
            visited.add(i);i=links[i]
        terminals.add(i)
    committed=_committed(db)
    owners={i:pid for pid,plan in committed.items() for i in plan['included']}
    safe_pending=_payloads(db,{i for i in terminals & captured if rows[i][0]=='pending'})
    eligible={i for i,item in safe_pending.items() if auto_eligible(item,scan) and i not in owners}
    counts=Counter()
    plans=set()
    applied_plans={binding for i in terminals for status,binding in (rows[i],) if status=='imported'}
    found=set()
    require(None not in applied_plans,'publication-receipt-missing')
    for batch in _chunks(applied_plans):
        found.update(pid for pid, in db.execute("SELECT p.id FROM plans p JOIN receipts r ON r.plan=p.id WHERE p.status='ACKNOWLEDGED' AND p.id IN ("+
                                               ','.join('?' for _ in batch)+')',batch))
    require(found==applied_plans,'publication-receipt-missing')
    for i in terminals:
        status,binding=rows[i]
        if status=='pending' and i in owners:counts['committed']+=1;plans.add(owners[i])
        elif status=='imported':counts['applied']+=1;plans.add(binding)
        else:counts[status]+=1
    counts['replaced']=len(links)
    counts['eligible']=len(eligible)
    counts['review_required']=counts['pending']-len(eligible)
    counts['source_review_required']=scan.get('source_review_required',len(scan.get('review_required',[])))
    return {'eligible':eligible,'counts':counts,'plans':plans,'committed':committed,'safe_pending':safe_pending}


def recoverable(db,info):
    mark=attempt(db,'primary')
    own=mark['plan'] if mark else None
    # A prior automatic commit can be acknowledged after the reference advances.
    # A manual commit can be acknowledged only when its whole inclusion is
    # already part of the current safe scan. Never apply another plan here.
    return [pid for pid,plan in info['committed'].items() if pid==own or
            (plan['included'] and set(plan['included'])<=info['safe_pending'].keys()
             and all(info['safe_pending'][i]['reason']==LEXICAL_REASON and
                     all(op['action'] in ('add','update') for op in info['safe_pending'][i]['operations']) for i in plan['included']))]


def summary(db,scan):
    if not scan:return {'state':'UNKNOWN','next_action':None}
    try:
        info=scope(db,scan)
        c=info['counts']
        result={'state':'NO_CHANGES','scan_id':scan['id'],'revision':scan['snapshot']['revision'],
                'counts':{key:c[key] for key in ('pending','eligible','committed','applied','deferred','rejected','replaced','review_required','source_review_required')},
                'next_action':None}
        if info['plans']:result['plans']=sorted(info['plans'])[:3];result['plan_count']=len(info['plans'])
        recovery=recoverable(db,info)
        if recovery:
            result.update(state='COMMITTED',next_action='import',plans=recovery[:3])
        elif info['committed'] and (c['eligible'] or c['committed']):
            result.update(state='BLOCKED',next_action='recover-committed-plan',reasons={'pending-acknowledgment-recover-first':1})
        elif c['eligible']:
            blocked=blocked_attempt(db,'primary',scan['id']) or blocked_attempt(db,'manual',eligible=info['eligible'])
            if blocked:result.update(state='BLOCKED',**blocked)
            else:result.update(state='PENDING',next_action='import')
        elif c['review_required'] or c['deferred'] or c['source_review_required']:
            result.update(state='REVIEW_REQUIRED',next_action='review-candidates')
        elif c['applied']:result['state']='APPLIED'
        return result
    except (KnowledgeError,ValueError,TypeError,KeyError) as error:
        return {'state':'UNKNOWN','scan_id':scan['id'],'next_action':None,'reason':getattr(error,'code','publication-status-unavailable')}


def fetch_info(db,*,include_remote=False):
    row=db.execute('SELECT value FROM metadata WHERE key=?',(FETCH_KEY,)).fetchone()
    if not row:return None
    value=loads(row[0])
    from .metadata_types import fetch_shape
    if not fetch_shape(value):return None
    return {key:value[key] for key in ('at','branch','revision','remote') if key in value and (key!='remote' or include_remote)}
