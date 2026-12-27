"""Controlled K42 storage experiment; real SQLite and synthetic source only.

Run with PYTHONPATH=src:tests, optionally --sizes 128 192 256 750.
The mixed fixture contains discovery history, pending candidates, prepared
plans and document snapshots; each trial reports exact fixture composition.
Child-process peak RSS is isolated by route; neither OS cache nor disk is
artificially flushed. A separate first query and resident medians are reported.
"""
import argparse
import json
import os
from pathlib import Path
import random
import subprocess
import sys
import tempfile
from time import perf_counter
from unittest.mock import patch

from benchmark_reads import fixture, stats
from confluence_fixtures import document
from fixtures import addition
from knowledge.adapters.dsh.native_read import dispatch
from knowledge.core import confluence, physical_snapshot as ps, read_projection, read_snapshot, read_metrics
from knowledge.core.store import Store, candidate
from knowledge.core.storage_codec import pack
from knowledge.core.util import canonical_json, digest

MIB=1024*1024


def worker(args):
    root=Path(args.root);times=[];phases=[];request={'tool':'knowledge_context','arguments':{'task':'BenchmarkWidget7'}}
    with patch.object(read_projection,'cache_root',return_value=Path(args.cache)),patch.object(ps,'MIN_STREAM_BYTES',10**20 if args.route=='old' else 128*MIB):
        with read_snapshot.ReadSnapshot(durable=True).activate():
            reference=None
            for i in range(args.samples+1):
                metrics={};token=read_metrics.active.set(metrics)
                start=perf_counter()
                try:value=json.loads(dispatch(root,request))
                finally:read_metrics.active.reset(token)
                elapsed=(perf_counter()-start)*1000
                assert value['ok'] and value.get('claims'),value
                if reference is None:reference=value;first=elapsed
                else:
                    assert value==reference
                    times.append(elapsed);phases.append(metrics)
    try:
        import resource
        peak=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss*(1 if sys.platform=='darwin' else 1024)
    except ImportError:peak=None
    print(json.dumps({'route':args.route,'first_ms':round(first,2),'warm':stats(times),
        'snapshot_median_ms':stats([p['snapshot_digest']['ms'] for p in phases])['median_ms'],
        'peak_rss_bytes':peak,'result_hash':digest(reference)}))


def main(args):
    rng=random.Random(44)
    with tempfile.TemporaryDirectory() as folder:
        base=Path(folder).resolve();root=base/'repo';root.mkdir();cache=base/'fixture-cache'
        with patch.object(read_projection,'cache_root',return_value=cache):
            store=fixture(root,100,10,2)
            # Bulk setup is fixture-only. Validate every candidate and full
            # store before measuring; actual public prepare() creates plans.
            for batch in range(2):
                with store.connection(True) as db:
                    for i in range(args.queue//2):
                        name=f'pending.{batch}.{i}';item=addition(name,rng.randbytes(16*1024).hex())
                        value=candidate(item);db.execute('INSERT INTO queue VALUES (?,?,?,NULL)',(digest(value),pack(canonical_json(value)),'pending'))
                store.prepare()
            assert store.validate()['ok']
            pages=0
            for size_mib in args.sizes:
                while store.path.stat().st_size < size_mib*MIB:
                    length=min(15*MIB,max(MIB,size_mib*MIB-store.path.stat().st_size))
                    confluence.register(store,document(page=str(1000+pages),content=str(pages)+'.'+'x'*(length-10)))
                    pages+=1
                with store.observation_connection() as db:
                    mix={table:db.execute('SELECT count(*) FROM '+table).fetchone()[0] for table in ('queue','plans','scans','confluence_snapshots')}
                    mix['pending']=db.execute("SELECT count(*) FROM queue WHERE status='pending'").fetchone()[0]
                    mix['prepared']=db.execute("SELECT count(*) FROM plans WHERE status='PREPARED'").fetchone()[0]
                print(json.dumps({'size_mib':round(store.path.stat().st_size/MIB,2),'target_mib':size_mib,**mix}),flush=True)
                observations=[]
                for route in ('old','stream'):
                    host=base/('cache-'+route+'-'+str(size_mib))
                    result=subprocess.run([sys.executable,'-B',__file__,'--root',str(root),'--cache',str(host),
                        '--route',route,'--samples',str(args.samples)],capture_output=True,text=True,check=True,timeout=900)
                    data=json.loads(result.stdout);observations.append(data)
                    print(json.dumps(data),flush=True)
                assert observations[0]['result_hash']==observations[1]['result_hash']


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--sizes',nargs='+',type=int,default=[128,192,256,750])
    parser.add_argument('--queue',type=int,default=256)
    parser.add_argument('--samples',type=int,default=3)
    parser.add_argument('--root');parser.add_argument('--cache');parser.add_argument('--route',choices=['old','stream'])
    args=parser.parse_args()
    if args.root:worker(args)
    else:main(args)
