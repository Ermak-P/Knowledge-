"""Read-only, content-free J24/J25 corpus profile for restored v8 databases.

Run with a SELECT-only account on a trusted restored database. No names,
identifiers, source texts, reasons, or credentials are returned.
"""
import argparse
import os
from knowledge.server.mssql import SqlServer
from knowledge.shared.util import canonical_json

GRAPH_TABLES=('semantic_nodes','semantic_names','semantic_edges','semantic_di','semantic_di_links','semantic_files')

def profile(db,project):
    with db.transaction(snapshot=db.snapshot_reads) as c:
        pid=c.execute('SELECT id FROM kn.projects WHERE name=?',project).fetchone()
        if pid is None:raise ValueError('project not found')
        pid=pid[0]
        # Use fixed table names and parameterized project scope. Return only
        # counts, not even graph identifiers or configuration names.
        joins=' '.join(f'LEFT JOIN (SELECT scope,COUNT_BIG(*) n FROM kn.{t} WHERE project_id=? GROUP BY scope) t{i} ON t{i}.scope=g.scope' for i,t in enumerate(GRAPH_TABLES))
        cols=','.join(f'COALESCE(t{i}.n,0)' for i,t in enumerate(GRAPH_TABLES))
        sql=f'SELECT {cols},DATALENGTH(g.metadata) FROM kn.semantic_graphs g {joins} WHERE g.project_id=? ORDER BY 1,2,3,4,5,6,7'
        graphs=[dict(zip((*GRAPH_TABLES,'metadata_bytes'),map(int,r))) for r in c.execute(sql,*([pid]*(len(GRAPH_TABLES)+1)))]
        degree=[]
        for column in ('source_id','target_id'):
            result=c.execute(f"""WITH degrees AS (
                SELECT COUNT_BIG(*) n FROM kn.semantic_edges WHERE project_id=? GROUP BY scope,{column}
            ) SELECT COUNT_BIG(*),COALESCE(MAX(n),0),COALESCE(SUM(CONVERT(bigint,CASE WHEN n>100 THEN 1 ELSE 0 END)),0) FROM degrees""",pid).fetchone()
            degree.append(dict(zip(('nodes_with_edges','max_degree','nodes_over_100'),map(int,result))))
        counts=c.execute("""SELECT COUNT_BIG(*),COUNT_BIG(review_metadata),
            COALESCE(SUM(CONVERT(bigint,DATALENGTH(payload))),0),
            COALESCE(SUM(CONVERT(bigint,DATALENGTH(review_metadata))),0)
            FROM kn.revisions WHERE project_id=?""",pid).fetchone()
        # OPENJSON WITH nvarchar(max) avoids JSON_VALUE's 4000-character limit.
        # Aggregate within SQL; the reason text and review IDs never leave it.
        batches=c.execute("""WITH review_rows AS (
            SELECT j.review_id,DATALENGTH(j.reason) reason_bytes,
                CASE WHEN j.source IS NULL THEN 0 ELSE 1 END has_source
            FROM kn.revisions r CROSS APPLY OPENJSON(r.review_metadata)
              WITH (review_id nvarchar(128) '$.review_id',reason nvarchar(max) '$.reason',source nvarchar(max) '$.source' AS JSON) j
            WHERE r.project_id=? AND r.review_metadata IS NOT NULL
        ), batches AS (
            SELECT review_id,COUNT_BIG(*) n,MAX(reason_bytes) reason_bytes,MAX(has_source) has_source
            FROM review_rows GROUP BY review_id
        ) SELECT n,COUNT_BIG(*) batch_count,MIN(reason_bytes),MAX(reason_bytes),
          SUM(CONVERT(bigint,has_source)) FROM batches GROUP BY n ORDER BY n""",pid)
        return {'graphs':graphs,'outgoing_degree':degree[0],'incoming_degree':degree[1],
                'history':dict(zip(('revisions','reviewed_revisions','payload_bytes','review_metadata_bytes'),map(int,counts))),
                'review_batches':[dict(zip(('size','count','min_reason_bytes','max_reason_bytes','with_source'),r)) for r in batches],
                'scope':'one project; aggregate counts only; restored-copy recommended'}

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project',required=True)
    parser.add_argument('--snapshot',action='store_true',help='Use SNAPSHOT only if already enabled')
    args=parser.parse_args()
    db=SqlServer(os.environ['KNOWLEDGE_MSSQL_PROFILE'],snapshot_reads=args.snapshot)
    db.check_schema()
    print(canonical_json(profile(db,args.project)))

if __name__=='__main__':main()
