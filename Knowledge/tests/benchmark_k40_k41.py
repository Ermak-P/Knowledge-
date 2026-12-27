"""Opt-in synthetic K40/K41 benchmark; never uses a user's actual store.

Default: 12,500 extra C# declarations, populated dictionary and synthetic
compiler graph, 30 ordinary MCP samples, 30 warm single-worker samples and
30 spread across four independent workers per tool. This intentionally takes
minutes. Use --reference-samples 3 for a quick directional baseline; such
a baseline does not qualify p95. Run in the installed Python environment.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor,ProcessPoolExecutor
import multiprocessing
from contextlib import ExitStack
import json
import os
from pathlib import Path
import subprocess
import sys
from time import perf_counter
from unittest.mock import patch

from benchmark_reads import stats
from test_k22_k28 import RemainingFixture
from knowledge.adapters.dsh.native_read import dispatch
from knowledge.core import manual_knowledge,read_projection,read_snapshot


def emit(value):
    print(json.dumps(value,ensure_ascii=True),flush=True)


def peak_rss(pid):
    # Linux process high-water mark, not a cross-platform measurement.
    try:
        return next(int(line.split()[1])*1024 for line in Path(f'/proc/{pid}/status').read_text().splitlines()
                    if line.startswith('VmHWM:'))
    except (OSError,StopIteration,ValueError):
        return None


class Worker:
    def __init__(self,root,home):
        env={**os.environ,'HOME':str(home),'USERPROFILE':str(home)}
        self.process=subprocess.Popen([sys.executable,'-I','-B','-X','utf8','-m',
            'knowledge.adapters.dsh.native_read','--root',str(root),'--worker','--profile'],
            stdin=subprocess.PIPE,stdout=subprocess.PIPE,env=env)
        self.sequence=0

    def close(self):
        self.process.stdin.close()
        try:self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:self.process.kill();self.process.wait()
        self.process.stdout.close()

    def read(self,request,reference):
        self.sequence+=1
        start=perf_counter()
        self.process.stdin.write(json.dumps({'id':self.sequence,'request':request}).encode()+b'\n')
        self.process.stdin.flush()
        frame=json.loads(self.process.stdout.readline())
        elapsed=(perf_counter()-start)*1000
        actual=json.loads(frame['response'])
        assert frame['id']==self.sequence and actual==reference,{'request':request,'different_keys':[k for k in set(actual)|set(reference) if actual.get(k)!=reference.get(k)],'actual_result':actual.get('result'),'expected_result':reference.get('result')}
        assert 'receipt_validation' not in frame['profile']['timings'],frame['profile']
        return elapsed,max(0,elapsed-frame['profile']['elapsed_ms']),peak_rss(self.process.pid)


def summarize(rows):
    memory=[r[2] for r in rows if r[2] is not None]
    return {**stats([r[0] for r in rows]),
            'transport_overhead':stats([r[1] for r in rows]),
            'max_worker_peak_rss_bytes':max(memory) if memory else None}


def reference_sample(root_request):
    root,request=root_request
    start=perf_counter()
    value=json.loads(dispatch(root,request,force_mcp=True))
    return (perf_counter()-start)*1000,value


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--facts',type=int,default=12500)
    parser.add_argument('--samples',type=int,default=30)
    parser.add_argument('--reference-samples',type=int,default=30)
    parser.add_argument('--reference-sessions',type=int,default=1,help='Independent ordinary MCP processes; set to 4 for paired concurrent samples')
    parser.add_argument('--sessions',type=int,default=4)
    parser.add_argument('--updates',action='store_true')
    parser.add_argument('--tools',default='dictionary,gaps,overlay,impact',help='Comma-separated subset for targeted qualification')
    a=parser.parse_args()
    assert a.facts>=10 and a.samples>=a.sessions>=1 and a.reference_samples>=a.reference_sessions>=1
    f=RemainingFixture()
    try:
        f.setUp()
        # The four-project fixture already has some real lexical facts.
        # Add ten files without changing the existing synthetic graph edges.
        for i in range(10):
            (f.root/'Core'/f'Benchmark{i}.cs').write_text(''.join(f'public class BenchmarkWidget{j} {{}}\n'
                    for j in range(i,a.facts,10)),encoding='utf8')
        f.commit()
        update=manual_knowledge.run(f.store,initialize=False)
        assert update['import']['state']=='ACKNOWLEDGED',update
        f.term()
        home=f.base/'host'
        with patch.object(read_projection,'cache_root',return_value=home/'.knowledge-read-cache-v1'), \
             patch.dict(os.environ,{'HOME':str(home),'USERPROFILE':str(home)}):
            # Both the compiler graph and the canonical read projection must
            # be signed by the very same host key that fresh workers will use.
            built=f.build()
            assert built.get('published'),built
            assert read_snapshot.prime(f.store)
            preflight=json.loads(dispatch(f.root,{'tool':'knowledge_impact','arguments':{'query':f.symbol_id('Core','Work')}},force_mcp=True))
            assert preflight.get('affected'),preflight
            emit({'extra_declarations':a.facts,'database_bytes':f.store.path.stat().st_size,
                  'synthetic_graph':True,'samples':a.samples,'reference_samples':a.reference_samples,'reference_sessions':a.reference_sessions,'sessions':a.sessions})
            tools=[('dictionary',{'query':'LicenseType'}),('gaps',{}),('overlay',{}),
                   ('impact',{'query':f.symbol_id('Core','Work')})]
            selected=set(a.tools.split(','))
            assert selected and selected<={name for name,_ in tools}
            tools=[(name,args) for name,args in tools if name in selected]
            with ExitStack() as stack:
                workers=[Worker(f.root,home) for _ in range(a.sessions)]
                for w in workers:stack.callback(w.close)
                executor=stack.enter_context(ThreadPoolExecutor(max_workers=a.sessions))
                references=stack.enter_context(ProcessPoolExecutor(max_workers=a.reference_sessions,mp_context=multiprocessing.get_context('spawn'))) if a.reference_sessions>1 else None
                for tool,args in tools:
                    request={'tool':'knowledge_'+tool,'arguments':args};reference=None;ordinary=[]
                    # Reference is always the previous MCP validation path,
                    # not a second invocation of the optimized worker.
                    inputs=[(f.root,request)]*a.reference_samples
                    samples=references.map(reference_sample,inputs) if references else map(reference_sample,inputs)
                    for elapsed,value in samples:
                        ordinary.append(elapsed)
                        if reference is None:reference=value
                        assert value==reference and value['ok'],value
                    if tool=='dictionary':assert reference['terms']
                    if tool=='impact':assert reference['affected'],reference
                    if tool=='overlay':assert not reference['changes']
                    first=workers[0].read(request,reference)
                    single=[workers[0].read(request,reference) for _ in range(a.samples)]
                    # Each session has a serial worker and a private process
                    # cache; no hidden queue shared with other sessions.
                    counts=[a.samples//a.sessions+int(i<a.samples%a.sessions) for i in range(a.sessions)]
                    def session(index):
                        w=workers[index];w.read(request,reference)
                        return [w.read(request,reference) for _ in range(counts[index])]
                    concurrent=[row for group in executor.map(session,range(a.sessions)) for row in group]
                    emit({'tool':tool,'ordinary_mcp':stats(ordinary),'resident_first_ms':round(first[0],2),
                          'warm_worker':summarize(single),'concurrent_workers':summarize(concurrent),
                          'equal_responses':len(ordinary)+len(single)+len(concurrent)})
            if a.updates:
                # The force flag gives the full physical path on the same
                # fixture; a second run follows the verified no-op path.
                for force in [True,False,False]:
                    started=perf_counter();value=manual_knowledge.run(f.store,initialize=False,force_repack=force)
                    emit({'update_force':force,'elapsed_ms':round((perf_counter()-started)*1000,2),'report':value})
    finally:f.doCleanups()


if __name__=='__main__':main()
