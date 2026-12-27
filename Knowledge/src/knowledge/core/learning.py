"""Passive user teaching and reviewed primary-source candidate collection."""
from datetime import datetime
from . import operations, lifecycle as life, discovery_source, discovery_history, source_reader
from .discovery_reconciliation import CandidateIndex, equivalent_candidate
from .retrieval import expand, tokenize, STOPWORDS
from .store import normalized
from .util import canonical_json, digest, require, KnowledgeError

METHOD='harness-reviewed-source-v1'
PROVENANCE={'actor':'harness-review','method':METHOD}
REASON='Reviewed Harness observation of existing primary source; explicit approval required'
DSH_REASON='Reviewed Knowledge observation of existing primary source; explicit approval required'
DSH_PROVENANCE={'actor':'knowledge-dsh-review','method':'dsh-reviewed-source-v1'}
REVIEW_PROVENANCES={REASON:PROVENANCE,DSH_REASON:DSH_PROVENANCE}


def project_rules(root,task,*,standalone=False):
    require(isinstance(task,str) and len(task)<=10000,'invalid-learning-task')
    roles={'planning':'architecture project structure plan requirements planning',
           'testing':'test tests testing fixture assertion integration unit framework',
           'coding':'code implementation coding class method architecture',
           'verification':'test verification validation check requirements',
           'reviewing':'review test architecture implementation requirements',
           'refactoring':'refactoring code architecture duplication contract consumers',
           'discovery':'discovery source changes candidates provenance'}
    if standalone:roles={'agent':''}
    memory=operations.OperationalStore(root)
    if memory.path.exists():
        with memory.observation_connection() as db:
            from .repository_binding import guard
            guard(memory,db)
            records=operations.current(db)
            from .engineering_records import decision_rules
            decisions=decision_rules(db)
    else:records=[];decisions=[]
    rows=[r for r in records
          if r['kind']=='instruction' and r['status']=='unbound' and not r['applicability']
          and r['provenance'].get('type')=='user-message' and not r.get('trigger')]
    query=expand(tokenize(task)-STOPWORDS)
    # Rank both sources in the same bounded list. Prefer newer direct
    # instructions when their applicability overlaps a recorded decision.
    direct=[{'item':{'id':r['id'],'text':r['normalized'],'source':r['provenance']['id']},
             'tokens':expand(tokenize(r['normalized'])-STOPWORDS),'time':r['updated'],
             'decision':False,'wide':False} for r in rows]
    recorded=[]
    for row in decisions:
        d=row['data']
        recorded.append({'item':{'id':'decision:'+row['id']+':'+str(row['revision']),
            'text':d['decision']+'; constraints: '+('; '.join(d['constraints']) or 'none recorded')+'; review: '+d['review_when'],
            'source':d['source']['reference']},
            'tokens':expand(tokenize(' '.join(d['scope']+[d['decision']]+d['constraints']))-STOPWORDS),
            'time':datetime.fromisoformat(row['created_at'].replace('Z','+00:00')).timestamp(),
            'record_id':row['id'],'decision':True,'wide':any(x.casefold()=='project-wide' for x in d['scope'])})
    result={};omitted={};diagnostics={}
    for role,terms in roles.items():
        relevant=expand(tokenize(terms)-STOPWORDS)
        def score(r):return 2*len(r['tokens']&relevant)+len(r['tokens']&query)
        applicable=[r for r in recorded if r['wide'] or score(r)]
        matches=[r for r in direct if score(r)]
        def overlaps(r,d):return d['wide'] or bool(r['tokens']&d['tokens'])
        overlapping=[d for d in applicable if any(overlaps(r,d) for r in matches)]
        protected={r['item']['id'] for r in matches if any(r['time']>=d['time'] and overlaps(r,d) for d in applicable)}
        ranked=sorted(matches+applicable,key=lambda r:(
            r['item']['id'] in protected,max(score(r),int(r['wide'])),r['time'],not r['decision'],r['item']['id']),reverse=True)
        fallback=sorted((r for r in direct if not score(r)),key=lambda r:(r['time'],r['item']['id']),reverse=True)[:2]
        selected=[]
        for row in ranked+fallback:
            if len(selected)>=6:break
            if len(canonical_json(selected+[row['item']]).encode('utf-8'))<=3000:selected.append(row['item'])
        ids={x['id'] for x in selected}
        missing=[d['record_id'] for d in applicable if d['item']['id'] not in ids]
        if selected:result[role]=selected
        if missing:omitted[role]=len(missing)
        if missing or overlapping:
            diagnostics[role]={'omitted_decisions':len(missing),'omitted_decision_ids':missing[:3],
                'omitted_relevant_instructions':sum(r['item']['id'] not in ids for r in matches),
                'potentially_overlapping_decisions':len(overlapping),
                'potentially_overlapping_decision_ids':[d['record_id'] for d in overlapping[:3]],
                'precedence':'Current user request and newer applicable direct user instructions take precedence. Overlap is not proof of contradiction.',
                'next_action':'Use knowledge_decisions (query by decision ID or scope) to inspect omitted or overlapping decisions; verify conflicts with the user.'}
    if omitted:result['omitted_decisions']=omitted
    if diagnostics:result['rule_diagnostics']=diagnostics
    return result


def reviewed_proof(root,item,snapshot):
    provenance=REVIEW_PROVENANCES.get(item['reason'])
    if provenance is None or len(item['operations'])!=2:return False
    evidence,claim=item['operations']
    if (evidence['kind'],claim['kind'])!=('evidence','claims') or any(
            op['action']!='add' or op['expected']!=0 or op['payload']['provenance']!=provenance for op in (evidence,claim)):
        return False
    e,c=evidence['payload'],claim['payload']
    if c['type']!='technical_fact' or c['status'] not in ('CONFIRMED','INFERRED') or e['type']!='direct-technical':return False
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


def primary_scan(store):
    root=store.project.root
    ref,revision,_=discovery_source.primary_head(root)
    if revision is None:return None
    with store.observation_connection() as db:
        from .repository_binding import guard
        guard(store,db)
        scan=next((old for _,old in discovery_history.scan_rows(db,revision=revision,extractor=discovery_source.VERSION,newest=True)
                   if old.get('source_verified') and old['snapshot'].get('primary_ref')==ref),None)
        if scan:
            discovery_source._validate_snapshot(scan['snapshot'])
            if discovery_source.primary_current(root,scan['snapshot']):return scan
    return None


def learn(store,payload,*,native=False):
    require(isinstance(payload,dict) and set(payload)=={'user','observations'}
            and all(isinstance(v,list) and len(v)<=8 for v in payload.values()),'invalid-learning-input')
    result={'ok':True,'state':'COMPLETED','saved_rules':0,'duplicate_rules':0,'candidate_count':0,'rejected':0,'reasons':[]}
    if not store.path.exists():return {**result,'state':'SKIPPED','reason':'knowledge-store-absent'}
    from .repository_binding import guard
    with store.observation_connection() as db:guard(store,db)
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
        scan=primary_scan(store)
        if scan:
            snapshot=scan['snapshot'];revision=snapshot['revision']
        provenance=DSH_PROVENANCE if native else PROVENANCE
        reason=DSH_REASON if native else REASON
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
                              captured_at=scan['captured_at'],provenance=provenance)
                claim=dict(id=identifier,statement=statement,type='technical_fact',status='INFERRED',evidence=[eid],
                           provenance=provenance,last_verified=None,depends_on=[],conflicts_with=[])
                value=life.batch([life.op('add','evidence',eid,0,evidence),life.op('add','claims',identifier,0,claim)],reason,
                                 {'identity':snapshot['identity'],'revision':revision,'kind':'primary-commit'})
                require(reviewed_proof(root,value,snapshot),'lesson-evidence-unverified')
                with store.connection() as db:
                    if any(c['id']==identifier or normalized(c['statement'])==normalized(statement) for c in store._records(db)['claims']):continue
                    queue=store._queue_rows(db)
                    index=CandidateIndex(db,queue)
                    if equivalent_candidate(db,value,index):continue
                    # The old Harness and independent DSH reviewer share the
                    # lesson identity, not the provenance of their receipts.
                    if any(prior['version']==2 and prior['reason'] in REVIEW_PROVENANCES
                           and any(op['kind']=='claims' and op['id']==identifier for op in prior['operations'])
                           and (status in ('rejected','deferred','imported') or
                                (status=='pending' and cid not in index.links and prior['source']==value['source']))
                           for cid,status,_,prior in queue):continue
                saved=store.submit(value)
                if saved['result']=='submitted':result['candidate_count']+=1
            except KnowledgeError as error:reject(error.code)
    if result['rejected']:result['state']='COMPLETED_WITH_GAPS'
    return result
