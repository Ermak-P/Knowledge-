"""Typed, revisioned project engineering registry in SQL Server.

Reuse the original schema validators. Imported reviewed records are preserved
as historical, and explicit admin writes re-review them under team authority.
"""
from knowledge.core import engineering_records as er, engineering_intelligence as ei, lifecycle as life, operations
from knowledge.core.util import loads,canonical_json,digest,require,fit_read_response,KnowledgeError
from .domain import integer,bounded_text
from .indexes import insert_rows,terms,query_terms,placeholders
from . import documents


def checked(raw,hashed):
    row=loads(raw);require(digest(row)==hashed,'engineering-record-integrity-failure');return row


def text_values(value):
    """Only domain values, never JSON property names or booleans."""
    if isinstance(value,str):yield value
    elif isinstance(value,dict):
        for v in value.values():yield from text_values(v)
    elif isinstance(value,list):
        for v in value:yield from text_values(v)


def payload_parts(row):
    if row['kind']!='run':return row,[]
    return {**row,'data':{k:v for k,v in row['data'].items() if k!='cases'}},row['data']['cases']


def insert_cases(c,pid,row,cases):
    insert_rows(c,'test_cases',('project_id','kind','run_id','revision','ordinal','case_id','fullname','method','result','duration_ms','digest'),
        ((pid,'run',row['id'],row['revision'],i,x['id'],x['fullname'],x['method'],x['result'],x['duration_ms'],digest(x)) for i,x in enumerate(cases)))


def case_value(row):
    i,name,method,result,duration,hashed=row
    value=dict(id=i,fullname=name,method=method,result=result,duration_ms=duration)
    require(digest(value)==hashed,'engineering-record-integrity-failure')
    return value


def read_record(c,pid,raw,hashed):
    row=loads(raw)
    if row['kind']=='run':
        cases=[case_value(r) for r in c.execute('SELECT case_id,fullname,method,result,duration_ms,digest FROM kn.test_cases WHERE project_id=? AND run_id=? AND revision=? ORDER BY ordinal',pid,row['id'],row['revision'])]
        row['data']['cases']=cases
    require(digest(row)==hashed,'engineering-record-integrity-failure')
    return row


def cases_page(c,pid,request):
    run=bounded_text(request.get('run'),128)
    after=integer(request.get('after',-1),-1,10000)
    limit=integer(request.get('limit',50),1,100)
    budget=integer(request.get('max_bytes',16000),1024,65536)
    row=c.execute("SELECT payload,payload_digest,revision,origin FROM kn.engineering_current_data WHERE project_id=? AND kind='run' AND id=?",pid,run).fetchone()
    require(row,'not-found')
    header=checked(row[0],row[1]);require(header['id']==run and header['revision']==row[2],'engineering-record-integrity-failure')
    rows=c.execute('SELECT TOP (?) ordinal,case_id,fullname,method,result,duration_ms,digest FROM kn.test_cases WHERE project_id=? AND run_id=? AND revision=? AND ordinal>? ORDER BY ordinal',limit+1,pid,run,row[2],after).fetchall()
    result={'ok':True,'run':run,'revision':row[2],'source_revision':header['data']['revision'],'authority':'operator-provided-nunit-xml','items':[],'next_after':None,'partial':True}
    for record in rows[:limit]:
        result['items'].append(case_value(record[1:]))
        result['next_after']=record[0]
        if len(canonical_json(result).encode())>budget:
            result['items'].pop()
            if not result['items']:return {'ok':False,'error':'response-budget-exceeded','partial':True}
            result['next_after']=rows[len(result['items'])-1][0]
            break
    if len(result['items'])==len(rows):result['next_after']=None
    return result


def history_insert(c,pid,row,origin):
    body,cases=payload_parts(row)
    c.execute('INSERT INTO kn.engineering_history(project_id,kind,id,revision,origin,payload,digest,payload_digest,wire_bytes) VALUES(?,?,?,?,?,?,?,?,?)',
        pid,row['kind'],row['id'],row['revision'],origin,canonical_json(body),digest(row),digest(body),len(canonical_json(row).encode()))
    insert_cases(c,pid,row,cases)


def index(c,pid,row):
    kind=row['kind'];i=row['id'];d=row['data']
    c.execute('DELETE FROM kn.engineering_terms WHERE project_id=? AND kind=? AND id=?',pid,kind,i)
    keys=set(terms(i+' '+' '.join(text_values(d)))[:20000])
    if kind=='term':keys.update(digest(['alias',ei.norm(a)]) for a in [d['canonical'],*d['aliases']])
    insert_rows(c,'engineering_terms',('project_id','kind','term','id'),((pid,kind,bytes.fromhex(t),i) for t in keys))


def persist(c,pid,row,origin,*,current=True):
    kind,i,revision=row['kind'],row['id'],row['revision'];raw=canonical_json(row);hashed=digest(row);status=row['data'].get('status')
    history_insert(c,pid,row,origin)
    if not current:return
    prior=c.execute('SELECT revision FROM kn.engineering_current WHERE project_id=? AND kind=? AND id=?',pid,kind,i).fetchone()
    if prior:c.execute('UPDATE kn.engineering_current SET revision=?,status=? WHERE project_id=? AND kind=? AND id=?',revision,status,pid,kind,i)
    else:c.execute('INSERT INTO kn.engineering_current(project_id,kind,id,revision,status) VALUES(?,?,?,?,?)',pid,kind,i,revision,status)
    index(c,pid,row)


def activate(c,pid,source,hashed):
    if c.execute('SELECT digest FROM kn.engineering_activations WHERE project_id=?',pid).fetchone():return
    from .migrate import decoded
    with decoded(source):
        # Full validated histories, including archived typed observations.
        records=er.all_records(source)
        require(not c.execute('SELECT TOP (1) id FROM kn.engineering_current WHERE project_id=?',pid).fetchone(),'engineering-activation-conflict')
        for items in records.values():
            for history in items.values():
                for row in history:history_insert(c,pid,row,'legacy')
        def latest():
            for kind,items in records.items():
                for i,history in items.items():
                    row=history[-1];yield pid,kind,i,row['revision'],row['data'].get('status')
        insert_rows(c,'engineering_current',('project_id','kind','id','revision','status'),latest())
        for items in records.values():
            for history in items.values():index(c,pid,history[-1])
        if operations.enabled(source):
            records=operations.current(source)
            insert_rows(c,'legacy_operational',('project_id','id','payload','digest'),((pid,r['id'],canonical_json(r),digest(r)) for r in records))
    c.execute('INSERT INTO kn.engineering_activations VALUES(?,?)',pid,hashed)


def resolve(db,c,pid,endpoint,source,*,depth=0,cache=None):
    if cache is None:return _resolve(db,c,pid,endpoint,source,depth=depth)
    key=canonical_json(endpoint)
    if key not in cache:cache[key]=_resolve(db,c,pid,endpoint,source,depth=depth)
    return cache[key]

def _resolve(db,c,pid,endpoint,source,*,depth=0):
    kind=endpoint['kind'];state='unavailable';detail={}
    if kind=='user':return {'state':'current','proof':'explicit-admin-reviewed-user-reference'}
    if kind=='claim':
        row=c.execute('SELECT revision,lifecycle,payload,digest FROM kn.records_data WHERE project_id=? AND id=? AND kind=\'claims\'',pid,endpoint['id']).fetchone()
        if row:
            record=checked(row[2],row[3]);current=row[0]==endpoint['revision'] and row[1]=='active';verified=current and endpoint['id'] in db.verified_ids(c,pid,{'claims':[record]},source)
            state='current' if verified else 'unverified' if current else 'historical';detail={'status':'CONFIRMED' if verified else 'NEEDS_HUMAN_CONFIRMATION'}
    elif kind=='confluence':
        try:
            meta,current=documents.proof_match(c,pid,{k:endpoint[k] for k in ('kind','identity','revision','snapshot')},[endpoint['quote']])
            state='current' if current else 'historical';detail={'authority':'registered-document-text'}
        except KnowledgeError:pass
    elif kind=='source':
        from .source_storage import file_entry
        entry=file_entry(c,pid,endpoint['path'])
        if entry and source.get('revision')==endpoint['revision'] and entry.get('hash')==endpoint['content_hash']:state='hash-matched-only'
    elif kind in ('symbol','test'):
        if source.get('revision')==endpoint['revision']:
            from .semantic_storage import read_graph
            rows=c.execute('SELECT n.scope,n.payload,n.digest,g.metadata,g.digest FROM kn.semantic_nodes n JOIN kn.semantic_graphs g ON g.project_id=n.project_id AND g.scope=n.scope WHERE n.project_id=? AND n.id=? AND g.source_identity=?',pid,digest(endpoint['id']),source['identity']).fetchall()
            for scope,raw,hashed,meta,mhash in rows:
                m,reader=read_graph(c,pid,scope,meta,mhash);node=reader.decode(raw,hashed,'node')
                if node['id']==endpoint['id'] and all(m[k]==endpoint[k] for k in ('solution','configuration','target')) and (kind!='test' or (node.get('test') or {}).get('is_test')):state='current';detail={'authority':m['authority']};break
    elif kind=='decision' and depth<4:
        row=c.execute("SELECT payload,digest,origin FROM kn.engineering_current_data WHERE project_id=? AND kind='decision' AND id=?",pid,endpoint['id']).fetchone()
        if row:
            d=checked(row[0],row[1]);active=d['revision']==endpoint['revision'] and d['data']['status']=='active' and row[2]=='native'
            state='current' if active and resolve(db,c,pid,d['data']['source'],source,depth=depth+1)['state']=='current' else 'historical'
    elif kind=='test_result':
        row=c.execute("SELECT payload,payload_digest,revision FROM kn.engineering_current_data WHERE project_id=? AND kind='run' AND id=?",pid,endpoint['run']).fetchone()
        if row:
            d=checked(row[0],row[1])['data']
            case=c.execute('SELECT case_id,fullname,method,result,duration_ms,digest FROM kn.test_cases WHERE project_id=? AND run_id=? AND revision=? AND case_id=?',pid,endpoint['run'],row[2],endpoint['case']).fetchone()
            if case:state='reported-observation';detail={'result':case_value(case)['result'],'revision':d['revision'],'authority':'operator-provided-nunit-xml'}
    return {'state':state,**detail}


def current_term(db,c,pid,row,origin,source,cache=None):
    d=row['data'];return origin=='native' and d['status']=='active' and resolve(db,c,pid,d['source'],source,cache=cache)['state']=='current' and all(resolve(db,c,pid,t,source,cache=cache)['state']=='current' for t in d['targets'])


def expand(db,c,pid,task,source):
    tokens=ei.norm(task).split();forms=set()
    # Match complete normalized aliases, never fuzzy synonyms. Bound query
    # phrase count and check all owners globally, including ambiguous aliases.
    for i in range(min(len(tokens),128)):
        for length in range(1,min(8,len(tokens)-i)+1):forms.add(' '.join(tokens[i:i+length]))
    if not forms:return []
    forms=sorted(forms)[:1000];keys={digest(['alias',f]):f for f in forms}
    rows=c.execute("SELECT TOP (1001) t.term,r.payload,r.digest,r.origin FROM kn.engineering_terms t JOIN kn.engineering_current_data r ON r.project_id=t.project_id AND r.kind=t.kind AND r.id=t.id WHERE t.project_id=? AND t.kind='term' AND t.term IN ("+placeholders(len(keys))+') ORDER BY t.term,t.id',pid,*(bytes.fromhex(k) for k in keys)).fetchall()
    if len(rows)>1000:return []
    owners={};items={};cache={};resolved={}
    for term,raw,hashed,origin in rows:
        row=checked(raw,hashed)
        if row['id'] not in resolved:resolved[row['id']]=current_term(db,c,pid,row,origin,source,cache)
        if resolved[row['id']]:
            owners.setdefault(bytes(term).hex(),set()).add(row['id']);items[row['id']]=row
    result=[]
    for row in items.values():
        d=row['data'];matches=[a for a in d['aliases'] if ei.norm(a) in forms and owners.get(digest(['alias',ei.norm(a)]))=={row['id']}]
        if matches:result.append({'id':row['id'],'revision':row['revision'],'canonical':d['canonical'],'matched_aliases':matches})
    return result[:8]


def read(db,c,pid,action,request):
    kind={'decisions':'decision','traceability':'trace','dictionary':'term','runtime':'runtime','test_runs':'run'}[action]
    query=request.get('query','');require(isinstance(query,str) and len(query)<=1024,'invalid-engineering-query')
    limit=integer(request.get('max_items',20),1,100);budget=integer(request.get('max_bytes',16000),1024,65536)
    source=db.source_status(c,pid);ts=[bytes.fromhex(t) for t in query_terms(query)]
    status=request.get('status','active') if kind=='decision' else None
    if status is not None:require(status in ('active','proposed','retired','superseded','all'),'invalid-decision-status')
    condition=' AND r.status=?' if status and status!='all' else '';filters=(status,) if condition else ()
    if kind=='term' and not request.get('history'):condition=" AND r.status='active'"
    if ts:
        rows=c.execute('SELECT TOP (?) r.payload,r.digest,r.origin FROM (SELECT id,COUNT_BIG(*) score FROM kn.engineering_terms WHERE project_id=? AND kind=? AND term IN ('+placeholders(len(ts))+') GROUP BY id) t JOIN kn.engineering_current_data r ON r.project_id=? AND r.kind=? AND r.id=t.id WHERE r.wire_bytes<=?'+condition+' ORDER BY t.score DESC,r.id',limit+1,pid,kind,*ts,pid,kind,budget,*filters).fetchall()
    else:
        rows=c.execute('SELECT TOP (?) r.payload,r.digest,r.origin FROM kn.engineering_current_data r WHERE project_id=? AND kind=? AND wire_bytes<=?'+condition+' ORDER BY id',limit+1,pid,kind,budget,*filters).fetchall()
    key={'decision':'decisions','trace':'links','term':'terms','runtime':'observations','run':'runs'}[kind]
    result={'ok':True,'result':action,'partial':True,'absence_not_proven':True,key:[]}
    selected=[(read_record(c,pid,raw,hashed),origin) for raw,hashed,origin in rows[:limit]]
    cache={};history={}
    if selected and (request.get('history') or request.get('include_history')):
        ids=[r['id'] for r,_ in selected]
        sql=('SELECT id,payload,digest FROM (SELECT id,payload,digest,ROW_NUMBER() OVER(PARTITION BY id ORDER BY revision DESC) rn FROM kn.engineering_history WHERE project_id=? AND kind=? AND id IN ('+placeholders(len(ids))+') AND wire_bytes<=?) h WHERE rn<=20 ORDER BY id,rn')
        for ident,raw,hashed in c.execute(sql,pid,kind,*ids,budget).fetchall():
            history.setdefault(ident,[]).append((raw,hashed))
    for r,origin in selected:
        d=r['data'];row={**r,'origin':origin,'current':False}
        if kind=='decision':row['current']=origin=='native' and d['status']=='active' and resolve(db,c,pid,d['source'],source,cache=cache)['state']=='current'
        elif kind=='trace':
            row['from_state']=resolve(db,c,pid,d['from'],source,cache=cache);row['to_state']=resolve(db,c,pid,d['to'],source,cache=cache)
            row['current']=origin=='native' and d['status']=='active' and row['from_state']['state']=='current' and row['to_state']['state']=='current'
        elif kind=='term':row['current']=current_term(db,c,pid,r,origin,source,cache)
        else:row['authority']='operator-reported-observation';row['revision_matches_captured_source']=d['revision']==source.get('revision')
        if request.get('history') or request.get('include_history'):
            row['history']=[read_record(c,pid,p,h) for p,h in history.get(r['id'],[])]
        result[key].append(row)
        if len(canonical_json(result).encode())>budget:result[key].pop();continue
    return fit_read_response(result,budget)


def save(db,c,pid,actor,request):
    kind=request.get('kind');i=request.get('id');expected=integer(request.get('expected_revision'),0,999999999)
    require(kind in er.KINDS and er.ident(i),'invalid-engineering-identity');d=request.get('data');er.validate_data(kind,d)
    old=c.execute('SELECT revision FROM kn.engineering_current WHERE project_id=? AND kind=? AND id=?',pid,kind,i).fetchone()
    require((old[0] if old else 0)==expected,'engineering-revision-conflict')
    require(not old or kind not in ('run','runtime'),'immutable-engineering-observation')
    source=db.source_status(c,pid)
    if kind=='term' and d['status']=='active':
        require(current_term(db,c,pid,{'data':d},'native',source),'dictionary-source-or-target-not-current')
    if kind=='runtime':require(d['revision']==source.get('revision'),'runtime-revision-mismatch')
    if kind=='run':require(d['revision']==source.get('revision'),'test-run-revision-mismatch')
    row={'kind':kind,'id':i,'revision':expected+1,'created_at':life.now(),'data':d}
    require(len(canonical_json(row).encode())<=8*1024*1024,'engineering-record-too-large')
    persist(c,pid,row,'native');db.audit(c,pid,actor,'engineering-save',kind+':'+i)
    return {'ok':True,'record':row}


def legacy_rules(db,c,pid,org,actor,action,request):
    if action=='legacy_instructions':
        rows=c.execute('SELECT TOP (100) id,payload,digest,decision FROM kn.legacy_operational WHERE project_id=? AND decision IS NULL ORDER BY id',pid).fetchall()
        return {'ok':True,'items':[{'id':i,'kind':r['kind'],'status':r['status'],'text':r['original'][:1000]} for i,p,h,_ in rows for r in (checked(p,h),)],'partial':True,'historical_only':True}
    i=bounded_text(request.get('id'),64);row=c.execute('SELECT payload,digest,decision FROM kn.legacy_operational WHERE project_id=? AND id=?',pid,i).fetchone();require(row,'not-found')
    value=checked(row[0],row[1]);decision=request.get('decision');require(decision in ('personal','project','dismissed'),'invalid-decision')
    if row[2]:require(row[2]==decision,'already-reviewed');return {'ok':True,'duplicate':True}
    if decision!='dismissed':
        require(value['kind']=='instruction' and value['status']=='unbound' and not value['applicability'] and not value.get('trigger') and value['provenance'].get('type')=='user-message','legacy-instruction-requires-manual-review')
        statement=bounded_text(value['original'].strip(),4000,multiline=True);operations.reject_secrets(statement);owner=actor if decision=='personal' else None;hashed=digest(statement)
        if not c.execute('SELECT id FROM kn.rules WHERE organization_id=? AND project_id=? AND scope=? AND digest=? AND (principal_id=? OR (principal_id IS NULL AND ? IS NULL))',org,pid,decision,hashed,owner,owner).fetchone():
            c.execute('INSERT INTO kn.rules(organization_id,project_id,principal_id,scope,digest,statement,actor) VALUES(?,?,?,?,?,?,?)',org,pid,owner,decision,hashed,statement,actor)
    c.execute('UPDATE kn.legacy_operational SET decision=? WHERE project_id=? AND id=?',decision,pid,i);db.audit(c,pid,actor,'legacy-instruction',i);return {'ok':True,'decision':decision}
