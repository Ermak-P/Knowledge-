"""Authenticated incremental compilation at project-reference component granularity.

The component includes both dependencies and consumers, so a change cannot
reuse an edge into a changed project. Independent components are reused only
when their exact source/model/restore/compiler/reference-pack identity matches.
No cached output from a partial compilation is reused.
"""
from contextlib import closing
import hashlib
import hmac
from pathlib import Path
import shutil
import sqlite3
import time
from . import read_projection
from .util import canonical_json,digest,loads,KnowledgeError,require

MAX_CACHE_BYTES=128*1024*1024


def components(projects):
    by_path={p['path']:p for p in projects};adj={p:set() for p in by_path}
    for p,m in by_path.items():
        for r in m['references']:
            if r in adj:adj[p].add(r);adj[r].add(p)
    seen=set();groups=[]
    for start in sorted(adj):
        if start in seen:continue
        todo=[start];group=set()
        while todo:
            node=todo.pop()
            if node in group:continue
            group.add(node);todo.extend(adj[node]-group)
        seen|=group;groups.append([by_path[p] for p in sorted(group)])
    return groups


def toolchain(analyzer,target):
    """Content bind actual SDK compiler, runtime and reference packs.

    If the installation layout is not recognized, compile without the cache.
    """
    from .project import safe_path
    try:
        dotnet=Path(shutil.which('dotnet') or '').resolve(strict=True)
        a=safe_path(Path(analyzer));root=dotnet.parent
        if not a.is_file() or not (root/'packs').is_dir() or not (root/'shared').is_dir():return None
        paths=[a,dotnet,*a.parent.glob('Microsoft.CodeAnalysis*.dll'),*a.parent.glob('Knowledge.SemanticAnalyzer.*json')]
        for pack in (root/'packs').glob('*.Ref'):
            paths.extend(p for p in pack.glob('*/ref/'+target+'/*.dll'))
        runtime=root/'shared'/'Microsoft.NETCore.App'
        paths.extend(runtime.glob('*/*.deps.json'));paths.extend(runtime.glob('*/System.Private.CoreLib.dll'))
        if len(paths)>4000 or not any('packs' in p.parts for p in paths):return None
        entries=[];total=0
        for path in sorted(set(paths)):
            path=safe_path(path);size=path.stat().st_size;total+=size
            if total>1500*1024*1024:return None
            with path.open('rb') as f:entries.append((str(path),hashlib.file_digest(f,'sha256').hexdigest()))
        return digest([read_projection.release(),entries])
    except (OSError,ValueError,TypeError,KnowledgeError):return None


def _key(store):
    try:
        folder,_=read_projection.location(store,create=True)
        return read_projection.signing_key(folder,create=True)
    except (OSError,ValueError,KnowledgeError):return None


def cache_read(store,key,seal_key):
    from .semantic_index import index_path,MAX_OUTPUT
    try:
        path=index_path(store)
        if not path.is_file():return None
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=.15)) as db:
            row=db.execute('SELECT payload,seal FROM semantic_component_cache WHERE id=? AND length(payload)<=?',(key,MAX_OUTPUT)).fetchone()
        if row and hmac.compare_digest(row[1],hmac.digest(seal_key,(key+'\0'+row[0]).encode(),'sha256').hex()):return loads(row[0])
    except (sqlite3.Error,OSError,ValueError,TypeError,KnowledgeError):pass
    return None


def cache_write(store,key,seal_key,result):
    from .semantic_index import index_path,MAX_OUTPUT
    try:
        raw=canonical_json(result)
        if len(raw.encode())>MAX_OUTPUT:return
        path=index_path(store);path.parent.mkdir(parents=True,exist_ok=True)
        with closing(sqlite3.connect(path,timeout=.15)) as db,db:
            db.execute('CREATE TABLE IF NOT EXISTS semantic_component_cache(id TEXT PRIMARY KEY,created REAL NOT NULL,payload TEXT NOT NULL,seal TEXT NOT NULL)')
            seal=hmac.digest(seal_key,(key+'\0'+raw).encode(),'sha256').hex()
            db.execute('INSERT OR REPLACE INTO semantic_component_cache VALUES (?,?,?,?)',(key,time.time(),raw,seal))
            count=0;total=0
            for i,size in list(db.execute('SELECT id,length(CAST(payload AS BLOB)) FROM semantic_component_cache ORDER BY created DESC,id')):
                count+=1;total+=size
                if count>96 or total>MAX_CACHE_BYTES:db.execute('DELETE FROM semantic_component_cache WHERE id=?',(i,))
    except (sqlite3.Error,OSError,ValueError,TypeError,KnowledgeError):pass


def analyze(store,analyzer,request,prepared,timeout):
    from . import semantic_index as sem
    identity=toolchain(analyzer,prepared['target']);signing=_key(store) if identity else None
    if signing is None:
        result,reason=sem.run_analyzer(store.project.root,analyzer,request,timeout)
        return result,reason,{'mode':'full','compiled_projects':len(request['projects']),'reused_projects':0}
    groups=components(request['projects']);merged=None;compiled=0;reused=0;end=time.monotonic()+timeout
    for group in groups:
        sub={'version':request['version'],'projects':group};sub['input_id']=digest(sub)
        sources={p:prepared['proofs'][p] for m in group for p in [m['path'],*[f['path'] for f in m['files']]]}
        kid=digest([store.project.identity,identity,prepared.get('workspace_scope'),prepared.get('evaluated'),sub,sources])
        result=cache_read(store,kid,signing)
        if result is not None:
            try:
                sem.validate_output(result,sub,prepared);require(not result['gaps'],'partial-semantic-cache')
            except (KnowledgeError,KeyError,ValueError,TypeError):result=None
        if result is None:
            remaining=int(end-time.monotonic())
            if remaining<1:return None,'semantic-analyzer-timeout',{}
            result,reason=sem.run_analyzer(store.project.root,analyzer,sub,remaining)
            if result is None:return None,reason,{}
            sem.validate_output(result,sub,prepared);compiled+=len(group)
            if not result['gaps']:cache_write(store,kid,signing,result)
        else:reused+=len(group)
        if merged is None:merged={**result,'input_id':request['input_id']}
        else:
            require(merged['compiler']==result['compiler'],'semantic-compiler-changed-during-analysis')
            for k in ('projects','gaps','symbols','edges','di'):merged[k]+=result[k]
            merged['unindexed_calls']+=result['unindexed_calls']
    return merged,None,{'mode':'project-reference-components','components':len(groups),'compiled_projects':compiled,'reused_projects':reused}
