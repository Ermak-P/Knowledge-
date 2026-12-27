"""Synthetic near-capacity and verified graph reuse benchmark, no real Roslyn."""
from contextlib import closing
import json
from statistics import median
from time import perf_counter
from unittest.mock import patch
from knowledge.core import engineering_records as er, read_snapshot, semantic_index as sem, semantic_inputs
from knowledge.core.util import canonical_json, digest
from test_k42_k44 import K42K44


def sample(call, count=5):
    values=[];elapsed=[]
    for _ in range(count):
        start=perf_counter();values.append(call());elapsed.append((perf_counter()-start)*1000)
    assert all(v==values[0] for v in values)
    return round(median(elapsed),2),values[0]


def main():
    fixture=K42K44();fixture.setUp()
    try:
        store=fixture.store
        # Bulk-insert valid envelopes to simulate a legacy pre-archive store.
        # The full validation and archive command below are real.
        with store.connection(True) as db:
            entries=[]
            for i in range(1500):
                ident='bench-'+str(i)
                for version in range(1,4):
                    record={'kind':'decision','id':ident,'revision':version,'created_at':'2026-01-01T00:00:00+00:00','data':fixture.decision()}
                    entries.append((er.key('decision',ident,version),canonical_json({'record':record,'checksum':digest(record)})))
            db.executemany('INSERT INTO metadata(key,value) VALUES (?,?)',entries)
        assert store.validate()['ok']
        def status():
            with store.observation_connection() as db:return er.status(db)
        def history():
            with store.observation_connection() as db:return er.all_records(db)
        before_ms,before=sample(status);hist_ms,hist=sample(history,3)
        start=perf_counter();archive=er.archive(store,{});archive_ms=(perf_counter()-start)*1000
        after_ms,after=sample(status);after_hist_ms,after_hist=sample(history,3)
        assert hist==after_hist and store.validate()['ok']
        print(json.dumps({'benchmark':'near-capacity','before_status_ms':before_ms,'after_status_ms':after_ms,
              'before_history_ms':hist_ms,'after_history_ms':after_hist_ms,'archival_ms':round(archive_ms,2),
              'before_live':before['capacity']['live']['rows'],'after_live':after['capacity']['live']['rows'],
              'archived':archive['archived_rows'],'history_equal':True}),flush=True)
        fixture.build()
        with store.canonical_connection() as db:snapshot=sem.scope(store,db)
        prepared=semantic_inputs.prepare(fixture.root,snapshot,None,'Debug','net10.0')
        graphs,_=sem.read_graph(store,snapshot,'Debug','net10.0',prepared['solution'])
        meta,nodes,edges=graphs[0];prototype=next(n for n in nodes if n['kind']=='method' and n['project']=='Core/Core.csproj')
        symbols=list(nodes)
        for i in range(10000):
            name='Synthetic'+str(i);doc='M:Demo.Core.'+name
            symbols.append({**prototype,'name':name,'documentation_id':doc,'signature':doc,
                'id':sem.identifier(prototype['project'],'net10.0','Debug',doc)})
        sem.publish(store,snapshot,prepared,{'projects':meta['projects'],'symbols':symbols,'edges':edges,'di':meta['di'],
                    'compiler':meta['compiler'],'gaps':[],'unindexed_calls':meta['unindexed_calls']},meta['proofs'])
        def lookup():
            result=sem.query(store,'Synthetic9999',depth=0)
            assert result['symbols'];return result
        cold_ms,cold=sample(lookup,5)
        with read_snapshot.ReadSnapshot(durable=True).activate():
            assert lookup()==cold
            warm_ms,warm=sample(lookup,5)
        assert cold==warm
        print(json.dumps({'benchmark':'synthetic-exact-graph','nodes':len(symbols),'uncached_median_ms':cold_ms,
                          'verified_reuse_median_ms':warm_ms,'response_equal':True}),flush=True)
    finally:
        fixture.doCleanups()


if __name__=='__main__':main()
