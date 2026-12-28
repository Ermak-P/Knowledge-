"""Bounded standalone agent context and exact primary-backed review inputs."""
import hashlib
from pathlib import PurePosixPath
from . import learning, operations, source_reader
from .project import safe_path
from .util import KnowledgeError, canonical_json, require, digest


def rules(store,payload):
    require(isinstance(payload,dict) and set(payload)=={'task'},'invalid-session-context')
    task=payload['task']
    require(isinstance(task,str) and bool(task.strip()) and len(task)<=10000,'invalid-learning-task')
    if not store.path.exists():
        return {'ok':True,'state':'SKIPPED','reason':'knowledge-store-absent'}
    selected=learning.project_rules(store.project.root,task,standalone=True)
    result={'ok':True,'state':'COMPLETED','rules':selected.get('agent',[])}
    if 'agent' in selected.get('rule_diagnostics',{}):result['rules_diagnostics']=selected['rule_diagnostics']['agent']
    return result


def context(store,payload):
    result=rules(store,payload)
    # Preserve the historical standalone context contract.
    if result['state']=='COMPLETED':
        result['context']=store.context(payload['task'],max_bytes=12000,max_items=8)
    return result


def review_sources(store,payload):
    require(isinstance(payload,dict) and set(payload) in ({'reads'},{'reads','review_route'}) and isinstance(payload['reads'],list)
            and len(payload['reads'])<=8,'invalid-review-reads')
    route=payload.get('review_route')
    require(route is None or isinstance(route,list) and len(route)==2 and all(isinstance(v,str) and 0<len(v)<=256 for v in route),'invalid-review-route')
    result={'ok':True,'state':'COMPLETED','sources':[]}
    if not store.path.exists():return {**result,'state':'SKIPPED','reason':'knowledge-store-absent'}
    scan=learning.primary_scan(store)
    if not scan:return {**result,'state':'SKIPPED','reason':'primary-snapshot-unavailable'}
    snap=scan['snapshot'];root=store.project.root
    truncated=False
    for read in sorted(payload['reads'],key=lambda x: str(x.get('path','')) if isinstance(x,dict) else ''):
        try:
            require(isinstance(read,dict) and set(read)=={'path','lines'},'invalid-review-read')
            path=read['path'];lines=read['lines']
            require(isinstance(path,str) and len(path)<=512 and path.endswith(('.cs','.csproj','.props','.targets'))
                    and not PurePosixPath(path).is_absolute() and all(p not in ('','.','..') for p in path.split('/'))
                    and not any(c in path for c in '\\:') and isinstance(lines,list) and len(lines)<=80,'invalid-review-read')
            entry=snap['files'].get(path)
            require(entry and entry['status']=='not-analyzed' and entry['bytes']<=512000,'lesson-not-in-primary-source')
            # Do not read a changed feature file, symlink or hardlink as proof.
            local=safe_path(root/path)
            with local.open('rb') as stream:raw=stream.read(512001)
            require(len(raw)<=512000,'review-source-too-large')
            hashes=['sha256:'+hashlib.sha256(v).hexdigest() for v in (raw,raw.replace(b'\r\n',b'\n'))]
            require(entry['hash'] in hashes,'lesson-not-in-primary-source')
            text,meta=source_reader.read(root,path,entry,snap['policy'])
            require(not meta['partial'],'lesson-evidence-unverified')
            source=text.splitlines();verified=[]
            for line in lines:
                require(isinstance(line,dict) and set(line) in ({'number','text'},{'number','sha256'}) and type(line['number']) is int
                        and isinstance(line.get('text',line.get('sha256')),str),'invalid-review-line')
                n=line['number']
                if 'sha256' in line:
                    if not 0<n<=len(source):continue
                    value=source[n-1].strip()
                    if hashlib.sha256(value.encode()).hexdigest()!=line['sha256']:continue
                else:value=line['text'].strip()
                if not (0<n<=len(source) and 0<len(value)<=1000 and source[n-1].strip()==value):continue
                operations.reject_secrets(value)
                verified.append({'number':n,'text':value})
            if not verified:continue
            item={'path':path,'hash':entry['hash'],'lines':sorted(verified,key=lambda x:(x['number'],x['text']))}
            if len(canonical_json(result['sources']+[item]).encode('utf-8'))>20000:
                truncated=True;continue
            result['sources'].append(item)
        except (KnowledgeError,OSError,UnicodeError,ValueError,TypeError):continue
    if route and result['sources']:
        keys=[digest(['source-review-v1',store.project.identity,route,[item]]) for item in result['sources']]
        key=digest(['source-review-v1',store.project.identity,route,result['sources']])
        with store.observation_connection() as db:
            from .repository_binding import guard
            guard(store,db)
            hit=db.execute('SELECT 1 FROM metadata WHERE key=?',('source-review-v1:'+key,)).fetchone()
            checked={k for k in keys if db.execute('SELECT 1 FROM metadata WHERE key=?',('source-review-v1:'+k,)).fetchone()}
        result.update(review_key=key,cache_hit=bool(hit) or len(checked)==len(keys))
        result['sources']=[] if hit else [item for k,item in zip(keys,result['sources']) if k not in checked]
        # Keys for included verified groups only. Omitted sources never receive a receipt.
        result['review_groups']=keys
        result['truncated']=truncated
    return result

def acknowledge_review(store,payload):
    from .metadata_types import hex64
    from .repository_binding import guard
    from . import lifecycle as life
    require(isinstance(payload,dict) and set(payload)=={'reads','review_route','review_key'} and hex64(payload['review_key']),'invalid-review-cache-key')
    key=payload['review_key']
    from .access import consumer_scope
    with consumer_scope():
        verified=review_sources(store,{k:payload[k] for k in ('reads','review_route')})
    require(verified.get('review_key')==key,'review-cache-source-changed')
    with store.connection_for_remote_check() as db:
        guard(store,db)
        db.executemany('INSERT OR REPLACE INTO metadata VALUES (?,?)',(('source-review-v1:'+k,life.now()) for k in set([key,*verified.get('review_groups',[])])))
        db.execute("DELETE FROM metadata WHERE key IN (SELECT key FROM metadata WHERE key LIKE 'source-review-v1:%' ORDER BY value DESC,key LIMIT -1 OFFSET 1024)")
    return {'ok':True,'state':'COMPLETED'}
