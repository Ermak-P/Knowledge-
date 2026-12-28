"""Paired, reproducible reviewed learning benchmark on a synthetic queue.

Pass the previous release's learning.py to measure its exact loop against the
same current storage implementation. Without --baseline, compare eight
individual admissions (a conservative baseline) to a batch.
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
from statistics import median
import tempfile
from time import perf_counter
from fixtures import addition, fixture, git, initialized
from knowledge.core import discovery, learning
from knowledge.core.read_metrics import active
from knowledge.core.util import canonical_json, digest


def load_baseline(path):
    spec=importlib.util.spec_from_file_location('knowledge.core._baseline_learning',path)
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    return module.learn


def sequential(store,payload,**kwargs):
    results=[learning.learn(store,{'user':[],'observations':[row]},**kwargs) for row in payload['observations']]
    return {'candidate_count':sum(row['candidate_count'] for row in results)}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline',type=Path)
    parser.add_argument('--queue',type=int,default=2000)
    parser.add_argument('--repeats',type=int,default=3)
    args=parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        base=Path(tmp);seed=base/'seed';seed.mkdir();fixture(seed)
        origin=base/'origin.git';root=base/'project'
        git(base,'clone','--bare','--no-hardlinks',str(seed),str(origin))
        git(base,'clone','--no-hardlinks','-c','core.autocrlf=false',str(origin),str(root))
        store=initialized(root);discovery.automatic_scan(store)
        with store.connection(True) as db:
            items=(addition(f'benchmark.{i}',f'Synthetic pending benchmark observation {i}.') for i in range(args.queue))
            db.executemany('INSERT INTO queue VALUES (?,?,?,NULL)',((digest(v),canonical_json(v),'pending') for v in items))
        assert store.validate()['ok']
        original=store.path.read_bytes()
        path='Tests/Independent.cs';hash_value='sha256:'+hashlib.sha256((root/path).read_bytes()).hexdigest()
        payload={'user':[],'observations':[{'path':path,'line':1,'anchor':'public class Independent {}',
                  'statement':f'Independent fixture review #{i}.','hashes':[hash_value]} for i in range(8)]}
        checks=[('baseline',load_baseline(args.baseline) if args.baseline else sequential),('batch',learning.learn)]
        results={name:[] for name,_ in checks}
        for i in range(args.repeats):
            for name,run in checks if i%2 else reversed(checks):
                store.path.write_bytes(original)
                metrics={};token=active.set(metrics);start=perf_counter()
                try:result=run(store,payload,native=True)
                finally:active.reset(token)
                elapsed=(perf_counter()-start)*1000
                assert result['candidate_count']==8
                assert store.validate()['ok']
                results[name].append({'elapsed_ms':round(elapsed,2),
                                      'full_checks':metrics['db_quick_check']['calls'],'timings':metrics})
        print(json.dumps({'pending_queue':args.queue,'database_bytes':len(original),'observations':8,
            'exact_legacy_baseline':bool(args.baseline),'samples':results,
            'median_ms':{name:round(median(r['elapsed_ms'] for r in rows),2) for name,rows in results.items()}},indent=2))


if __name__=='__main__':main()
