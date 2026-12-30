"""Resumable client-reviewed document chunks; publication is a separate review."""
import hashlib
from knowledge.core import lifecycle as life,operations
from knowledge.core.util import canonical_json,digest,loads,require
from . import documents,review_batches
from .domain import integer

CHUNK=2000
ROLES={'requirement','architecture','rationale','integration-contract','configuration','deployment','testing','limitation','historical','proposed','implementation'}


def next_chunk(c,pid):
    row=c.execute("SELECT TOP (1) d.id,d.snapshot,d.version,COALESCE(p.next_offset,0) FROM kn.documents d LEFT JOIN kn.document_review_progress p ON p.project_id=d.project_id AND p.snapshot=d.snapshot COLLATE Latin1_General_100_BIN2 WHERE d.project_id=? AND d.state='available' AND d.snapshot IS NOT NULL AND COALESCE(p.complete,0)=0 ORDER BY CASE WHEN p.next_offset IS NULL THEN 0 ELSE 1 END,d.id",pid).fetchone()
    if not row:return {'ok':True,'work':None,'coverage':'client-reported-review-only'}
    sid,snapshot,version,start=row;source={'kind':'confluence','identity':sid,'snapshot':snapshot,'revision':version}
    meta,text,current=documents.read_version(c,pid,source);require(current,'confluence-snapshot-conflict')
    body=text[start:start+CHUNK]
    return {'ok':True,'work':{'source':source,'title':meta['title'],'start':start,'end':start+len(body),'hash':hashlib.sha256(body.encode()).hexdigest(),'text':body},'coverage':'client-reported-review-only'}


def submit(db,c,pid,actor,generation,request):
    source=request.get('source');meta,text,current=documents.read_version(c,pid,source);require(current,'confluence-snapshot-conflict')
    snapshot=source['snapshot'];start=integer(request.get('start'),0,len(text));end=integer(request.get('end'),start,len(text))
    body=text[start:end];require(end==min(len(text),start+CHUNK) and hashlib.sha256(body.encode()).hexdigest()==request.get('hash'),'document-review-chunk-mismatch')
    findings=request.get('findings');require(isinstance(findings,list) and len(findings)<=12,'invalid-document-findings');hashed=digest(request)
    old=c.execute('SELECT digest,result FROM kn.document_review_receipts WHERE project_id=? AND snapshot=? AND start_offset=?',pid,snapshot,start).fetchone()
    if old:require(old[0]==hashed,'document-review-chunk-conflict');return loads(old[1])
    progress=c.execute('SELECT next_offset,complete FROM kn.document_review_progress WHERE project_id=? AND snapshot=?',pid,snapshot).fetchone()
    require((progress[0] if progress else 0)==start and not (progress and progress[1]),'document-review-offset-conflict')
    # Validate all findings before mutating progress.
    candidates=[];seen=set();skipped=[]
    for r in findings:
        require(isinstance(r,dict) and set(r)=={'statement','role','quote'} and r['role'] in ROLES,'invalid-document-finding')
        statement=operations.clean_text(r['statement']);quote=r['quote']
        require(0<len(statement)<=4096 and isinstance(quote,str) and 0<len(quote)<=8192 and quote.strip() and quote in body,'confluence-evidence-unverified')
        operations.reject_secrets(quote);key=digest(statement)
        if key in seen:continue
        seen.add(key)
        if c.execute('SELECT statement_digest FROM kn.document_findings WHERE project_id=? AND snapshot=? AND statement_digest=?',pid,snapshot,key).fetchone() or c.execute("SELECT s.id FROM kn.claim_statements s JOIN kn.records r ON r.project_id=s.project_id AND r.id=s.id WHERE s.project_id=? AND s.statement_digest=? AND r.lifecycle='active'",pid,key).fetchone():
            skipped.append(key);continue
        i='document.'+digest([source['identity'],key]);e='evidence.'+digest([i,snapshot,quote]);provenance={'actor':'knowledge-document-review','method':'confluence-documentation-v1:'+r['role']}
        claim=dict(id=i,statement=statement,type='business_rule' if r['role']=='requirement' else 'technical_fact',status='INFERRED',evidence=[e],last_verified=None,provenance=provenance,depends_on=[],conflicts_with=[])
        proof=dict(id=e,type='direct-authoritative',status='active',source={**source,'reference':meta['url']},location='normalized-text#'+str(start)+'-'+str(end),content_hash=meta['content_hash'],description=quote,substantiates=[i],captured_at=meta['retrieved_at'],provenance=provenance)
        # Existing IDs (including retired historical records) are never silently
        # reactivated by collection; they require a separate lifecycle review.
        if c.execute('SELECT id FROM kn.records WHERE project_id=? AND id=?',pid,i).fetchone():skipped.append(key);continue
        candidates.append((key,life.op('add','evidence',e,0,proof),life.op('add','claims',i,0,claim)))
    proposal=None
    if candidates:
        batch=life.batch([op for _,e,i in candidates for op in (e,i)],'Client-reviewed document excerpts; implementation and meaning require independent human review',source)
        proposal=review_batches.submit(db,c,pid,actor,generation,{'batch':batch,'expected_generation':generation})['id']
    complete=end==len(text)
    if progress:c.execute('UPDATE kn.document_review_progress SET next_offset=?,complete=? WHERE project_id=? AND snapshot=?',end,int(complete),pid,snapshot)
    else:c.execute('INSERT INTO kn.document_review_progress VALUES(?,?,?,?)',pid,snapshot,end,int(complete))
    from .indexes import insert_rows
    insert_rows(c,'document_findings',('project_id','snapshot','statement_digest'),((pid,snapshot,k) for k,_,_ in candidates))
    result={'ok':True,'proposal':proposal,'findings':len(candidates),'skipped_existing_requires_review':len(skipped),'next_offset':end,'client_reported_complete':complete,'implementation_verified':False}
    c.execute('INSERT INTO kn.document_review_receipts VALUES(?,?,?,?,?,?)',pid,snapshot,start,end,hashed,canonical_json(result))
    db.audit(c,pid,actor,'document-chunk-reviewed',snapshot);return result
