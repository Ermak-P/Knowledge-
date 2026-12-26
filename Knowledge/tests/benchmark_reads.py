"""Opt-in reproducible read benchmark. Synthetic Git only, no live user data.

Default: three fact counts, 30 samples per route; --matrix adds independent axes.
Cold-process = fresh Python interpreter; repeated-in-process = no startup.
OS page caches are not forcibly flushed. Both routes read the same database.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
from time import perf_counter
from fixtures import git,initialized
from knowledge.core import manual_knowledge,status_summary
from knowledge.adapters.dsh.native_read import dispatch


def fixture(root,facts,files,history):
    git(root,'init','-b','main');git(root,'config','user.name','Synthetic');git(root,'config','user.email','fixture@example.invalid')
    (root/'.gitignore').write_text('.knowledge/\n.knowledge-control.lock\n',encoding='utf8')
    for i in range(files):
        text=''.join(f'public class BenchmarkWidget{j} {{}}\n' for j in range(i,facts,files))
        (root/f'Part{i}.cs').write_text(text or '// synthetic no facts\n',encoding='utf8')
    def commit():
        git(root,'add','--all');git(root,'commit','-m','synthetic fixture')
        git(root,'update-ref','refs/remotes/origin/main','HEAD')
        git(root,'symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main')
    commit();s=initialized(root)
    result=manual_knowledge.run(s,initialize=True)
    assert result['import']['state']=='ACKNOWLEDGED',result
    for i in range(history):
        p=root/'Part0.cs';p.write_text('// synthetic revision '+str(i)+'\n'+p.read_text(encoding='utf8'),encoding='utf8')
        commit();manual_knowledge.run(s,initialize=False)
    return s


def stats(times):
    ordered=sorted(times)
    return {'samples':len(times),'median_ms':round(statistics.median(times),2),
            'p95_ms':round(ordered[max(0,(95*len(times)+99)//100-1)],2)}


def measure(root,samples,sessions,request,reference):
    raw=json.dumps(request).encode();rows={}
    def external(use_mcp):
        start=perf_counter()
        argv=[sys.executable,'-I','-B','-X','utf8','-m','knowledge.adapters.dsh.native_read','--root',str(root),'--profile']
        if use_mcp:argv+=['--mcp']
        result=subprocess.run(argv,input=raw,capture_output=True,check=True,timeout=600)
        assert json.loads(result.stdout)==reference
        return (perf_counter()-start)*1000,json.loads(result.stderr.splitlines()[-1])
    for name,use_mcp in [('mcp-process',True),('native-process',False)]:
        with ThreadPoolExecutor(max_workers=sessions) as pool:
            results=list(pool.map(lambda _:external(use_mcp),range(samples)))
        timings={}
        for _,profile in results:
            for key,v in profile['timings'].items():timings.setdefault(key,[]).append(v['ms'])
        rows[name]={**stats([v for v,_ in results]),'phase_medians_ms':{k:round(statistics.median(v),2) for k,v in timings.items()}}
    if sessions==1:
        times=[]
        for _ in range(samples):
            start=perf_counter();assert json.loads(dispatch(root,request))==reference;times.append((perf_counter()-start)*1000)
        rows['native-in-process']=stats(times)
        argv=[sys.executable,'-I','-B','-X','utf8','-m','knowledge.adapters.dsh.native_read','--root',str(root),'--worker','--profile']
        worker=subprocess.Popen(argv,stdin=subprocess.PIPE,stdout=subprocess.PIPE)
        try:
            timings=[];phases=[]
            for i in range(samples+1):
                start=perf_counter()
                worker.stdin.write(json.dumps({'id':i,'request':request}).encode()+b'\n');worker.stdin.flush()
                frame=json.loads(worker.stdout.readline())
                assert frame['id']==i and json.loads(frame['response'])==reference
                timings.append((perf_counter()-start)*1000);phases.append(frame['profile']['timings'])
            rows['native-worker']={'first_ms':round(timings[0],2),**stats(timings[1:]),
                'warm_phase_medians_ms':{key:round(statistics.median([p[key]['ms'] for p in phases[1:] if key in p]),2) for key in set().union(*(p.keys() for p in phases[1:]))}}
        finally:
            worker.stdin.close()
            try:worker.wait(timeout=10)
            except subprocess.TimeoutExpired:worker.kill();worker.wait()

    return rows


def k13_measure(root,samples,request,reference):
    """Cold = every sample starts a new Python interpreter on a primed DB.
    Warm = one managed protocol process. Check exact response equivalence and
    assert that historical receipts are not replayed for either route.
    """
    raw=json.dumps(request).encode()
    argv=[sys.executable,'-I','-B','-X','utf8','-m','knowledge.adapters.dsh.native_read','--root',str(root),'--profile']
    cold=[]
    for _ in range(samples):
        start=perf_counter()
        result=subprocess.run(argv,input=raw,capture_output=True,check=True,timeout=600)
        cold.append((perf_counter()-start)*1000)
        assert json.loads(result.stdout)==reference
        profile=json.loads(result.stderr.splitlines()[-1])
        assert 'receipt_validation' not in profile['timings'],profile
    worker=subprocess.Popen([*argv,'--worker'],stdin=subprocess.PIPE,stdout=subprocess.PIPE)
    try:
        warm=[]
        for i in range(samples+1):
            start=perf_counter()
            worker.stdin.write(json.dumps({'id':i,'request':request}).encode()+b'\n');worker.stdin.flush()
            frame=json.loads(worker.stdout.readline())
            elapsed=(perf_counter()-start)*1000
            assert frame['id']==i and json.loads(frame['response'])==reference
            assert 'receipt_validation' not in frame['profile']['timings'],frame['profile']
            if i:warm.append(elapsed)
            else:first=elapsed
        return {'cold_process':stats(cold),'resident_first_ms':round(first,2),'warm':stats(warm)}
    finally:
        worker.stdin.close()
        try:worker.wait(timeout=10)
        except subprocess.TimeoutExpired:worker.kill();worker.wait()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--counts',default='100,1500,12500')
    parser.add_argument('--samples',type=int,default=30)
    parser.add_argument('--files',type=int,default=10)
    parser.add_argument('--k13',action='store_true',help='Measure sealed fresh-process and resident context reads only')
    parser.add_argument('--matrix',action='store_true',help='Additionally vary history, files, concurrent sessions independently at 1500 facts')
    args=parser.parse_args()
    assert not (args.k13 and args.matrix),'K13 measures one session per fixture'
    assert args.samples>0 and args.files>0
    cases=[(int(n),args.files,0,1) for n in args.counts.split(',')]
    if args.matrix:cases += [(1500,args.files,3,1),(1500,150,0,1),(1500,args.files,0,4)]
    for facts,files,history,sessions in cases:
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            print(json.dumps({'building':dict(facts=facts,files=files,history_rounds=history,sessions=sessions)}),flush=True)
            store=fixture(root,facts,files,history)
            actual=status_summary.inspect(root)['knowledge']['active_claims']
            assert actual>=facts,(facts,actual)
            request={'tool':'knowledge_context','arguments':{'task':'BenchmarkWidget7'}}
            reference=json.loads(dispatch(root,request,force_mcp=True))
            assert reference['ok'] and reference['claims']
            result=k13_measure(root,args.samples,request,reference) if args.k13 else measure(root,args.samples,sessions,request,reference)
            print(json.dumps({'fixture':{'facts':facts,'files':files,'history_rounds':history,'sessions':sessions,
                'active_claims':actual,'database_bytes':store.path.stat().st_size},'routes':result}),flush=True)


if __name__=='__main__':main()
