"""Bounded standalone agent context and exact primary-backed review inputs."""
import hashlib
from pathlib import PurePosixPath
from . import learning, operations, source_reader
from .project import safe_path
from .util import KnowledgeError, canonical_json, require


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
    require(isinstance(payload,dict) and set(payload)=={'reads'} and isinstance(payload['reads'],list)
            and len(payload['reads'])<=8,'invalid-review-reads')
    result={'ok':True,'state':'COMPLETED','sources':[]}
    if not store.path.exists():return {**result,'state':'SKIPPED','reason':'knowledge-store-absent'}
    scan=learning.primary_scan(store)
    if not scan:return {**result,'state':'SKIPPED','reason':'primary-snapshot-unavailable'}
    snap=scan['snapshot'];root=store.project.root
    for read in payload['reads']:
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
                require(isinstance(line,dict) and set(line)=={'number','text'} and type(line['number']) is int
                        and isinstance(line['text'],str),'invalid-review-line')
                n=line['number'];value=line['text'].strip()
                if not (0<n<=len(source) and 0<len(value)<=1000 and source[n-1].strip()==value):continue
                operations.reject_secrets(value)
                verified.append({'number':n,'text':value})
            if not verified:continue
            item={'path':path,'hash':entry['hash'],'lines':verified}
            if len(canonical_json(result['sources']+[item]).encode('utf-8'))>20000:continue
            result['sources'].append(item)
        except (KnowledgeError,OSError,UnicodeError,ValueError,TypeError):continue
    return result
