"""J05-J08 SQL Server qualification, on a dedicated empty disposable DB.

Results are hypotheses on synthetic data, not authorization to change production
DDL. Run with KNOWLEDGE_TEST_MSSQL_PROTOTYPE. Never point at an existing DB.
"""
import os
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import tempfile
import uuid
from pathlib import Path
from knowledge.server.source_checkpoint import Checkpoint
from knowledge.server.discovery import scan
from statistics import median
from time import perf_counter
from unittest import TestCase
from unittest.mock import patch
from knowledge.server import semantic, engineering, diagnostics, source_storage
from knowledge.server.mssql import SqlServer
from benchmark_safety import require_empty_database,require_checks
from knowledge.server.semantic_storage import Reader
from knowledge.shared import lifecycle as life
from knowledge.shared.semantic_contract import identifier
from knowledge.shared.util import canonical_json, digest, loads, KnowledgeError
from storage_prototype import TypedEdges, SplitGraph, install, publish_reviews, reviews, graph_parts, graph_join, graph_header
from server_fixtures import addition, record_addition, fixture, git
from server_document_fixture import document
from test_server_storage_v6 import graph, scope
from benchmark_mssql_scale import seed

CHECK=TestCase()


def clock(fn):
    start=perf_counter();value=fn()
    return (perf_counter()-start)*1000,value


def samples(fn,n=40):
    times=[];result=None
    for _ in range(n):
        elapsed,result=clock(fn);times.append(elapsed)
    times.sort()
    return {'p50_ms':round(median(times),3),'p95_ms':round(times[(95*n+99)//100-1],3)},result


def emit(scenario,**details):
    print(canonical_json({'scenario':scenario,**details}),flush=True)


def project(db,name):
    token=db.provision('prototype-org',name,name+'-admin','admin')
    with db.transaction() as c:
        pid,_,_,actor=db.authorize(c,token,name,'admin',True)
    return pid,token,actor


def pages(db,tables):
    report=diagnostics.report(db)['sections']['storage']
    assert report['available'],report
    return sum(row['used_bytes'] for row in report['rows'] if row['table_name'] in tables)


def large_graph(count=600,configuration="Debug"):
    meta,nodes,edges,di=graph()
    proof=nodes[0]['evidence'][0]
    meta['configuration']=configuration
    template=nodes[0];nodes=[]
    for i in range(count):
        project_path=f'P{i%100}/P.csproj'
        doc=f'M:Demo.Component{i%100}.Service{i}.Execute(System.Collections.Generic.List{{System.String}})'
        nodes.append({**template,'name':f'Node{i}','id':identifier(project_path,'net10.0',configuration,doc),
                      'documentation_id':doc,'signature':f'void Service{i}.Execute()',
                      'kind':'method','target':'net10.0','configuration':configuration,
                      'project':project_path,'evidence':[{**proof,'path':f'P{i%100}/Code{i}.cs'}]})
    edges=[{'from':n['id'],'to':nodes[(i+j)%count]['id'],'kind':'calls',
            'evidence':{**n['evidence'][0],'line':j+1}} for i,n in enumerate(nodes) for j in range(8)]
    # Duplicate pair at different coordinates, self loops, cross-project edges.
    edges.append({**edges[1],'evidence':{**edges[1]['evidence'],'line':100}})
    meta['components']=[{'project':n['project'],'symbol_counts':{'method':6},'evidence':n['evidence']} for n in nodes[:100]]
    meta['connections']=[{'from':nodes[i]['project'],'to':nodes[(i+1)%count]['project'],'kind':'calls','count':1,'evidence':nodes[i]['evidence'][0]} for i in range(100)]
    meta['connection_count']=100
    di=[{'caller':nodes[0]['id'],'name':'AddScoped','service':None,'implementation':None,'resolved':False,'evidence':nodes[0]['evidence'][0]},
        {'caller':nodes[0]['id'],'name':'AddScoped','service':nodes[1]['id'],'implementation':nodes[2]['id'],'resolved':True,'evidence':nodes[0]['evidence'][0]}]
    return meta,nodes,edges,di


def metrics(times):
    times=sorted(times);n=len(times)
    return {'samples':n,'p50_ms':round(median(times),3),'p95_ms':round(times[(95*n+99)//100-1],3)}


def edge_experiment(db):
    result=large_graph();meta,nodes,edges,di=result
    p0,_,_=project(db,'edge-v8');p1,_,_=project(db,'edge-typed')
    typed=TypedEdges();split=SplitGraph()
    source={'state':'captured','identity':meta['identity']}
    variants={'v8':(p0,None,None),'typed':(p1,typed,None),'split':(p0,None,split),'typed_split':(p1,typed,split)}
    timings=[[],[]]
    requests=[('symbols',{'query':'Node0','direction':'both','max_items':50,'max_bytes':65536}),
              ('impact',{'query':'Node0','direction':'incoming','max_items':25,'max_bytes':24000}),
              ('symbols',{'query':'Node4','project':'P4/P.csproj','depth':1,'max_bytes':1024}),
              ('symbols',{'query':'Node0','source_path':'P0/Code0.cs','direction':'outgoing','max_bytes':65536})]
    for cycle in range(5):
        for index in ((0,1) if cycle%2==0 else (1,0)):
            pid,store=(p0,None) if index==0 else (p1,typed)
            def publish():
                with db.transaction() as c:semantic.publish(c,pid,result,edge_store=store)
            elapsed,_=clock(publish);timings[index].append(round(elapsed,3))
    with db.transaction() as c:
        for table in ('semantic_edges','lab_edges','lab_node_ids'):
            c.execute('ALTER INDEX ALL ON kn.'+table+' REBUILD')
    sizes=[pages(db,['semantic_edges']),pages(db,['lab_edges','lab_node_ids'])]
    # Populate projections of those very same graphs, with public graph hash binding.
    sid=scope(meta)
    with db.transaction() as c:
        for pid in (p0,p1):
            raw,hashed=c.execute('SELECT metadata,digest FROM kn.semantic_graphs WHERE project_id=? AND scope=?',pid,sid).fetchone()
            split.publish(c,pid,sid,raw,hashed)
    def read(variant,action,request):
        pid,edge_store,graph_store=variants[variant]
        with db.transaction() as c:
            return semantic.query(c,pid,source,action,request,edge_store=edge_store,graph_store=graph_store)
    expected=[read('v8',action,request) for action,request in requests]
    for variant,(pid,_,gs) in variants.items():
        for i,(action,request) in enumerate(requests):
            assert read(variant,action,request)==expected[i],(variant,action,request)
        with db.transaction() as c:
            normal=semantic.architecture(c,p0,source,{'max_bytes':65536})
            other=semantic.architecture(c,pid,source,{'max_bytes':65536},graph_store=gs)
            assert normal==other
    # J10: full-query A/B against a serializer that rescans the entire growing
    # response. Both versions use the same v8 schema and actual SQL reads.
    class RescanBudget:
        def __init__(self,value,limit):
            self.value=value;self.limit=limit
        def set(self,key,value):
            self.value[key]=value
        def append(self,key,value):
            self.value[key].append(value)
            if len(canonical_json(self.value).encode())<=self.limit:return True
            self.value[key].pop();return False
    baseline=[]
    for i,(action,request) in enumerate(requests):
        times={'rescan':[],'incremental':[]}
        for cycle in range(5):
            for variant in (('rescan','incremental') if cycle%2==0 else ('incremental','rescan')):
                if variant=='rescan':
                    with patch.object(semantic,'JsonBudget',RescanBudget):
                        elapsed,value=clock(lambda:read('v8',action,request))
                else:elapsed,value=clock(lambda:read('v8',action,request))
                assert value==expected[i]
                times[variant].append(elapsed)
        baseline.append({'query':i,'response_digest':digest(expected[i]),**{k:metrics(v) for k,v in times.items()}})
    emit('J10',queries=baseline)
    # Five independently timed, alternating variant rounds; each worker issues
    # all four actual public requests. Every response is compared, not just last.
    results=[]
    for readers in (1,5,20):
        rounds={v:[[] for _ in requests] for v in variants}
        for cycle in range(5):
            ordered=list(variants)
            ordered=ordered[cycle%len(ordered):]+ordered[:cycle%len(ordered)]
            for variant in ordered:
                barrier=Barrier(readers)
                def worker():
                    barrier.wait(timeout=60)
                    result=[]
                    for _ in range(max(1,(8+readers-1)//readers)):
                        for i,(action,request) in enumerate(requests):
                            elapsed,value=clock(lambda:read(variant,action,request))
                            assert value==expected[i],(variant,readers,i)
                            result.append(elapsed)
                    return result
                with ThreadPoolExecutor(max_workers=readers) as pool:
                    for timings_ in pool.map(lambda _:worker(),range(readers)):
                        for i,elapsed in enumerate(timings_):rounds[variant][i%len(requests)].append(elapsed)
        for variant,series in rounds.items():
            for i,times in enumerate(series):
                results.append({'readers':readers,'variant':variant,'query':i,'response_digest':digest(expected[i]),**metrics(times)})
    with db.transaction() as c:
        release=large_graph(configuration='Release')
        semantic.publish(c,p1,release,edge_store=typed,graph_store=split)
        reader=Reader(c,p1,sid,meta['revision'])
        rows=typed.all_rows(c,p1,sid)
        assert typed.decode(reader,rows)==edges
        for request in ({'query':'Node0','configuration':'Release'},{'query':'Node0','configuration':'Debug'}):
            value=semantic.query(c,p1,source,'symbols',request,edge_store=typed,graph_store=split)
            assert value['configuration']==request['configuration']
            assert all(x['configuration']==request['configuration'] for x in value['symbols'])
        assert c.execute('SELECT COUNT_BIG(*) FROM kn.lab_edges WHERE project_id=?',p0).fetchone()[0]==0
        assert c.execute('SELECT COUNT_BIG(*) FROM kn.semantic_edges WHERE project_id=?',p1).fetchone()[0]==0
        first=rows[0];bad=(first[0],digest('corrupt'))
        with CHECK.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):typed.decode(reader,[bad])
    space_gain=1-sizes[1]/sizes[0]
    publish_gain=1-median(timings[1])/median(timings[0])
    table={(r['readers'],r['query'],r['variant']):r['p95_ms'] for r in results}
    regressions={v:max(table[n,i,v]/table[n,i,'v8']-1 for n in (1,5,20) for i in range(len(requests))) for v in variants if v!='v8'}
    emit('J13-J14',nodes=len(nodes),edges=len(edges),v8_bytes=sizes[0],typed_bytes_including_node_ids=sizes[1],
         publish_ms=timings,space_gain=space_gain,publish_gain=publish_gain)
    emit('J17',requests=requests,queries=results,p95_max_regression=regressions,
         typed_synthetic_gate=(space_gain>=.15 or publish_gain>=.15) and regressions['typed']<=.05,
         rounds=5,scope='warm same-runner concurrent reads; not representative IPM/UMUH')
    return p0,meta

def review_experiment(db):
    pid,admin,_=project(db,'reviews')
    writer=db.provision('prototype-org','reviews','review-author','contributor')
    def call(action,args,token=admin):return db.execute(token,'reviews',action,args)
    def submit(batch,gen,decision='approved'):
        i=call('batch_submit',{'batch':batch,'expected_generation':gen},writer)['id']
        r=call('batch_review',{'id':i,'decision':decision})
        assert call('batch_review',{'id':i,'decision':decision})==r
        return r['generation']
    # Real lifecycle batches; all common data is produced by v8 itself.
    ops=[]
    for i in range(100):
        ops.extend(addition(f'rule{i}',f'Common synthetic review statement {i}','INFERRED')['operations'])
    gen=submit(life.batch(ops,('Long common review reason '*60).strip()),0)
    gen=submit(life.batch([life.op('retire','claims','rule0',1)],'Retire rule'),gen)
    gen=submit(life.batch([life.op('reactivate','claims','rule0',2,ops[0]['payload'])],'Reactivate rule'),gen)
    gen=submit(life.batch([life.op('supersede','claims','rule0',3,successor='rule1')],'Supersede rule'),gen)
    rejected_gen=submit(addition('rejected','Rejected synthetic statement','INFERRED'),gen,'rejected');assert rejected_gen==gen
    proposal=call('submit',{'expected_generation':gen,'records':record_addition('ordinary','Ordinary synthetic statement','INFERRED')['records']},writer)['id']
    gen=call('review',{'id':proposal,'decision':'approved'})['generation']
    # Preserve a non-null primary-commit binding and its independent attestation.
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);fixture(root);ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
        call('enqueue',{'kind':'refresh-source','key':'review-source'})
        worked=db.source_work_once({'reviews':{'root':str(root),'ref':ref}});assert worked
        status=call('source_status',{})
        with db.transaction() as c:
            path,entry=next((p,e) for p,e in source_storage.file_rows(c,pid) if p.endswith('.cs') and e.get('hash'))
        batch=addition('confirmed','Confirmed synthetic source rule','INFERRED')
        proof=next(op['payload'] for op in batch['operations'] if op['kind']=='evidence')
        proof.update(source=path,location=path+'#L1',content_hash=entry['hash'])
        batch['source']={'kind':'primary-commit','identity':status['identity'],'revision':status['revision']}
        i=call('batch_submit',{'batch':batch,'expected_generation':gen},writer)['id']
        call('batch_review',{'id':i,'decision':'approved','confirm_source':True,
             'source_revision':status['revision'],'source_identity':status['identity']})
        item=call('history',{'id':'confirmed'})['items'][0]
        assert item['record']['status']=='CONFIRMED' and item['verification']['identity']==status['identity']
    with db.transaction() as c:
        rows=[tuple(r) for r in c.execute('SELECT project_id,id,revision,review_metadata FROM kn.revisions WHERE project_id=? ORDER BY id,revision',pid)]
        publish_reviews(c,rows)
        counts=Counter(loads(raw)['review_id'] for _,_,_,raw in rows if raw)
        raw_lengths=[len(raw.encode('utf-16-le')) for _,_,_,raw in rows if raw]
        ids=sorted({i for _,i,_,_ in rows})
        assert 'rejected' not in ids
        for i in ids:
            baseline=reviews(c,pid,i);normalized=reviews(c,pid,i,split=True)
            assert baseline==normalized
        assert reviews(c,pid,'ordinary',split=True)==[(1,None)]
        baseline=reviews(c,pid,'rule0',split=True)
        assert [x[1]['lifecycle'] for x in baseline]==['superseded','active','retired','active']
    measurements={}
    for split in (False,True):
        def read():
            with db.transaction() as c:return reviews(c,pid,'rule0',split=split)
        measurements['split' if split else 'v8'],value=samples(read)
        assert value==baseline
    emit('J06',revisions=len(rows),reviewed_revisions=len(raw_lengths),groups=sorted(counts.values()),logical_json_bytes=sum(raw_lengths),max_json_bytes=max(raw_lengths),
         baseline_projection_used_bytes=pages(db,['lab_review_baseline']),normalized_projection_used_bytes=pages(db,['lab_review_refs','lab_review_shared']),
         read=measurements,scope='real API synthetic lifecycle; projection pages include keys, not total revisions table')
    return pid,admin


def review_size_experiment(db):
    pid,admin,_=project(db,'review-sizes')
    writer=db.provision('prototype-org','review-sizes','size-author','contributor')
    def submit(ops,reason,generation):
        batch=life.batch(ops,reason)
        ident=db.execute(writer,'review-sizes','batch_submit',{'batch':batch,'expected_generation':generation})['id']
        value=db.execute(admin,'review-sizes','batch_review',{'id':ident,'decision':'approved'})
        return value['generation'],ident
    seed_ops=[]
    for i in range(100):
        seed_ops.extend(addition(f'cohort{i}',f'Unique cohort statement {i}','INFERRED')['operations'])
    gen,_=submit(seed_ops,'Seed cohort',0)
    revisions={x['id']:1 for x in seed_ops}
    # Real update operations through the same review path for six batch sizes.
    # Reasons represent concise, typical paragraph and lengthy explanations.
    for count in (1,2,10,24,100,200):
        for reason in ('Clarify verified source behavior.', 'Review evidence and maintain the existing contract. '*5, 'Detailed review rationale and source comparison. '*32):
            ops=[]
            for old in seed_ops[:count]:
                ident=old['id'];payload=dict(old['payload'])
                # Change text on each revision, preserving IDs and graph references.
                key='statement' if old['kind']=='claims' else 'description'
                payload[key]=old['payload'][key]+f' (revision {revisions[ident]+1})'
                ops.append(life.op('update',old['kind'],ident,revisions[ident],payload))
            gen,review_id=submit(ops,reason.strip(),gen)
            for op in ops:revisions[op['id']]+=1
            with db.transaction() as c:
                rows=[tuple(r) for r in c.execute("SELECT project_id,id,revision,review_metadata FROM kn.revisions WHERE project_id=? AND revision>1 AND JSON_VALUE(review_metadata,'$.review_id')=?",pid,review_id)]
                assert len(rows)==count,(len(rows),count)
                for table in ('lab_review_refs','lab_review_shared','lab_review_baseline'):
                    c.execute('DELETE FROM kn.'+table)
                publish_reviews(c,rows)
                for table in ('lab_review_refs','lab_review_shared','lab_review_baseline'):
                    c.execute('ALTER INDEX ALL ON kn.'+table+' REBUILD')
                reconstructed=[(i,rev,dict(review_id=rid,lifecycle=state,successor=succ,reason=why,source=loads(src))) for i,rev,rid,state,succ,why,src in c.execute(
                    'SELECT l.id,l.revision,l.review_id,l.lifecycle,l.successor,s.reason,s.source FROM kn.lab_review_refs l JOIN kn.lab_review_shared s ON s.project_id=l.project_id AND s.review_id=l.review_id WHERE l.project_id=? ORDER BY l.id,l.revision',pid)]
                assert reconstructed==sorted((i,rev,loads(raw)) for _,i,rev,raw in rows)
                baseline=c.execute('SELECT SUM(DATALENGTH(review_metadata)) FROM kn.lab_review_baseline').fetchone()[0]
                shared,refs=c.execute('SELECT SUM(DATALENGTH(reason)+DATALENGTH(source)+DATALENGTH(review_id)),(SELECT SUM(DATALENGTH(review_id)+DATALENGTH(lifecycle)+COALESCE(DATALENGTH(successor),0)) FROM kn.lab_review_refs) FROM kn.lab_review_shared').fetchone()
            def read_batch(normalized):
                with db.transaction() as c:
                    if not normalized:
                        return sorted((i,rev,loads(raw)) for i,rev,raw in c.execute('SELECT id,revision,review_metadata FROM kn.lab_review_baseline WHERE project_id=?',pid))
                    return sorted((i,rev,dict(review_id=rid,lifecycle=state,successor=succ,reason=why,source=loads(src))) for i,rev,rid,state,succ,why,src in c.execute(
                        'SELECT l.id,l.revision,l.review_id,l.lifecycle,l.successor,s.reason,s.source FROM kn.lab_review_refs l JOIN kn.lab_review_shared s ON s.project_id=l.project_id AND s.review_id=l.review_id WHERE l.project_id=?',pid))
            read_times={False:[],True:[]}
            for cycle in range(5):
                for normalized in ((False,True) if cycle%2==0 else (True,False)):
                    elapsed,value=clock(lambda:read_batch(normalized))
                    assert value==reconstructed
                    read_times[normalized].append(elapsed)
            emit('J16',operations=count,reason_chars=len(reason.strip()),baseline_json_bytes=baseline,normalized_data_bytes=shared+refs,
                 baseline_projection_used_bytes=pages(db,['lab_review_baseline']),normalized_projection_used_bytes=pages(db,['lab_review_refs','lab_review_shared']),
                 read={'v8':metrics(read_times[False]),'normalized':metrics(read_times[True])})

def seed_ordinary_reviews(db):
    """Add non-batch revisions through the actual proposal/review APIs."""
    name='ordinary-history';_,admin,_=project(db,name)
    writer=db.provision('prototype-org',name,'ordinary-author','contributor')
    gen=0
    for cycle in range(4):
        patch={'claims':[],'evidence':[],'relationships':[]}
        for i in range(cycle*50,(cycle+1)*50):
            for kind,items in record_addition(f'ordinary{i}',f'Ordinary history {i}','INFERRED')['records'].items():
                patch[kind].extend(items)
        proposal=db.execute(writer,name,'submit',{'expected_generation':gen,'records':patch})['id']
        gen=db.execute(admin,name,'review',{'id':proposal,'decision':'approved'})['generation']


def mixed_review_experiment(db):
    """J25/J31: all revision history, four physical layouts, exact pages."""
    from knowledge.server.indexes import insert_rows
    from storage_prototype import review_parts
    from review_optimized import (install_inline,install_keyed,inline_rows,keyed_rows,review_keys,read_history,
                                 CORE_COLUMNS,REVIEW_COLUMNS,KEYED_COLUMNS,bulk_insert)
    seed_ordinary_reviews(db)
    with db.transaction() as c:
        rows=[tuple(r) for r in c.execute('SELECT project_id,id,revision,payload,digest,actor,created_at,review_metadata FROM kn.revisions ORDER BY project_id,id,revision')]
        shared,refs=review_parts([(r[0],r[1],r[2],r[7]) for r in rows])
        groups=Counter((pid,rid) for pid,_,_,rid,_,_ in refs)
        assert sum(r[7] is None for r in rows)>=400 and any(n==1 for n in groups.values()) and max(groups.values())>=200
        c.execute("""
        CREATE TABLE kn.lab_revision_full(
          project_id int NOT NULL,id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,revision bigint NOT NULL,
          payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,actor int NULL,
          created_at datetime2 NOT NULL,review_metadata nvarchar(max) NULL CHECK(review_metadata IS NULL OR ISJSON(review_metadata)=1),
          PRIMARY KEY(project_id,id,revision));
        CREATE TABLE kn.lab_revision_core(
          project_id int NOT NULL,id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,revision bigint NOT NULL,
          payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,actor int NULL,
          created_at datetime2 NOT NULL,PRIMARY KEY(project_id,id,revision));
        """)
        install_inline(c);install_keyed(c)
    key_map=review_keys(shared)
    tables={'v8':['lab_revision_full'],'normalized':['lab_revision_core','lab_review_refs','lab_review_shared'],
            'inline':['lab_revision_inline','lab_review_inline_shared'],
            'keyed':['lab_revision_keyed','lab_review_keyed_shared']}
    delete_order={'v8':['lab_revision_full'],'normalized':['lab_review_refs','lab_revision_core','lab_review_shared'],
                  'inline':['lab_revision_inline','lab_review_inline_shared'],
                  'keyed':['lab_revision_keyed','lab_review_keyed_shared']}
    # Compare transport as a separate variable against identical physical
    # tables; bulk variants never create or count additional storage.
    write_variants=('v8','v8_bulk','normalized','inline','keyed','keyed_bulk')
    write={v:[] for v in write_variants};write_stages={v:[] for v in write_variants}
    def physical(v):return v.removesuffix('_bulk')
    def order(cycle,variants=tables):
        variants=list(variants)
        if cycle>=len(variants):variants.reverse()
        offset=cycle%len(variants)
        return variants[offset:]+variants[:offset]
    def insert_layout(c,v,records,common,links):
        if v.endswith('_bulk'):return bulk_insert(c,physical(v),records,common,links,key_map)
        if v=='v8':
            insert_rows(c,'lab_revision_full',(*CORE_COLUMNS,'review_metadata'),records)
        elif v=='normalized':
            insert_rows(c,'lab_revision_core',CORE_COLUMNS,(r[:7] for r in records))
            insert_rows(c,'lab_review_shared',('project_id','review_id','reason','source'),common)
            insert_rows(c,'lab_review_refs',('project_id','id','revision',*REVIEW_COLUMNS),links)
        elif v=='inline':
            insert_rows(c,'lab_review_inline_shared',('project_id','review_id','reason','source'),common)
            insert_rows(c,'lab_revision_inline',(*CORE_COLUMNS,*REVIEW_COLUMNS),inline_rows(records,links))
        else:
            assert v=='keyed'
            insert_rows(c,'lab_review_keyed_shared',('project_id','review_key','review_id','reason','source'),
                        ((pid,key_map[pid,rid],rid,reason,source) for pid,rid,reason,source in common))
            insert_rows(c,'lab_revision_keyed',(*CORE_COLUMNS,*KEYED_COLUMNS),keyed_rows(records,links,key_map))
    grouped_rows={}
    for r in rows:grouped_rows.setdefault(r[:2],[]).append((*r[2:7],loads(r[7]) if r[7] else None))
    for values in grouped_rows.values():values.reverse()
    for cycle in range(6):
        for v in order(cycle,write_variants):
            def copy_rows():
                with db.transaction() as c:
                    start=perf_counter()
                    for table in delete_order[physical(v)]:c.execute('DELETE FROM kn.'+table)
                    deleted=(perf_counter()-start)*1000;start=perf_counter()
                    insert_layout(c,v,rows,shared,refs)
                    return {'delete_ms':deleted,'insert_ms':(perf_counter()-start)*1000}
            elapsed,stages=clock(copy_rows);write[v].append(elapsed);write_stages[v].append(stages)
            if v.endswith('_bulk'):
                with db.transaction() as c:
                    actual=[tuple(r) for r in c.execute('SELECT project_id,id,revision,payload,digest,actor,created_at FROM kn.'+tables[physical(v)][0]+' ORDER BY project_id,id,revision')]
                    assert actual==[r[:7] for r in rows]
                    if cycle==0:
                        for (pid,ident),original in grouped_rows.items():
                            assert [r[:6] for r in read_history(c,physical(v),pid,ident)]==original
    keys=sorted({(r[0],r[1]) for r in rows});expected={}
    with db.transaction() as c:
        for v in tables:
            for table in tables[v]:c.execute('ALTER INDEX ALL ON kn.'+table+' REBUILD')
        for pid,ident in keys:
            original=read_history(c,'v8',pid,ident)
            for v in ('normalized','inline','keyed'):
                restored=read_history(c,v,pid,ident)
                assert original==restored
                # Check a real history page sequence with exclusive revision cursor.
                paged=[];before=2**63-1
                while True:
                    page=read_history(c,v,pid,ident,limit=3,before=before)
                    if not page:break
                    paged.extend(page);before=page[-1][0]
                assert paged==original
            assert all(digest(loads(r[1]))==r[2] for r in original)
            expected[pid,ident]=original
    sizes={v:pages(db,t) for v,t in tables.items()} # comparable rebuilt indexes, before append cycles
    times={v:[] for v in tables};history_rounds={v:[] for v in tables}
    # Long histories, ordinary rows, verified records and a deterministic sample.
    ordinary=[k for k in keys if all(r[5] is None for r in expected[k])]
    verified=[k for k in keys if any(r[6] is not None for r in expected[k])]
    selected=list(dict.fromkeys(sorted(keys,key=lambda k:(-len(expected[k]),k))[:10]+
                  ordinary[::max(1,len(ordinary)//10)]+verified+keys[::max(1,len(keys)//10)]))
    for cycle in range(8):
        for v in order(cycle):
            batch=[]
            for pid,ident in selected:
                def read():
                    with db.transaction() as c:return read_history(c,v,pid,ident,limit=20)
                elapsed,value=clock(read);assert value==expected[pid,ident][:20];times[v].append(elapsed);batch.append(elapsed)
            history_rounds[v].append(metrics(batch))
    # Time committed writes of one whole review batch (and ordinary rows) to
    # already populated tables. Remove only the cohort outside the measured
    # transaction, then restore and check its entire public record history.
    by_key={r[:3]:r for r in rows};cohorts=[]
    for size in (1,24,200):
        pid,rid=next(k for k,n in groups.items() if n==size)
        links=[r for r in refs if (r[0],r[3])==(pid,rid)]
        common=[r for r in shared if r[:2]==(pid,rid)]
        cohorts.append((f'review-{size}',[by_key[r[:3]] for r in links],common,links))
    cohorts.append(('ordinary-24',[r for r in rows if r[7] is None][:24],[],[]))
    append={}
    for name,records,common,links in cohorts:
        sample={v:[] for v in write_variants}
        for cycle in range(6):
            for v in order(cycle,write_variants):
                with db.transaction() as c:
                    for table in delete_order[physical(v)]:
                        if 'shared' in table:
                            for pid,rid,*_ in common:
                                c.execute('DELETE FROM kn.'+table+' WHERE project_id=? AND review_id=?',pid,rid)
                        else:
                            c.executemany('DELETE FROM kn.'+table+' WHERE project_id=? AND id=? AND revision=?',[r[:3] for r in records])
                def append_rows():
                    with db.transaction() as c:insert_layout(c,v,records,common,links)
                elapsed,_=clock(append_rows);sample[v].append(elapsed)
                with db.transaction() as c:
                    for pid,ident in {r[:2] for r in records}:
                        assert read_history(c,physical(v),pid,ident)==expected[pid,ident]
        append[name]={v:metrics(t) for v,t in sample.items()}
    emit('J25',revisions=len(rows),records=len(keys),ordinary=sum(r[7] is None for r in rows),batch_sizes=sorted(groups.values()),
         reason_chars=[min(len(r[2]) for r in shared),max(len(r[2]) for r in shared)],
         verified_rows=sum(r[6] is not None for rs in expected.values() for r in rs),
         bytes=sizes,copy_ms=write,history_read={v:metrics(t) for v,t in times.items()},
         exact_history_restored=True,scope='complete synthetic history plus review refs; copy timing, no production DDL')
    emit('J31',variants=list(tables),write_variants=list(write_variants),bytes=sizes,copy_ms=write,
         history_read={v:metrics(t) for v,t in times.items()},history_rounds=history_rounds,copy_stages=write_stages,append=append,records=len(keys),revisions=len(rows),
         ordinary=sum(r[7] is None for r in rows),exact_history_and_pages=True,
         public_release='retain-v8-until-qualified')


def graph_experiment(db,pid,meta):
    sid=scope(meta)
    with db.transaction() as c:
        raw,hashed=c.execute('SELECT metadata,digest FROM kn.semantic_graphs WHERE project_id=? AND scope=?',pid,sid).fetchone()
        h,hh,s,sh,manifest=graph_parts(raw,sid,hashed)
        args=(sid,meta['identity'],hashed)
        assert graph_join(h,hh,s,sh,manifest,*args)==loads(raw)
        r=Reader(c,pid,sid,meta['revision'])
        assert digest(r.decode_values([(graph_join(h,hh,s,sh,manifest,*args),hashed)],'graph')[0])==hashed
        with CHECK.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            graph_join(h,digest('bad'),s,sh,manifest,*args)
        # Another independently valid projection from the same scope and
        # identity cannot be combined with the published header/manifest.
        modified=loads(raw);modified['connections']=[];modified['connection_count']=0
        _,_,s2,sh2,_=graph_parts(canonical_json(modified),sid,digest('different-graph'))
        with CHECK.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
            graph_join(h,hh,s2,sh2,manifest,*args)
    def full():
        with db.transaction() as c:
            raw,hash_=c.execute('SELECT metadata,digest FROM kn.semantic_graphs WHERE project_id=? AND scope=?',pid,sid).fetchone()
            return Reader(c,pid,sid,meta['revision']).decode(raw,hash_,'graph')
    def header():
        with db.transaction() as c:
            return list(SplitGraph.candidates(c,pid,{'identity':meta['identity']},meta['target'],meta['configuration'],meta['solution'],header_only=True))[0][1]
    fm,full_value=samples(full);hm,header_value=samples(header)
    assert {k:v for k,v in full_value.items() if k not in ('components','connections')}==header_value
    with db.transaction() as c:
        nodes=[loads(r[0]) for r in c.execute('SELECT payload FROM kn.semantic_nodes WHERE project_id=? AND scope=?',pid,sid)]
        di=[loads(r[0]) for r in c.execute('SELECT payload FROM kn.semantic_di WHERE project_id=? AND scope=?',pid,sid)]
        assert any(row['implementation'] is None for row in di)
        repetition={k:{'distinct':len({n.get(k) for n in nodes}),'bytes':sum(len(canonical_json(n.get(k)).encode('utf-16-le')) for n in nodes)} for k in ('project','target','configuration')}
    emit('J12-J15',full_json_bytes=len(raw.encode('utf-16-le')),header_json_bytes=len(h.encode('utf-16-le')),summary_json_bytes=len(s.encode('utf-16-le')),
         full_read=fm,header_read=hm,node_repetition=repetition,di_rows=len(di),di_bytes=sum(len(canonical_json(d).encode('utf-16-le')) for d in di),
         mixed_parts_rejected=True,architecture_public_digest_verified=True,
         split_projection_used_bytes=pages(db,['lab_graph_split']))

def history_experiment(db,pid,token):
    # Additional hot term fixture, with actual claim/evidence links.
    hot,hot_token,actor=project(db,'hot-history')
    seed(db,hot,actor,2000)
    def hot_query():
        return db.execute(hot_token,'hot-history','context',{'task':'synthetic','max_items':20,'max_bytes':16000})
    expected=hot_query();metric,actual=samples(hot_query)
    assert expected==actual and actual['claims'] and actual['partial']
    writer=db.provision('prototype-org','hot-history','fanout-author','contributor')
    patch=record_addition('fanout','Fanoutonly synthetic source claim','INFERRED')['records']
    sample=patch['evidence'][0]
    patch['evidence']=[{**sample,'id':f'fanout.evidence.{i}','location':f'Fixture.cs#L{i+1}'} for i in range(64)]
    patch['claims'][0]['evidence']=[e['id'] for e in patch['evidence']]
    proposal=db.execute(writer,'hot-history','submit',{'expected_generation':0,'records':patch})['id']
    db.execute(hot_token,'hot-history','review',{'id':proposal,'decision':'approved'})
    def fanout():
        return db.execute(hot_token,'hot-history','context',{'task':'Fanoutonly','max_bytes':65536})
    fanout_metric,fanout_result=samples(fanout)
    assert len(fanout_result['claims'])==1 and len(fanout_result['evidence'])==64
    bounded=db.execute(hot_token,'hot-history','context',{'task':'Fanoutonly','max_bytes':1024})
    assert bounded['partial'] and len(canonical_json(bounded).encode())<=1024

    # Real documented version semantics, including changing title without changing body.
    def call(action,args):
        return db.execute(token,'reviews',action,args)
    call('document_scope',{'roots':['https://docs.example.invalid/wiki']})
    p={**document(),'title':'OriginalHeading'}
    first=call('document_register',{'page':p})
    later=call('document_register',{'page':{**p,'title':'ReplacementHeading'}})
    assert first['source']==later['source']
    assert call('document_get',{'id':first['source']['identity']})['metadata']['title']=='ReplacementHeading'
    assert call('document_search',{'task':'ReplacementHeading'})['items']
    assert not call('document_search',{'task':'OriginalHeading'})['items']
    # A real Git scan, with durable checkpoint rows left during extraction.
    # Measure before publication, then verify the exact inventory after restart.
    cp_pid,cp_token,_=project(db,'checkpoint')
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);fixture(root);ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
        config={'root':str(root),'ref':ref}
        jobid=db.execute(cp_token,'checkpoint','enqueue',{'kind':'refresh-source','key':'checkpoint'})['id']
        lease=str(uuid.uuid4())
        with db.transaction() as c:
            c.execute("UPDATE kn.jobs SET state='running',lease_id=?,lease_until=DATEADD(minute,5,SYSUTCDATETIME()) WHERE project_id=? AND id=?",lease,cp_pid,jobid)
        cp=Checkpoint(db,cp_pid,jobid,lease)
        metadata,files=scan(config,None,{},cp)
        checkpoint=diagnostics.column_sizes(db)
        cp_bytes=next(x['logical_bytes'] for x in checkpoint['rows'] if x['table_name']=='source_checkpoints')
        assert cp_bytes>0
        with db.transaction() as c:
            c.execute("UPDATE kn.jobs SET lease_until=DATEADD(second,-1,SYSUTCDATETIME()) WHERE project_id=? AND id=?",cp_pid,jobid)
        restarted=SqlServer(db.connection_string)
        worked=restarted.source_work_once({'checkpoint':config});assert worked
        with restarted.transaction() as c:
            persisted=dict(source_storage.file_rows(c,cp_pid))
            assert persisted=={p:entry for p,(entry,_) in files.items()}
            assert c.execute('SELECT COUNT_BIG(*) FROM kn.source_checkpoints WHERE project_id=?',cp_pid).fetchone()[0]==0
        source=restarted.execute(cp_token,'checkpoint','source_status',{})
        assert source['identity']==metadata['identity']
    run_id=digest('nunit-history')
    with db.transaction() as c:
        for rev in range(1,4):
            cases=[dict(id=digest([rev,i]),fullname=f'Synthetic.Test{i}',method=None,result='Passed' if rev==1 else 'Failed',duration_ms=i) for i in range(120)]
            row={'kind':'run','id':run_id,'revision':rev,'data':{'revision':'a'*40,'cases':cases}}
            engineering.persist(c,pid,row,'native')
        for raw,hashed in c.execute('SELECT payload,digest FROM kn.engineering_history WHERE project_id=? AND id=? ORDER BY revision',pid,run_id).fetchall():
            row=engineering.read_record(c,pid,raw,hashed);assert len(row['data']['cases'])==120 and digest(row)==hashed
        # A fresh client must see only the current revision, not mixed cases.
    restarted=SqlServer(db.connection_string)
    result=restarted.execute(token,'reviews','test_cases',{'run':run_id,'limit':100})
    assert result['revision']==3 and all(x['result']=='Failed' for x in result['items'])
    q={'kind':'personal-rule','key':'replay','statement':'Synthetic replay rule.'}
    job=call('enqueue',q)['id']
    for _ in range(20):
        if call('enqueue',q)['state']=='done':break
        worked=db.work_once();assert worked
    else:raise AssertionError('job failed')
    with db.transaction() as c:
        c.execute("UPDATE kn.jobs SET finished_at=DATEADD(day,-31,SYSUTCDATETIME()) WHERE project_id=? AND id=?",pid,job)
    assert db.compact_jobs()==1
    assert restarted.execute(token,'reviews','enqueue',q)=={'ok':True,'id':job,'state':'done'}
    with CHECK.assertRaisesRegex(KnowledgeError,'idempotency-conflict'):call('enqueue',{**q,'statement':'different'})
    size=diagnostics.report(db,json_sizes=True)
    assert size['sections']['json_sizes']['available']
    emit('J08',hot_claims=2000,hot_context=metric,fanout_evidence=64,fanout_context=fanout_metric,response_digest=digest(expected),nunit_revisions=3,document_title_reindexed=True,receipt_replayed=True,checkpoint_peak_logical_bytes=cp_bytes,source_restart_identity=source['identity'],
         sizes=size['sections']['json_sizes']['rows'],storage=size['sections']['storage']['rows'])


def main():
    require_checks()
    dsn=os.environ['KNOWLEDGE_TEST_MSSQL_PROTOTYPE']
    db=SqlServer(dsn)
    # No DDL against an existing application database, even if it is empty of projects.
    require_empty_database(db)
    db.initialize()
    with db.transaction() as c:install(c)
    pid,meta=edge_experiment(db)
    p,token=review_experiment(db)
    graph_experiment(db,pid,meta)
    review_size_experiment(db)
    mixed_review_experiment(db)
    history_experiment(db,p,token)
    emit('J18',production_schema=8,decision='hold-production-schema-pending-representative-measurements')


if __name__=='__main__':main()
