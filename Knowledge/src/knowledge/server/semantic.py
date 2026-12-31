"""Server-owned Roslyn indexing and bounded, index-backed graph navigation.

The analyzer receives only immutable Git inputs from a trusted checkout. Its
validated result is a derived graph, never a set of confirmed business facts.
"""
from collections import deque,Counter,defaultdict
from knowledge.shared import semantic_inputs, semantic_contract, semantic_index
from knowledge.shared.util import canonical_json,digest,loads,require,fit_read_response,JsonBudget
from .discovery import source_ref,unchanged
from .domain import integer,bounded_text
from .indexes import insert_rows,placeholders
from .semantic_storage import Encoder,read_graph


def build(config,snapshot):
    root,ref,revision=source_ref({k:config[k] for k in ('root','ref')})
    require(unchanged({'root':str(root),'ref':ref},snapshot),'semantic-primary-refresh-required')
    settings=config.get('semantic');require(isinstance(settings,dict) and set(settings)<={'analyzer','solution','configuration','target','timeout','evaluated'},'semantic-not-configured')
    timeout=integer(settings.get('timeout',600),1,1800);evaluated=settings.get('evaluated',False);require(type(evaluated) is bool,'invalid-semantic-configuration')
    prepared=semantic_inputs.prepare(root,snapshot,settings.get('solution'),settings.get('configuration','Debug'),settings.get('target','net10.0'),evaluated=evaluated,timeout=min(timeout,120))
    require(prepared['projects'],'semantic-no-supported-projects')
    request={'version':semantic_contract.VERSION,'projects':prepared['projects']};request['input_id']=digest(request)
    result,reason=semantic_index.run_analyzer(root,settings.get('analyzer'),request,timeout)
    require(result is not None,reason or 'semantic-analyzer-failed')
    proofs=semantic_contract.validate_output(result,request,prepared)
    require(result['projects'],'semantic-no-successful-compilations')
    require(unchanged({'root':str(root),'ref':ref},snapshot),'semantic-primary-changed-during-analysis')
    if evaluated:
        from knowledge.shared.semantic_evaluated import clean
        clean(root,revision)
    meta={'solution':prepared['solution'],'configuration':prepared['configuration'],'target':prepared['target'],'compiler':result['compiler'],'revision':revision,'identity':snapshot['identity'],'authority':'offline-roslyn-evaluated' if evaluated else 'offline-roslyn-pilot','evaluated':evaluated,'complete':not (prepared['gaps'] or result['gaps']),'gaps':(prepared['gaps']+result['gaps'])[:100],'gap_count':len(prepared['gaps']+result['gaps']),'compiled_project_count':len(result['projects']),'unindexed_calls':result['unindexed_calls']}
    def bind(proof):
        registered=proofs[proof['path']]
        return {**proof,'blob':registered['blob'],'content_hash':registered['hash'],'revision':revision}
    nodes=[{**r,'evidence':[bind(p) for p in r['evidence']]} for r in result['symbols']]
    edges=[{**r,'evidence':bind(r['evidence'])} for r in result['edges']]
    di=list({digest(r):r for r in ({**r,'evidence':bind(r['evidence'])} for r in result['di'])}.values())
    by_id={n['id']:n for n in nodes};counts=defaultdict(Counter);components={};connections={}
    for node in nodes:
        counts[node['project']][node['kind']]+=1
        if node['kind']=='project':components[node['project']]=node
    for edge in edges:
        a,b=by_id[edge['from']]['project'],by_id[edge['to']]['project']
        if a==b or edge['kind']=='declares':continue
        key=(a,b,edge['kind'])
        if key not in connections:connections[key]={'from':a,'to':b,'kind':edge['kind'],'count':0,'evidence':edge['evidence']}
        connections[key]['count']+=1
    meta['components']=[{'project':p,'symbol_counts':dict(counts[p]),'evidence':components[p]['evidence'][:1]} for p in sorted(components)]
    meta['connections']=[connections[k] for k in sorted(connections)[:500]]
    meta['connection_count']=len(connections)
    return meta,nodes,edges,di


def publish(c,pid,result,*,edge_store=None,graph_store=None):
    meta,nodes,edges,di=result
    scope=digest([meta[k] for k in ('solution','configuration','target','evaluated')])
    old=c.execute('SELECT source_identity,metadata,digest FROM kn.semantic_graphs WHERE project_id=? AND scope=?',pid,scope).fetchone()
    if old and old[0]==meta['identity'] and not meta['complete']:
        previous,_=(read_graph(c,pid,scope,old[1],old[2]) if graph_store is None else graph_store.read_previous(c,pid,scope,old[1],old[2]))
        if previous['complete']:return
    # Limit retained configurations; stale scopes are never returned.
    if not old:
        require(c.execute('SELECT COUNT_BIG(*) FROM kn.semantic_graphs WHERE project_id=?',pid).fetchone()[0]<64,'semantic-scope-limit')
    if edge_store is not None:edge_store.clear(c,pid,scope)
    if graph_store is not None:graph_store.clear(c,pid,scope)
    for table in ('semantic_di_links','semantic_di','semantic_edges','semantic_names','semantic_nodes','semantic_files','semantic_graphs'):
        c.execute('DELETE FROM kn.'+table+' WHERE project_id=? AND scope=?',pid,scope)
    encoder=Encoder(meta['revision'])
    graph_raw=encoder.encode(meta,'graph');graph_digest=digest(meta)
    c.execute('INSERT INTO kn.semantic_graphs(project_id,scope,source_identity,metadata,digest,solution_key) VALUES(?,?,?,?,?,?)',pid,scope,meta['identity'],graph_raw if graph_store is None else graph_store.catalog_metadata(graph_raw),graph_digest,digest(meta['solution']))
    insert_rows(c,'semantic_nodes',('project_id','scope','id','payload','digest'),((pid,scope,digest(n['id']),encoder.encode(n,'node'),digest(n)) for n in nodes))
    def names():
        for n in nodes:
            keys={digest(s) for s in (n['id'],n['documentation_id'],n['name'],n['signature'],n['signature'].replace('global::',''))}
            keys.update(digest(['path',p['path']]) for p in n['evidence'])
            if (n.get('test') or {}).get('is_test'):
                keys.add(digest(['nunit-test']));keys.add(digest(n['test']['full_name']))
            yield from ((pid,scope,bytes.fromhex(k),digest(n['id'])) for k in keys)
    insert_rows(c,'semantic_names',('project_id','scope','term','id'),names())
    if edge_store is None:
        insert_rows(c,'semantic_edges',('project_id','scope','ordinal','source_id','target_id','payload','digest'),((pid,scope,i,digest(e['from']),digest(e['to']),encoder.encode(e,'edge'),digest(e)) for i,e in enumerate(edges)))
    else:
        # The experimental FK-backed store needs all referenced files first.
        for e in edges:encoder.proof(e['evidence'])
    insert_rows(c,'semantic_di',('project_id','scope','id','payload'),((pid,scope,digest(r),encoder.encode(r,'di')) for r in di))
    insert_rows(c,'semantic_di_links',('project_id','scope','node','id'),((pid,scope,digest(node),digest(r)) for r in di for node in {r['caller'],r['service'],r['implementation']} if node))
    encoder.publish_files(c,pid,scope)
    if edge_store is not None:edge_store.publish(c,pid,scope,nodes,edges,encoder)
    if graph_store is not None:graph_store.publish(c,pid,scope,graph_raw,graph_digest)


def candidates(c,pid,source,target,configuration,solution):
    sql='SELECT scope,metadata,digest FROM kn.semantic_graphs WHERE project_id=? AND source_identity=? AND target_framework=? AND build_configuration=?'
    args=[pid,source['identity'],target,configuration]
    if solution:
        sql+=' AND solution_key=?'
        args.append(digest(solution))
    return c.execute(sql,*args).fetchall()


def read_candidates(c,pid,source,target,configuration,solution,graph_store,*,header_only):
    if graph_store is not None:
        yield from graph_store.candidates(c,pid,source,target,configuration,solution,header_only=header_only)
    else:
        for sid,raw,hashed in candidates(c,pid,source,target,configuration,solution):
            meta,reader=read_graph(c,pid,sid,raw,hashed)
            yield sid,meta,reader


def ambiguous(result,solutions,max_bytes):
    result={**result,'result':'semantic-solution-ambiguous','solutions':[],
            'solutions_truncated':False}
    tracker=JsonBudget(result,max_bytes)
    for name in sorted(solutions):
        if not tracker.append('solutions',name):
            tracker.set('solutions_truncated',True)
    return fit_read_response(result,max_bytes)


def query(c,pid,source,action,request,*,edge_store=None,graph_store=None):
    max_items=integer(request.get('max_items',20),1,100);max_bytes=integer(request.get('max_bytes',16000),1024,65536)
    depth=integer(request.get('depth',2),0,4 if action=='impact' else 2)
    direction=request.get('direction','incoming' if action=='impact' else 'both');require(direction in ('both','incoming','outgoing'),'invalid-semantic-direction')
    require(request.get('scope','primary')=='primary' and not request.get('base') and not request.get('head') and not request.get('compare_providers'),'unsupported-semantic-scope')
    target=request.get('target','net10.0');configuration=request.get('configuration','Debug');solution=request.get('solution')
    def unavailable(reason):return {'ok':True,'result':reason,'partial':True,'symbols':[],'relationships':[],'di':[],'absence_not_proven':True}
    if source.get('state')!='captured':return unavailable('semantic-primary-refresh-required')
    graphs=[]
    for sid,m,reader in read_candidates(c,pid,source,target,configuration,solution,graph_store,header_only=True):
        if m['target']==target and m['configuration']==configuration and (not solution or m['solution']==solution):graphs.append((sid,m,reader))
    if not graphs:return unavailable('semantic-index-stale-or-scope-unavailable')
    if len({m['solution'] for _,m,_ in graphs})>1:return ambiguous(unavailable('semantic-solution-ambiguous'),{m['solution'] for _,m,_ in graphs},max_bytes)
    scope,meta,reader=max(graphs,key=lambda g:(g[1]['evaluated'],g[1]['complete']))
    q=request.get('query');paths=request.get('source_paths') or []
    require(isinstance(paths,list) and len(paths)<=32,'invalid-source-path-hints')
    keys=[digest(['path',bounded_text(p,512).split('#L',1)[0]]) for p in paths]
    if q:keys.append(digest(bounded_text(q,1024)))
    if action=='tests' and not keys:keys=[digest(['nunit-test'])]
    require(keys,'invalid-semantic-query')
    roots_project=request.get('project')
    roots_path=request.get('source_path')
    sql=('SELECT DISTINCT TOP (?) n.id FROM kn.semantic_names n '
         'WHERE n.project_id=? AND n.scope=? AND n.term IN ('+placeholders(len(keys))+')')
    args=[201,pid,scope,*(bytes.fromhex(k) for k in keys)]
    # Narrow the root candidates before TOP. Keep traversal of neighbors across
    # project/file boundaries; the same path digest is indexed at publication.
    if roots_path:
        roots_path=bounded_text(roots_path,4096)
        sql+=(' AND EXISTS (SELECT 1 FROM kn.semantic_names p WHERE p.project_id=n.project_id '
              'AND p.scope=n.scope AND p.id=n.id AND p.term=?)')
        args.append(bytes.fromhex(digest(['path',roots_path])))
    if roots_project:
        roots_project=bounded_text(roots_project,4096)
        # OPENJSON WITH avoids JSON_VALUE's 4000-character scalar limit.
        # Compare using a binary collation and byte length (SQL equality pads
        # trailing spaces). The decoded object is still integrity checked.
        sql+=(" AND EXISTS (SELECT 1 FROM kn.semantic_nodes s CROSS APPLY OPENJSON(s.payload) "
              "WITH (project_path nvarchar(max) '$.project') j "
              "WHERE s.project_id=n.project_id AND s.scope=n.scope AND s.id=n.id "
              "AND j.project_path COLLATE Latin1_General_100_BIN2=CONVERT(nvarchar(max),?) COLLATE Latin1_General_100_BIN2 "
              "AND DATALENGTH(j.project_path)=DATALENGTH(CONVERT(nvarchar(max),?)))")
        args.extend((roots_project,roots_project))
    rows=c.execute(sql+' ORDER BY n.id',*args).fetchall()
    roots=[i for i, in rows];truncated=len(roots)>200;queue=deque((i,0) for i in roots[:200]);seen=set();found={};relations={};discovered=set(roots)
    output={'ok':True,'result':'matches' if roots else 'semantic-no-match','partial':not meta['complete'] or truncated,'authority':meta['authority'],'revision':meta['revision'],'solution':meta['solution'],'configuration':configuration,'target':target,'compiler':meta['compiler'],'coverage':{'gap_count':meta['gap_count'],'gaps':meta['gaps'][:8],'unindexed_calls':meta['unindexed_calls'],'absence_not_proven':True},'symbols':[],'relationships':[],'di':[]}
    budget=JsonBudget(output,max_bytes)
    def append(key,value):
        if budget.append(key,value):return True
        budget.set('partial',True);return False
    withheld=False
    # Fetch one BFS layer at a time; per-node TOP limits still apply.
    while queue and len(found)<max_items and len(seen)<250:
        level=queue[0][1];layer=[]
        while queue and queue[0][1]==level and len(seen)<250 and len(layer)<32:
            i,_=queue.popleft()
            if i not in seen:seen.add(i);layer.append(i)
        if not layer:continue
        material=c.execute('SELECT id,payload,digest FROM kn.semantic_nodes WHERE project_id=? AND scope=? AND id IN ('+placeholders(len(layer))+')',pid,scope,*layer).fetchall()
        require(len(material)==len(layer),'semantic-index-integrity-failure')
        decoded=reader.decode_many([(raw,hashed) for _,raw,hashed in material],'node')
        by_id={row[0]:node for row,node in zip(material,decoded)}
        expandable=[]
        for i in layer:
            if len(found)>=max_items:
                budget.set('partial',True);break
            node=by_id[i]
            if level==0 and ((request.get('project') and node['project']!=request['project']) or (request.get('source_path') and not any(p['path']==request['source_path'] for p in node['evidence']))):continue
            if action!='tests' or (node.get('test') or {}).get('is_test'):
                if not append('symbols',node):
                    withheld=True;continue
                found[i]=node
            if level<depth:expandable.append(i)
        if not expandable:continue
        grouped=defaultdict(list)
        for column,other in (('source_id','target_id'),('target_id','source_id')):
            if column=='source_id' and direction=='incoming' or column=='target_id' and direction=='outgoing':continue
            # OUTER APPLY is unnecessary: nodes without edges have no results.
            # OPENJSON supplies the ordered bounded frontier; TOP uses each
            # directional edge index rather than ranking the entire graph.
            sql=("SELECT f.value,e.ordinal,e."+other+",e.payload,e.digest FROM OPENJSON(?) f CROSS APPLY "
                 "(SELECT TOP (101) ordinal,"+other+",payload,digest FROM kn.semantic_edges WHERE project_id=? AND scope=? AND "+column+"=CONVERT(char(64),f.value) ORDER BY ordinal) e ORDER BY CONVERT(int,f.[key]),e.ordinal")
            material=(c.execute(sql,canonical_json(expandable),pid,scope).fetchall()
                      if edge_store is None else edge_store.frontier(c,pid,scope,expandable,column,other))
            by_node=defaultdict(list)
            for i,ordinal,j,raw,hashed in material:by_node[i].append((ordinal,j,raw,hashed))
            for i in expandable:
                rows=by_node[i]
                if len(rows)>100:budget.set('partial',True)
                rows=rows[:100]
                grouped[i].extend(rows)
        unique={ordinal:(raw,hashed) for rows in grouped.values() for ordinal,_,raw,hashed in rows}
        decoded=(reader.decode_many(unique.values(),'edge') if edge_store is None
                 else edge_store.decode(reader,unique.values()))
        edge_by_id=dict(zip(unique,decoded))
        for i in expandable:
            for ordinal,j,_,_ in grouped[i]:
                relations[ordinal]=edge_by_id[ordinal]
                if j not in discovered and len(discovered)<500:
                    discovered.add(j);queue.append((j,level+1))
                elif j not in discovered:budget.set('partial',True)
    if queue:budget.set('partial',True)
    for e in relations.values():
        if digest(e['from']) in found and digest(e['to']) in found:append('relationships',e)
        else:budget.set('partial',True)
    if found:
        rows=c.execute('SELECT TOP (101) d.payload,d.id FROM kn.semantic_di d WHERE d.project_id=? AND d.scope=? AND EXISTS (SELECT 1 FROM kn.semantic_di_links l WHERE l.project_id=d.project_id AND l.scope=d.scope AND l.id=d.id AND l.node IN ('+placeholders(len(found))+')) ORDER BY d.id',pid,scope,*found).fetchall()
        if len(rows)>100:budget.set('partial',True)
        for value in reader.decode_many(rows[:100],'di'):append('di',value)
    if not output['symbols']:
        if withheld:
            output.update(result='semantic-response-budget-exceeded',next_action='Increase max_bytes or refine the semantic query.')
            if len(canonical_json(output).encode())>max_bytes:
                return {**unavailable('semantic-response-budget-exceeded'),'next_action':'Increase max_bytes or refine the semantic query.'}
        else:output['result']='semantic-no-match'
    return fit_read_response(output,max_bytes)


def architecture(c,pid,source,request,*,graph_store=None):
    require(request.get('scope','primary')=='primary','unsupported-semantic-scope')
    query=request.get('query','');require(isinstance(query,str) and len(query)<=1024,'invalid-architecture-query')
    limit=integer(request.get('max_items',30),1,100);budget=integer(request.get('max_bytes',24000),1024,65536)
    target=request.get('target','net10.0');config=request.get('configuration','Debug');solution=request.get('solution')
    result={'ok':True,'result':'semantic-index-stale-or-scope-unavailable','partial':True,'components':[],'relationships':[],'absence_not_proven':True}
    if source.get('state')!='captured':return result
    graphs=[]
    for _,m,_ in read_candidates(c,pid,source,target,config,solution,graph_store,header_only=False):
        if m['target']==target and m['configuration']==config and (not solution or m['solution']==solution):graphs.append(m)
    if not graphs:return result
    if len({m['solution'] for m in graphs})>1:return ambiguous(result,{m['solution'] for m in graphs},budget)
    meta=max(graphs,key=lambda m:(m['evaluated'],m['complete']))
    if 'components' not in meta:return {**result,'result':'semantic-refresh-required'}
    result.update(result='architecture',authority=meta['authority'],revision=meta['revision'],solution=meta['solution'],gap_count=meta['gap_count'],connection_count=meta.get('connection_count',len(meta.get('connections',[]))))
    append=JsonBudget(result,budget).append
    selected=set()
    for item in meta['components']:
        if query and query.casefold() not in item['project'].casefold():continue
        if len(selected)>=limit:break
        if append('components',item):selected.add(item['project'])
    for edge in meta.get('connections',[]):
        if edge['from'] in selected and edge['to'] in selected and len(result['relationships'])<limit:append('relationships',edge)
    return fit_read_response(result,budget)
