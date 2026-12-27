"""Opt-in K37/K38 synthetic acceptance benchmark (real Git and SQLite).
Run from Knowledge with src and tests on PYTHONPATH; no user sources.
"""
import argparse
import json
import tempfile
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

from benchmark_reads import fixture, stats
from fixtures import git
from knowledge.core import engineering_intelligence as ei, engineering_records as er, feature_overlay as fo, read_snapshot, read_projection
from knowledge.adapters.dsh.native_read import dispatch


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--facts',type=int,default=12500);args=parser.parse_args()
    with tempfile.TemporaryDirectory() as name:
        base=Path(name).resolve();root=base/'repo';root.mkdir()
        with patch.object(read_projection,'cache_root',return_value=base/'cache'):
            store=fixture(root,args.facts,10,0)
            print(json.dumps({'database_bytes':store.path.stat().st_size,'requested_declarations':args.facts}),flush=True)
            checked=[];times=[];offset=0;original=er.Resolver.resolve
            def track(self,endpoint,*a,**kw):
                if endpoint['kind']=='claim':checked.append(endpoint['id'])
                return original(self,endpoint,*a,**kw)
            request={'tool':'knowledge_gaps','arguments':{}}
            with read_snapshot.ReadSnapshot(durable=True).activate(),patch.object(er.Resolver,'resolve',track):
                while True:
                    start=perf_counter()
                    r=json.loads(dispatch(root,request));times.append((perf_counter()-start)*1000)
                    assert r['result']=='knowledge-gaps',r
                    assert r['claim_offset']==offset and r['checked_claims']<=128
                    offset+=r['checked_claims']
                    if len(times)==1:print(json.dumps({'first':{k:r[k] for k in ('checked_claims','unchecked_claims','total_confirmed_claims')}}),flush=True)
                    if not r['next_cursor']:break
                    request['arguments']['cursor']=r['next_cursor']
            assert offset==r['total_confirmed_claims']==len(checked)==len(set(checked))==args.facts
            assert r['unchecked_claims']==0
            print(json.dumps({'traversal':stats(times),'all_claims_checked':offset,'unique_claims':len(set(checked)),'remaining':r['unchecked_claims']}),flush=True)
            rev=git(root,'rev-parse','HEAD').strip()
            paths=[f'Part{i}.cs' for i in range(10)]+[f'Missing{i}.cs' for i in range(118)]
            start=perf_counter();individual={p:x for p in paths if (x:=fo.tree_blob(root,rev,p))};old_ms=(perf_counter()-start)*1000
            start=perf_counter();batched=fo.tree_blobs(root,rev,paths);new_ms=(perf_counter()-start)*1000
            assert individual==batched
            print(json.dumps({'ls_tree_paths':len(paths),'per_path_calls':len(paths),'batched_calls':1,'per_path_ms':old_ms,'batch_ms':new_ms}),flush=True)
            for i in range(32):(root/f'Probe{i}.cs').write_bytes(b'/'*fo.MAX_FILE)
            result=fo.overlay(store,max_bytes=100000)
            assert result['read_bytes']==result['verification_read_bytes']==8*1024*1024
            assert result['budget_skipped_count']==16
            print(json.dumps({k:result[k] for k in ('read_bytes','verification_read_bytes','budget_skipped_count')}),flush=True)


if __name__=='__main__':main()
