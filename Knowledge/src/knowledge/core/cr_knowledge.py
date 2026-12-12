"""Build reviewed CR knowledge using the existing lifecycle and artifact writer."""
import hashlib
from . import cr_sources as src, lifecycle as life
from .project import safe_path
from .util import digest, require


def source_hash(snapshot):return digest({k:v for k,v in snapshot.items() if k!='observed_at'})
def automatic_claim_id(state,item):
    merged=state['source']['pr']['status']=='merged'
    prefix='ucr.'+digest([state['project'],state['links']['cr']])[:16] if merged else 'ucr.proposal.'+digest([state['project'],state['links']['cr'],state['links']['pr']])[:16]
    return prefix+'.'+item['key']


def build(store,state,known,write_artifact):
    source=state['source'];ops=[];artifacts=[];claims=[]
    with store.connection() as db:
        records=store._records(db);states=life.latest(db);existing={r['id']:r for g,rs in records.items() for r in rs}
    merged=source['pr']['status']=='merged';scope=('reviewed target '+source['target']['commit']) if merged else ('unmerged PR proposal '+source['pr']['url']+' @ '+source['pr']['head']+'; not target behavior')
    if not merged:
        require(all(i['existing_id'] is None and i['change']=='upsert' for i in state['map']),'ucr-unmerged-target-mutation-refused',{'resolution':'Save branch proposals with automatic scoped IDs; existing-ID updates and retirement require a merged PR present on the target.'})
    questions={q['item']:q for q in reversed(state['questions']) if q['kind']=='reason'}
    source_fingerprint=source_hash(source)
    for item in state['map']:
        identifier=item['existing_id'] or automatic_claim_id(state,item)
        old=existing.get(identifier);require(not item['existing_id'] or old is not None,'ucr-existing-record-missing')
        q=questions.get(item['key']);answer=state['answers'].get(q['id']) if q else None
        unresolved=q is not None and (answer is None or answer['kind'] in ('unknown','skip'))
        reason=item['reason']['text'] if item['reason'] else answer['text'] if answer and not unresolved else None
        future=bool(answer and answer['kind']=='future_preference')
        confidence='UNKNOWN' if unresolved or item['category']=='open' else 'NEEDS_HUMAN_CONFIRMATION' if future or not merged else item['confidence']
        if item['category']=='verification' and not any(r.startswith('pr:check:') for r in item['refs']):confidence='UNKNOWN'
        label=('Unresolved / Не установлено: ' if unresolved else 'New future preference, not historical rationale / Новое пожелание: ' if future else '')
        statement=f"{label}{item['statement']} When / Условия: {item['condition']}. "+(f"Reason / Причина: {reason}. " if reason else 'Reason not established / Причина не установлена. ' if unresolved else '')
        if item['preserve']:statement+='Preserve / Сохранить: '+item['preserve']+'. '
        if item['reconsider']:statement+='Reassess / Пересмотреть: '+item['reconsider']+'. '
        statement+=f"Topic / Тема: {source['cr']['title']}. Scope: {source['pr']['repository']} — {scope}."
        if item['terms']:statement+=' Terms: '+', '.join(item['terms'])+'.'
        src.text(statement,8000)
        explanation=dict(version=1,format='knowledge-update-cr-evidence-v1',project=state['project'],source_fingerprint=source_fingerprint,cr=source['cr']['url'],pr=source['pr']['url'],pr_status=source['pr']['status'],base=source['pr']['base'],head=source['pr']['head'],target=source['target'],acquisition=source['acquisition'],observed_at=source['observed_at'],coverage=source['coverage'],item=item,user_answer=answer,references={r:known[r] for r in dict.fromkeys(item['refs']+(item['reason']['refs'] if item['reason'] else []))})
        artifact=write_artifact(state['id'],explanation);artifacts.append(artifact)
        eid='ucr.evidence.'+artifact['hash'][7:];evidence=dict(id=eid,type='direct-authoritative',status='active',source=artifact['path'],location={'reference':source['cr']['url']+' | '+source['pr']['url']+' | '+item['key']},content_hash=artifact['hash'],description=reason or item['statement'],substantiates=[identifier],captured_at=source['observed_at'],provenance={'actor':'user-CR-interview' if answer else source['acquisition']['kind'],'method':'update-by-cr-v1'})
        evidence_ids=[eid]
        if existing.get(eid)!=evidence:ops.append(life.op('add' if eid not in existing else 'update','evidence',eid,states[eid]['revision'] if eid in states else 0,evidence))
        if merged:
            for anchor in item['anchors']:
                require(anchor['revision']==source['target']['commit'],'ucr-target-fact-requires-target-anchors')
                path=store.project.root/anchor['path'];safe_path(path);require(path.is_file() and 'sha256:'+hashlib.sha256(path.read_bytes()).hexdigest()==anchor['hash'],'ucr-target-anchor-not-current')
                codeid='ucr.code.'+digest([identifier,anchor]);code=dict(id=codeid,type='direct-technical',status='active',source=anchor['path'],location={'reference':anchor['revision']+':'+anchor['path']+'#L'+str(anchor['start'])+'-L'+str(anchor['end'])},content_hash=anchor['hash'],description=anchor['excerpt'] or anchor['path'],substantiates=[identifier],captured_at=source['observed_at'],provenance={'actor':'pinned-git-code','method':'update-by-cr-code-v1'})
                evidence_ids.append(codeid)
                if existing.get(codeid)!=code:ops.append(life.op('add' if codeid not in existing else 'update','evidence',codeid,states[codeid]['revision'] if codeid in states else 0,code))
        claim=dict(id=identifier,statement=statement,type=old['type'] if old else 'technical_fact' if item['category'] in ('implementation','verification') else 'architecture',status=confidence,evidence=evidence_ids,provenance={'actor':'reviewed-CR-workflow','method':'update-by-cr-v1'},last_verified=source['observed_at'][:10] if confidence=='CONFIRMED' else None,depends_on=old['depends_on'] if old else [],conflicts_with=old['conflicts_with'] if old else [])
        expected=states[identifier]['revision'] if identifier in states else 0
        if item['change']=='retire':ops.append(life.op('retire','claims',identifier,expected))
        elif old!=claim:ops.append(life.op('update' if old else 'add','claims',identifier,expected,claim))
        claims.append(identifier)
    # No duplicate targets if a code anchor is cited twice by a material item.
    unique={}
    for op in ops:
        require(op['id'] not in unique or unique[op['id']]==op,'ucr-conflicting-proposed-identity');unique[op['id']]=op
    retirements='; '.join(i['existing_id']+': '+i['reason']['text'] for i in state['map'] if i['change']=='retire')
    reason='Reviewed /update-by-CR '+state['links']['cr']+'; interview '+state['id']+' revision '+str(state['revision'])
    return life.batch(list(unique.values()),reason+(' — retirement evidence: '+retirements if retirements else ''),state['binding']),artifacts,claims
