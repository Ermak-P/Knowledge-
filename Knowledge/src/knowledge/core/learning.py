"""Passive user teaching and reviewed primary-source candidate collection."""
from . import operations, lifecycle as life, discovery_source, discovery_history, source_reader
from .discovery_reconciliation import CandidateIndex, equivalent_candidate
from .retrieval import expand, tokenize, STOPWORDS
from .store import normalized
from .util import canonical_json, digest, require, KnowledgeError

METHOD='harness-reviewed-source-v1'
PROVENANCE={'actor':'harness-review','method':METHOD}
REASON='Reviewed Harness observation of existing primary source; explicit approval required'


def project_rules(root,task):
    require(isinstance(task,str) and len(task)<=10000,'invalid-learning-task')
    roles={'planning':'architecture project structure plan requirements planning',
           'testing':'test tests testing fixture assertion integration unit framework',
           'coding':'code implementation coding class method architecture',
           'verification':'test verification validation check requirements',
           'reviewing':'review test architecture implementation requirements',
           'refactoring':'refactoring code architecture duplication'}
    rows=[r for r in operations.OperationalStore(root).records()['records']
          if r['kind']=='instruction' and r['status']=='unbound' and not r['applicability']
          and r['provenance'].get('type')=='user-message' and not r.get('trigger')]
    query=expand(tokenize(task)-STOPWORDS)
    tokens={r['id']:expand(tokenize(r['normalized'])-STOPWORDS) for r in rows}
    result={}
    for role,terms in roles.items():
        relevant=expand(tokenize(terms)-STOPWORDS)
        ranked=sorted(rows,key=lambda r:(2*len(tokens[r['id']]&relevant)+len(tokens[r['id']]&query),r['updated'],r['id']),reverse=True)
        selected=[];unmatched=0
        for row in ranked:
            if not tokens[row['id']]&(query|relevant):
                if unmatched>=2:continue
                unmatched+=1
            item={'id':row['id'],'text':row['normalized'],'source':row['provenance']['id']}
            if len(selected)>=6:break
            if len(canonical_json(selected+[item]).encode('utf-8'))<=3000:selected.append(item)
        if selected:result[role]=selected
    return result


def reviewed_proof(root,item,snapshot):
    if item['reason']!=REASON or len(item['operations'])!=2:return False
    evidence,claim=item['operations']
    if (evidence['kind'],claim['kind'])!=('evidence','claims') or any(
            op['action']!='add' or op['expected']!=0 or op['payload']['provenance']!=PROVENANCE for op in (evidence,claim)):
        return False
    e,c=evidence['payload'],claim['payload']
    if c['type']!='technical_fact' or c['status']!='CONFIRMED' or e['type']!='direct-technical':return False
    if c['evidence']!=[e['id']] or e['substantiates']!=[c['id']] or c['depends_on'] or c['conflicts_with']:return False
    path=e['source']
    if not isinstance(path,str) or not path.endswith(('.cs','.csproj','.props','.targets')):return False
    entry=snapshot['files'].get(path)
    if not entry or entry['status']!='not-analyzed' or e.get('content_hash')!=entry['hash']:return False
    prefix=path+'#L';location=e['location']
    if not isinstance(location,str) or not location.startswith(prefix) or not location[len(prefix):].isdigit():return False
    try:
        text,metadata=source_reader.read(root,path,entry,snapshot['policy'])
        line=int(location[len(prefix):]);lines=text.splitlines()
        return not metadata['partial'] and 0<line<=len(lines) and bool(e['description']) and lines[line-1].strip()==e['description']
    except (KnowledgeError,OSError,UnicodeError,ValueError):
        return False


def learn(store,payload):
    require(isinstance(payload,dict) and set(payload)=={'user','observations'}
            and all(isinstance(v,list) and len(v)<=8 for v in payload.values()),'invalid-learning-input')
    result={'ok':True,'state':'COMPLETED','saved_rules':0,'duplicate_rules':0,'candidate_count':0,'rejected':0,'reasons':[]}
    if not store.path.exists():return {**result,'state':'SKIPPED','reason':'knowledge-store-absent'}
    if not payload['user'] and not payload['observations']:return {**result,'state':'SKIPPED','reason':'no-durable-learning'}

    def reject(code):
        result['rejected']+=1
        if code not in result['reasons']:result['reasons'].append(code)

    for row in payload['user']:
        try:
            require(isinstance(row,dict) and set(row)=={'id','text'} and isinstance(row['text'],str) and 0<len(row['text'])<=1000,'invalid-user-lesson')
            saved=operations.teach(store.project.root,row['text'],{'type':'user-message','id':row['id']})
            result['duplicate_rules' if saved['duplicate'] else 'saved_rules']+=1
        except KnowledgeError as error:reject(error.code)

    if payload['observations']:
        root=store.project.root
        ref,revision,_=discovery_source.primary_head(root)
        scan=None
        if revision is not None:
            with store.connection() as db:
                scan=next((old for _,old in discovery_history.scan_rows(db,revision=revision,extractor=discovery_source.VERSION,newest=True)
                           if old.get('source_verified') and old['snapshot'].get('primary_ref')==ref),None)
                if scan:
                    snapshot=scan['snapshot']
                    discovery_source._validate_snapshot(snapshot)
                    if not discovery_source.primary_current(root,snapshot):scan=None
        for row in payload['observations']:
            try:
                require(scan is not None,'primary-snapshot-unavailable')
                require(isinstance(row,dict) and set(row)=={'path','line','anchor','statement','hashes'}
                        and isinstance(row['path'],str) and type(row['line']) is int and row['line']>0
                        and isinstance(row['anchor'],str) and 0<len(row['anchor'])<=1000
                        and isinstance(row['statement'],str) and 0<len(row['statement'])<=500
                        and isinstance(row['hashes'],list) and 1<=len(row['hashes'])<=2,'invalid-source-lesson')
                path=row['path'];entry=snapshot['files'].get(path)
                require(entry is not None and entry.get('hash') in row['hashes'],'lesson-not-in-primary-source')
                statement=operations.clean_text(row['statement'])
                operations.reject_secrets(row['anchor'])
                identifier='lesson.'+digest([METHOD,normalized(statement)])[:32]
                eid='evidence.'+digest([identifier,path,entry['hash'],row['line'],row['anchor']])
                evidence=dict(id=eid,type='direct-technical',status='active',source=path,location=path+'#L'+str(row['line']),
                              content_hash=entry['hash'],description=row['anchor'],substantiates=[identifier],
                              captured_at=scan['captured_at'],provenance=PROVENANCE)
                claim=dict(id=identifier,statement=statement,type='technical_fact',status='CONFIRMED',evidence=[eid],
                           provenance=PROVENANCE,last_verified=scan['captured_at'][:10],depends_on=[],conflicts_with=[])
                value=life.batch([life.op('add','evidence',eid,0,evidence),life.op('add','claims',identifier,0,claim)],REASON,
                                 {'identity':snapshot['identity'],'revision':revision,'kind':'primary-commit'})
                require(reviewed_proof(root,value,snapshot),'lesson-evidence-unverified')
                with store.connection() as db:
                    if any(c['id']==identifier or normalized(c['statement'])==normalized(statement) for c in store._records(db)['claims']):continue
                    if equivalent_candidate(db,value,CandidateIndex(db,store._queue_rows(db))):continue
                saved=store.submit(value)
                if saved['result']=='submitted':result['candidate_count']+=1
            except KnowledgeError as error:reject(error.code)
    if result['rejected']:result['state']='COMPLETED_WITH_GAPS'
    return result
