"""Bounded retention of completed jobs with replay-safe receipts."""
from knowledge.shared.util import loads, digest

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
