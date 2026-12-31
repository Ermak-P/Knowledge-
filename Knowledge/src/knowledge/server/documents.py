"""Project-scoped Confluence snapshots; documents are not implementation facts.

Only an administrator grants collection scope. A reviewer registers immutable
client-reported snapshots; the service never follows arbitrary client URLs.
"""
from urllib.parse import urlsplit
import hashlib
from knowledge.core import confluence as cf
from knowledge.core.util import canonical_json, digest, loads, require, fit_read_response
from .domain import bounded_text, integer
from .indexes import insert_rows, terms, query_terms, placeholders


def scope_request(request):
    roots=request.get('roots');spaces=request.get('spaces',[])
    require(isinstance(roots,list) and 1<=len(roots)<=100 and isinstance(spaces,list) and len(spaces)<=100,'invalid-confluence-scope')
    return {'roots':sorted(set(cf.url(r).rstrip('/') for r in roots)), 'spaces':sorted(set(bounded_text(s,128) for s in spaces))}


def scope_allows(scope,metadata):
    url=urlsplit(metadata['url'])
    for root in scope['roots']:
        parsed=urlsplit(root)
        if (url.scheme,url.netloc)==(parsed.scheme,parsed.netloc) and (url.path==parsed.path or url.path.startswith(parsed.path.rstrip('/')+'/')):
            if not scope['spaces'] or metadata.get('space_key') in scope['spaces']:return True
    return False


def prepare(value):
    required={'instance','page_id','version','title','url','content','retrieved_at','representation'}
    require(isinstance(value,dict) and required<=set(value)<=required|{'content_hash','space_key','modified_at'},'invalid-confluence-snapshot-fields')
    instance=cf.instance_id(value['instance']);page=cf.page_id(value['page_id']);version=integer(value['version'],1,2**63-1)
    title=bounded_text(value['title'],4096);require(value['representation'] in ('text','markdown','storage'),'unsupported-confluence-representation')
    text,hashed=cf.normalize(value['content']);require(value.get('content_hash',hashed)==hashed,'confluence-content-hash-mismatch')
    sid=cf.identity(instance,page);snapshot=digest(['confluence-revision-v1',sid,version,value['representation'],hashed])
    meta=dict(identity=sid,instance=instance,page_id=page,title=title,version=version,url=cf.url(value['url']),representation=value['representation'],content_hash=hashed,retrieved_at=cf.timestamp(value['retrieved_at']),snapshot=snapshot,authority='client-reported-document-text')
    if 'space_key' in value:meta['space_key']=bounded_text(value['space_key'],128)
    if 'modified_at' in value:meta['modified_at']=cf.timestamp(value['modified_at'])
    return meta,text


def pack_metadata(meta):
    return canonical_json({k:v for k,v in meta.items() if k not in ('identity','version','snapshot','content_hash','authority')})


def unpack_metadata(raw,sid,version,snapshot,hashed):
    meta=dict(loads(raw),identity=sid,version=version,snapshot=snapshot,content_hash=hashed,authority='client-reported-document-text')
    require(cf.identity(meta['instance'],meta['page_id'])==sid and digest(['confluence-revision-v1',sid,version,meta['representation'],hashed])==snapshot,'confluence-snapshot-integrity-failure')
    return meta


def body_digest(text):
    return hashlib.sha256(text.encode('utf-16-le')).digest()


def reindex(c,pid,sid,meta,text):
    c.execute('DELETE FROM kn.document_terms WHERE project_id=? AND id=?',pid,sid)
    # Cap lexical terms for unusually large pages. Search reports partial.
    words=terms(meta['title']+' '+text)[:20000]
    insert_rows(c,'document_terms',('project_id','term','id'),((pid,bytes.fromhex(t),sid) for t in words))


def ensure_body(c,pid,hashed,text):
    require(cf.normalize(text)==(text,hashed),'confluence-snapshot-integrity-failure')
    row=c.execute("SELECT utf16_hash,HASHBYTES('SHA2_256',content),char_count FROM kn.document_bodies WHERE project_id=? AND content_hash=?",pid,hashed).fetchone()
    if row:
        require(bytes(row[0])==bytes(row[1])==body_digest(text) and row[2]==len(text),'confluence-content-hash-conflict')
    else:
        c.execute('INSERT INTO kn.document_bodies(project_id,content_hash,content,utf16_hash,char_count) VALUES(?,?,?,?,?)',pid,hashed,text,body_digest(text),len(text))


def save(c,pid,meta,text,*,migration=False):
    sid=meta['identity'];version=meta['version'];snapshot=meta['snapshot']
    current=c.execute('SELECT version,snapshot,state,metadata,content_hash FROM kn.document_data WHERE project_id=? AND id=?',pid,sid).fetchone()
    require(migration or not current or current[2]!='deleted','confluence-page-confirmed-deleted')
    existing=c.execute("SELECT v.snapshot,v.content_hash,b.utf16_hash,HASHBYTES('SHA2_256',b.content),b.char_count FROM kn.document_versions v JOIN kn.document_bodies b ON b.project_id=v.project_id AND b.content_hash=v.content_hash WHERE v.project_id=? AND v.id=? AND v.version=?",pid,sid,version).fetchone()
    if existing:
        require(existing[0]==snapshot and existing[1]==meta['content_hash'] and bytes(existing[2])==bytes(existing[3])==body_digest(text) and existing[4]==len(text),'confluence-version-content-conflict')
    if not current:
        c.execute('INSERT INTO kn.documents(project_id,id,version,snapshot,state,metadata) VALUES(?,?,?,?,?,?)',pid,sid,version,snapshot,'unverified' if migration else 'available',pack_metadata(meta))
    if not existing:
        ensure_body(c,pid,meta['content_hash'],text)
        c.execute('INSERT INTO kn.document_versions(project_id,snapshot,id,version,content_hash,metadata) VALUES(?,?,?,?,?,?)',pid,snapshot,sid,version,meta['content_hash'],pack_metadata(meta))
    if not current or version>=current[0] and (not migration or current[2]=='unverified'):
        c.execute('UPDATE kn.documents SET version=?,snapshot=?,state=?,metadata=? WHERE project_id=? AND id=?',version,snapshot,'unverified' if migration else 'available',pack_metadata(meta),pid,sid)
        before=unpack_metadata(current[3],sid,current[0],current[1],current[4]) if current else {}
        if before.get('title')!=meta['title'] or before.get('content_hash')!=meta['content_hash']:
            reindex(c,pid,sid,meta,text)
    return {'ok':True,'result':'existing' if existing else 'registered','source':{'kind':'confluence','identity':sid,'revision':version,'snapshot':snapshot},'content_hash':meta['content_hash'],'authority':meta['authority']}


def read_version(c,pid,source):
    source=cf.binding_shape(source)
    row=c.execute('SELECT v.metadata,b.content,v.content_hash,d.snapshot,d.state FROM kn.document_versions v JOIN kn.document_bodies b ON b.project_id=v.project_id AND b.content_hash=v.content_hash JOIN kn.documents d ON d.project_id=v.project_id AND d.id=v.id WHERE v.project_id=? AND v.snapshot=? AND v.id=? AND v.version=?',pid,source['snapshot'],source['identity'],source['revision']).fetchone()
    require(row,'unknown-confluence-snapshot')
    meta=unpack_metadata(row[0],source['identity'],source['revision'],source['snapshot'],row[2]);text,hashed=cf.normalize(row[1]);require(text==row[1] and hashed==row[2],'confluence-snapshot-integrity-failure')
    return meta,text,row[3]==source['snapshot'] and row[4]=='available'


def read_slice(c,pid,source,start,limit):
    source=cf.binding_shape(source)
    # SC collation counts supplementary Unicode characters as one, matching
    # Python offsets. Full hash is checked inside SQL Server without returning
    # the whole LOB to Python. char_count includes trailing spaces.
    row=c.execute("""SELECT v.metadata,v.content_hash,d.snapshot,d.state,b.char_count,
        CASE WHEN b.utf16_hash=HASHBYTES('SHA2_256',b.content) THEN SUBSTRING(b.content COLLATE Latin1_General_100_CI_AS_SC,?,?) END
        FROM kn.document_versions v JOIN kn.document_bodies b ON b.project_id=v.project_id AND b.content_hash=v.content_hash
        JOIN kn.documents d ON d.project_id=v.project_id AND d.id=v.id
        WHERE v.project_id=? AND v.snapshot=? AND v.id=? AND v.version=?""",
        start+1,limit,pid,source['snapshot'],source['identity'],source['revision']).fetchone()
    require(row,'unknown-confluence-snapshot')
    raw,hashed,current,state,length,text=row
    require(text is not None,'confluence-snapshot-integrity-failure')
    require(0<=start<=length and len(text)==min(limit,length-start),'invalid-document-offset')
    return unpack_metadata(raw,source['identity'],source['revision'],source['snapshot'],hashed),text,current==source['snapshot'] and state=='available',length


def proof_match(c,pid,source,quotes):
    source=cf.binding_shape(source)
    if any(len(q.encode('utf-16-le'))>16000 for q in quotes):
        meta,text,current=read_version(c,pid,source)
        return meta,current and all(q in text for q in quotes)
    row=c.execute("""SELECT v.metadata,v.content_hash,d.snapshot,d.state,
        CASE WHEN b.utf16_hash=HASHBYTES('SHA2_256',b.content) THEN 1 ELSE 0 END,
        CASE WHEN NOT EXISTS (SELECT 1 FROM OPENJSON(?) q
             WHERE CHARINDEX(q.value COLLATE Latin1_General_100_BIN2,b.content COLLATE Latin1_General_100_BIN2)=0) THEN 1 ELSE 0 END
        FROM kn.document_versions v JOIN kn.document_bodies b ON b.project_id=v.project_id AND b.content_hash=v.content_hash
        JOIN kn.documents d ON d.project_id=v.project_id AND d.id=v.id
        WHERE v.project_id=? AND v.snapshot=? AND v.id=? AND v.version=?""",
        canonical_json(quotes),pid,source['snapshot'],source['identity'],source['revision']).fetchone()
    require(row,'unknown-confluence-snapshot');require(row[4],'confluence-snapshot-integrity-failure')
    meta=unpack_metadata(row[0],source['identity'],source['revision'],source['snapshot'],row[1])
    return meta,row[2]==source['snapshot'] and row[3]=='available' and bool(row[5])


def validate_proofs(c,pid,batch):
    proofs=[]
    for op in batch['operations']:
        proof=op['payload'] if op['kind']=='evidence' else None
        if not proof or not cf.is_binding(proof['source']):continue
        source={k:proof['source'][k] for k in ('kind','identity','revision','snapshot')}
        require(batch['source']==source,'confluence-source-binding-mismatch')
        require(proof['description'],'confluence-evidence-unverified')
        proofs.append(proof)
    if proofs:
        meta,valid=proof_match(c,pid,batch['source'],[p['description'] for p in proofs])
        require(valid and all(p['source'].get('reference')==meta['url'] and p.get('content_hash')==meta['content_hash'] for p in proofs),'confluence-evidence-unverified')


def execute(db,c,pid,actor,action,request):
    if action=='document_scope':
        scope=scope_request(request)
        if c.execute('SELECT project_id FROM kn.document_scopes WHERE project_id=?',pid).fetchone():
            c.execute('UPDATE kn.document_scopes SET payload=? WHERE project_id=?',canonical_json(scope),pid)
        else:c.execute('INSERT INTO kn.document_scopes VALUES(?,?)',pid,canonical_json(scope))
        # Revoking scope cannot silently keep an old page marked available.
        for sid,raw,version,snapshot,hashed in c.execute('SELECT id,metadata,version,snapshot,content_hash FROM kn.document_data WHERE project_id=? AND state=\'available\'',pid).fetchall():
            if not scope_allows(scope,unpack_metadata(raw,sid,version,snapshot,hashed)):
                c.execute("UPDATE kn.documents SET state='unverified' WHERE project_id=? AND id=?",pid,sid)
        db.audit(c,pid,actor,'document-scope',digest(scope));return {'ok':True,'scope':scope}
    if action=='document_register':
        meta,text=prepare(request.get('page'))
        row=c.execute('SELECT payload FROM kn.document_scopes WHERE project_id=?',pid).fetchone()
        require(row and scope_allows(loads(row[0]),meta),'confluence-page-outside-approved-scope')
        result=save(c,pid,meta,text);db.audit(c,pid,actor,'document-register',meta['snapshot']);return result
    if action=='document_invalidate':
        sid=bounded_text(request.get('id'),64);snapshot=bounded_text(request.get('snapshot'),64)
        row=c.execute('SELECT snapshot FROM kn.documents WHERE project_id=? AND id=?',pid,sid).fetchone()
        require(row and row[0]==snapshot,'confluence-snapshot-conflict')
        # A failed fetch is not proof of deletion. Explicit reviewer action
        # downgrades availability; only an admin may attest confirmed deletion.
        state=request.get('state','unverified');require(state=='unverified','invalid-document-state')
        c.execute("UPDATE kn.documents SET state='unverified' WHERE project_id=? AND id=? AND state<>'deleted'",pid,sid)
        db.audit(c,pid,actor,'document-invalidate',sid);return {'ok':True,'state':state}
    if action=='document_get':
        sid=bounded_text(request.get('id'),64)
        row=c.execute('SELECT snapshot,metadata,state,version,content_hash FROM kn.document_data WHERE project_id=? AND id=?',pid,sid).fetchone()
        require(row,'not-found');result={'ok':True,'metadata':unpack_metadata(row[1],sid,row[3],row[0],row[4]),'state':row[2],'partial':True,'implementation_verified':False}
        if row[0]:
            offset=integer(request.get('offset',0),0,16*1024*1024);limit=integer(request.get('limit',4000),1,10000)
            meta,text,current,length=read_slice(c,pid,{'kind':'confluence','identity':sid,'snapshot':row[0],'revision':row[3]},offset,limit)
            result.update(content=text,next_offset=offset+len(text) if offset+len(text)<length else None,document_current=current)
        return result
    if action=='document_search':
        task=bounded_text(request.get('task'),10000,multiline=True);ts=query_terms(task);limit=integer(request.get('max_items',10),1,50)
        rows=c.execute('SELECT TOP (?) d.id,d.metadata,d.state,d.version,d.snapshot,d.content_hash FROM (SELECT id,COUNT_BIG(*) score FROM kn.document_terms WHERE project_id=? AND term IN ('+placeholders(len(ts))+') GROUP BY id) s JOIN kn.document_data d ON d.project_id=? AND d.id=s.id ORDER BY s.score DESC,d.id',limit,pid,*(bytes.fromhex(t) for t in ts),pid).fetchall() if ts else []
        return fit_read_response({'ok':True,'partial':True,'authority':'client-reported-document-text','implementation_verified':False,'items':[{'metadata':unpack_metadata(raw,sid,version,snapshot,hashed),'state':state} for sid,raw,state,version,snapshot,hashed in rows]},integer(request.get('max_bytes',16000),1024,65536))
    if action=='document_list':
        after=request.get('after','');require(isinstance(after,str) and len(after)<=64,'invalid-cursor');limit=integer(request.get('limit',20),1,50)
        rows=c.execute('SELECT TOP (?) id,metadata,state,version,snapshot,content_hash FROM kn.document_data WHERE project_id=? AND id>? ORDER BY id',limit,pid,after).fetchall()
        return {'ok':True,'items':[{'metadata':unpack_metadata(m,sid,v,snapshot,h),'state':s} for sid,m,s,v,snapshot,h in rows],'next_after':rows[-1][0] if len(rows)==limit else None}
    raise AssertionError(action)
