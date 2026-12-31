"""J05-J08 SQL Server qualification, on a dedicated empty disposable DB.

Results are hypotheses on synthetic data, not authorization to change production
DDL. Run with KNOWLEDGE_TEST_MSSQL_PROTOTYPE. Never point at an existing DB.
"""
import os
from collections import Counter
import tempfile
import uuid
from pathlib import Path
from knowledge.server.source_checkpoint import Checkpoint
from knowledge.server.discovery import scan
from statistics import median
from time import perf_counter
from unittest import TestCase
from knowledge.server import semantic, engineering, diagnostics, source_storage
from knowledge.server.mssql import SqlServer
from knowledge.server.semantic_storage import Reader
from knowledge.shared import lifecycle as life
from knowledge.shared.semantic_contract import identifier
from knowledge.shared.util import canonical_json, digest, loads, KnowledgeError
from storage_prototype import TypedEdges, install, publish_reviews, reviews, graph_parts, graph_join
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


def edge_experiment(db):
    result=large_graph();meta,nodes,edges,di=result
    p0,_,_=project(db,'edge-v8');p1,_,_=project(db,'edge-typed')
    typed=TypedEdges()
    source={'state':'captured','identity':meta['identity']}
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
    # Rebuild indexes on disposable tables for comparable physical page totals.
    # Both carry the same clustered PK and directional indexes.
    with db.transaction() as c:
        for table in ('semantic_edges','lab_edges'):
            c.execute('ALTER INDEX ALL ON kn.'+table+' REBUILD')
    sizes=[pages(db,['semantic_edges']),pages(db,['lab_edges'])]
    edge_metrics=[]
    for action,request in requests:
        def read(pid,store):
            with db.transaction() as c:return semantic.query(c,pid,source,action,request,edge_store=store)
        expected=read(p0,None)
        assert expected==read(p1,typed),(action,request)
        for variant in (0,1):
            pid,store=(p0,None) if variant==0 else (p1,typed)
            metrics,value=samples(lambda:read(pid,store),20)
            assert value==expected
            edge_metrics.append({'action':action,'request':request,'variant':['v8','typed'][variant],
                                 'response_digest':digest(value),**metrics})
    # Two configurations and project isolation, plus direct all-edge roundtrip
    # (the bounded API intentionally truncates high-degree traversals).
    with db.transaction() as c:
        release=large_graph(configuration='Release')
        semantic.publish(c,p1,release,edge_store=typed)
        sid=scope(meta)
        reader=Reader(c,p1,sid,meta['revision'])
        rows=[(tuple(r[:6]),r[6]) for r in c.execute('SELECT source_id,target_id,kind,file_id,line,[column],digest FROM kn.lab_edges WHERE project_id=? AND scope=? ORDER BY ordinal',p1,sid)]
        assert typed.decode(reader,rows)==edges
        for request in ({'query':'Node0','configuration':'Release'},{'query':'Node0','configuration':'Debug'}):
            value=semantic.query(c,p1,source,'symbols',request,edge_store=typed)
            assert value['configuration']==request['configuration']
            assert all(x['configuration']==request['configuration'] for x in value['symbols'])
        assert c.execute('SELECT COUNT_BIG(*) FROM kn.lab_edges WHERE project_id=?',p0).fetchone()[0]==0
        assert c.execute('SELECT COUNT_BIG(*) FROM kn.semantic_edges WHERE project_id=?',p1).fetchone()[0]==0
        first=rows[0];bad=(first[0],digest('corrupt'))
        with CHECK.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):typed.decode(reader,[bad])
    pairs=list(zip(edge_metrics[::2],edge_metrics[1::2]))
    space_gain=1-sizes[1]/sizes[0]
    publish_gain=1-median(timings[1])/median(timings[0])
    p95_max_regression=max(b['p95_ms']/a['p95_ms']-1 for a,b in pairs)
    emit('J05',nodes=len(nodes),edges=len(edges),v8_bytes=sizes[0],typed_bytes=sizes[1],
         publish_ms=timings,space_gain=space_gain,publish_gain=publish_gain,p95_max_regression=p95_max_regression,
         synthetic_gate=(space_gain>=.15 or publish_gain>=.15) and p95_max_regression<=.05,queries=edge_metrics)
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
    assert submit(addition('rejected','Rejected synthetic statement','INFERRED'),gen,'rejected')==gen
    proposal=call('submit',{'expected_generation':gen,'records':record_addition('ordinary','Ordinary synthetic statement','INFERRED')['records']},writer)['id']
    gen=call('review',{'id':proposal,'decision':'approved'})['generation']
    # Preserve a non-null primary-commit binding and its independent attestation.
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);fixture(root);ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
        call('enqueue',{'kind':'refresh-source','key':'review-source'})
        assert db.source_work_once({'reviews':{'root':str(root),'ref':ref}})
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


def graph_experiment(db,pid,meta):
    sid=scope(meta)
    with db.transaction() as c:
        raw,hashed=c.execute('SELECT metadata,digest FROM kn.semantic_graphs WHERE project_id=? AND scope=?',pid,sid).fetchone()
        h,hh,s,sh=graph_parts(raw)
        c.execute('INSERT INTO kn.lab_graph_split(project_id,scope,header,header_digest,summary,summary_digest) VALUES(?,?,?,?,?,?)',pid,sid,h,hh,s,sh)
        assert graph_join(h,hh,s,sh)==loads(raw)
        # Full public digest still checked using the original proof expansion.
        r=Reader(c,pid,sid,meta['revision'])
        assert digest(r.decode(canonical_json(graph_join(h,hh,s,sh)),hashed,'graph'))==hashed
        with CHECK.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):graph_join(h,digest('bad'),s,sh)
    def full():
        with db.transaction() as c:
            raw,hash_=c.execute('SELECT metadata,digest FROM kn.semantic_graphs WHERE project_id=? AND scope=?',pid,sid).fetchone()
            return Reader(c,pid,sid,meta['revision']).decode(raw,hash_,'graph')
    def header():
        with db.transaction() as c:
            raw,hsh=c.execute('SELECT header,header_digest FROM kn.lab_graph_split WHERE project_id=? AND scope=?',pid,sid).fetchone()
            value=loads(raw);assert digest(value)==hsh
            return value
    fm,full_value=samples(full);hm,header_value=samples(header)
    assert {k:v for k,v in full_value.items() if k not in ('components','connections')}==header_value
    with db.transaction() as c:
        nodes=[loads(r[0]) for r in c.execute('SELECT payload FROM kn.semantic_nodes WHERE project_id=? AND scope=?',pid,sid)]
        di=[loads(r[0]) for r in c.execute('SELECT payload FROM kn.semantic_di WHERE project_id=? AND scope=?',pid,sid)]
        assert any(row['implementation'] is None for row in di)
        repetition={k:{'distinct':len({n.get(k) for n in nodes}),'bytes':sum(len(canonical_json(n.get(k)).encode('utf-16-le')) for n in nodes)} for k in ('project','target','configuration')}
    emit('J07',full_json_bytes=len(raw.encode('utf-16-le')),header_json_bytes=len(h.encode('utf-16-le')),summary_json_bytes=len(s.encode('utf-16-le')),
         full_read=fm,header_read=hm,node_repetition=repetition,di_rows=len(di),di_bytes=sum(len(canonical_json(d).encode('utf-16-le')) for d in di))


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
        assert restarted.source_work_once({'checkpoint':config})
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
        assert db.work_once()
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
    dsn=os.environ['KNOWLEDGE_TEST_MSSQL_PROTOTYPE']
    db=SqlServer(dsn)
    # No DDL against an existing application database, even if it is empty of projects.
    with db.transaction() as c:
        assert c.execute("SELECT COUNT_BIG(*) FROM sys.tables WHERE is_ms_shipped=0").fetchone()[0]==0,'prototype requires a fresh disposable database'
    db.initialize()
    with db.transaction() as c:install(c)
    pid,meta=edge_experiment(db)
    p,token=review_experiment(db)
    graph_experiment(db,pid,meta)
    history_experiment(db,p,token)
    emit('J09',production_schema=8,decision='hold-production-schema-pending-representative-measurements')


if __name__=='__main__':main()
