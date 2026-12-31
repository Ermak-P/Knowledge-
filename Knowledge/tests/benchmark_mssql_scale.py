"""Populate a disposable SQL Server with up to 1,000,000 valid synthetic records.

Set KNOWLEDGE_TEST_MSSQL_SCALE to an isolated database DSN. No existing records
are removed. This uses set-based fixture inserts, then exercises the public RPC.
"""
import os
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from server_fixtures import record_addition
from knowledge.shared.util import canonical_json, digest
from knowledge.server.mssql import SqlServer
from benchmark_safety import require_empty_database,require_checks
from knowledge.server.diagnostics import report


def seed(db,pid,actor,pairs):
    patch=record_addition('scale.ScaleSentinel','Synthetic IdentifierScaleSentinel',status='INFERRED')['records']
    claim=canonical_json(patch['claims'][0])
    evidence=canonical_json(patch['evidence'][0])
    for start in range(0,pairs,10000):
        count=min(10000,pairs-start)
        with db.transaction() as c:
            # Number table, no dependency on catalog size or random row order.
            c.execute("CREATE TABLE #n(n int NOT NULL PRIMARY KEY)")
            c.execute("""WITH d(n) AS (SELECT n FROM (VALUES(0),(1),(2),(3),(4),(5),(6),(7),(8),(9)) d(n))
                INSERT INTO #n SELECT TOP (?) ?+a.n+10*b.n+100*c.n+1000*e.n FROM d a CROSS JOIN d b CROSS JOIN d c CROSS JOIN d e
                ORDER BY a.n+10*b.n+100*c.n+1000*e.n;""",count,start)
            c.execute("CREATE TABLE #records(id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY,kind varchar(16) NOT NULL,payload nvarchar(max) NOT NULL)")
            c.execute("""INSERT INTO #records SELECT CONCAT('scale.',n),'claims',REPLACE(CONVERT(nvarchar(max),?),N'ScaleSentinel',CONVERT(nvarchar(16),n)) FROM #n
                UNION ALL SELECT CONCAT('evidence.scale.',n),'evidence',REPLACE(CONVERT(nvarchar(max),?),N'ScaleSentinel',CONVERT(nvarchar(16),n)) FROM #n;""",claim,evidence)
            # All fixture values are ASCII. SQL varchar bytes equal canonical_json UTF-8 bytes.
            c.execute("""INSERT INTO kn.revisions(project_id,id,revision,payload,digest,actor)
                SELECT ?,id,1,payload,LOWER(CONVERT(char(64),HASHBYTES('SHA2_256',CONVERT(varchar(max),payload)),2)),? FROM #records""",pid,actor)
            c.execute("""INSERT INTO kn.records(project_id,id,kind,type,status,revision)
                SELECT ?,id,kind,CASE kind WHEN 'claims' THEN 'technical_fact' ELSE 'direct-technical' END,
                CASE kind WHEN 'claims' THEN 'INFERRED' ELSE 'active' END,1 FROM #records""",pid)
            c.execute("""INSERT INTO kn.record_links(project_id,source_id,target_id,relation)
                SELECT ?,CONCAT('scale.',n),CONCAT('evidence.scale.',n),'evidence' FROM #n UNION ALL
                SELECT ?,CONCAT('evidence.scale.',n),CONCAT('scale.',n),'substantiates' FROM #n""",pid,pid)
            c.execute("""INSERT INTO kn.claim_terms(project_id,term,id)
                SELECT ?,HASHBYTES('SHA2_256',CONCAT('"identifier',CONVERT(varchar(16),n),'"')),CONCAT('scale.',n) FROM #n
                UNION ALL SELECT ?,?,CONCAT('scale.',n) FROM #n""",pid,pid,bytes.fromhex(digest('synthetic')))
            c.execute("""INSERT INTO kn.claim_statements(project_id,id,statement_digest)
                SELECT ?,CONCAT('scale.',n),LOWER(CONVERT(char(64),HASHBYTES('SHA2_256',CONCAT('"Synthetic Identifier',CONVERT(varchar(16),n),'"')),2)) FROM #n""",pid)
            c.execute('INSERT INTO kn.evidence_paths(project_id,id,path_digest) SELECT ?,CONCAT(\'evidence.scale.\',n),? FROM #n',pid,digest('Fixture.cs'))
            c.execute('DROP TABLE #records; DROP TABLE #n')
        if start%100000==0:print('scale fixture records',2*(start+count),flush=True)


def main():
    require_checks()
    dsn=os.environ['KNOWLEDGE_TEST_MSSQL_SCALE']
    target=int(os.environ.get('KNOWLEDGE_SCALE_RECORDS','1000000'))
    assert 2000<=target<=1000000 and target%2==0
    db=SqlServer(dsn);require_empty_database(db);db.initialize();db.enable_snapshot_reads();db.snapshot_reads=True
    with db.transaction() as c:
        assert c.execute('SELECT COUNT_BIG(*) FROM kn.projects').fetchone()[0]==0,'benchmark requires an empty disposable database'
    suffix=uuid.uuid4().hex;org='scale-org-'+suffix;project='scale-'+suffix
    admin=db.provision(org,project,'scale-admin-'+suffix,'admin')
    with db.transaction() as c:pid,_,_,actor=db.authorize(c,admin,project,'admin',True)
    with db.transaction() as c:
        assert c.execute('SELECT COUNT_BIG(*) FROM kn.records').fetchone()[0]==0,'benchmark requires an empty disposable database'
    begin=time.perf_counter();seed(db,pid,actor,target//2)
    assert db.execute(admin,project,'status',{})['records']==target
    tokens=[admin]+[db.provision(org,project,'scale-reader-'+suffix+'-'+str(i),'reader') for i in range(19)]
    print('seed_seconds',round(time.perf_counter()-begin,2),flush=True)
    for workers in (1,5,10,20):
        def query(i):
            n=(i*7919+71)%(target//2);started=time.perf_counter()
            result=db.execute(tokens[i%workers],project,'context',{'task':'Identifier'+str(n)})
            assert [r['id'] for r in result['claims']]==['scale.'+str(n)],result
            return (time.perf_counter()-started)*1000
        with ThreadPoolExecutor(max_workers=workers) as pool:
            timings=sorted(pool.map(query,range(40)))
        print(f'MSSQL scale records={target} workers={workers} p95_ms={timings[37]:.2f}',flush=True)
    # A legitimate write to an unrelated project entity overlaps actual reads.
    def writer():
        for i in range(20):db.execute(admin,project,'add_rule',{'scope':'personal','statement':'Synthetic load rule '+str(i)})
    with ThreadPoolExecutor(max_workers=21) as pool:
        future=pool.submit(writer);timings=sorted(pool.map(query,range(80)));future.result()
    print(f'MSSQL mixed records={target} readers=20 writes=20 p95_ms={timings[75]:.2f}',flush=True)
    # Exercise history as well as current claims. The benchmark project is synthetic.
    history=db.execute(admin,project,'history',{'id':'scale.0'})
    assert history['items'][0]['record']['id']=='scale.0'
    from benchmark_mssql_init import run
    run(dsn,file_count=int(os.environ.get('KNOWLEDGE_SCALE_SOURCE_FILES','100')))
    data=report(db,json_sizes=True)
    print(canonical_json(data),flush=True)


if __name__=='__main__':main()
