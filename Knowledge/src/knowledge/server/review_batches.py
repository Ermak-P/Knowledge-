"""Revision-aware native SQL review, using the existing pure lifecycle contract."""
from knowledge.core import lifecycle as life
from knowledge.core.record_schema import empty
from knowledge.core.util import canonical_json, digest, loads, require
from .domain import bounded_text, integer, links, verified_patch
from .indexes import graph_neighborhood, insert_rows, update_claim_indexes, update_evidence_paths


def normalize(value):
    batch=life.envelope(value)
    require(len(batch['operations'])<=1000,'invalid-proposal-size')
    bounded_text(batch['reason'],4000,multiline=True)
    for op in batch['operations']:
        bounded_text(op['id'],300)
        if op['successor']:bounded_text(op['successor'],300)
        if op['payload'] and op['kind']=='claims':
            require(op['payload']['status']!='CONFIRMED','server-source-verification-required')
    return batch


def simulate(c,pid,batch):
    seeds={op['id'] for op in batch['operations']}
    for op in batch['operations']:
        if op['successor']:seeds.add(op['successor'])
        if op['payload']:seeds.update(i for i,_ in links(op['kind'],op['payload']))
    records,states,revisions=graph_neighborhood(c,pid,seeds)
    current={r['id']:(g,r) for g,rs in records.items() for r in rs}
    touched={op['id'] for op in batch['operations']};changes=[]
    for op in batch['operations']:
        i=op['id'];prior=current.get(i);action=op['action'];kind=op['kind']
        require(revisions.get(i,0)==op['expected'],'stale-expected-revision')
        if action=='add':require(prior is None,'record-id-conflict')
        else:
            require(prior is not None and prior[0]==kind,'unknown-operation-target')
            require(states[i]['lifecycle']==('retired' if action=='reactivate' else 'active'),'inactive-target')
        payload,state,successor=life.resulting_record(op,prior[1] if prior else None)
        current[i]=(kind,payload);states[i]={'lifecycle':state,'successor':successor}
        changes.append((i,kind,payload,state,successor,op['expected']+1))
    combined=empty()
    for g,r in current.values():combined[g].append(r)
    life.validate_model(combined,states)
    evidence_changes={i for i,g,_,_,_,_ in changes if g=='evidence'}
    for claim in combined['claims']:
        require(claim['id'] in touched or claim['status']!='CONFIRMED' or not evidence_changes.intersection(claim['evidence']),'confirmed-claim-evidence-requires-review')
    from .documents import validate_proofs
    validate_proofs(c,pid,batch)
    binding=batch['source']
    if binding and binding.get('kind')=='primary-commit':
        row=c.execute('SELECT [identity],revision FROM kn.source_snapshots WHERE project_id=?',pid).fetchone()
        require(row and row[0]==binding['identity'] and row[1].strip()==binding['revision'],'source-snapshot-conflict')
        for op in batch['operations']:
            proof=op['payload'] if op['kind']=='evidence' else None
            if proof and isinstance(proof['source'],str):
                row=c.execute('SELECT path,payload FROM kn.source_files WHERE project_id=? AND path_digest=?',pid,digest(proof['source'])).fetchone()
                require(row and row[0]==proof['source'] and loads(row[1]).get('hash')==proof.get('content_hash'),'server-source-verification-required')
    for i,kind,record,state,_,_ in changes:
        if kind!='claims' or state!='active':continue
        for other, in c.execute("SELECT s.id FROM kn.claim_statements s JOIN kn.records r ON r.project_id=s.project_id AND r.id=s.id WHERE s.project_id=? AND s.statement_digest=? AND r.lifecycle='active'",pid,digest(record['statement'])):
            require(other in touched,'duplicate-statement')
    return combined,states,changes


def submit(db,c,pid,actor,generation,request):
    batch=normalize(request.get('batch'))
    expected=integer(request.get('expected_generation'),0,2**63-1)
    identifier=digest(['batch-v1',actor,expected,batch])
    row=c.execute('SELECT state FROM kn.review_batches WHERE project_id=? AND id=?',pid,identifier).fetchone()
    if row:return {'ok':True,'id':identifier,'state':row[0]}
    require(expected==generation,'generation-conflict')
    simulate(c,pid,batch)
    c.execute("INSERT INTO kn.review_batches(project_id,id,author,expected_generation,state,payload) VALUES(?,?,?,?,'pending',?)",pid,identifier,actor,expected,canonical_json(batch))
    db.audit(c,pid,actor,'batch-submit',identifier)
    return {'ok':True,'id':identifier,'state':'pending'}


def get(c,pid,identifier):
    row=c.execute('SELECT author,expected_generation,state,payload FROM kn.review_batches WHERE project_id=? AND id=?',pid,identifier).fetchone()
    require(row,'not-found');batch=normalize(loads(row[3]))
    require(digest(['batch-v1',row[0],row[1],batch])==identifier,'proposal-integrity-failure')
    return row,batch


def apply(c,pid,actor,generation,identifier,batch,changes):
    new=[];history=[];edges=[]
    for i,kind,record,state,successor,revision in changes:
        payload=canonical_json(record);hashed=digest(record)
        if revision==1:
            new.append((pid,i,kind,record['type'],record.get('status'),state,successor,revision,payload,hashed))
        else:
            c.execute('UPDATE kn.records SET type=?,status=?,lifecycle=?,successor=?,revision=?,payload=?,digest=? WHERE project_id=? AND id=?',record['type'],record.get('status'),state,successor,revision,payload,hashed,pid,i)
        envelope=dict(id=i,kind=kind,revision=revision,record=record,lifecycle=state,successor=successor,plan=identifier,reason=batch['reason'],source=batch['source'],captured_at=life.now(),verified_at=None)
        history.append((pid,i,revision,payload,hashed,actor,canonical_json(envelope)))
        c.execute('DELETE FROM kn.record_links WHERE project_id=? AND source_id=?',pid,i)
        edges.extend((pid,i,target,relation) for target,relation in links(kind,record))
        if successor:edges.append((pid,i,successor,'successor'))
    insert_rows(c,'records',('project_id','id','kind','type','status','lifecycle','successor','revision','payload','digest'),new)
    insert_rows(c,'revisions',('project_id','id','revision','payload','digest','actor','legacy_payload'),history)
    insert_rows(c,'record_links',('project_id','source_id','target_id','relation'),edges)
    update_claim_indexes(c,pid,[r for _,g,r,_,_,_ in changes if g=='claims'])
    update_evidence_paths(c,pid,[r for _,g,r,_,_,_ in changes if g=='evidence'])
    c.execute('UPDATE kn.projects SET generation=generation+1 WHERE id=? AND generation=?',pid,generation)
    return generation+1


def review(db,c,pid,actor,generation,request):
    identifier=bounded_text(request.get('id'),64);decision=request.get('decision')
    require(decision in ('approved','rejected'),'invalid-decision')
    row,batch=get(c,pid,identifier)
    require(row[0]!=actor,'self-review-forbidden')
    if row[2]==decision:return {'ok':True,'state':decision,'generation':generation}
    require(row[2]=='pending','already-reviewed')
    if decision=='approved':
        # Exact per-record revisions and current graph/source validation are
        # stronger than rejecting unrelated project changes. Disjoint reviewed
        # batches can be applied without regenerating thousands of candidates.
        combined,states,changes=simulate(c,pid,batch)
        source=None
        confirm=request.get('confirm_source',False);require(type(confirm) is bool,'invalid-confirmation')
        if confirm:
            source=db.source_status(c,pid)
            require(source.get('state')=='captured' and request.get('source_revision')==source['revision'] and request.get('source_identity')==source['identity'],'source-snapshot-conflict')
            patch=empty();patch['claims']=[r for _,g,r,state,_,_ in changes if g=='claims' and state=='active']
            existing=empty();existing['evidence']=[r for r in combined['evidence'] if states[r['id']]['lifecycle']=='active']
            def entry(path):
                row=c.execute('SELECT path,payload FROM kn.source_files WHERE project_id=? AND path_digest=?',pid,digest(path)).fetchone()
                return loads(row[1]) if row and row[0]==path else None
            from datetime import datetime,timezone
            verified=verified_patch(patch,existing,entry,actor,datetime.now(timezone.utc).date().isoformat())
            confirmed={r['id']:r for r in verified['claims']}
            changes=[(i,g,confirmed.get(i,r),s,j,v) for i,g,r,s,j,v in changes]
            combined['claims']=[confirmed.get(r['id'],r) for r in combined['claims']]
            life.validate_model(combined,states)
        generation=apply(c,pid,actor,generation,identifier,batch,changes)
        if source:
            for i,g,r,state,_,revision in changes:
                if g=='claims' and state=='active' and r['status']=='CONFIRMED':
                    c.execute('INSERT INTO kn.claim_verifications(project_id,id,record_revision,source_identity,source_revision,actor) VALUES(?,?,?,?,?,?)',pid,i,revision,source['identity'],source['revision'],actor)
    c.execute('UPDATE kn.review_batches SET state=?,reviewer=? WHERE project_id=? AND id=?',decision,actor,pid,identifier)
    db.audit(c,pid,actor,'batch-'+decision,identifier)
    return {'ok':True,'state':decision,'generation':generation}
