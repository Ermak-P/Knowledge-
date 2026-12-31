"""J22-J26: isolated real SQL comparison of v8 and the combined physical model."""
import os
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier,Event
from contextlib import contextmanager
from statistics import median
from copy import deepcopy
from unittest import TestCase
from knowledge.server import semantic,diagnostics
from knowledge.shared.util import digest,canonical_json,loads,KnowledgeError
from benchmark_safety import require_checks,require_empty_database
from benchmark_mssql_init import MeasuredSql,run as init_benchmark
from benchmark_mssql_storage_prototypes import large_graph,metrics,emit,clock
from storage_prototype import install,install_catalog,CompactCatalog,TypedEdges
from storage_optimized import SeekEdges,FastCatalog
from test_server_storage_v6 import scope
from storage_qualification_gate import assess

CHECK=TestCase()
COMMON=('semantic_graphs','semantic_nodes','semantic_names','semantic_edges','semantic_di','semantic_di_links','semantic_files')
EXTRA=('lab_edges','lab_node_ids','lab_graph_summary')


class QualificationSql(MeasuredSql):
    """Measure session-level SQL work symmetrically for both variants."""
    @contextmanager
    def transaction(self,**kwargs):
        with super().transaction(**kwargs) as c:
            sql='SELECT cpu_time,logical_reads,reads,writes FROM sys.dm_exec_sessions WHERE session_id=@@SPID'
            before=tuple(c.execute(sql).fetchone())
            try:yield c
            finally:
                # A rolled back/failed SQL transaction must keep its original
                # exception. Do not mask it with a diagnostic query.
                import sys
                if sys.exc_info()[0] is None:
                    after=tuple(c.execute(sql).fetchone())
                    log=c.execute("""SELECT COALESCE(SUM(d.database_transaction_log_bytes_used),0)
                        FROM sys.dm_tran_database_transactions d JOIN sys.dm_tran_session_transactions t
                        ON d.transaction_id=t.transaction_id WHERE t.session_id=@@SPID AND d.database_id=DB_ID()""").fetchone()[0]
                    with self.lock:
                        self.counts.update(dict(zip(('sql_cpu_ms','logical_reads','physical_reads','writes'),(b-a for a,b in zip(before,after)))))
                        self.counts.update(log_bytes=int(log))

    def meter(self):
        with self.lock:return self.counts.copy()

    def delta(self,before):
        return {k:round(v-before[k],3) for k,v in self.meter().items()}


class CompactSql(QualificationSql):
    """Private benchmark server. No production config or bootstrap selects it."""
    edges=TypedEdges()
    catalog=CompactCatalog()
    def semantic_read(self,c,pid,action,request):
        source=self.source_status(c,pid)
        if action=='architecture':
            return semantic.architecture(c,pid,source,request,graph_store=self.catalog)
        return semantic.query(c,pid,source,action,request,edge_store=self.edges,graph_store=self.catalog)

    def publish_semantic(self,c,pid,result):
        semantic.publish(c,pid,result,edge_store=self.edges,graph_store=self.catalog)

    def semantic_candidates(self,c,pid,source,target,configuration,solution):
        return self.catalog.candidates(c,pid,source,target,configuration,solution,header_only=False)

    def semantic_edge_count(self,c,pid,scope):
        return c.execute('SELECT COUNT_BIG(*) FROM kn.lab_edges WHERE project_id=? AND scope=?',pid,scope).fetchone()[0]


class OptimizedCompactSql(CompactSql):
    """Same physical layout; optimized, parity-checked J27/J28 reads."""
    edges=SeekEdges()
    catalog=FastCatalog()


def provision(db,name):
    token=db.provision('qualification-org',name,name+'-admin','admin')
    reader=db.provision('qualification-org',name,name+'-reader','reader')
    return name,token,reader


def publish(db,member,graph,*,fail=False,started=None):
    name,token,_=member;meta=graph[0]
    with db.transaction() as c:
        pid,*_=db.authorize(c,token,name,'admin',True)
        c.execute('DELETE FROM kn.source_snapshots WHERE project_id=?',pid)
        c.execute('INSERT INTO kn.source_snapshots(project_id,revision,[identity],metadata) VALUES(?,?,?,?)',
                  pid,meta['revision'],meta['identity'],canonical_json({'identity':meta['identity'],'revision':meta['revision']}))
        if started:started.set()
        if fail and isinstance(db,CompactSql):
            # Inject the error specifically after all graph rows are written
            # but before the summary is published.
            from unittest.mock import patch
            with patch.object(db.catalog,'publish',side_effect=RuntimeError('injected-publication-failure')):
                db.publish_semantic(c,pid,graph)
        else:
            db.publish_semantic(c,pid,graph)
        if fail:raise RuntimeError('injected-publication-failure')


def queries():
    return [
        ('symbols',{'query':'Node0','direction':'both','max_items':50,'max_bytes':65536}),
        ('impact',{'query':'Node4','direction':'incoming','max_items':25,'max_bytes':24000}),
        ('symbols',{'query':'Node4','project':'P4/P.csproj','depth':1,'max_bytes':1024}),
        ('symbols',{'query':'Node0','source_path':'P0/Code0.cs','direction':'outgoing','max_bytes':65536}),
        ('tests',{'max_items':15,'max_bytes':16000}),
        ('architecture',{'max_items':60,'max_bytes':65536}),
        ('symbols',{'query':'Node129','direction':'both','max_bytes':16000}),
        ('symbols',{'query':'Node4','configuration':'Release','max_bytes':16000}),
    ]


def fixture_graph(count,configuration='Debug'):
    meta,nodes,edges,di=large_graph(count,configuration)
    # Dense hub deliberately crosses the per-node 100-edge boundary.
    edges.extend({'from':nodes[0]['id'],'to':n['id'],'kind':'calls','evidence':{**nodes[0]['evidence'][0],'line':500+i}} for i,n in enumerate(nodes[8:160]))
    for n in nodes[::17]:
        n['test']={'framework':'NUnit','full_name':'Demo.'+n['name'],'attributes':['Test'],'is_test':True,'is_lifecycle':False}
    return meta,nodes,edges,di


def changed_graph(graph):
    meta,nodes,edges,di=deepcopy(graph)
    meta['identity']=digest('new-snapshot');meta['revision']='e'*40
    # Retain exact public IDs for unchanged symbols, remove one file and its
    # symbol and edges, change evidence in one percent of surviving files.
    removed=nodes[-1]['id'];nodes.pop()
    edges=[e for e in edges if removed not in (e['from'],e['to'])]
    changed={n['evidence'][0]['path'] for n in nodes[:max(1,len(nodes)//100)]}
    def update(proof):
        proof['revision']=meta['revision']
        if proof['path'] in changed:proof.update(blob='f'*40,content_hash='sha256:'+'f'*64)
    for n in nodes:
        for proof in n['evidence']:update(proof)
    for e in edges: update(e['evidence'])
    for item in meta['connections']+di:update(item['evidence'])
    for component in meta['components']:
        for proof in component['evidence']:update(proof)
    return meta,nodes,edges,di


def storage(db):
    tables=COMMON+(EXTRA if isinstance(db,CompactSql) else ())
    with db.transaction() as c:
        for table in tables:c.execute('ALTER INDEX ALL ON kn.'+table+' REBUILD')
    report=diagnostics.report(db)
    rows=[r for r in report['sections']['storage']['rows'] if r['table_name'] in tables]
    return sum(r['used_bytes'] for r in rows),rows,report['sections']['configuration']


def read(db,member,action,args):
    return db.execute(member[2],member[0],action,args)


def readings(db,member,requests,expected,workers,repeat):
    barrier=Barrier(workers)
    def worker(_):
        barrier.wait(60)
        times=[]
        for _ in range(repeat):
            for i,(action,args) in enumerate(requests):
                elapsed,value=clock(lambda:read(db,member,action,args))
                assert value==expected[i],(action,args,value)
                times.append((i,elapsed))
        return times
    result=[[] for _ in requests]
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for batch in pool.map(worker,range(workers)):
            for i,elapsed in batch:result[i].append(elapsed)
    return result


def cold_reset(db):
    # Only enable on a dedicated, disposable SQL Server instance. The command
    # affects the instance's buffer pool, so it is off by default.
    if os.environ.get('KNOWLEDGE_TEST_DEDICATED_SQL')!='1':return False
    connection=db.connect(db.connection_string,autocommit=True,timeout=5)
    try:
        connection.execute('CHECKPOINT')
        connection.execute('DBCC DROPCLEANBUFFERS WITH NO_INFOMSGS')
    finally:connection.close()
    return True


def overlap(db,member,old,new,requests,expected_old,expected_new,workers,snapshot):
    db.snapshot_reads=snapshot
    publish(db,member,old)
    barrier=Barrier(workers+1);started=Event()
    def writer():
        barrier.wait(60)
        publish(db,member,new,started=started)
    def reader(_):
        barrier.wait(60)
        assert started.wait(60)
        result=[]
        for i,(action,args) in enumerate(requests):
            elapsed,value=clock(lambda:read(db,member,action,args))
            assert value in (expected_old[i],expected_new[i]),(action,'mixed snapshot')
            result.append((i,elapsed,value==expected_new[i]))
        return result
    times=[[] for _ in requests];versions=[0,0]
    with ThreadPoolExecutor(max_workers=workers+1) as pool:
        write=pool.submit(writer);futures=[pool.submit(reader,i) for i in range(workers)]
        for future in futures:
            for i,elapsed,new_result in future.result():
                times[i].append(elapsed);versions[int(new_result)]+=1
        write.result()
    assert [read(db,member,a,r) for a,r in requests]==expected_new
    return times,versions


def integrity(db,member,old,new):
    requests=queries();publish(db,member,old)
    expected=[read(db,member,a,r) for a,r in requests]
    incomplete=deepcopy(old);incomplete[0]['complete']=False
    publish(db,member,incomplete)
    assert [read(db,member,a,r) for a,r in requests]==expected
    with CHECK.assertRaisesRegex(RuntimeError,'injected-publication-failure'):
        publish(db,member,new,fail=True)
    restarted=type(db)(db.connection_string,snapshot_reads=True)
    assert [read(restarted,member,a,r) for a,r in requests]==expected
    if isinstance(db,CompactSql):
        # Missing or damaged summary: header read validates header/manifest;
        # architecture additionally reads summary and verifies full digest.
        for change in ('DELETE FROM kn.lab_graph_summary WHERE project_id=? AND scope=?',
                       "UPDATE kn.lab_graph_summary SET summary=N'{}' WHERE project_id=? AND scope=?"):
            class Rollback(Exception):pass
            try:
                with db.transaction() as c:
                    pid,*_=db.authorize(c,member[1],member[0],'admin',True)
                    c.execute(change,pid,scope(old[0]))
                    if change.startswith('DELETE'):
                        with CHECK.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                            db.semantic_read(c,pid,*requests[0])
                    else:
                        assert db.semantic_read(c,pid,*requests[0])==expected[0]
                    with CHECK.assertRaisesRegex(KnowledgeError,'semantic-index-integrity-failure'):
                        db.semantic_read(c,pid,'architecture',{})
                    raise Rollback()
            except Rollback:pass
    assert [read(db,member,a,r) for a,r in requests]==expected


def qualify(databases,count,name):
    warm_rounds=round_count('WARM',5)
    cold_rounds=round_count('COLD',5)
    mixed_rounds=round_count('MIXED',2)
    members={v:provision(db,name) for v,db in databases.items()}
    old=fixture_graph(count);new=changed_graph(old);requests=queries()
    times={v:[] for v in databases};initial={};details={};sizes={};publication_work={v:[] for v in databases}
    for cycle in range(6):
        order=list(databases) if cycle%2==0 else list(reversed(databases))
        for v in order:
            db=databases[v]
            before=db.meter();cpu=time.process_time()
            elapsed,_=clock(lambda:publish(db,members[v],old))
            publication_work[v].append({'elapsed_ms':elapsed,'python_cpu_ms':(time.process_time()-cpu)*1000,**db.delta(before)})
            if cycle==0:initial[v]=elapsed
            else:times[v].append(elapsed)
    # Exercise multiple configurations for the same project/source. The
    # Release graph is deliberately left stale after a Debug source change.
    release=fixture_graph(160,'Release')
    for v,db in databases.items():publish(db,members[v],release)
    expected=[read(databases['v8'],members['v8'],a,r) for a,r in requests]
    assert expected[-1]['symbols']
    expected_new=None
    for v,db in databases.items():
        assert [read(db,members[v],a,r) for a,r in requests]==expected
        sizes[v],rows,config=storage(db);details[v]={'tables':rows,'configuration':config}
        integrity(db,members[v],old,new)
        elapsed,_=clock(lambda:publish(db,members[v],new))
        details[v]['changed_publish_ms']=elapsed
        actual=[read(db,members[v],a,r) for a,r in requests]
        if expected_new is None:expected_new=actual
        else:assert actual==expected_new
        publish(db,members[v],old)
    # A second project deliberately uses the same local keys and different graph
    # identity. Its read results must not change the first project's results.
    for v,db in databases.items():
        other=provision(db,name+'-isolation');publish(db,other,new)
        assert [read(db,other,a,r) for a,r in requests]==expected_new
        assert [read(db,members[v],a,r) for a,r in requests]==expected
    measurements=[]
    for workers in (1,5,20):
        rounds={v:[[] for _ in requests] for v in databases}
        paired={v:[[] for _ in requests] for v in databases}
        for cycle in range(warm_rounds):
            for v in (list(databases) if cycle%2==0 else list(reversed(databases))):
                db=databases[v];db.snapshot_reads=True
                before=db.meter();cpu=time.process_time()
                data=readings(db,members[v],requests,expected,workers,max(1,(8+workers-1)//workers))
                for i,arr in enumerate(data):
                    rounds[v][i].extend(arr);paired[v][i].append(metrics(arr)['p95_ms'])
                emit('J24-round',profile=name,readers=workers,variant=v,round=cycle,metrics=[metrics(a) for a in data],python_cpu_ms=(time.process_time()-cpu)*1000,work=db.delta(before))
        for i in range(len(requests)):
            measurements.append({'scenario':f'warm/{workers}/{i}','paired_p95_ms':{v:r[i] for v,r in paired.items()},**{v:metrics(r[i]) for v,r in rounds.items()}})
    if os.environ.get('KNOWLEDGE_TEST_DEDICATED_SQL')=='1':
        samples={v:[[] for _ in requests] for v in databases}
        for cycle in range(cold_rounds):
            for v in (list(databases) if cycle%2==0 else list(reversed(databases))):
                for i,(action,args) in enumerate(requests):
                    cold_reset(databases[v]);elapsed,value=clock(lambda:read(databases[v],members[v],action,args))
                    assert value==expected[i];samples[v][i].append(elapsed)
        for i in range(len(requests)):
            measurements.append({'scenario':f'cold/{i}','paired_p95_ms':{v:r[i] for v,r in samples.items()},**{v:metrics(r[i]) for v,r in samples.items()}})
    for snapshot in (False,True):
        for workers in (1,5,20):
            rounds={v:[[] for _ in requests] for v in databases}
            paired={v:[[] for _ in requests] for v in databases}
            for cycle in range(mixed_rounds):
                for v,db in databases.items():
                    before=db.meter()
                    data,versions=overlap(db,members[v],old,new,requests,expected,expected_new,workers,snapshot)
                    for i,arr in enumerate(data):
                        rounds[v][i].extend(arr);paired[v][i].append(metrics(arr)['p95_ms'])
                    emit('J23',profile=name,variant=v,readers=workers,snapshot=snapshot,round=cycle,old_new=versions,metrics=[metrics(a) for a in data],work=db.delta(before))
            for i in range(len(requests)):
                measurements.append({'scenario':f'mixed/{snapshot}/{workers}/{i}','paired_p95_ms':{v:r[i] for v,r in paired.items()},**{v:metrics(r[i]) for v,r in rounds.items()}})
    result={'name':name,'nodes':len(old[1]),'edges':len(old[2]),'storage':sizes,'storage_detail':details,
            'publication':times,'publication_work':publication_work,'first_publication_ms':initial,'reads':measurements,'correctness':True,
            'cold_cache_measured':os.environ.get('KNOWLEDGE_TEST_DEDICATED_SQL')=='1'}
    emit('J22-J24',**result)
    return result


def round_count(kind,minimum):
    rounds=int(os.environ.get('KNOWLEDGE_QUALIFICATION_'+kind+'_ROUNDS',minimum))
    if not minimum<=rounds<=100:raise ValueError('invalid qualification round count')
    return rounds


def main():
    require_checks()
    databases={'v8':QualificationSql(os.environ['KNOWLEDGE_TEST_MSSQL_COMPARE_V8']),
               'compact':OptimizedCompactSql(os.environ['KNOWLEDGE_TEST_MSSQL_COMPARE_COMPACT'])}
    # Preflight both targets before performing any mutation; they must differ.
    for db in databases.values():require_empty_database(db)
    if databases['v8'].connection_string==databases['compact'].connection_string:raise RuntimeError('distinct benchmark DBs required')
    with databases['v8'].transaction() as a,databases['compact'].transaction() as b:
        sql="SELECT CONVERT(nvarchar(128),SERVERPROPERTY('ServerName')),DB_NAME()"
        if tuple(a.execute(sql).fetchone())==tuple(b.execute(sql).fetchone()):raise RuntimeError('distinct benchmark DBs required')
    for db in databases.values():
        db.initialize();db.enable_snapshot_reads();db.snapshot_reads=True
    with databases['compact'].transaction() as c:install(c);install_catalog(c)
    profiles=[qualify(databases,600,'small')]
    # First profile is kept for isolation checks; the larger profile's physical
    # storage includes earlier data equally on both sides. Report that aggregate.
    profiles.append(qualify(databases,2400,'larger-cumulative'))
    for v,db in databases.items():
        emit('J22-init',variant=v)
        init_benchmark(db.connection_string,file_count=100,db_class=type(db))
    emit('J26',**assess(profiles,fresh_install_only=True))


if __name__=='__main__':main()
