"""Lossless compaction of duplicate storage and bounded job maintenance."""
from knowledge.core.util import canonical_json, digest, loads, require
from .indexes import placeholders


def compact_envelope(raw, record):
    if raw is None:
        return None
    envelope = loads(raw)
    require(isinstance(envelope, dict) and 'record' in envelope and envelope['record'] == record,
            'revision-envelope-mismatch')
    del envelope['record']
    return canonical_json(envelope)


def restore_envelope(raw, record):
    if raw is None:
        return None
    envelope = loads(raw)
    require(isinstance(envelope, dict) and 'record' not in envelope, 'revision-envelope-mismatch')
    return {**envelope, 'record': record}


def upgrade(c):
    # Verify the separately indexed observations and their order before dropping
    # the redundant copy. Failure rolls back both data and schema changes.
    for pid, in c.execute('SELECT id FROM kn.projects').fetchall():
        after = ''
        while True:
            rows = c.execute('SELECT TOP (100) path_digest,observations FROM kn.source_files WHERE project_id=? AND path_digest>? ORDER BY path_digest',pid,after).fetchall()
            if not rows:
                break
            expected = {key: loads(raw) for key, raw in rows}
            actual = {key: [] for key in expected}
            keys = list(expected)
            for key, ordinal, raw, hashed in c.execute(
                'SELECT path_digest,ordinal,payload,digest FROM kn.source_observations WHERE project_id=? AND path_digest IN ('+placeholders(len(keys))+') ORDER BY path_digest,ordinal',pid,*keys):
                value = loads(raw)
                require(ordinal == len(actual[key]) and digest(value) == hashed,'source-index-integrity-failure')
                actual[key].append(value)
            require(actual == expected,'source-observation-copy-mismatch')
            after = rows[-1][0]
        after_id, after_revision = '', 0
        while True:
            rows = c.execute('SELECT TOP (100) id,revision,payload,digest,legacy_payload FROM kn.revisions WHERE project_id=? AND legacy_payload IS NOT NULL AND (id>? OR (id=? AND revision>?)) ORDER BY id,revision',pid,after_id,after_id,after_revision).fetchall()
            if not rows:
                break
            for identifier,revision,raw,hashed,envelope in rows:
                record = loads(raw)
                require(digest(record)==hashed,'revision-integrity-failure')
                c.execute('UPDATE kn.revisions SET legacy_payload=? WHERE project_id=? AND id=? AND revision=?',compact_envelope(envelope,record),pid,identifier,revision)
            after_id,after_revision=rows[-1][:2]
    # The inline ISJSON CHECK has a system-generated name. Drop precisely
    # the check referring to this column before dropping the column.
    c.execute("""
        DECLARE @sql nvarchar(max)=N'';
        SELECT @sql=@sql+N'ALTER TABLE kn.source_files DROP CONSTRAINT '+QUOTENAME(name)+N';'
        FROM sys.check_constraints WHERE parent_object_id=OBJECT_ID('kn.source_files')
          AND (parent_column_id=COLUMNPROPERTY(OBJECT_ID('kn.source_files'),'observations','ColumnId')
               OR definition LIKE '%[[]observations[]]%');
        IF LEN(@sql)>0 EXEC sys.sp_executesql @sql;
        ALTER TABLE kn.source_files DROP COLUMN observations;
    """)
    # No exact completion timestamps exist for v4. Start their retention
    # window at the upgrade, rather than mistakenly purging recent results.
    c.execute("UPDATE kn.jobs SET finished_at=SYSUTCDATETIME() WHERE state IN ('done','dead') AND finished_at IS NULL")
    c.execute("DROP INDEX IX_jobs_ready ON kn.jobs")
    c.execute("CREATE INDEX IX_jobs_ready ON kn.jobs(state,available_at,lease_until,project_id,id) WHERE state IN ('pending','running')")
    c.execute("CREATE INDEX IX_jobs_compaction ON kn.jobs(finished_at,project_id,id) WHERE state='done'")


def compact_jobs(db, *, limit=100, days=30):
    """Move successful jobs to immutable, replay-safe receipts in bounded batches."""
    from .domain import integer
    limit=integer(limit,1,1000);days=integer(days,1,3650)
    with db.transaction() as c:
        candidate=c.execute("""SELECT TOP (1) j.project_id FROM kn.jobs j
            WHERE j.state='done' AND j.finished_at<=DATEADD(day,?,SYSUTCDATETIME())
            AND NOT EXISTS (SELECT 1 FROM kn.source_checkpoints p WHERE p.project_id=j.project_id AND p.job_id=j.id)
            ORDER BY j.finished_at,j.project_id,j.id""",-days).fetchone()
        if not candidate:return 0
        pid=candidate[0]
        # All enqueues, workers and receipt transfers use the same project fence.
        c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
        rows=c.execute("""SELECT TOP (?) j.id,j.author,j.kind,j.payload,j.attempts,j.result,j.finished_at
            FROM kn.jobs j WHERE j.project_id=? AND j.state='done' AND j.finished_at<=DATEADD(day,?,SYSUTCDATETIME())
            AND NOT EXISTS (SELECT 1 FROM kn.source_checkpoints p WHERE p.project_id=j.project_id AND p.job_id=j.id)
            ORDER BY j.finished_at,j.id""",limit,pid,-days).fetchall()
        for i,author,kind,raw,attempts,result,finished in rows:
            c.execute('INSERT INTO kn.job_receipts(project_id,id,author,kind,request_digest,attempts,result,finished_at) VALUES(?,?,?,?,?,?,?,?)',
                      pid,i,author,kind,bytes.fromhex(digest(loads(raw))),attempts,result,finished)
            c.execute("DELETE FROM kn.jobs WHERE project_id=? AND id=? AND state='done'",pid,i)
        return len(rows)
