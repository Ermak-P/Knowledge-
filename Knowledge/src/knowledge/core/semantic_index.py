"""Optional, rebuildable Roslyn index, deliberately outside canonical authority.

The sidecar lives in runtime/tmp (not a backup/migration dependency). Every read
is bound to the current verified primary snapshot. Never turn derived symbols
or compiler edges into canonical claims, plan receipts or runtime assertions.
"""
from collections import deque
from contextlib import closing
from pathlib import Path
import hashlib
import hmac
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
from . import semantic_inputs, discovery_source as git
from .access import require_maintainer,verify_readable_database
from .coordination import gate
from .project import safe_path
from .util import canonical_json, digest, loads, require, KnowledgeError
from .lifecycle import now
from .read_metrics import measured

VERSION=1
MAX_OUTPUT=96*1024*1024
MAX_NODES=100000
MAX_EDGES=200000
EDGES={'project_reference','declares','inherits','implements','implements_member','overrides','calls','references','di_registration'}
KINDS={'project','class','struct','record','record_struct','interface','enum','delegate','method','constructor','property','field','event'}
FALLBACK={'tool':'knowledge_context','coverage':'lexical-only','note':'No conclusion about absent symbols or runtime behavior.'}


def scope(store,db,kind="primary"):
    if kind=="working":
        root=store.project.root
        revision=git.git(root,"rev-parse","HEAD",required=True)
        return git.primary_inventory(root,"HEAD",revision)
    require(kind=="primary","invalid-semantic-scope")
    from .primary_context import _scope
    value,_=_scope(store,db)
    return value['snapshot'] if value else None


def snapshot_current(store,snapshot,kind):
    if kind=="working":
        return snapshot["primary_ref"]=="HEAD" and git.git(store.project.root,"rev-parse","HEAD",required=True)==snapshot["revision"] and snapshot["policy"]==git.inventory_policy(store.project.root)
    return git.primary_current(store.project.root,snapshot)


def index_path(store):
    path=safe_path(store.project.runtime.temp/'semantic-index-v1.sqlite3')
    for suffix in ('-journal','-wal','-shm'):safe_path(path.with_name(path.name+suffix))
    if path.is_file():verify_readable_database(path)
    return path


def token(snapshot):
    return (snapshot['identity'],snapshot['primary_ref'],snapshot['revision']) if snapshot else None


def identifier(project,target,configuration,doc):
    return 'sym.'+hashlib.sha256('\0'.join((project,target,configuration,doc)).encode()).hexdigest()


def text(value,limit=4096):
    return isinstance(value,str) and 0<len(value)<=limit and not any(ord(c)<32 for c in value)


def run_analyzer(root,analyzer,request,timeout):
    require(isinstance(analyzer,str) and Path(analyzer).is_absolute(),'semantic-analyzer-absolute-path-required')
    dotnet=shutil.which('dotnet')
    if not dotnet:return None,'dotnet-sdk-unavailable'
    path=safe_path(Path(analyzer))
    if not path.is_file():return None,'semantic-analyzer-not-installed'
    path=path.resolve(strict=True)
    require(path.is_file() and path.suffix.lower()=='.dll' and not path.is_relative_to(root),
            'semantic-analyzer-must-be-trusted-external-dll')
    exe=Path(dotnet).resolve(strict=True)
    require(exe.is_file() and not exe.is_relative_to(root),'semantic-dotnet-must-be-trusted')
    env={k:v for k,v in os.environ.items() if k.upper() in {
        'PATH','SYSTEMROOT','WINDIR','TEMP','TMP','TMPDIR','HOME','USERPROFILE','LOCALAPPDATA','APPDATA','DOTNET_ROOT','DOTNET_ROOT_X64','DOTNET_ROOT_ARM64'}}
    env.update(DOTNET_CLI_TELEMETRY_OPTOUT='1',DOTNET_NOLOGO='1',DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1')
    raw=canonical_json(request).encode('utf-8')
    require(len(raw)<=96*1024*1024,'semantic-input-budget')
    with tempfile.TemporaryDirectory(prefix='knowledge-semantic-') as cwd, tempfile.TemporaryFile() as incoming, tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        incoming.write(raw);incoming.seek(0)
        try:
            outcome=subprocess.run([str(exe),str(path)],cwd=cwd,env=env,stdin=incoming,stdout=output,stderr=errors,timeout=timeout)
        except subprocess.TimeoutExpired:return None,'semantic-analyzer-timeout'
        except OSError:return None,'semantic-analyzer-unavailable'
        if outcome.returncode:
            errors.seek(0);reason=errors.read(256).decode('utf-8','replace').strip()
            return None,reason if reason in ('semantic-symbol-budget','semantic-edge-budget','semantic-di-budget') else 'semantic-analyzer-failed'
        output.seek(0);data=output.read(MAX_OUTPUT+1)
        require(len(data)<=MAX_OUTPUT,'semantic-output-budget')
        return loads(data.decode('utf-8')),None


def validate_output(result,request,prepared):
    require(isinstance(result,dict) and set(result)=={'version','input_id','compiler','projects','gaps','symbols','edges','di','unindexed_calls'}
            and result['version']==VERSION and result['input_id']==request['input_id'] and text(result['compiler'],100),
            'invalid-semantic-output')
    require(all(isinstance(result[k],list) for k in ('projects','gaps','symbols','edges','di'))
            and len(result['symbols'])<=MAX_NODES and len(result['edges'])<=MAX_EDGES and len(result['di'])<=MAX_EDGES
            and type(result['unindexed_calls']) is int and result['unindexed_calls']>=0,'invalid-semantic-output')
    models={p['path']:p for p in request['projects']}
    success={}
    for row in result['projects']:
        require(isinstance(row,dict) and set(row)=={'project','reference_packs'} and row['project'] in models
                and row['project'] not in success and isinstance(row['reference_packs'],list)
                and 0<len(row['reference_packs'])<=4 and all(text(p,200) for p in row['reference_packs']),
                'invalid-semantic-compiled-project')
        success[row['project']]=row
    failed={}
    for row in result['gaps']:
        require(isinstance(row,dict) and set(row)=={'project','reason','diagnostics'}
                and row['project'] in models and row['project'] not in success and row['project'] not in failed
                and text(row['reason'],100) and (row['diagnostics'] is None or
                isinstance(row['diagnostics'],list) and len(row['diagnostics'])<=32 and all(re.fullmatch(r'[A-Z]+\d+',v) for v in row['diagnostics'])),
                'invalid-semantic-gap')
        failed[row['project']]=row
    require(set(success)|set(failed)==set(models),'semantic-project-coverage-mismatch')
    allowed={p:{p,*[f['path'] for f in models[p]['files']]} for p in success}
    proofs={p:prepared['proofs'][p] for paths in allowed.values() for p in paths}
    def proof(value,paths=None):
        require(isinstance(value,dict) and set(value)=={'path','line','column'} and value['path'] in proofs
                and (paths is None or value['path'] in paths) and type(value['line']) is int
                and 1<=value['line']<=proofs[value['path']]['lines'] and type(value['column']) is int
                and 1<=value['column']<=1000000,'invalid-semantic-evidence')
    symbols={}
    for row in result['symbols']:
        require(isinstance(row,dict) and {'id','project','target','configuration','documentation_id','name','signature','kind','evidence'}<=set(row)<=
                    {'id','project','target','configuration','documentation_id','name','signature','kind','evidence','accessibility','test'}
                and row['project'] in success and row['target']==prepared['target'] and row['configuration']==prepared['configuration']
                and text(row['documentation_id']) and row['id']==identifier(row['project'],row['target'],row['configuration'],row['documentation_id'])
                and row['id'] not in symbols and text(row['name']) and text(row['signature']) and row['kind'] in KINDS
                and isinstance(row['evidence'],list) and 0<len(row['evidence'])<=1024,'invalid-semantic-symbol')
        if 'accessibility' in row:require(row['accessibility'] in ('NotApplicable','Private','ProtectedAndInternal','Protected','Internal','ProtectedOrInternal','Public'),'invalid-semantic-accessibility')
        test=row.get('test')
        if test is not None:
            require(isinstance(test,dict) and set(test)=={'framework','full_name','attributes','is_test','is_lifecycle'}
                    and test['framework']=='NUnit' and text(test['full_name']) and isinstance(test['attributes'],list)
                    and len(test['attributes'])<=64 and all(text(a,128) for a in test['attributes'])
                    and type(test['is_test']) is bool and type(test['is_lifecycle']) is bool,'invalid-semantic-test')
        if row['kind']=='project':require(row['documentation_id']=='P:'+row['project'],'invalid-semantic-project-symbol')
        for source in row['evidence']:proof(source,allowed[row['project']])
        symbols[row['id']]=row
    require(all(identifier(p,prepared['target'],prepared['configuration'],'P:'+p) in symbols for p in success),
            'semantic-project-symbol-missing')
    for edge in result['edges']:
        require(isinstance(edge,dict) and set(edge)=={'from','to','kind','evidence'}
                and edge['from'] in symbols and edge['to'] in symbols and edge['kind'] in EDGES,'invalid-semantic-edge')
        proof(edge['evidence'])
        if edge['kind']=='project_reference':
            left,right=symbols[edge['from']],symbols[edge['to']]
            location=models[left['project']]['reference_locations'].get(right['project'])
            require(left['kind']==right['kind']=='project' and location and
                    edge['evidence']=={'path':left['project'],**location},'invalid-semantic-project-reference')
        if edge['kind'] not in ('di_registration','implements_member'):
            require(edge['evidence']['path'] in allowed[symbols[edge['from']]['project']],'invalid-semantic-edge-source')
    for row in result['di']:
        require(isinstance(row,dict) and set(row)=={'caller','name','resolved','service','implementation','evidence'}
                and row['name'] in ('AddScoped','AddSingleton','AddTransient') and type(row['resolved']) is bool
                and all(row[k] is None or row[k] in symbols for k in ('caller','service','implementation'))
                and (row['resolved'] or row['service'] is None and row['implementation'] is None),'invalid-semantic-di')
        proof(row['evidence'])
    return proofs


def graph_seal(store,meta,nodes,edges,*,create=False):
    checksum=digest([meta,nodes,edges])
    from . import read_projection
    try:
        folder,_=read_projection.location(store,create=create)
        key=read_projection.signing_key(folder,create=create)
        return 'hmac:'+hmac.digest(key,('knowledge-semantic-graph-v2\0'+checksum).encode(),'sha256').hex()
    except (OSError,ValueError,TypeError,KnowledgeError):return checksum


def publish(store,snapshot,prepared,result,proofs):
    path=index_path(store);path.parent.mkdir(parents=True,exist_ok=True);safe_path(path.parent)
    key=digest([store.project.identity,prepared['solution'],prepared['configuration'],prepared['target'],prepared.get('workspace_scope','primary'),bool(prepared.get('evaluated'))])
    snapshot_id=digest([key,*token(snapshot)])
    metadata={'version':VERSION,'project':store.project.identity,'solution':prepared['solution'],
              'configuration':prepared['configuration'],'target':prepared['target'],'branch':snapshot['primary_ref'],
              'revision':snapshot['revision'],'snapshot':snapshot['identity'],'compiler':result['compiler'],
              'created_at':now(),'projects':result['projects'],'gaps':prepared['gaps']+result['gaps'],
              'proofs':proofs,'di':result['di'],'unindexed_calls':result['unindexed_calls'],
              'authority':'offline-roslyn-evaluated' if prepared.get('evaluated') else 'offline-roslyn-pilot',
              'workspace_scope':prepared.get('workspace_scope','primary'),'evaluated':prepared.get('evaluated',False),
              'project_reference_evidence':'evaluated-project-file-anchor' if prepared.get('evaluated') else 'declaration-location',
              'complete':not (prepared['gaps'] or result['gaps']),
              'inputs':[{ 'project':p['path'],'assets_hash':p.get('assets_hash'),
                         'packages':[{'package':f['package'],'asset':f['asset'],'sha256':f['sha256']} for f in p.get('reference_files',[])]}
                        for p in prepared['projects']],
              'coverage':{'requested_projects':len({p['path'] for p in prepared['projects']}|{g['project'] for g in prepared['gaps']}),
                          'compiled_projects':len(result['projects'])}}
    nodes=sorted(result['symbols'],key=lambda r:r['id'])
    edges=sorted(result['edges'],key=canonical_json)
    seal=graph_seal(store,metadata,nodes,edges,create=True)
    with closing(sqlite3.connect(path,timeout=.15)) as db:
        db.execute('PRAGMA foreign_keys=ON');db.execute('PRAGMA synchronous=FULL')
        db.executescript('''
            CREATE TABLE IF NOT EXISTS semantic_snapshots(id TEXT PRIMARY KEY,scope TEXT NOT NULL,revision TEXT NOT NULL,
                complete INTEGER NOT NULL,created TEXT NOT NULL,payload TEXT NOT NULL,seal TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS semantic_symbols(snapshot TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,
                PRIMARY KEY(snapshot,id),FOREIGN KEY(snapshot) REFERENCES semantic_snapshots(id) ON DELETE CASCADE);
            CREATE TABLE IF NOT EXISTS semantic_edges(snapshot TEXT NOT NULL,ordinal INTEGER NOT NULL,payload TEXT NOT NULL,
                PRIMARY KEY(snapshot,ordinal),FOREIGN KEY(snapshot) REFERENCES semantic_snapshots(id) ON DELETE CASCADE);
            CREATE INDEX IF NOT EXISTS semantic_snapshot_revision ON semantic_snapshots(revision,scope);
            CREATE INDEX IF NOT EXISTS semantic_symbol_name ON semantic_symbols(snapshot,json_extract(payload,'$.name'));
            CREATE INDEX IF NOT EXISTS semantic_symbol_doc ON semantic_symbols(snapshot,json_extract(payload,'$.documentation_id'));
            CREATE INDEX IF NOT EXISTS semantic_symbol_signature ON semantic_symbols(snapshot,json_extract(payload,'$.signature'));
            CREATE INDEX IF NOT EXISTS semantic_symbol_unqualified ON semantic_symbols(snapshot,replace(json_extract(payload,'$.signature'),'global::',''));
            CREATE INDEX IF NOT EXISTS semantic_edge_from ON semantic_edges(snapshot,json_extract(payload,'$.from'));
            CREATE INDEX IF NOT EXISTS semantic_edge_to ON semantic_edges(snapshot,json_extract(payload,'$.to'));
        ''')
        with db:
            db.execute('BEGIN IMMEDIATE')
            old=db.execute('SELECT complete,payload FROM semantic_snapshots WHERE id=?',(snapshot_id,)).fetchone()
            if old and old[0] and not metadata['complete'] and loads(old[1]).get('evaluated',False)==metadata['evaluated']:return False
            db.execute('DELETE FROM semantic_snapshots WHERE id=?',(snapshot_id,))
            db.execute('INSERT INTO semantic_snapshots VALUES (?,?,?,?,?,?,?)',(snapshot_id,key,snapshot['revision'],
                       int(metadata['complete']),metadata['created_at'],canonical_json(metadata),seal))
            db.executemany('INSERT INTO semantic_symbols VALUES (?,?,?)',((snapshot_id,r['id'],canonical_json(r)) for r in nodes))
            db.executemany('INSERT INTO semantic_edges VALUES (?,?,?)',((snapshot_id,i,canonical_json(r)) for i,r in enumerate(edges)))
            # Retain the most recent previous complete graph after an incomplete
            # rebuild, but keep the derived cache bounded per solution/config.
            prior=db.execute('SELECT id FROM semantic_snapshots WHERE scope=? AND id!=? AND complete=1 ORDER BY created DESC LIMIT 1',
                             (key,snapshot_id)).fetchone() if not metadata['complete'] else None
            db.execute('DELETE FROM semantic_snapshots WHERE scope=? AND id!=? AND id!=?',(key,snapshot_id,prior[0] if prior else ''))
            db.execute('DELETE FROM semantic_snapshots WHERE scope IN (SELECT scope FROM semantic_snapshots GROUP BY scope ORDER BY MAX(created) DESC,scope LIMIT -1 OFFSET 64)')
    return True


def build(store,settings):
    require_maintainer()
    require(isinstance(settings,dict) and not set(settings)-{'solution','configuration','target','analyzer','timeout','evaluated','scope'}
            and isinstance(settings.get('analyzer'),str) and Path(settings['analyzer']).is_absolute(),'invalid-semantic-index-request')
    timeout=settings.get('timeout',600)
    require(type(timeout) is int and 1<=timeout<=1800,'invalid-semantic-timeout')
    kind=settings.get('scope','primary');evaluated=settings.get('evaluated',False)
    require(kind in ('primary','working') and type(evaluated) is bool,'invalid-semantic-scope')
    with store.canonical_connection() as db:snapshot=scope(store,db,kind)
    if snapshot is None:return {'ok':True,'state':'SKIPPED','reason':'verified-primary-snapshot-required','next_action':'/knowledge-update','fallback':FALLBACK}
    prepared=semantic_inputs.prepare(store.project.root,snapshot,settings.get('solution'),settings.get('configuration','Debug'),settings.get('target','net10.0'),evaluated=evaluated,timeout=min(timeout,120))
    prepared.update(workspace_scope=kind,evaluated=evaluated)
    if not prepared['projects']:
        return {'ok':True,'state':'SKIPPED','reason':'no-supported-projects','gaps':prepared['gaps'][:20],'fallback':FALLBACK}
    request={'version':VERSION,'projects':prepared['projects']}
    request['input_id']=digest(request)
    from .semantic_incremental import analyze
    result,reason,incremental=analyze(store,settings['analyzer'],request,prepared,timeout)
    if result is None:
        return {'ok':True,'state':'SKIPPED','reason':reason,'fallback':FALLBACK}
    proofs=validate_output(result,request,prepared)
    if not result['projects']:
        return {'ok':True,'state':'SKIPPED','reason':'no-successful-compilations','gaps':(prepared['gaps']+result['gaps'])[:20],'fallback':FALLBACK}
    with gate(store.project.root,exclusive=True):
        with store.canonical_connection() as db:
            require(token(scope(store,db,kind))==token(snapshot),'semantic-primary-changed-during-analysis')
        if evaluated:
            from .semantic_evaluated import clean
            clean(store.project.root,snapshot['revision'])
        saved=publish(store,snapshot,prepared,result,proofs)
    complete=not (prepared['gaps'] or result['gaps'])
    return {'ok':True,'state':'COMPLETED' if complete else 'PARTIAL','published':saved,
            'solution':prepared['solution'],'configuration':prepared['configuration'],'target':prepared['target'],
            'revision':snapshot['revision'],'compiler':result['compiler'],'projects':len(result['projects']),
            'symbols':len(result['symbols']),'edges':len(result['edges']),'di_observations':len(result['di']),
            'gaps':(prepared['gaps']+result['gaps'])[:20],'gap_count':len(prepared['gaps'])+len(result['gaps']),
            'unindexed_calls':result['unindexed_calls'],'authority':'offline-roslyn-evaluated' if evaluated else 'offline-roslyn-pilot',
            'workspace_scope':kind,'incremental':incremental,'fallback':FALLBACK}


def unavailable(reason):
    return {'ok':True,'result':reason,'partial':True,'symbols':[],'relationships':[],'di':[],'fallback':FALLBACK}


def graph_identity(db,store,path):
    from .physical_snapshot import raw_size
    from .read_snapshot import _CACHE
    cache=_CACHE.get()
    if cache is None:return None,None
    size=raw_size(db)
    # Bound resident decoded graph memory. A larger index is not cached.
    if size>64*1024*1024:return None,None
    try:
        image=db.serialize()
        if len(image)!=size:return None,None
        return cache,(str(path),store.project.identity,hashlib.sha256(image).digest())
    except (AttributeError,sqlite3.Error,MemoryError):return None,None


@measured('semantic_graph_decode')
def verified_graphs(db,store,snapshot,configuration,target,solution,kind):
    rows=db.execute('SELECT id,payload,seal FROM semantic_snapshots WHERE revision=? LIMIT 129',(snapshot['revision'],)).fetchall()
    require(len(rows)<=128,'semantic-index-budget')
    graphs=[]
    for sid,payload,seal in rows:
        meta=loads(payload)
        require(isinstance(meta,dict),'invalid-semantic-index-metadata')
        if (meta.get('project'),meta.get('snapshot'),meta.get('branch'),meta.get('revision'))!=(
                store.project.identity,snapshot['identity'],snapshot['primary_ref'],snapshot['revision']):continue
        if meta.get('workspace_scope','primary')!=kind or meta.get('configuration')!=configuration or meta.get('target')!=target or solution and meta.get('solution')!=solution:continue
        size=sum(db.execute('SELECT coalesce(sum(length(CAST(payload AS BLOB))),0) FROM '+table+' WHERE snapshot=?',(sid,)).fetchone()[0] for table in ('semantic_symbols','semantic_edges'))
        require(size+len(payload.encode())<=2*MAX_OUTPUT,'semantic-index-budget')
        nodes=[loads(p) for p, in db.execute('SELECT payload FROM semantic_symbols WHERE snapshot=? ORDER BY id LIMIT ?',(sid,MAX_NODES+1))]
        edges=[loads(p) for p, in db.execute('SELECT payload FROM semantic_edges WHERE snapshot=? ORDER BY ordinal LIMIT ?',(sid,MAX_EDGES+1))]
        actual=graph_seal(store,meta,nodes,edges) if seal.startswith('hmac:') else digest([meta,nodes,edges])
        require(len(nodes)<=MAX_NODES and len(edges)<=MAX_EDGES and hmac.compare_digest(actual,seal),'semantic-index-integrity-mismatch')
        graphs.append((meta,nodes,edges))
    # Separate published modes. Prefer the evaluated graph for a solution
    # even if partial; a pilot must not hide known gaps in an evaluated build.
    selected={}
    for meta,nodes,edges in graphs:
        rank=(bool(meta.get('evaluated')),bool(meta['complete']),meta['created_at'])
        if meta['solution'] not in selected or rank>selected[meta['solution']][0]:
            selected[meta['solution']]=(rank,(meta,nodes,edges))
    result=[]
    for name,(_,g) in sorted(selected.items()):
        meta,nodes,edges=g
        meta={**meta,'graph_selection':'evaluated-preferred' if meta.get('evaluated') else 'pilot-no-evaluated-graph-for-scope'}
        # Exact lookup index comes only from seal-verified symbol content.
        # Hash-verified reuse avoids re-parsing the graph and does not trust
        # unsealed SQLite expression index pages to decide absence.
        index={}
        for n in nodes:
            for value in {n['id'],n['documentation_id'],n['name'],n['signature'],n['signature'].replace('global::','')}:
                index.setdefault(value,set()).add(n['id'])
        result.append((meta,nodes,edges,index))
    return result


def read_graph(store,snapshot,configuration,target,solution,kind="primary",lookup=None):
    try:
        path=index_path(store)
        if not path.is_file():return [],'semantic-index-unavailable'
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=.15)) as db:
            db.execute('PRAGMA query_only=ON');db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH,MAX_OUTPUT);db.execute('BEGIN')
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='semantic_snapshots'").fetchone():
                return [],'semantic-index-unavailable'
            cache,stamp=graph_identity(db,store,path)
            key=(stamp,token(snapshot),configuration,target,solution,kind)
            if cache is not None and key in cache.semantic:
                graphs=cache.semantic[key]
            else:
                graphs=verified_graphs(db,store,snapshot,configuration,target,solution,kind)
                if cache is not None and stamp is not None:
                    cache.semantic.clear();cache.semantic[key]=graphs
            return [({**meta,**({'_matched_ids':set(index.get(lookup,()))} if lookup is not None else {})},nodes,edges)
                    for meta,nodes,edges,index in graphs],'semantic-index-stale-or-scope-unavailable'
    except (sqlite3.Error,KnowledgeError,ValueError,TypeError,KeyError,MemoryError):
        return [],'semantic-index-invalid'


def query(store,query,*,configuration='Debug',target='net10.0',solution=None,project=None,source_path=None,
          direction='both',depth=2,max_items=20,max_bytes=16000,scope_kind='primary'):
    require(text(query,1024) and configuration in semantic_inputs.CONFIGS and isinstance(target,str)
            and semantic_inputs.TARGET.fullmatch(target) is not None and direction in ('both','incoming','outgoing')
            and type(depth) is int and 0<=depth<=2 and type(max_items) is int and 1<=max_items<=100
            and type(max_bytes) is int and 256<=max_bytes<=1000000
            and scope_kind in ('primary','working') and all(v is None or text(v,512) for v in (solution,project,source_path)),'invalid-semantic-query')
    if not store.path.is_file():return unavailable('knowledge-absent')
    with store.canonical_connection() as db:
        snapshot=scope(store,db,scope_kind)
        if snapshot is None:return unavailable('semantic-primary-refresh-required')
        graphs,reason=read_graph(store,snapshot,configuration,target,solution,scope_kind,lookup=query)
        if not graphs:return unavailable(reason)
        if len(graphs)>1:return {**unavailable('semantic-solution-ambiguous'),'solutions':[g[0]['solution'] for g in graphs][:20]}
        meta,nodes,edges=graphs[0];by_id={n['id']:n for n in nodes}
        # Match exact symbol identities and signatures; simple names can be
        # ambiguous and every matching project/signature remains distinct.
        def match(n):
            return (project is None or n['project']==project) and (source_path is None or
                any(p['path']==source_path for p in n['evidence'])) and query in (
                n['id'],n['documentation_id'],n['name'],n['signature'],n['signature'].replace('global::',''))
        matches=[n['id'] for n in nodes if n['id'] in meta['_matched_ids'] and match(n)]
        result={'ok':True,'result':'matches' if matches else 'semantic-no-match','partial':not meta['complete'],
                'authority':meta['authority'],'graph_selection':meta.get('graph_selection'),'evaluated':bool(meta.get('evaluated')),'workspace_scope':scope_kind,'revision':meta['revision'],'solution':meta['solution'],'configuration':configuration,
                'target':target,'compiler':meta['compiler'],'project_reference_evidence':meta.get('project_reference_evidence','declaration-location'),'coverage':{'projects':meta['projects'][:12],
                'gaps':meta['gaps'][:8],'gap_count':len(meta['gaps']),'scope_complete':meta['complete'],
                'unindexed_calls':meta['unindexed_calls'],'project_coverage':meta.get('coverage'),'absence_not_proven':True},
                'matched_count':len(matches),'symbols':[],'relationships':[],'di':[],'fallback':FALLBACK}
        if len(canonical_json(result).encode())>max_bytes:
            return unavailable('semantic-byte-budget')
        # Source binding for each delivered proof: current sealed scan must
        # still name the exact Git blob and raw SHA-256. The source reader
        # independently verifies all selected immutable bytes below.
        checked={}
        def bind(p):
            path=p['path'];registered=meta['proofs'][path];entry=snapshot['files'].get(path)
            require(entry and (entry.get('primary_blob'),entry.get('hash'))==(registered['blob'],registered['hash']),
                    'semantic-evidence-stale')
            checked[path]=entry
            return {**p,'blob':registered['blob'],'content_hash':registered['hash'],'revision':snapshot['revision']}
        def append(key,row):
            result[key].append(row)
            if len(canonical_json(result).encode())>max_bytes:
                result[key].pop();result['partial']=True;return False
            return True
        outgoing={};incoming={}
        for edge in edges:
            outgoing.setdefault(edge['from'],[]).append(edge);incoming.setdefault(edge['to'],[]).append(edge)
        found=set();queue=deque((i,0) for i in matches);visited=set();seen_edges=set()
        try:
            while queue and len(found)<max_items:
                current,level=queue.popleft()
                if current in visited:continue
                visited.add(current);node=by_id[current]
                if not append('symbols',{**node,'evidence':[bind(p) for p in node['evidence']]}):break
                found.add(current)
                if level>=depth:continue
                links=(outgoing.get(current,[]) if direction!='incoming' else [])+(incoming.get(current,[]) if direction!='outgoing' else [])
                priority={'calls':0,'implements_member':1,'overrides':2,'project_reference':3,'di_registration':4,'implements':5,'inherits':6,'references':7,'declares':8}
                for edge in sorted(links,key=lambda e:priority[e['kind']]):
                    other=edge['to'] if edge['from']==current else edge['from']
                    if other not in visited:queue.append((other,level+1))
                    seen_edges.add(canonical_json(edge))
            if queue or len(found.intersection(matches))<len(matches):result['partial']=True
            for raw in sorted(seen_edges):
                edge=loads(raw)
                if edge['from'] in found and edge['to'] in found:
                    if not append('relationships',{**edge,'evidence':bind(edge['evidence'])}):break
                else:result['partial']=True
            for row in meta['di']:
                if found.intersection([row['caller'],row['service'],row['implementation']]):
                    if not append('di',{**row,'evidence':bind(row['evidence'])}):break
            for path,raw in git.primary_blobs(store.project.root,checked):
                require('sha256:'+hashlib.sha256(raw).hexdigest()==checked[path]['hash'],'semantic-evidence-stale')
            require(snapshot_current(store,snapshot,scope_kind),'semantic-primary-changed-during-read')
        except (KnowledgeError,KeyError,OSError,ValueError,TypeError):
            return unavailable('semantic-index-invalid-or-stale')
        return result


def status(store,revision):
    # Counts only. Never attempt to repair a sidecar from status, nor read graph
    # payloads. The symbol tool performs the full revision/evidence checks.
    try:
        path=index_path(store)
        if not path.is_file():return {'state':'NOT_INDEXED'}
        with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=.15)) as db:
            tables={r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('semantic_snapshots','semantic_navigation_observations')")}
            observations=db.execute('SELECT COUNT(*) FROM semantic_navigation_observations').fetchone()[0] if 'semantic_navigation_observations' in tables else 0
            rows=db.execute("SELECT revision,complete,created,coalesce(json_extract(payload,'$.workspace_scope'),'primary') FROM semantic_snapshots ORDER BY created DESC LIMIT 64").fetchall() if 'semantic_snapshots' in tables else []
        working=[r for r in rows if r[3]=='working'];rows=[r for r in rows if r[3]=='primary'];current=[r for r in rows if r[0]==revision]
        return {'state':'NOT_INDEXED' if not rows else 'STALE' if not current else 'AVAILABLE' if all(r[1] for r in current) else 'PARTIAL',
                'current_scopes':len(current),'cached_scopes_sampled':len(rows),'working_scopes_sampled':len(working),'latest_working_revision':working[0][0] if working else None,'navigation_observations':observations,
                'latest_revision':rows[0][0] if rows else None,'latest_indexed_at':rows[0][2] if rows else None,
                'note':'Derived index; symbol lookup independently verifies the primary snapshot and evidence.'}
    except (KnowledgeError,OSError,sqlite3.Error,ValueError,TypeError):
        return {'state':'INVALID','next_action':'Rebuild the optional semantic index.'}
