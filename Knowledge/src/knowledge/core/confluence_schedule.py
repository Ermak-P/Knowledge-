"""Scheduling hints only; verified coverage/outbox remains the analysis authority."""
from datetime import datetime, timedelta, timezone
import re
from .util import canonical_json, loads, require

CURSOR='confluence-analysis-cursor-v1'
WORK=('SNAPSHOT_REGISTERED','ANALYSIS_REQUIRED','PARTIAL_ANALYSIS','ANALYSIS_SUBMITTING')
CAPTURE_REASONS=('automatic-page-size-budget','automatic-page-budget','unsupported-or-incomplete-page','conflicting-page-version','mcp-read-failed')


def clock():
    return datetime.now(timezone.utc)


def eligible(row):
    from .confluence import deleted
    return (row.get('processing_status') in WORK and not deleted(row)
            and row.get('latest_snapshot') and not issue(row))


def issue(row):
    value=row.get('capture_issue') or {}
    return value if value.get('version')==row['latest_version'] else None


def retry(row):
    value=row.get('analysis_retry') or {}
    return value if (value.get('version'),value.get('snapshot'))==(row['latest_version'],row.get('latest_snapshot')) else {}


def ready(row,now):
    return eligible(row) and retry(row).get('next_attempt_at','')<=now


def batch(db):
    from . import confluence as cf
    if not cf.validate_control(db):return {'ok':True,'rows':[],'remaining_ready':False}
    cursor=db.execute('SELECT value FROM metadata WHERE key=?',(CURSOR,)).fetchone()
    cursor=cursor[0] if cursor else ''
    now=clock().isoformat()
    rows=[];next_attempt=None
    # Traverse the ring once. The cursor records the last attempted page, not
    # successful pages: persistent failures cannot starve later identities.
    for predicate in ('identity>?','identity<=?'):
        for payload, in db.execute('SELECT payload FROM confluence_pages WHERE '+predicate+' ORDER BY identity',(cursor,)):
            row=loads(payload)
            if not ready(row,now):
                if eligible(row):
                    at=retry(row).get('next_attempt_at')
                    if at:next_attempt=min(next_attempt,at) if next_attempt else at
                continue
            projection={k:row.get(k) for k in ('identity','instance','page_id','latest_version','latest_snapshot','analysis_source_snapshot','analysis_checkpoint','processing_status')}
            rows.append({**projection,'title':row.get('title','')[:240]})
            if len(rows)==9:return {'ok':True,'rows':rows[:8],'remaining_ready':True}
    return {'ok':True,'rows':rows,'remaining_ready':False,**({'next_attempt_at':next_attempt} if next_attempt else {})}


def outcome(store,request):
    from . import confluence as cf
    from .confluence_sync import save_page
    require(set(request)=={'source','outcome','reason'} and request['outcome'] in ('complete','partial','failed')
            and isinstance(request['reason'],str) and re.fullmatch('[a-z0-9-]{1,100}',request['reason']),
            'invalid-confluence-analysis-outcome')
    source=request['source'];cf.binding_shape(source)
    with store.connection(True) as db:
        row=dict(cf.page(db,source['identity']))
        if (row['latest_version'],row.get('latest_snapshot'))!=(source['revision'],source['snapshot']):
            return {'ok':True,'state':'STALE'}
        now=clock()
        db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(CURSOR,row['identity']))
        if request['outcome']=='complete' or row.get('processing_status') not in WORK:
            row.pop('analysis_retry',None)
        else:
            failures=retry(row).get('failures',0)+1 if request['outcome']=='failed' else 0
            delay=0 if failures<2 else min(3600,60*2**min(failures-2,6))
            row['analysis_retry']={'version':source['revision'],'snapshot':source['snapshot'],'failures':failures,
                'reason':request['reason'],'last_attempt_at':now.isoformat(),'next_attempt_at':(now+timedelta(seconds=delay)).isoformat()}
        save_page(db,row)
        return {'ok':True,'state':'RECORDED','retry':retry(row)}


def capture_failure(store,request):
    from . import confluence as cf
    from .confluence_sync import observe,save_page
    require(set(request)=={'metadata','reason'} and request['reason'] in CAPTURE_REASONS,'invalid-confluence-capture-issue')
    value=request['metadata'];observed=observe(store,value)
    with store.connection(True) as db:
        row=dict(cf.page(db,observed['identity']))
        if row['latest_version']==value['version']:
            row['capture_issue']={'version':value['version'],'reason':request['reason'],'at':clock().isoformat()}
            save_page(db,row)
    return {'ok':True,'identity':observed['identity']}


def status(db):
    now=clock().isoformat();ready_count=delayed=capture=0;issues=[];next_attempt=None
    for payload, in db.execute('SELECT payload FROM confluence_pages ORDER BY identity'):
        row=loads(payload);failure=issue(row);attempt=retry(row)
        if failure:capture+=1
        elif eligible(row):
            if ready(row,now):ready_count+=1
            else:
                delayed+=1
                at=attempt['next_attempt_at']
                next_attempt=min(next_attempt,at) if next_attempt else at
        else:continue
        detail=failure or attempt
        if detail and len(issues)<12:
            issues.append({'identity':row['identity'],'instance':row['instance'],'page_id':row['page_id'],
                           'version':row['latest_version'],'offset':row.get('analysis_offset',0),**detail})
    return {'analysis_ready':ready_count,'analysis_delayed':delayed,'capture_required':capture,
            'next_attempt_at':next_attempt,'issues':issues}
