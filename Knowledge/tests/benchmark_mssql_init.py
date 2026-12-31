"""Measure the actual Git → source → Roslyn → ready path on a disposable DB."""
import os
import tempfile
import time
import uuid
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from statistics import median
from threading import Lock
from concurrent.futures import ThreadPoolExecutor

from knowledge.server.mssql import SqlServer
from knowledge.server import initialization, background
from knowledge.shared.util import canonical_json, digest
from server_fixtures import fixture, git


class MeasuredSql(SqlServer):
    def __init__(self,*args,**kwargs):
        super().__init__(*args,**kwargs)
        self.counts=Counter()
        self.lock=Lock()

    @contextmanager
    def transaction(self,**kwargs):
        with super().transaction(**kwargs) as cursor:
            db=self
            class MeasuredCursor:
                def execute(self,sql,*params):
                    start=time.perf_counter()
                    try:return cursor.execute(sql,*params)
                    finally:
                        size=sum(len(v.encode('utf-16-le')) if isinstance(v,str) else len(v) if isinstance(v,bytes) else 8 for v in params)
                        with db.lock:
                            db.counts.update(execute=1,parameter_bytes=size,execute_ms=(time.perf_counter()-start)*1000)
                def __getattr__(self,name):return getattr(cursor,name)
            yield MeasuredCursor()


def measure(db,label,function):
    with db.lock:before=db.counts.copy()
    start=time.perf_counter();cpu=time.process_time()
    result=function()
    with db.lock:delta={k:round(v-before[k],3) for k,v in db.counts.items()}
    print(canonical_json({'scenario':label,'elapsed_ms':round((time.perf_counter()-start)*1000,3),
                          'python_cpu_ms':round((time.process_time()-cpu)*1000,3),**delta}),flush=True)
    return result


def run(dsn,*,file_count=100,db_class=MeasuredSql):
    from benchmark_safety import require_checks
    require_checks() # this helper runs inside the preflighted scale benchmark
    analyzer=os.environ.get('KNOWLEDGE_ROSLYN_ANALYZER')
    if not analyzer:
        print(canonical_json({'scenario':'initialization','available':False,'reason':'Roslyn analyzer not configured'}),flush=True)
        return
    assert 20<=file_count<=1000
    db=db_class(dsn,snapshot_reads=True)
    tag=uuid.uuid4().hex;project='bench-init-'+tag;token='member-'+tag
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp);fixture(root)
        (root/'Core/ExternalManagement.cs').write_text('namespace Demo; public interface IService { int Run(); } public class Service : IService { public int Run()=>1; } public class Consumer { public int Call(IService s)=>s.Run(); }',encoding='utf-8')
        for n in range(file_count):
            (root/f'Core/Item{n}.cs').write_text(f'namespace Demo; public class Item{n} {{ public int Value()=>{n}; }}',encoding='utf-8')
        (root/'Pilot.slnx').write_text('<Solution><Project Path="Core/Core.csproj" /></Solution>',encoding='utf-8')
        git(root,'add','.');git(root,'commit','-m','benchmark');ref='refs/remotes/origin/main';git(root,'update-ref',ref,'HEAD')
        config={'root':str(root),'ref':ref,'semantic':{'solution':'Pilot.slnx','analyzer':analyzer},
                'bootstrap':{'organization':'benchmark-'+tag,'principal':project}}
        configs={project:config}
        start=lambda:initialization.advance(db,token,project,configs)
        def poll(job):
            return initialization.status(db,token,project,configs,{'stage':job['stage'],'job':job['job']})
        def fill(label,first):
            assert first['stage']=='source',first
            worked=measure(db,label+'.source',lambda:db.source_work_once(configs));assert worked
            second=poll(first);assert second['stage']=='semantic',second
            worked=measure(db,label+'.roslyn',lambda:background.run_once(db,configs));assert worked
            ready=poll(second);assert ready['state']=='ready' and ready['semantic']['symbols']>0,ready
            print(canonical_json({'scenario':label+'.ready','files':ready['files'],'observations':ready['observations'],
                                  'semantic':ready['semantic'],'claims':ready['claims']}),flush=True)
            return ready
        first=measure(db,'initialize.start',lambda:initialization.start(db,'operator',project,configs,bootstrap=True,member_token=token))
        ready=fill('initialize',first)
        repeat=measure(db,'initialize.repeat',start);assert repeat==ready
        # A new DB client has no warm in-process inventory.
        db=db_class(dsn,snapshot_reads=True);db.check_schema()
        repeat=measure(db,'initialize.restart',start);assert repeat==ready
        for action,args,check in [
            ('source_context',{'task':'Consumer'},lambda r:bool(r['observations'])),
            ('context',{'task':'Consumer'},lambda r:r['result']=='source-match'),
            ('symbols',{'query':'Consumer','project':'Core/Core.csproj'},lambda r:bool(r['symbols'])),
            ('impact',{'query':'Run'},lambda r:bool(r['symbols'])),
            ('tests',{},lambda r:r['ok']),
            ('architecture',{},lambda r:bool(r['components'])),
        ]:
            expected=db.execute(token,project,action,args)
            assert check(expected),(action,expected)
            def sample(_):
                begin=time.perf_counter()
                result=db.execute(token,project,action,args)
                assert digest(result)==digest(expected),(action,result)
                return (time.perf_counter()-begin)*1000
            for workers in (1,5,20):
                def requests():
                    with ThreadPoolExecutor(max_workers=workers) as pool:
                        timings=sorted(pool.map(sample,range(40)))
                    print(canonical_json({'scenario':action,'workers':workers,'p50_ms':round(median(timings),3),
                                          'p95_ms':round(timings[37],3),'response_bytes':len(canonical_json(expected).encode()),
                                          'response_digest':digest(expected)}),flush=True)
                measure(db,action+'.calls.'+str(workers),requests)
        # About 1% changed files, plus one deletion and new file.
        for n in range(max(1,file_count//100)):
            (root/f'Core/Item{n}.cs').write_text(f'namespace Demo; public class Item{n} {{ public int Changed()=>{n}; }}',encoding='utf-8')
        (root/f'Core/Item{file_count-1}.cs').unlink()
        (root/'Core/New.cs').write_text('namespace Demo; public class NewType {}',encoding='utf-8')
        git(root,'add','-A');git(root,'commit','-m','incremental');git(root,'update-ref',ref,'HEAD')
        pending=start()
        new_revision=git(root,'rev-parse',ref)
        # Readers overlap durable publication; a graph may temporarily be
        # stale after the source commit. Each returned proof must agree with
        # the graph revision, and the final graph must be the new one.
        def mixed_reader(_):
            begin=time.perf_counter()
            result=db.execute(token,project,'symbols',{'query':'Consumer'})
            assert result['ok'],result
            if result['symbols']:
                assert result['revision'] in (ready['revision'],new_revision)
                assert all(p['revision']==result['revision'] for n in result['symbols'] for p in n['evidence'])
            else:
                assert result['result']=='semantic-index-stale-or-scope-unavailable',result
            return (time.perf_counter()-begin)*1000
        with ThreadPoolExecutor(max_workers=21) as pool:
            writer=pool.submit(fill,'refresh',pending)
            timings=sorted(pool.map(mixed_reader,range(80)))
            latest=writer.result()
        print(canonical_json({'scenario':'refresh.concurrent','readers':20,'p50_ms':round(median(timings),3),
                              'p95_ms':round(timings[75],3)}),flush=True)
        assert latest['revision']!=ready['revision'] and latest['files']==ready['files']
        assert db.execute(token,project,'symbols',{'query':'NewType'})['symbols']
        assert not db.execute(token,project,'symbols',{'query':f'Item{file_count-1}'})['symbols']
        repeat=measure(db,'refresh.repeat',start);assert repeat==latest
