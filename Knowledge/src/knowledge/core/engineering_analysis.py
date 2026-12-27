"""K18 impact and K19 NUnit knowledge over the verified semantic snapshot.

Static paths are conservative candidates, not execution coverage. Test XML is
stored as a scoped observation and never promoted to a compiler/canonical claim.
"""
from collections import defaultdict,deque
from decimal import Decimal,InvalidOperation
import hashlib
import re
from pathlib import Path
import xml.etree.ElementTree as ET
from . import semantic_index as sem, engineering_records as er, discovery_source as git
from .project import safe_path
from . import nunit_identity as ni
from .access import require_maintainer
from .util import canonical_json,digest,require,KnowledgeError

MAX_VISITED=2048
CALL_EDGES={'calls','references','implements_member','overrides','inherits','implements','di_registration'}


def graph(store,db,configuration,target,solution,kind):
    require(configuration in ('Debug','Release') and isinstance(target,str) and sem.semantic_inputs.TARGET.fullmatch(target)
            and (solution is None or er.path_valid(solution)) and kind in ('primary','working'),'invalid-engineering-graph-scope')
    snap=sem.scope(store,db,kind)
    if snap is None:return None,None,'semantic-primary-refresh-required'
    graphs,reason=sem.read_graph(store,snap,configuration,target,solution,kind)
    if len(graphs)!=1:return snap,None,'semantic-solution-ambiguous' if graphs else reason
    return snap,graphs[0],None


def unavailable(reason,field):return {'ok':True,'result':reason,'partial':True,field:[],'fallback':sem.FALLBACK,'absence_not_proven':True}


def unavailable_impact(reason, paths, max_bytes):
    """Reserve room for the reason and path count before echoing paths."""
    result = {**unavailable(reason, 'affected'),
              'requested_path_count': len(paths), 'requested_paths': []}
    # The explanatory note is optional at small budgets; keep the reason,
    # conservative authority and fallback tool whenever they fit.
    if len(canonical_json(result).encode()) > max_bytes:
        result['fallback'] = {key: sem.FALLBACK[key] for key in ('tool', 'coverage')}
    if len(canonical_json(result).encode()) > max_bytes:
        del result['fallback']
    for path in sorted(paths)[:128]:
        result['requested_paths'].append(path)
        if len(canonical_json(result).encode()) > max_bytes:
            result['requested_paths'].pop()
            break
    return result


def matches(n,q):
    return q in (n['id'],n['documentation_id'],n['name'],n['signature'],n['signature'].replace('global::',''))


def verify(store,snap,meta,nodes,edges,kind):
    needed={}
    for p in [p for n in nodes for p in n['evidence']]+[e['evidence'] for e in edges]:
        path=p['path'];registered=meta['proofs'][path];entry=snap['files'].get(path)
        require(entry and (entry['primary_blob'],entry['hash'])==(registered['blob'],registered['hash']),'semantic-evidence-stale')
        needed[path]=entry
    for p,raw in git.primary_blobs(store.project.root,needed):
        require('sha256:'+hashlib.sha256(raw).hexdigest()==needed[p]['hash'],'semantic-evidence-stale')
    require(sem.snapshot_current(store,snap,kind),'semantic-snapshot-changed-during-analysis')


def bind(meta,node):
    return {**node,'evidence':[{**p,'content_hash':meta['proofs'][p['path']]['hash'],'blob':meta['proofs'][p['path']]['blob'],'revision':meta['revision']} for p in node['evidence']]}


def inbound(nodes,edges,seeds,depth):
    by_id={n['id']:n for n in nodes};incoming=defaultdict(list);children=defaultdict(list);related=defaultdict(list);fixture_owners=defaultdict(list)
    for e in edges:
        if e['kind'] in CALL_EDGES:incoming[e['to']].append((e['from'],e))
        if e['kind']=='declares':
            children[e['from']].append((e['to'],e))
            # A change reachable from NUnit lifecycle code also affects the
            # declaring fixture, its derived fixtures and their test methods.
            # Use actual compiler edges, so each hop retains source evidence.
            if (by_id[e['to']].get('test') or {}).get('is_lifecycle'):
                fixture_owners[e['to']].append((e['from'],e))
        # Calls through a public interface may dispatch to an implementation.
        # Inverse direction is conservative and never proves actual dispatch.
        if e['kind'] in ('implements_member','overrides','implements','di_registration'):
            related[e['from']].append((e['to'],e))
    initial=sorted(seeds)[:MAX_VISITED];scheduled=set(initial);queue=deque((i,0,[]) for i in initial);visited={};proofs=[];truncated=len(seeds)>len(initial)
    while queue and len(visited)<MAX_VISITED:
        i,d,path=queue.popleft()
        if i in visited:continue
        visited[i]={'distance':d,'path':path}
        if d>=depth:
            if any(j not in visited for j,_ in incoming[i]+related[i]+children[i]+fixture_owners[i]):truncated=True
            continue
        links=incoming[i]+related[i]+fixture_owners[i]
        if by_id[i]['kind'] in ('class','struct','record','record_struct','interface','enum','delegate','project'):links+=children[i]
        for j,e in sorted(links,key=lambda v:(v[0],v[1]['kind'])):
            if j in scheduled:continue
            if len(scheduled)>=MAX_VISITED:truncated=True;continue
            scheduled.add(j);proofs.append(e);queue.append((j,d+1,[*path,{'from':e['from'],'to':e['to'],'kind':e['kind'],'direction':'incoming' if e['to']==i else 'outgoing','evidence':e['evidence']}]))
    return visited,proofs,truncated or bool(queue)


def changed_paths(root,base,head):
    require(er.revision(base) and er.revision(head),'impact-exact-commit-required')
    for rev in (base,head):require(git.git(root,'rev-parse','--verify',rev+'^{commit}',required=True)==rev,'impact-invalid-commit')
    result=git.git_process(root,'diff','--name-only','-z','--no-renames',base,head,'--')
    require(result.returncode==0,'impact-git-diff-failed')
    paths=sorted(set(result.stdout.decode('utf-8').split('\0'))-{''});require(len(paths)<=2000,'impact-path-budget');return paths


def affected_projects(by_id, edges, seeds, visited, proofs, depth):
    # Project reference graph is separate from call paths; direct/indirect
    # project consumers are conservative when a single method changes.
    owners={by_id[i]['project'] for i in seeds};project_queue=deque((p,0) for p in sorted(owners));project_depth={}
    consumers=defaultdict(list)
    for e in edges:
        if e['kind']=='project_reference':consumers[by_id[e['to']]['project']].append((by_id[e['from']]['project'],e))
    while project_queue and len(project_depth)<MAX_VISITED:
        p,d=project_queue.popleft()
        if p in project_depth:continue
        project_depth[p]=d
        if d<depth:
            for consumer,e in consumers[p]:proofs.append(e);project_queue.append((consumer,d+1))
    for i,v in visited.items():project_depth[by_id[i]['project']]=min(project_depth.get(by_id[i]['project'],v['distance']),v['distance'])
    return project_depth



def linked_requirements(store, db, meta, visited, paths, scope_kind, configuration, target):
    rules=[];decisions=[];stale_links=0
    if scope_kind=='primary':
        resolver=er.Resolver(store,db)
        links=[r for r in er.latest(db,'trace').values() if r['data']['status']=='active']
        reached=set();seen=set()
        # Expand reviewed current links from affected symbols/sources to rules,
        # Confluence and decisions; stale links never authorize traversal.
        for hop in range(3):
            next_reached=set()
            for row in links:
                if row['id'] in seen:continue
                data=row['data'];ends=(data['from'],data['to'])
                relevant=any(er.digest(e) in reached or (hop==0 and (e.get('id') in visited or e.get('path') in paths)) for e in ends)
                if not relevant:continue
                seen.add(row['id'])
                left,right,current=er.trace_states(resolver,data)
                if not er.in_build_scope(data,left,right,configuration,target,meta['solution']):continue
                if not current or right['state']!='current':stale_links+=1;continue
                for e in ends:
                    if e['kind'] in ('confluence','claim','decision'):
                        next_reached.add(er.digest(e))
                        (decisions if e['kind']=='decision' else rules).append({'link':row['id'],'relation':data['relation'],'requirement':resolver.resolve(e)})
            if not next_reached-reached:break
            reached|=next_reached
    return rules,decisions,stale_links



def impact(store,query=None,source_paths=None,base=None,head=None,*,configuration='Debug',target='net10.0',solution=None,
           scope_kind='primary',depth=4,max_items=30,max_bytes=24000):
    require((query is None or sem.text(query,1024)) and (source_paths is None or isinstance(source_paths,list) and len(source_paths)<=128 and all(er.path_valid(p) for p in source_paths))
            and (base is None)==(head is None) and (query or source_paths or base) and type(depth) is int and 1<=depth<=8,'invalid-impact-query')
    er.validate_budget(max_items, max_bytes)
    paths=set(source_paths or [])
    if not store.path.is_file():
        return unavailable_impact('knowledge-absent', paths, max_bytes)

    if base:paths.update(changed_paths(store.project.root,base,head))
    with store.canonical_connection() as db:
        snap,g,reason=graph(store,db,configuration,target,solution,scope_kind)
        if g is None:return unavailable_impact(reason, paths, max_bytes)
        meta,nodes,edges=g;by_id={n['id']:n for n in nodes};projects={n['project']:n['id'] for n in nodes if n['kind']=='project'}
        seeds={n['id'] for n in nodes if (query and matches(n,query)) or any(p['path'] in paths for p in n['evidence'])}
        covered={p['path'] for i in seeds for p in by_id[i]['evidence']};missing=sorted(paths-covered)
        visited,proofs,truncated=inbound(nodes,edges,seeds,depth)
        project_depth=affected_projects(by_id,edges,seeds,visited,proofs,depth)
        ids=sorted(visited,key=lambda i:(visited[i]['distance'],i))
        rules,decisions,stale_links=linked_requirements(store,db,meta,visited,paths,scope_kind,configuration,target)
        # Only return verified source evidence. Limit actual delivered paths;
        # traversal through unreturned nodes is still described as conservative.
        try:verify(store,snap,meta,[by_id[i] for i in set(ids)|{projects[p] for p in project_depth if p in projects}],proofs,scope_kind)
        except (KnowledgeError,ValueError,TypeError,KeyError,OSError):return unavailable_impact('semantic-index-invalid-or-stale', paths, max_bytes)
        tests=[{'symbol_id':i,'name':by_id[i]['test']['full_name'],'distance':visited[i]['distance'],'reason':'static-dependency-path','execution_coverage':False} for i in ids if (by_id[i].get('test') or {}).get('is_test')]
        contracts=[i for i in ids if by_id[i].get('accessibility') in ('Public','Protected','ProtectedOrInternal') or by_id[i]['kind']=='interface']
        result={'ok':True,'result':'impact' if seeds else 'impact-unmapped','authority':'conservative-static-roslyn-impact','graph_authority':meta['authority'],'graph_selection':meta.get('graph_selection'),'evaluated':bool(meta.get('evaluated')),'revision':meta['revision'],'workspace_scope':scope_kind,'configuration':configuration,'target':target,'solution':meta['solution'],
                'partial':not meta['complete'] or truncated or bool(missing) or not seeds or bool(base and meta['revision'] not in (base,head)),'absence_not_proven':True,
                'seed_count':len(seeds),'unmapped_paths':missing[:64],'unmapped_path_count':len(missing),'diff':{'base':base,'head':head,'indexed_side':'base' if meta['revision']==base else 'head' if meta['revision']==head else 'neither'} if base else None,
                'affected_projects':[{'project':p,'distance':d,'classification':'changed-project' if d==0 else 'direct-project-consumer' if d==1 else 'indirect-project-consumer'} for p,d in sorted(project_depth.items(),key=lambda x:(x[1],x[0]))][:max_items],
                'public_contracts':contracts[:max_items],'required_test_candidates':tests[:max_items],'business_rules':rules[:max_items],'decisions':decisions[:max_items],
                'coverage':{'project_gaps':meta['gaps'][:8],'unindexed_calls':meta['unindexed_calls'],'stale_trace_links':stale_links,'accessibility_available':all('accessibility' in n for n in nodes),'runtime_coverage_verified':False},
                'unknowns':['dynamic/reflection/runtime dispatch','external consumers and runtime configuration','missing graph projects or unmapped sources','static test dependency is not execution coverage']}
        for section in ('business_rules','decisions','required_test_candidates','public_contracts','affected_projects'):
            while result[section] and len(canonical_json(result).encode())>max_bytes*2//3:result[section].pop();result['partial']=True
        rows=[{**bind(meta,by_id[i]),**visited[i],'classification':'changed-seed' if i in seeds else 'direct' if visited[i]['distance']==1 else 'indirect'} for i in ids]
        return er.bounded(result,'affected',rows,max_items,max_bytes)


def parse_nunit(raw):
    require(len(raw)<=32*1024*1024 and b'\x00' not in raw and not re.search(br'<!\s*(DOCTYPE|ENTITY)',raw,re.I),'invalid-nunit-xml')
    try:root=ET.fromstring(raw)
    except ET.ParseError as exc:raise KnowledgeError('invalid-nunit-xml') from exc
    require(root.tag=='test-run','nunit3-test-run-required')
    cases=[]
    for i,node in enumerate(root.iter('test-case')):
        require(i<10000,'nunit-test-case-budget')
        name=node.get('fullname');result=node.get('result')
        require(er.string(name,2048) and result in ('Passed','Failed','Skipped','Inconclusive'),'invalid-nunit-test-case')
        method=(node.get('classname','')+'.'+node.get('methodname','')) if node.get('classname') and node.get('methodname') else None
        duration=None
        if node.get('duration') is not None:
            try:
                value=Decimal(node.get('duration'));require(value.is_finite() and 0<=value<=86400,'invalid-nunit-duration');duration=int(value*1000)
            except InvalidOperation as exc:raise KnowledgeError('invalid-nunit-duration') from exc
        cases.append({'id':digest([i,name,method]),'fullname':name,'method':method,'result':result,'duration_ms':duration})
    require(cases,'nunit-no-test-cases')
    return cases,root.get('end-time') or root.get('start-time')


def import_results(store,path,revision,solution,configuration,target):
    require_maintainer();require(er.revision(revision) and er.scope_shape({'solution':solution,'configuration':configuration,'target':target}),'invalid-test-run-scope')
    require(git.git(store.project.root,'rev-parse','--verify',revision+'^{commit}',required=True)==revision,'test-run-commit-unavailable')
    p=safe_path(Path(path).absolute());require(p.is_file() and p.stat().st_size<=32*1024*1024,'nunit-artifact-unavailable')
    with p.open('rb') as f:raw=f.read(32*1024*1024+1)
    cases,reported_at=parse_nunit(raw);hashed=hashlib.sha256(raw).hexdigest()
    from .operations import reject_secrets
    for case in cases:reject_secrets(case['fullname'])
    record={'artifact_hash':hashed,'revision':revision,'solution':solution,'configuration':configuration,'target':target,
            'reported_at':reported_at,'cases':cases,'authority':'operator-provided-nunit-xml'}
    identifier=digest([store.project.identity,hashed,revision,solution,configuration,target])
    with store.connection(True) as db:
        from .repository_binding import guard
        guard(store,db);old=er.latest(db,'run').get(identifier)
        if old:require(old['data']==record,'test-run-identity-conflict')
        else:er.save(db,'run',identifier,0,record)
    return {'ok':True,'state':'EXISTING' if old else 'IMPORTED','run':identifier,'cases':len(cases),'revision':revision,'execution_independently_verified':False}


method_name=ni.method_name


def test_histories(store, db, meta, runs, by_name, scope_kind, query, max_items):
    histories=defaultdict(list);unmapped=0;observations=[]
    # A reviewed choice never turns an ambiguous name into a unique XML
    # mapping. Surface it alongside the unresolved inventory observation.
    manual=defaultdict(list);resolver=er.Resolver(store,db)
    if scope_kind=='primary':
        for row in er.latest(db,'trace').values():
            d=row['data']
            if d['status']!='active' or 'test_mapping' not in d or not all(d['from'].get(k)==meta[k] for k in ni.SCOPE):continue
            left,right,current=er.trace_states(resolver,d);m=resolver.test_mapping(d,left,right)
            if current and m and m['kind']=='operator-reviewed':
                manual[d['to']['run'],d['to']['case']].append({'link':row['id'],**m})
    for run in sorted(runs,key=lambda r:r['created_at']):
        data=run['data']
        if data['solution']!=meta['solution']:continue
        for case in data['cases']:
            ids=by_name.get(method_name(case),[]);mapped=ni.mapping(by_name,case)
            observation={'run':run['id'],'revision':data['revision'],'case':case,'observed_at':run['created_at'],'current':data['revision']==meta['revision'],'mapping':mapped['kind']}
            if not mapped['unique']:
                unmapped+=1;choices=manual[run['id'],case['id']]
                if len(observations)<max_items and (not query or query.casefold() in case['fullname'].casefold()):observations.append({**observation,'same_revision':observation['current'],'current':False,'operator_choices':choices})
                for choice in choices:histories[choice['symbol_id']].append({**observation,'mapping':'operator-reviewed','mapping_review':choice})
                continue
            histories[ids[0]].append(observation)
    return histories,unmapped,observations



class FixtureIndex:
    """Declaration, inheritance and dependency edges for NUnit fixture inspection."""

    def __init__(self, edges):
        self.children=defaultdict(list);self.parents={};self.dependencies=defaultdict(list);self.dependency_edges=defaultdict(list);self.bases=defaultdict(list);self.declaration_edges={};self.inheritance_edges=defaultdict(list)
        for e in edges:
            if e['kind']=='declares':self.children[e['from']].append(e['to']);self.parents[e['to']]=e['from'];self.declaration_edges[e['to']]=e
            elif e['kind'] in CALL_EDGES:
                self.dependencies[e['from']].append(e['to']);self.dependency_edges[e['from']].append(e)
                if e['kind']=='inherits':self.bases[e['from']].append(e['to']);self.inheritance_edges[e['from']].append(e)

    def inspect(self, i, by_id):
        fixture=set();queue=deque([self.parents[i]] if i in self.parents else [])
        while queue and len(fixture)<64:
            k=queue.popleft()
            if k in fixture:continue
            fixture.add(k);queue.extend(self.bases[k])
        truncated=bool(queue)
        lifecycle=sorted({j for k in fixture for j in self.children[k] if (by_id[j].get('test') or {}).get('is_lifecycle')})
        deps=sorted(set(self.dependencies[i]+[k for j in lifecycle for k in self.dependencies[j]]))[:64]
        verified_ids=[i,*lifecycle,*deps,*fixture]
        selected_edges=[self.declaration_edges[j] for j in [i,*lifecycle] if j in self.declaration_edges]
        selected_edges.extend(e for j in fixture for e in self.inheritance_edges[j] if e['to'] in fixture)
        selected_edges.extend(e for j in [i,*lifecycle] for e in self.dependency_edges[j] if e['to'] in deps)
        return lifecycle,deps,verified_ids,selected_edges,truncated


def describe_tests(meta, by_id, selected, visited, histories, fixture_index, max_items, truncated):
    rows=[];verify_nodes={i:by_id[i] for i in visited};selected_edges=[]
    for node in selected[:max_items]:
        i=node['id'];history=histories[i];same=defaultdict(set)
        for h in history:
            if h['current'] and h['mapping']=='unique-static-method-name':same[h['case']['fullname']].add(h['case']['result'])
        possible=any({'Passed','Failed'}<=v for v in same.values())
        lifecycle,deps,verified_ids,edges,fixture_truncated=fixture_index.inspect(i,by_id)
        truncated=truncated or fixture_truncated
        verify_nodes.update((j,by_id[j]) for j in verified_ids)
        selected_edges.extend(edges)
        rows.append({'test':bind(meta,node),'static_dependencies':[bind(meta,by_id[j]) for j in deps],
                     'fixture_lifecycle':[bind(meta,by_id[j]) for j in lifecycle],'impact_path':visited.get(i,{}).get('path',[]),
                     'history':history[-20:],'history_count':len(history),'potential_flaky':possible,'flaky_basis':'mixed pass/fail for the same case at this revision and compilation scope','execution_coverage_verified':False})
    return rows,verify_nodes,selected_edges,truncated


def test_knowledge(store,query='',*,configuration='Debug',target='net10.0',solution=None,scope_kind='primary',max_items=20,max_bytes=16000):
    require(isinstance(query,str) and len(query)<=1024,'invalid-test-query')
    if not store.path.is_file():return unavailable('knowledge-absent','tests')
    with store.canonical_connection() as db:
        snap,g,reason=graph(store,db,configuration,target,solution,scope_kind)
        runs=[row for row in er.latest(db,'run').values() if row['data']['configuration']==configuration and row['data']['target']==target and (solution is None or row['data']['solution']==solution)]
        if g is None:
            # Results remain available historically without a semantic graph.
            rows=[{'run':r['id'],'revision':r['data']['revision'],'solution':r['data']['solution'],'case':c,'mapped':False,'current':False}
                  for r in runs for c in r['data']['cases'] if not query or query.casefold() in c['fullname'].casefold()]
            return er.bounded({**unavailable(reason,'tests'),'result_authority':'operator-provided-nunit-xml'},'observations',rows,max_items,max_bytes)
        meta,nodes,edges=g;by_id={n['id']:n for n in nodes};all_tests=[n for n in nodes if (n.get('test') or {}).get('is_test')];by_name=ni.index(all_tests)
        seeds={n['id'] for n in nodes if query and matches(n,query)}
        visited,proofs,truncated=inbound(nodes,edges,seeds,6) if seeds else ({},[],False)
        selected=[n for n in all_tests if not query or query.casefold() in n['test']['full_name'].casefold() or n['id'] in visited]
        histories,unmapped,observations=test_histories(store,db,meta,runs,by_name,scope_kind,query,max_items)
        fixture_index=FixtureIndex(edges)
        rows,verify_nodes,selected_edges,truncated=describe_tests(meta,by_id,selected,visited,histories,fixture_index,max_items,truncated)
        try:verify(store,snap,meta,list(verify_nodes.values()),proofs+selected_edges,scope_kind)
        except (KnowledgeError,ValueError,TypeError,KeyError,OSError):return unavailable('semantic-index-invalid-or-stale','tests')
        return er.bounded({'ok':True,'result':'test-knowledge','graph_authority':meta['authority'],'graph_selection':meta.get('graph_selection'),'evaluated':bool(meta.get('evaluated')),'revision':meta['revision'],'workspace_scope':scope_kind,'solution':meta['solution'],
                           'partial':not meta['complete'] or truncated or len(selected)>max_items,'static_test_inventory_count':len(all_tests),'test_attribute_metadata_available':all('test' in n for n in nodes),
                           'unmapped_or_ambiguous_test_results':unmapped,'unmapped_observations':observations,'result_authority':'operator-provided-nunit-xml','absence_not_proven':True,'execution_coverage_verified':False},'tests',rows,max_items,max_bytes)
