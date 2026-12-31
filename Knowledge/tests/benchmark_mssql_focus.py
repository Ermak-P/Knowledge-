"""J27/J28/J31 targeted A/B/C on disposable SQL databases.

No production data, schema migration, or v9 bootstrap. Same compact tables
for legacy and optimized readers; separate v8 baseline. All timed responses
are compared in full through authenticated public reads.
"""
import os
import time
from statistics import median
from knowledge.server.mssql import SqlServer
from knowledge.shared.util import digest
from benchmark_safety import require_checks,require_empty_database
from benchmark_mssql_qualification import (
    QualificationSql,CompactSql,OptimizedCompactSql,provision,publish,read,readings,fixture_graph,
)
from benchmark_mssql_storage_prototypes import clock,emit,metrics,review_experiment,review_size_experiment,mixed_review_experiment
from storage_prototype import install,install_catalog
from test_server_storage_v6 import scope


def order(variants,cycle):
    variants=list(variants)
    if cycle>=3:variants.reverse()
    offset=cycle%len(variants)
    return variants[offset:]+variants[:offset]


def probe_frontier(old,new,member,graph):
    meta,nodes,_,_=graph
    with new.transaction() as c:
        pid,*_=new.authorize(c,member[1],member[0],'reader',False)
    for indices in ([4],[0],list(range(32))):
        frontier=[digest(nodes[i]['id']) for i in indices]
        for column,other in (('source_id','target_id'),('target_id','source_id')):
            variants={'legacy':old,'optimized':new}
            times={v:[] for v in variants};work={v:[] for v in variants}
            expected=None
            for cycle in range(6):
                for v in order(variants,cycle):
                    db=variants[v];before=db.meter()
                    def run():
                        with db.transaction(snapshot=True) as c:
                            return db.edges.frontier(c,pid,scope(meta),frontier,column,other)
                    elapsed,actual=clock(run)
                    if expected is None:expected=actual
                    else:assert actual==expected
                    times[v].append(elapsed);work[v].append(db.delta(before))
            emit('J27-frontier',nodes=len(nodes),roots=len(indices),dense=indices==[0],direction=column,
                 rows=len(expected),metrics={v:metrics(t) for v,t in times.items()},
                 logical_reads={v:median([r['logical_reads'] for r in x]) for v,x in work.items()},
                 sql_cpu_ms={v:median([r['sql_cpu_ms'] for r in x]) for v,x in work.items()},exact=True)


def profile(databases,members,graph):
    variants=list(databases)
    probe_frontier(databases['legacy'],databases['optimized'],members['optimized'],graph)
    tiny={'query':'Node4','project':'P4/P.csproj','depth':1,'max_bytes':1024}
    scenarios=[
        ('1KiB-project-depth1','symbols',tiny,(1,5,20)),
        ('1KiB-project-depth0','symbols',{**tiny,'depth':0},(1,)),
        ('1KiB-no-project','symbols',{k:v for k,v in tiny.items() if k!='project'},(1,)),
        ('architecture-full','architecture',{'max_items':60,'max_bytes':65536},(1,5,20)),
        ('architecture-filtered','architecture',{'query':'P4','max_items':20,'max_bytes':16000},(1,)),
    ]
    for name,action,args,worker_counts in scenarios:
        expected=read(databases['v8'],members['v8'],action,args)
        for v in variants:
            assert read(databases[v],members[v],action,args)==expected
        for n in worker_counts:
            # One request kind per round, so IO/CPU causally belongs to it.
            samples={v:[] for v in variants};rounds={v:[] for v in variants};work={v:[] for v in variants}
            for cycle in range(12 if name.startswith('architecture') else 6):
                for v in order(variants,cycle):
                    db=databases[v];before=db.meter();cpu=time.process_time()
                    data=readings(db,members[v],[(action,args)],[expected],n,max(1,(8+n-1)//n))[0]
                    samples[v].extend(data);rounds[v].append(metrics(data));work[v].append({**db.delta(before),'python_cpu_ms':(time.process_time()-cpu)*1000})
            result={v:metrics(t) for v,t in samples.items()}
            emit('J27-J28',name=name,readers=n,nodes=len(graph[1]),metrics=result,rounds=rounds,
                 work=work,response_digest=digest(expected),exact=True,
                 optimized_vs_v8=result['optimized']['p95_ms']/result['v8']['p95_ms']-1,
                 optimized_vs_legacy=result['optimized']['p95_ms']/result['legacy']['p95_ms']-1)


def main():
    require_checks()
    baseline=QualificationSql(os.environ['KNOWLEDGE_TEST_MSSQL_COMPARE_V8'])
    compact=OptimizedCompactSql(os.environ['KNOWLEDGE_TEST_MSSQL_COMPARE_COMPACT'])
    review=SqlServer(os.environ['KNOWLEDGE_TEST_MSSQL_PROTOTYPE'])
    # Preflight all destinations and verify independent physical databases.
    identities=[]
    for db in (baseline,compact,review):
        require_empty_database(db)
        with db.transaction() as c:
            identities.append(tuple(c.execute("SELECT CONVERT(nvarchar(128),SERVERPROPERTY('ServerName')),DB_NAME()").fetchone()))
    if len(set(identities))!=3:raise RuntimeError('distinct benchmark DBs required')
    legacy=CompactSql(compact.connection_string,snapshot_reads=True)
    for db in (baseline,compact):
        db.initialize();db.enable_snapshot_reads();db.snapshot_reads=True
    with compact.transaction() as c:install(c);install_catalog(c)
    databases={'v8':baseline,'legacy':legacy,'optimized':compact}
    for count in (600,2400):
        graph=fixture_graph(count)
        a,b=provision(baseline,f'focus-{count}'),provision(compact,f'focus-{count}')
        publish(baseline,a,graph);publish(compact,b,graph)
        # Rebuild the same physical indexes for every candidate before timing.
        from benchmark_mssql_qualification import storage
        storage(baseline);storage(compact)
        profile(databases,{'v8':a,'legacy':b,'optimized':b},graph)
    review.initialize()
    with review.transaction() as c:install(c)
    review_experiment(review);review_size_experiment(review);mixed_review_experiment(review)


if __name__=='__main__':main()
