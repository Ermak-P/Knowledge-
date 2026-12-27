"""K19–K21 durable reviewed engineering records in canonical SQLite metadata.

These are typed/versioned records, not automatically approved Knowledge claims.
Only explicit maintainer writes. Each revision is immutable, source endpoints
carry exact versions, and freshness is evaluated on delivery. A user-supplied
NUnit artifact is an execution observation, not independently witnessed execution.
"""
from datetime import date
import hashlib
import re
from pathlib import PurePosixPath
from . import lifecycle as life, confluence, discovery_source as git
from .sqlite_snapshot import view
from .util import canonical_json,digest,loads,require,KnowledgeError
from .access import require_maintainer
from .semantic_index import text
from . import nunit_identity as ni

PREFIX='engineering-v1:'
KINDS=('decision','trace','run','term','runtime')
ID=re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z')
HASH=re.compile(r'[0-9a-f]{64}\Z')
GIT=re.compile(r'[0-9a-f]{40}|[0-9a-f]{64}')
SYMBOL=re.compile(r'sym\.[0-9a-f]{64}\Z')
MAX_ROWS=5000
MAX_BYTES=64*1024*1024
RELATIONS={
 'implements': ({'symbol','source'},{'claim','confluence'}),
 'verified_by': ({'claim','confluence','symbol','source','test'},{'test','test_result'}),
 'documented_by': ({'claim','symbol','source','test','decision'},{'confluence'}),
 'supersedes': ({'confluence','claim','decision'},{'confluence','claim','decision'}),
 'contradicts': ({'symbol','source','test_result','claim'},{'claim','confluence','decision'}),
 'constrained_by': ({'claim','symbol','source','test'},{'decision','claim','confluence'}),
}


def ident(value):return isinstance(value,str) and ID.fullmatch(value) is not None

def hash64(value):return isinstance(value,str) and HASH.fullmatch(value) is not None

def revision(value):return isinstance(value,str) and GIT.fullmatch(value) is not None

def integer(value):return type(value) is int and value>0

def path_valid(value):
    return isinstance(value,str) and 0<len(value)<=512 and not any(c in value for c in '\\:\x00') and all(p not in ('','.','..') for p in value.split('/')) and not PurePosixPath(value).is_absolute()


def string(value,maxlen=4096):
    return isinstance(value,str) and 0<len(value.strip())<=maxlen and len(value)<=maxlen and not any(ord(c)<32 and c not in '\n\r\t' for c in value)


def strings(value,limit=32,size=1024):return isinstance(value,list) and len(value)<=limit and all(string(v,size) for v in value)


def scope_shape(row):
    return row.get('configuration') in ('Debug','Release') and isinstance(row.get('target'),str) and re.fullmatch(r'net(?:8|9|10)\.0',row['target']) and path_valid(row.get('solution'))


def endpoint(row):
    require(isinstance(row,dict),'invalid-trace-endpoint')
    kind=row.get('kind')
    if kind=='confluence':
        require(set(row)=={'kind','identity','revision','snapshot','quote'} and string(row['quote'],8192),'invalid-trace-confluence')
        confluence.binding_shape({k:v for k,v in row.items() if k!='quote'})
    elif kind=='claim' or kind=='decision':
        require(set(row)=={'kind','id','revision'} and ident(row['id']) and integer(row['revision']),'invalid-trace-record')
    elif kind in ('symbol','test'):
        require(set(row)=={'kind','id','revision','solution','configuration','target'} and isinstance(row['id'],str) and SYMBOL.fullmatch(row['id']) and revision(row['revision']) and scope_shape(row),'invalid-trace-symbol')
    elif kind=='source':
        require(set(row)=={'kind','path','revision','content_hash','line','quote'} and path_valid(row['path']) and revision(row['revision'])
                and isinstance(row['content_hash'],str) and row['content_hash'].startswith('sha256:') and hash64(row['content_hash'][7:]) and integer(row['line']) and string(row['quote'],4096),'invalid-trace-source')
    elif kind=='test_result':
        require(set(row)=={'kind','run','case'} and hash64(row['run']) and hash64(row['case']),'invalid-trace-test-result')
    else:raise KnowledgeError('invalid-trace-endpoint')
    return row


def validate_data(kind,row):
    require(isinstance(row,dict),'invalid-engineering-data')
    if kind=='decision':
        fields={'decision','reason','scope','constraints','alternatives','source','status','review_when','review_due','superseded_by'}
        require(set(row)==fields and all(string(row[k]) for k in ('decision','reason','review_when'))
                and strings(row['scope']) and row['scope'] and strings(row['constraints']) and strings(row['alternatives'])
                and row['status'] in ('proposed','active','retired','superseded'),'invalid-decision')
        require((row['status']=='superseded' and ident(row['superseded_by'])) or (row['status']!='superseded' and row['superseded_by'] is None),'invalid-decision-successor')
        if row['review_due'] is not None:
            require(isinstance(row['review_due'],str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}',row['review_due']) is not None,'invalid-decision-review-date')
            try:date.fromisoformat(row['review_due'])
            except ValueError as exc:raise KnowledgeError('invalid-decision-review-date') from exc
        source=row['source']
        if isinstance(source,dict) and source.get('kind')=='user':
            require(set(source)=={'kind','reference'} and string(source['reference']),'invalid-decision-user-source')
        else:
            endpoint(source);require(source['kind'] in ('confluence','source','claim'),'invalid-decision-source')
    elif kind=='trace':
        require(set(row) in ({'from','to','relation','reason','status'},{'from','to','relation','reason','status','test_mapping'}) and row['relation'] in RELATIONS and string(row['reason']) and row['status'] in ('active','retired'),'invalid-trace-link')
        left,right=endpoint(row['from']),endpoint(row['to']);roles=RELATIONS[row['relation']]
        require(left['kind'] in roles[0] and right['kind'] in roles[1] and left!=right,'invalid-trace-relation-endpoints')
        if row['relation']=='supersedes':require(left['kind']==right['kind'],'invalid-trace-supersession')
        if 'test_mapping' in row:
            review=row['test_mapping']
            require(row['relation']=='verified_by' and left['kind']=='test' and right['kind']=='test_result'
                    and isinstance(review,dict) and set(review)=={'author','reason'} and string(review['author'],256)
                    and string(review['reason']),'invalid-trace-test-mapping-review')
    elif kind in ('term','runtime'):
        from .engineering_intelligence import validate
        validate(kind,row)
    elif kind=='run':
        require(set(row)=={'artifact_hash','revision','solution','configuration','target','reported_at','cases','authority'}
                and hash64(row['artifact_hash']) and revision(row['revision']) and scope_shape(row)
                and isinstance(row['reported_at'],(str,type(None))) and (row['reported_at'] is None or string(row['reported_at'],128))
                and row['authority']=='operator-provided-nunit-xml' and isinstance(row['cases'],list) and 0<len(row['cases'])<=10000,'invalid-test-run')
        ids=set()
        for case in row['cases']:
            require(isinstance(case,dict) and set(case)=={'id','fullname','method','result','duration_ms'} and hash64(case['id']) and case['id'] not in ids
                    and string(case['fullname'],2048) and (case['method'] is None or string(case['method'],1024)) and case['result'] in ('Passed','Failed','Skipped','Inconclusive')
                    and (case['duration_ms'] is None or type(case['duration_ms']) is int and 0<=case['duration_ms']<=86400000),'invalid-test-case')
            ids.add(case['id'])
    else:raise KnowledgeError('invalid-engineering-kind')


def key(kind,identifier,version):return f'{PREFIX}{kind}:{identifier}:{version:09d}'


def all_records(db):
    def read():
        values={k:{} for k in KINDS};total=0;count=0
        for k,raw in db.execute('SELECT key,value FROM metadata WHERE key>=? AND key<? ORDER BY key',(PREFIX,'engineering-v1;')):
            count+=1;total+=len(raw.encode())
            require(count<=MAX_ROWS and total<=MAX_BYTES,'engineering-record-budget')
            envelope=loads(raw);require(isinstance(envelope,dict) and set(envelope)=={'record','checksum'},'invalid-engineering-envelope')
            row=envelope['record'];require(isinstance(row,dict) and set(row)=={'kind','id','revision','created_at','data'} and digest(row)==envelope['checksum'] and row['kind'] in KINDS and ident(row['id']) and integer(row['revision']) and string(row['created_at'],128) and k==key(row['kind'],row['id'],row['revision']),'corrupt-engineering-record')
            validate_data(row['kind'],row['data'])
            history=values[row['kind']].setdefault(row['id'],[])
            require(row['revision']==len(history)+1 and (row['kind'] not in ('run','runtime') or row['revision']==1),'engineering-revision-gap')
            history.append(row)
        return values
    return view(db,'engineering-v1-records',read)


def validate_control(db):
    all_records(db)


def latest(db,kind):return {i:history[-1] for i,history in all_records(db)[kind].items()}


def decision_rules(db):
    # The per-turn rule path must not deserialize test-run or trace histories.
    # Independently validate the bounded decision namespace, and deliver only
    # explicit user-attested active decisions. External source decisions are
    # queried through knowledge_decisions with live evidence checks.
    rows={};total=0;count=0
    for k,raw in db.execute('SELECT key,value FROM metadata WHERE key>=? AND key<? ORDER BY key',(PREFIX+'decision:',PREFIX+'decision;')):
        count+=1;total+=len(raw.encode());require(count<=MAX_ROWS and total<=MAX_BYTES,'engineering-decision-budget')
        envelope=loads(raw);row=envelope['record'];require(digest(row)==envelope['checksum'] and row['kind']=='decision' and k==key('decision',row['id'],row['revision']),'corrupt-engineering-record')
        validate_data('decision',row['data']);require(row['revision']==(rows[row['id']]['revision']+1 if row['id'] in rows else 1),'engineering-revision-gap');rows[row['id']]=row
    return [r for r in rows.values() if r['data']['status']=='active' and r['data']['source']['kind']=='user']


def status(db):
    from collections import Counter
    decision_rows=latest(db,'decision');trace_rows=latest(db,'trace');runs=latest(db,'run')
    return {'decisions':dict(Counter(r['data']['status'] for r in decision_rows.values())),
            'trace_links':dict(Counter(r['data']['status'] for r in trace_rows.values())),
            'dictionary_terms':len(latest(db,'term')),'runtime_observations':len(latest(db,'runtime')),
            'test_runs':len(runs),'test_observations':sum(len(r['data']['cases']) for r in runs.values()),
            'note':'Counts only; query individual records for source freshness.'}

def referenced_snapshots(db):
    for kind in ('decision','trace','term','runtime'):
        for history in all_records(db)[kind].values():
            for row in history:
                endpoints=[row['data']['source']] if kind=='decision' else [row['data']['from'],row['data']['to']] if kind=='trace' else [row['data']['source'],*row['data']['targets']] if kind=='term' else row['data']['targets']
                for e in endpoints:
                    if e['kind']=='confluence':yield e['snapshot']


def save(db,kind,identifier,expected,data):
    require_maintainer();require(ident(identifier) and type(expected) is int and 0<=expected<999999999,'invalid-engineering-identity')
    validate_data(kind,data)
    all_rows=all_records(db);history=all_rows[kind].get(identifier,[])
    require(len(history)==expected,'engineering-revision-conflict',{'current_revision':len(history)})
    if history and kind in ('run','runtime'):raise KnowledgeError('immutable-engineering-observation')
    record={'kind':kind,'id':identifier,'revision':expected+1,'created_at':life.now(),'data':data}
    raw=canonical_json({'record':record,'checksum':digest(record)})
    require(len(raw.encode())<=8*1024*1024,'engineering-record-too-large')
    # Check cumulative capacity before committing rather than producing a store
    # that the next read cannot validate. No silent record/history deletion.
    count,size=db.execute('SELECT count(*),coalesce(sum(length(CAST(value AS BLOB))),0) FROM metadata WHERE key>=? AND key<?',(PREFIX,'engineering-v1;')).fetchone()
    require(count<MAX_ROWS and size+len(raw.encode())<=MAX_BYTES,'engineering-record-budget')
    db.execute('INSERT INTO metadata VALUES (?,?)',(key(kind,identifier,expected+1),raw));return record


class Resolver:
    def __init__(self,store,db):
        self.store=store;self.db=db;self.snapshot=None;self.loaded=False;self.graphs={};self.states=None;self.claim_scope=None;self.claim_records=None;self.claim_evidence=None;self.resolved={};self.test_names={}
    def primary(self):
        if not self.loaded:
            from .semantic_index import scope
            self.snapshot=scope(self.store,self.db);self.loaded=True
        return self.snapshot
    def graph(self,e):
        from .semantic_index import read_graph
        snap=self.primary();require(snap is not None,'trace-primary-unavailable')
        require(snap['revision']==e['revision'],'trace-primary-revision-changed')
        k=(e['solution'],e['configuration'],e['target'])
        if k not in self.graphs:
            graphs,reason=read_graph(self.store,snap,e['configuration'],e['target'],e['solution'])
            require(len(graphs)==1,reason);self.graphs[k]=graphs[0]
        return self.graphs[k]
    def source_entry(self,snap,path):
        entry=snap['files'].get(path)
        if entry or not path.lower().endswith('.sql'):return entry
        # SQL is outside the lexical scanner's default extensions. An explicit
        # versioned SQL line may nevertheless be proven against the Git tree.
        from . import source_reader
        pp=PurePosixPath(path)
        require(not source_reader.exclusion(path,snap['policy']) and not any(git._directory_exclusion(p.as_posix(),snap['policy']) for p in pp.parents if p!=PurePosixPath('.'))
                and not re.search(r'(?i)secret|credential|\.env',pp.name),'trace-source-excluded')
        tree=git.git_process(self.store.project.root,'ls-tree','-z','-l',snap['revision'],'--',path)
        require(tree.returncode==0,'trace-source-unavailable')
        rows=tree.stdout.decode('utf-8').split('\0');require(len(rows)==2 and not rows[1],'trace-source-unavailable')
        meta,name=rows[0].split('\t',1);mode,kind,oid,size=meta.split()
        require(name==path and mode in ('100644','100755') and kind=='blob' and int(size)<=512000,'trace-source-unavailable')
        entry={'primary_blob':oid,'bytes':int(size)};raw=next(git.primary_blobs(self.store.project.root,{path:entry}))[1]
        return {**entry,'hash':'sha256:'+hashlib.sha256(raw).hexdigest()}

    def source(self,entry,path):
        require(entry and entry.get('hash') and entry.get('primary_blob'),'trace-source-unavailable')
        raw=next(git.primary_blobs(self.store.project.root,{path:entry}))[1]
        require('sha256:'+hashlib.sha256(raw).hexdigest()==entry['hash'],'trace-source-integrity-mismatch');return raw
    def test_mapping(self,data,left,right):
        if data['relation']!='verified_by' or data['from']['kind']!='test' or data['to']['kind']!='test_result':return None
        test=data['from']
        if left['state']!='current' or right['state']!='current':return {'kind':'unavailable','unique':False}
        if any(right['scope'][k]!=test[k] for k in ni.SCOPE):return {'kind':'scope-mismatch','unique':False}
        key=tuple(test[k] for k in ni.SCOPE)
        if key not in self.test_names:self.test_names[key]=ni.index(self.graph(test)[1])
        return ni.mapping(self.test_names[key],right['case'],test['id'],data.get('test_mapping'))
    def resolve(self,e,*,historical=False):
        endpoint(e);k=(digest(e),historical)
        if k not in self.resolved:self.resolved[k]=self._resolve(e,historical=historical)
        return self.resolved[k]
    def _resolve(self,e,*,historical=False):
        endpoint(e);kind=e['kind'];state='historical' if historical else 'current';detail={}
        try:
            if kind=='confluence':
                binding={k:v for k,v in e.items() if k!='quote'}
                data=confluence.verify_binding(self.db,binding,fresh=not historical)
                require(e['quote'] in data['content'],'trace-confluence-quote-mismatch')
                detail={'title':data['title'],'url':data['url'],'proof':'registered-document-text'}
            elif kind=='claim':
                if self.states is None:self.states=life.latest(self.db,copy=False)
                row=self.states.get(e['id']);require(row and row['kind']=='claims','trace-claim-unavailable')
                if historical:
                    old=self.db.execute('SELECT payload FROM revisions WHERE id=? AND revision=?',(e['id'],e['revision'])).fetchone()
                    require(old,'trace-claim-revision-unavailable');row=loads(old[0]);require(row['kind']=='claims','trace-claim-unavailable')
                else:require(row['revision']==e['revision'] and row['lifecycle']=='active','trace-claim-revision-changed')
                from .trust import effective_claim
                if self.claim_records is None:
                    self.claim_records=self.store._records(self.db,copy=False)
                    self.claim_evidence={v['id']:v for v in self.claim_records['evidence']}
                records=self.claim_records;evidence=self.claim_evidence
                claim=row['record'] if historical else effective_claim(row['record'],evidence)
                detail={'statement':claim['statement'],'status':claim['status'],'proof':'canonical-claim-not-runtime-verification'}
                if not historical:
                    from . import discovery_freshness as freshness
                    if self.claim_scope is None:
                        from .primary_context import _scope
                        self.claim_scope,_=_scope(self.store,self.db)
                        if self.claim_scope is not None:self.claim_scope=freshness.identity_scope(self.claim_scope,records)
                    require(self.claim_scope is not None or all(confluence.is_binding(evidence[i]['source']) for i in claim['evidence'] if i in evidence),'trace-claim-primary-unavailable')
                    check=freshness.freshness(self.store.project.root,claim,records,self.claim_scope,db=self.db,evidence=evidence)
                    detail['evidence_freshness']=check
                    if not check['trusted']:state='stale'

            elif kind=='decision':
                row=latest(self.db,'decision').get(e['id']);require(row,'trace-decision-unavailable')
                if historical:
                    history=all_records(self.db)['decision'][e['id']];require(e['revision']<=len(history),'trace-decision-revision-unavailable');row=history[e['revision']-1]
                else:require(row['revision']==e['revision'] and row['data']['status']=='active','trace-decision-revision-changed')
                detail={'decision':row['data']['decision'],'proof':'operator-recorded-decision'}
                source=row['data']['source']
                if not historical and source['kind']!='user':
                    check=self.resolve(source);detail['source_state']=check
                    if check['state']!='current':state=check['state']
            elif kind in ('symbol','test'):
                meta,nodes,_=self.graph(e);node=next((x for x in nodes if x['id']==e['id']),None)
                require(node and (kind!='test' or (node.get('test') or {}).get('is_test')),'trace-symbol-unavailable')
                for proof in node['evidence']:
                    entry=self.primary()['files'].get(proof['path']);registered=meta['proofs'][proof['path']]
                    require(entry and (entry['hash'],entry['primary_blob'])==(registered['hash'],registered['blob']),'trace-symbol-evidence-stale')
                    self.source(entry,proof['path'])
                detail={'signature':node['signature'],'proof':'compiler-bound-static-observation',**({'test_name':node['test']['full_name']} if kind=='test' else {})}
            elif kind=='source':
                snap=self.primary();require(snap and snap['revision']==e['revision'],'trace-primary-revision-changed')
                entry=self.source_entry(snap,e['path']);require(entry and entry['hash']==e['content_hash'],'trace-source-version-changed')
                raw=self.source(entry,e['path']);lines=raw.decode('utf-8-sig').splitlines()
                require(e['line']<=len(lines) and e['quote']==lines[e['line']-1].strip(),'trace-source-quote-mismatch')
                detail={'proof':'exact-source-line'}
            elif kind=='test_result':
                run=latest(self.db,'run').get(e['run']);require(run,'trace-test-run-unavailable')
                case=next((x for x in run['data']['cases'] if x['id']==e['case']),None);require(case,'trace-test-case-unavailable')
                detail={'scope':{k:run['data'][k] for k in ni.SCOPE}}
                snap=self.primary();require(snap and snap['revision']==run['data']['revision'],'trace-test-result-historical')
                detail={'case':case,'scope':detail['scope'],'reported_at':run['data']['reported_at'],'proof':'operator-provided-nunit-xml','execution_independently_verified':False}
        except (KnowledgeError,ValueError,TypeError,KeyError,OSError) as exc:
            code=getattr(exc,'code','trace-evidence-unavailable')
            state='stale' if any(x in code for x in ('changed','stale','historical','deleted','revision')) else 'unavailable'
            detail={**detail,'reason':code}
        return {'endpoint':e,'state':state,**detail}


def manage(store,request):
    require_maintainer();require(isinstance(request,dict) and set(request)=={'action','id','expected_revision','data'} and request['action'] in ('decision','trace','term','runtime'),'invalid-engineering-command')
    kind=request['action'];data=request['data'];validate_data(kind,data)
    from .operations import reject_secrets
    reject_secrets(canonical_json(data))
    with store.connection(True) as db:
        from .repository_binding import guard
        guard(store,db);resolver=Resolver(store,db)
        old=latest(db,kind).get(request['id']);expected=request['expected_revision']
        require((old['revision'] if old else 0)==expected,'engineering-revision-conflict')
        if kind in ('term','runtime'):
            from .engineering_intelligence import review_write
            review_write(store,db,resolver,kind,old,expected,data)
            # Runtime observations are immutable; status is intentionally absent.
            if kind=='runtime':
                return {'ok':True,'state':'SAVED','record':save(db,kind,request['id'],expected,data),'authority':'operator-reported-monitoring-observation'}
        elif kind=='decision':
            if data['status']=='active' and data['source']['kind']!='user':require(resolver.resolve(data['source'])['state']=='current','decision-source-not-current')
            if data['status']=='superseded':
                successor=latest(db,'decision').get(data['superseded_by']);require(successor and successor['id']!=request['id'] and successor['data']['status']=='active','decision-successor-not-active')
        elif data['status']=='active':
            require(resolver.resolve(data['from'])['state']=='current' and resolver.resolve(data['to'],historical=data['relation']=='supersedes')['state'] in ('current','historical'),'trace-evidence-not-current')
            mapping=resolver.test_mapping(data,resolver.resolve(data['from']),resolver.resolve(data['to']))
            if mapping is not None:
                require(mapping['kind'] not in ('scope-mismatch','unmapped','mismatch','unavailable'),'trace-test-result-mismatch')
                require(mapping['kind']!='ambiguous','trace-test-result-ambiguous-review-required')
        # Do not let a caller create already-retired history or rewrite a terminal revision.
        require(old is not None or data['status'] not in ('retired','superseded'),'engineering-terminal-without-history')
        require(old is None or old['data']['status'] not in ('retired','superseded'),'engineering-terminal-record')
        if resolver.loaded and resolver.snapshot is not None:require(git.primary_current(store.project.root,resolver.snapshot),'trace-primary-changed-during-write')
        row=save(db,kind,request['id'],expected,data)
    return {'ok':True,'state':'SAVED','record':row,'authority':'explicit-maintainer-record'}


def bounded(result,field,rows,max_items,max_bytes):
    require(type(max_items) is int and 1<=max_items<=100 and type(max_bytes) is int and 256<=max_bytes<=1000000,'invalid-engineering-budget')
    result[field]=[];result['matched_count']=len(rows);result['partial']=result.get('partial',False)
    for row in rows[:max_items]:
        result[field].append(row)
        if len(canonical_json(result).encode())>max_bytes:
            result[field].pop();break
    if len(result[field])<len(rows):result['partial']=True
    if len(canonical_json(result).encode())>max_bytes:return {'ok':True,'result':'engineering-byte-budget','partial':True,field:[]}
    return result


def decisions(store,query='',*,status='active',history=False,max_items=20,max_bytes=16000):
    require(isinstance(query,str) and len(query)<=1024 and status in ('active','proposed','retired','superseded','all') and type(history) is bool,'invalid-decision-query')
    if not store.path.is_file():return {'ok':True,'result':'knowledge-absent','decisions':[],'partial':True}
    with store.canonical_connection() as db:
        matches=[];resolver=Resolver(store,db)
        for identifier,revs in all_records(db)['decision'].items():
            row=revs[-1];data=row['data']
            if status!='all' and data['status']!=status:continue
            hay=' '.join([identifier,data['decision'],data['reason'],*data['scope'],*data['constraints'],*data['alternatives']]).casefold()
            if query and query.casefold() not in hay:continue
            source=data['source'];proof={'state':'operator-attested','source':source} if source['kind']=='user' else resolver.resolve(source)
            matches.append({**row,'source_state':proof,'review_due':bool(data['review_due'] and data['review_due']<=date.today().isoformat()),**({'history':revs} if history else {})})
        return bounded({'ok':True,'result':'decision-memory','authority':'operator-recorded-decisions'},'decisions',matches,max_items,max_bytes)


def trace_states(resolver,data):
    left=resolver.resolve(data['from'])
    right=resolver.resolve(data['to'],historical=data['relation']=='supersedes')
    mapping=resolver.test_mapping(data,left,right)
    current=data['status']=='active' and left['state']=='current' and right['state'] in ('current','historical') and (mapping is None or mapping['kind'] in ('unique-static-method-name','operator-reviewed'))
    return left,right,current


def nonpassing_test_result(data,right):
    # A reviewed relation to an observed execution remains useful evidence,
    # including a failure. Only a passing observation can support verification.
    return (data['relation']=='verified_by' and data['to']['kind']=='test_result'
            and right.get('case',{}).get('result')!='Passed')


def build_scopes(data,left,right):
    scopes=[]
    for endpoint,state in ((data['from'],left),(data['to'],right)):
        if endpoint['kind'] in ('symbol','test','test_result'):
            scope=state.get('scope',{}) if endpoint['kind']=='test_result' else endpoint
            scopes.append(tuple(scope.get(k) for k in ('solution','configuration','target')))
    return set(scopes)


def in_build_scope(data,left,right,configuration,target,solution):
    scopes=build_scopes(data,left,right)
    return not scopes or (solution is not None and scopes=={(solution,configuration,target)})


def compatible_coverage(implementations,tests):
    # Source-line implementations have no compiler scope; their current Git
    # evidence may accompany any scoped test. Otherwise require an overlapping
    # solution/configuration/target before reporting reviewed coverage.
    def scopes(rows):
        return [build_scopes(r['data'],r['from_state'],r['to_state']) for r in rows]
    a,b=([x for x in scopes(rows) if len(x)<=1] for rows in (implementations,tests))
    return bool(a and b and (any(not x for x in a) or any(not x for x in b)
                or set().union(*a)&set().union(*b)))



class TraceIndex:
    """Current reviewed edges indexed by *exact* endpoint version, independent
    of the display query and budgets. NUnit coverage is a single explicit hop
    requirement -> test -> result; arbitrary graph paths cannot prove a run.
    """
    def __init__(self,resolver,links):
        from collections import defaultdict
        self.resolver=resolver;self.links=links;self.adjacent=defaultdict(set);self.resolved={}
        for identifier,revs in links.items():
            data=revs[-1]['data']
            if data['status']=='active':
                for endpoint in (data['from'],data['to']):self.adjacent[digest(endpoint)].add(identifier)

    def resolve(self,identifier):
        if identifier not in self.resolved:
            row=self.links[identifier][-1];data=row['data']
            left,right,current=trace_states(self.resolver,data)
            mapping=self.resolver.test_mapping(data,left,right)
            self.resolved[identifier]={**row,'from_state':left,'to_state':right,'current':current,
                **({'test_mapping':mapping} if mapping is not None else {}),'authority':'reviewed-link-not-runtime-proof'}
        return self.resolved[identifier]

    def coverage(self,keys,scope=None):
        def scoped(row):
            return scope is None or in_build_scope(row['data'],row['from_state'],row['to_state'],*scope)
        linked=[self.resolve(i) for i in sorted(set().union(*(self.adjacent[k] for k in keys)))]
        linked=[row for row in linked if scoped(row)]
        implementations=[r for r in linked if r['current'] and r['data']['relation']=='implements']
        tests=[r for r in linked if r['current'] and r['data']['relation']=='verified_by']
        static=[r for r in tests if r['data']['to']['kind']=='test']
        executions={};unresolved=set()
        def execution(row,via=None):
            d=row['data']
            if d['relation']!='verified_by' or d['to']['kind']!='test_result' or not scoped(row):return
            if not row['current']:
                unresolved.add(row['id']);return
            b=row['to_state'];case=b['case'];mapping=row.get('test_mapping',{'kind':'reviewed-direct-execution','unique':False})
            item=executions.setdefault(row['id'],{'link':row['id'],'via_test_links':[], 'binding':digest(d['from']),
                'test':d['from'] if d['from']['kind']=='test' else None,'run':d['to']['run'],'case':d['to']['case'],
                'fullname':case['fullname'],'method':ni.method_name(case),'outcome':case['result'],
                'reported_at':b['reported_at'],'scope':b['scope'],'mapping':mapping,'execution_independently_verified':False})
            if via is not None and via not in item['via_test_links']:item['via_test_links'].append(via)
        for row in linked:execution(row)
        for row in static:
            test=row['data']['to'];key=digest(test)
            for identifier in sorted(self.adjacent[key]):
                other=self.resolve(identifier)
                if other['data']['from']==test:execution(other,row['id'])
        observations=ni.latest_observations(list(executions.values()))
        effective=[r for r in observations if not r['superseded']]
        negative={r['link'] for r in effective if r['outcome']!='Passed' or r['mapping']['kind']=='operator-reviewed'}|unresolved
        # Static coverage and runtime outcome remain independent. Directly
        # linked passing artifacts retain their prior reviewed coverage role.
        compatible=compatible_coverage(implementations,[*static,*[r for r in tests if r['data']['to']['kind']=='test_result' and r['id'] not in negative]])
        conflicts=[r['id'] for r in linked if r['current'] and r['data']['relation']=='contradicts']
        executed_test_links={link for row in effective for link in row['via_test_links'] if row['mapping']['unique']}
        return {'implementation_links':[r['id'] for r in implementations],'test_links':[r['id'] for r in tests],
                'static_test_links':[r['id'] for r in static],'static_test_links_without_mapped_execution':sorted({r['id'] for r in static}-executed_test_links),'test_execution_links':sorted(executions),
                'test_execution_review_links':sorted(negative),'test_execution_observations':observations,
                'test_execution_outcomes':sorted({r['outcome'] for r in effective}),
                'successful_execution_observed':bool(effective) and not negative and all(r['outcome']=='Passed' for r in effective),
                'execution_independently_verified':False,'compatible_build_coverage':compatible,
                'discrepancies':conflicts,'review_required':not compatible or bool(negative) or bool(conflicts) or any(not r['current'] for r in linked)}

def trace(store,query='',*,include_history=False,max_items=30,max_bytes=16000):
    require(isinstance(query,str) and len(query)<=1024 and type(include_history) is bool,'invalid-trace-query')
    if not store.path.is_file():return {'ok':True,'result':'knowledge-absent','links':[],'partial':True}
    with store.canonical_connection() as db:
        resolver=Resolver(store,db);all_links=all_records(db)['trace'];rows=[];selected=set();link_total=0
        # Coverage uses all latest active links, indexed independently from the
        # filtered, paginated history display.
        index=TraceIndex(resolver,all_links);endpoints={}
        records=store._records(db,copy=False);evidence={x['id']:x for x in records['evidence']}
        states=life.latest(db,copy=False);requirements=[];q=query.casefold()
        for claim in records['claims']:
            if states[claim['id']]['lifecycle']!='active':continue
            docs=[evidence[i] for i in claim['evidence'] if i in evidence and confluence.is_binding(evidence[i].get('source'))]
            if not docs:continue
            matching=not query or q in canonical_json([claim['id'],claim['statement'],*[e['source'] for e in docs]]).casefold()
            claim_key={'kind':'claim','id':claim['id'],'revision':states[claim['id']]['revision']}
            version_keys=[claim_key,*[{'kind':'confluence','identity':e['source']['identity'],'revision':e['source']['revision'],'snapshot':e['source']['snapshot'],'quote':e['description']} for e in docs]]
            keys={digest(e) for e in version_keys}
            if matching:selected.update(keys)
            requirements.append((claim,claim_key,docs,keys,matching))
        for identifier,revs in all_links.items():
            row=revs[-1];data=row['data']
            ends={digest(data[k]) for k in ('from','to')}
            if data['status']!='active' and not include_history:continue
            endpoints[identifier]=ends
            if not query or q in canonical_json(row).casefold():selected.update(ends)
        frontier=set(selected)
        for _ in range(3):
            expanded=set()
            for ends in endpoints.values():
                if ends&frontier:expanded|=ends
            frontier=expanded-selected;selected|=expanded
            if not frontier:break

        for identifier,ends in endpoints.items():
            if query and not ends&selected:continue
            link_total+=1
            if len(rows)>=max_items*4:continue
            row=index.resolve(identifier)
            rows.append({**row,**({'history':all_links[identifier]} if include_history else {})})
        coverage=[];coverage_total=0
        for claim,claim_key,docs,keys,matching in requirements:
            if not matching and not keys&selected:continue
            coverage_total+=1
            if len(coverage)>=min(max_items,30):continue
            flags=[]
            for e in docs:
                try:confluence.verify_evidence(db,e,fresh=True);flags.append(True)
                except KnowledgeError:flags.append(False)
            summary=index.coverage(keys)
            coverage.append({'claim':claim_key,'statement':claim['statement'],'registered_documents_current':all(flags),
                             **summary,'review_required':not all(flags) or summary['review_required'],
                             'implementation_verified_by_runtime':False})
        result={'ok':True,'result':'traceability','absence_not_proven':True,'requirements_coverage':coverage,'requirements_matched':coverage_total,
                'partial':coverage_total>len(coverage) or link_total>len(rows),'total_matching_links':link_total,'gap_note':'Missing, stale or unlinked requirements are not proof of missing implementation.'}
        # Reserve byte budget for both the requirement coverage and link rows.
        while coverage and len(canonical_json(result).encode())>max_bytes//2:coverage.pop();result['partial']=True
        if resolver.loaded and resolver.snapshot is not None and not git.primary_current(store.project.root,resolver.snapshot):
            return {'ok':True,'result':'trace-primary-changed-during-read','partial':True,'links':[]}
        return bounded(result,'links',rows,max_items,max_bytes)
