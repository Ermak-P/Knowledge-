"""Explicit client coverage/review declarations for synthetic integration tests."""
import hashlib
from knowledge.core import confluence as cf,confluence_sync as cs,lifecycle as life


def document(page='101',version=1,content='Synthetic checkout requires a shipping address.\n',**changes):
    return dict(instance='synthetic-cloud-id',page_id=page,version=version,title='Synthetic shipping rule',
                url='https://docs.example.invalid/wiki/pages/'+page,content=content,
                retrieved_at='2026-11-25T00:00:00Z',representation='text',**changes)


def proposal(store,source,name='cf.claim',quote='Synthetic checkout requires a shipping address.'):
    with store.connection() as db:snapshot=cf.verify_binding(db,source)
    evidence=dict(id='e.'+name,type='direct-authoritative',status='active',source={**source,'reference':snapshot['url']},
                  location='normalized-text#L1',content_hash=snapshot['content_hash'],description=quote,substantiates=[name],
                  captured_at=snapshot['retrieved_at'],provenance={'actor':'synthetic-confluence-MCP','method':'confluence-documentation-v1'})
    claim=dict(id=name,statement=quote,type='business_rule',status='CONFIRMED',evidence=[evidence['id']],provenance=evidence['provenance'],
               last_verified='2026-11-25',depends_on=[],conflicts_with=[])
    return life.batch([life.op('add','evidence',evidence['id'],0,evidence),life.op('add','claims',name,0,claim)],'Synthetic documentation requirement, not implementation proof',source)


def coverage(store,source,starts=None):
    with store.connection() as db:data=cf.snapshot(db,source['snapshot'])
    text=data['content'];starts=range(0,len(text),2000) if starts is None else starts
    return dict(source=source,content_hash=data['content_hash'],representation=data['representation'],chunks=[dict(start=start,end=min(start+2000,len(text)),hash='sha256:'+hashlib.sha256(text[start:start+2000].encode()).hexdigest()) for start in starts])


def targeted_reviews(store,source,findings):
    by_statement={f['statement']:f for f in findings};reviews=[]
    with store.connection() as db:
        records=store._records(db);claims={c['id']:c for c in records['claims']};states=life.latest(db)
        for e in records['evidence']:
            if e['status']!='active' or not cf.is_binding(e['source']) or e['source']['identity']!=source['identity'] or e['source']['snapshot']==source['snapshot']:continue
            f=next((by_statement[claims[i]['statement']] for i in e['substantiates'] if claims[i]['statement'] in by_statement),None)
            if f:reviews.append(dict(evidence=e['id'],expected=states[e['id']]['revision'],verdict='superseded',quote=f['quote'],reason='Synthetic client explicitly reviewed this historical proof against the current statement and quote.'))
    return reviews


def analyze_page(store,source,findings,**kw):
    if 'coverage' not in kw:kw['coverage']=coverage(store,source)
    if 'revalidations' not in kw:kw['revalidations']=targeted_reviews(store,source,findings) if kw.get('complete',True) else []
    return cs.analyze(store,source,findings,**kw)
