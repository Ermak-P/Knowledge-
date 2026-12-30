"""Safe activation of validated legacy candidates: no automatic replay."""
from knowledge.core import lifecycle as life, confluence as cf
from knowledge.core.util import canonical_json,digest,loads,require
from knowledge.core.store import candidate
from .domain import bounded_text,integer
from .indexes import insert_rows
from . import review_batches,documents


def activate(c,pid,source,hashed):
    if c.execute('SELECT digest FROM kn.migration_activations WHERE project_id=?',pid).fetchone():return
    from .migrate import decoded
    with decoded(source):
        def pending():
            for i,raw,status in source.execute("SELECT id,payload,status FROM queue WHERE status IN ('pending','deferred') ORDER BY id"):
                value=candidate(loads(raw),historical=True)
                require(digest(value)==i,'legacy-candidate-integrity-failure')
                yield pid,i,status,canonical_json(value),digest(value)
        insert_rows(c,'legacy_inbox',('project_id','id','legacy_status','payload','digest'),pending())
        if cf.validate_control(source):
            for sid, in source.execute('SELECT identity FROM confluence_pages ORDER BY identity').fetchall():
                page=cf.page(source,sid)
                for snapshot, in source.execute('SELECT snapshot FROM confluence_snapshots WHERE source_id=? ORDER BY version', (sid,)).fetchall():
                    data=cf.snapshot(source,snapshot)
                    meta,text=documents.prepare({k:data[k] for k in ('instance','page_id','version','title','url','content','retrieved_at','representation','content_hash','space_key','modified_at') if k in data})
                    documents.save(c,pid,meta,text,migration=True)
                if cf.deleted(page):c.execute("UPDATE kn.documents SET state='deleted' WHERE project_id=? AND id=? AND state='unverified'",pid,sid)
    c.execute('INSERT INTO kn.migration_activations VALUES(?,?)',pid,hashed)


def batch(value):
    if value['version']==1:
        ops=[life.op('add',g,r['id'],0,r) for g,rs in value['records'].items() for r in rs]
        value=life.batch(ops,'Re-review archived legacy candidate')
    # No legacy verification or old source state is automatically accepted.
    value=loads(canonical_json(value));value['reason']='Re-review archived legacy candidate: '+value['reason']
    for op in value['operations']:
        if op['kind']=='claims' and op['payload']:
            op['payload'].update(status='INFERRED',last_verified=None)
    return review_batches.normalize(value)


def execute(db,c,pid,actor,generation,action,request):
    if action=='legacy_candidates':
        after=request.get('after','');require(isinstance(after,str) and len(after)<=64,'invalid-cursor');limit=integer(request.get('limit',50),1,100)
        rows=c.execute('SELECT TOP (?) id,legacy_status,decision,proposal FROM kn.legacy_inbox WHERE project_id=? AND id>? AND decision IS NULL ORDER BY id',limit,pid,after).fetchall()
        return {'ok':True,'items':[{'id':i,'legacy_status':s,'decision':d,'proposal':p} for i,s,d,p in rows],'next_after':rows[-1][0] if len(rows)==limit else None}
    i=bounded_text(request.get('id'),64);row=c.execute('SELECT payload,digest,decision,proposal FROM kn.legacy_inbox WHERE project_id=? AND id=?',pid,i).fetchone()
    require(row,'not-found');value=loads(row[0]);require(digest(value)==row[1]==i,'legacy-candidate-integrity-failure')
    if action=='legacy_candidate':return {'ok':True,'id':i,'candidate':value,'decision':row[2],'proposal':row[3],'historical_only':True}
    decision=request.get('decision');require(decision in ('submit','dismiss'),'invalid-decision')
    state='submitted' if decision=='submit' else 'dismissed'
    if row[2]:
        require(row[2]==state,'already-reviewed');return {'ok':True,'state':state,'proposal':row[3]}
    proposal=None
    if decision=='submit':
        result=review_batches.submit(db,c,pid,actor,generation,{'batch':batch(value),'expected_generation':request.get('expected_generation')});proposal=result['id']
    c.execute('UPDATE kn.legacy_inbox SET decision=?,proposal=?,decided_by=? WHERE project_id=? AND id=?',state,proposal,actor,pid,i)
    db.audit(c,pid,actor,'legacy-'+state,i);return {'ok':True,'state':state,'proposal':proposal}
