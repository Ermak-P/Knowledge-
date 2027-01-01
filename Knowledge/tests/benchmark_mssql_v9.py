"""Fresh-schema workload, optionally compared with a historical Git checkout.

Only disposable databases. A reference is independently initialized by its
own installed source; no old SQL implementation or transfer path is in v9.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
from threading import Barrier,Lock
from time import perf_counter

from benchmark_safety import require_checks,require_empty_database
from knowledge.server import semantic,diagnostics
from knowledge.server.mssql import SqlServer
from knowledge.shared.util import canonical_json,digest
from server_graph_fixture import fixture_graph

COUNTS=(600,2400)
SCENARIOS=(
    ('release-depth2','symbols',{'query':'Node4','configuration':'Release','max_bytes':16000},(1,5,20)),
    ('1KiB-project','symbols',{'query':'Node4','project':'P4/P.csproj','depth':1,'max_bytes':1024},(20,)),
    ('architecture','architecture',{'max_items':60,'max_bytes':65536},(20,)),
)
PARITY=(
    ('symbols',{'query':'Node0','direction':'both','max_items':50,'max_bytes':65536}),
    ('impact',{'query':'Node4','direction':'incoming','max_items':25,'max_bytes':24000}),
    ('symbols',{'query':'Node0','source_path':'P0/Code0.cs','direction':'outgoing','max_bytes':65536}),
    ('tests',{'max_items':15,'max_bytes':16000}),
)
COMMON=('semantic_graphs','semantic_nodes','semantic_names','semantic_edges','semantic_di','semantic_di_links','semantic_files')
TOKEN='synthetic-v9-benchmark-reader-token-0123456789'


class Measured(SqlServer):
    def __init__(self,*args,**kwargs):
        super().__init__(*args,**kwargs);self.lock=Lock();self.reads=0
    @contextmanager
    def transaction(self,**kwargs):
        with super().transaction(**kwargs) as c:
            sql='SELECT logical_reads FROM sys.dm_exec_sessions WHERE session_id=@@SPID'
            before=c.execute(sql).fetchone()[0]
            yield c
            after=c.execute(sql).fetchone()[0]
            with self.lock:self.reads+=after-before


def metrics(values):
    rows=sorted(values)
    return dict(samples=len(rows),p50_ms=round(median(rows),3),p95_ms=round(rows[(95*len(rows)+99)//100-1],3))


def db_for(role):
    return Measured(os.environ['KNOWLEDGE_TEST_MSSQL_'+role],snapshot_reads=True)


def project(count):
    return 'benchmark-graph-'+str(count)


def read(db,count,action,args):
    return db.execute(TOKEN+str(count),project(count),action,args)


def prepare(role):
    db=db_for(role);require_empty_database(db);db.initialize();db.enable_snapshot_reads()
    result={}
    for count in COUNTS:
        name=project(count)
        admin=db.provision('benchmark-org',name,name+'-admin','admin')
        # Stable synthetic token for the isolated child processes.
        db._provision('benchmark-org',name,name+'-reader','reader',30,False,TOKEN+str(count))
        graph=fixture_graph(count);release=fixture_graph(160,'Release')
        def publish(value):
            meta=value[0]
            with db.transaction() as c:
                pid,*_=db.authorize(c,admin,name,'admin',True)
                if not c.execute('SELECT project_id FROM kn.source_snapshots WHERE project_id=?',pid).fetchone():
                    c.execute('INSERT INTO kn.source_snapshots(project_id,revision,[identity],metadata) VALUES(?,?,?,?)',
                              pid,meta['revision'],meta['identity'],canonical_json({'identity':meta['identity'],'revision':meta['revision']}))
                semantic.publish(c,pid,value)
        times=[]
        for _ in range(3):
            start=perf_counter();publish(graph);times.append((perf_counter()-start)*1000)
        publish(release)
        queries=[(a,r) for _,a,r,_ in SCENARIOS]+list(PARITY)
        outputs=[read(db,count,a,r) for a,r in queries]
        assert all(v['ok'] for v in outputs) and outputs[0]['symbols'] and outputs[2]['components']
        result[str(count)]={'digests':[digest(v) for v in outputs],'publication':metrics(times)}
    tables=COMMON+('semantic_node_ids','semantic_graph_summary') if db.SCHEMA_VERSION==9 else COMMON
    with db.transaction() as c:
        for table in tables:c.execute('ALTER INDEX ALL ON kn.'+table+' REBUILD')
    rows=diagnostics.report(db)['sections']['storage']
    assert rows['available'],rows
    return {'schema':db.SCHEMA_VERSION,'profiles':result,
            'storage_bytes':sum(r['used_bytes'] for r in rows['rows'] if r['table_name'] in tables)}


def sample(role,count,name,workers):
    db=db_for(role);db.check_schema()
    _,action,args,_=next(s for s in SCENARIOS if s[0]==name)
    expected=read(db,count,action,args)
    before=db.reads;barrier=Barrier(workers)
    def worker(_):
        barrier.wait(60);times=[]
        for _ in range(max(2,20//workers)):
            start=perf_counter();actual=read(db,count,action,args);times.append((perf_counter()-start)*1000)
            assert actual==expected
        return times
    with ThreadPoolExecutor(max_workers=workers) as pool:
        times=[x for batch in pool.map(worker,range(workers)) for x in batch]
    return {'times':times,'logical_reads_per_request':(db.reads-before)/len(times),'digest':digest(expected)}


def emit(**value):
    print(canonical_json(value),flush=True)


def child(src,role,operation,*args):
    env={**os.environ,'PYTHONPATH':str(src)}
    command=[sys.executable,str(Path(__file__).resolve()),'--worker',role,operation,*map(str,args)]
    return json.loads(subprocess.check_output(command,env=env,text=True))


def main():
    require_checks()
    parser=argparse.ArgumentParser()
    parser.add_argument('--reference-src',type=Path,help='Optional historical package source directory')
    parser.add_argument('--worker',nargs='+',help=argparse.SUPPRESS)
    options=parser.parse_args()
    if options.worker:
        role,operation,*args=options.worker
        emit(**(prepare(role) if operation=='prepare' else sample(role,int(args[0]),args[1],int(args[2]))))
        return
    variants={'V9':Path(__file__).resolve().parents[1]/'src'}
    if options.reference_src:variants={'REFERENCE':options.reference_src.resolve(),**variants}
    # Fail closed before any initialization; distinct fresh physical databases.
    identities=[]
    for role in variants:
        db=db_for(role);require_empty_database(db)
        with db.transaction() as c:
            identities.append(tuple(c.execute("SELECT CONVERT(nvarchar(128),SERVERPROPERTY('ServerName')),DB_NAME()").fetchone()))
    if len(set(identities))!=len(identities):raise RuntimeError('distinct benchmark DBs required')
    prepared={role:child(src,role,'prepare') for role,src in variants.items()}
    for role,value in prepared.items():emit(scenario='prepare',variant=role,**value)
    assert prepared['V9']['schema']==9
    if 'REFERENCE' in prepared:
        for count in COUNTS:
            assert prepared['V9']['profiles'][str(count)]['digests']==prepared['REFERENCE']['profiles'][str(count)]['digests']
        emit(scenario='storage',v9_bytes=prepared['V9']['storage_bytes'],reference_bytes=prepared['REFERENCE']['storage_bytes'])
    # Alternate reference/current order in every round. The historical code is
    # run in another interpreter, not imported into the production package.
    for count in COUNTS:
        for name,_,_,workers_list in SCENARIOS:
            for workers in workers_list:
                rounds={role:[] for role in variants}
                for cycle in range(5):
                    order=list(variants) if cycle%2==0 else list(reversed(variants))
                    for role in order:
                        rounds[role].append(child(variants[role],role,'sample',count,name,workers))
                    assert len({rounds[role][-1]['digest'] for role in variants})==1
                summary={role:{**metrics([t for r in items for t in r['times']]),
                               'round_p95_ms':[metrics(r['times'])['p95_ms'] for r in items],
                               'logical_reads_per_request':round(median(r['logical_reads_per_request'] for r in items),1)}
                         for role,items in rounds.items()}
                ratio=None if 'REFERENCE' not in summary else summary['V9']['p95_ms']/summary['REFERENCE']['p95_ms']
                emit(scenario=name,nodes=count,readers=workers,exact=True,metrics=summary,p95_ratio=ratio)
                # Latency on shared runners is reported rather than silently
                # discarding a noisy/regressed round. Logical work is separate.


if __name__=='__main__':main()
