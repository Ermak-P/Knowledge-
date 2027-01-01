"""DBA-only bounded, read-only SQL Server diagnostics."""
from datetime import datetime, timezone


# Only known schema-v9 columns. Explicit allowlist prevents accidental
# inspection of secrets, document bodies or arbitrary SQL identifiers.
JSON_COLUMNS={
    'revisions':('payload',), 'review_details':('source',),
    'proposals':('payload',), 'jobs':('payload','result'),
    'source_snapshots':('metadata',), 'review_batches':('payload',),
    'document_scopes':('payload',), 'documents':('metadata',),
    'semantic_graphs':('metadata',), 'semantic_nodes':('payload',),
    'semantic_graph_summary':('summary',), 'semantic_di':('payload',),
    'source_checkpoints':('payload',), 'engineering_history':('payload',),
    'job_receipts':('result',), 'source_files':('payload',),
    'document_versions':('metadata',), 'document_review_receipts':('result',),
}
ARCHIVE_COLUMNS={'proposals':('archive_payload',),'review_batches':('archive_payload',)}


def column_sizes(db):
    """Opt-in scans, one aggregate query per table, no payload returned."""
    rows=[];unavailable=[]
    for table,columns in JSON_COLUMNS.items():
        archive=ARCHIVE_COLUMNS.get(table,())
        fields=columns+archive
        expressions=['COUNT_BIG(*)']
        for name in fields:
            expressions.extend((f'COUNT_BIG([{name}])',
                                f'COALESCE(SUM(CONVERT(bigint,DATALENGTH([{name}]))),0)',
                                f'COALESCE(MAX(DATALENGTH([{name}])),0)'))
        try:
            with db.transaction() as c:
                result=c.execute('SELECT '+','.join(expressions)+' FROM kn.['+table+']').fetchone()
                for i,name in enumerate(fields):
                    count,total,maximum=result[1+i*3:4+i*3]
                    rows.append({'table_name':table,'column_name':name,
                                 'format':'compressed-archive' if name in archive else 'json',
                                 'row_count':result[0],'non_null_count':count,
                                 'logical_bytes':total,'max_bytes':maximum})
        except Exception as exc:
            unavailable.append({'table_name':table,'error':type(exc).__name__})
    return {'available':not unavailable,'rows':rows,'unavailable_tables':unavailable,
            'note':'Logical DATALENGTH bytes, not allocated pages; sequential table scans, not one database snapshot.'}


def report(db,*,plans=False,json_sizes=False):
    sections={
        'storage':"""SELECT OBJECT_NAME(p.object_id) table_name,i.name index_name,
          SUM(p.row_count) row_count,SUM(p.used_page_count)*8192 used_bytes,SUM(p.reserved_page_count)*8192 reserved_bytes
          FROM sys.dm_db_partition_stats p JOIN sys.indexes i ON i.object_id=p.object_id AND i.index_id=p.index_id
          WHERE OBJECT_SCHEMA_NAME(p.object_id)='kn' GROUP BY p.object_id,i.name ORDER BY reserved_bytes DESC""",
        'index_usage':"""SELECT OBJECT_NAME(i.object_id) table_name,i.name index_name,u.user_seeks,u.user_scans,u.user_lookups,u.user_updates
          FROM sys.indexes i LEFT JOIN sys.dm_db_index_usage_stats u ON u.database_id=DB_ID() AND u.object_id=i.object_id AND u.index_id=i.index_id
          WHERE OBJECT_SCHEMA_NAME(i.object_id)='kn' ORDER BY table_name,index_name""",
        'file_io':"""SELECT file_id,num_of_reads,num_of_bytes_read,io_stall_read_ms,num_of_writes,num_of_bytes_written,io_stall_write_ms
          FROM sys.dm_io_virtual_file_stats(DB_ID(),NULL)""",
        'blocking':"""SELECT TOP (100) session_id,blocking_session_id,wait_type,wait_time
          FROM sys.dm_exec_requests WHERE database_id=DB_ID() AND blocking_session_id<>0 ORDER BY wait_time DESC""",
        'query_store':"""SELECT TOP (100) q.query_id,p.plan_id,SUM(s.count_executions) executions,
          SUM(s.avg_duration*s.count_executions)/NULLIF(SUM(s.count_executions),0) avg_duration_us,
          SUM(s.avg_logical_io_reads*s.count_executions)/NULLIF(SUM(s.count_executions),0) avg_logical_reads,
          SUM(s.avg_cpu_time*s.count_executions)/NULLIF(SUM(s.count_executions),0) avg_cpu_us
          FROM sys.query_store_query q JOIN sys.query_store_query_text t ON t.query_text_id=q.query_text_id
          JOIN sys.query_store_plan p ON p.query_id=q.query_id JOIN sys.query_store_runtime_stats s ON s.plan_id=p.plan_id
          WHERE t.query_sql_text LIKE '%kn.%' GROUP BY q.query_id,p.plan_id ORDER BY avg_logical_reads DESC""",
        'log_space':"""SELECT total_log_size_in_bytes,used_log_space_in_bytes,CONVERT(float,used_log_space_in_percent) used_log_space_in_percent
          FROM sys.dm_db_log_space_usage""",
        'version_store':"""SELECT reserved_page_count*8192 reserved_bytes FROM sys.dm_tran_version_store_space_usage
          WHERE database_id=DB_ID()""",
        'configuration':"""SELECT CONVERT(nvarchar(128),SERVERPROPERTY('ProductVersion')) product_version,
          compatibility_level,snapshot_isolation_state_desc,is_read_committed_snapshot_on,is_query_store_on
          FROM sys.databases WHERE database_id=DB_ID()"""
    }
    if plans:sections['plans']="""SELECT TOP (20) p.plan_id,p.query_id,p.query_plan FROM sys.query_store_plan p
        JOIN sys.query_store_query q ON q.query_id=p.query_id JOIN sys.query_store_query_text t ON t.query_text_id=q.query_text_id
        WHERE t.query_sql_text LIKE '%kn.%' ORDER BY p.last_execution_time DESC"""
    result={'captured_at':datetime.now(timezone.utc).isoformat(),'sections':{}}
    for key,sql in sections.items():
        try:
            with db.transaction() as c:
                rows=c.execute(sql);columns=[x[0] for x in rows.description]
                result['sections'][key]={'available':True,'rows':[dict(zip(columns,row)) for row in rows]}
        except Exception as exc:
            result['sections'][key]={'available':False,'error':type(exc).__name__}
    if json_sizes:result['sections']['json_sizes']=column_sizes(db)
    return result
