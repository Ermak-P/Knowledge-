"""DBA-only bounded, read-only SQL Server diagnostics."""
from datetime import datetime, timezone


def report(db,*,plans=False):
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
          SUM(s.avg_logical_io_reads*s.count_executions)/NULLIF(SUM(s.count_executions),0) avg_logical_reads
          FROM sys.query_store_query q JOIN sys.query_store_query_text t ON t.query_text_id=q.query_text_id
          JOIN sys.query_store_plan p ON p.query_id=q.query_id JOIN sys.query_store_runtime_stats s ON s.plan_id=p.plan_id
          WHERE t.query_sql_text LIKE '%kn.%' GROUP BY q.query_id,p.plan_id ORDER BY avg_logical_reads DESC""",
        'configuration':"""SELECT snapshot_isolation_state_desc,is_read_committed_snapshot_on,is_query_store_on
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
    return result
