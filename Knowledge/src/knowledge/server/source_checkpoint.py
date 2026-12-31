"""Per-job durable extraction checkpoints. Never visible as published source."""
from knowledge.shared.util import canonical_json,digest,loads,require
from .indexes import insert_rows, chunks, placeholders


class Checkpoint:
    def __init__(self,db,pid,job,lease):self.db=db;self.pid=pid;self.job=job;self.lease=lease

    def fence(self,c):
        c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',self.pid).fetchone()
        require(c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND id=? AND lease_id=? AND state='running' AND lease_until>SYSUTCDATETIME()",self.pid,self.job,self.lease).fetchone(),'source-lease-expired')

    def read(self,identity,needed):
        with self.db.transaction() as c:
            self.fence(c)
            c.execute('DELETE FROM kn.source_checkpoints WHERE project_id=? AND job_id=? AND source_identity<>?',self.pid,self.job,identity)
            results={}
            for key,raw,hashed in c.execute('SELECT path_digest,payload,digest FROM kn.source_checkpoints WHERE project_id=? AND job_id=? AND source_identity=?',self.pid,self.job,identity):
                path,entry,obs=loads(raw)
                require(digest([path,entry,obs])==hashed and digest(path)==key,'source-checkpoint-integrity-failure')
                if path in needed and needed[path]=={k:v for k,v in entry.items() if k not in ('analysis_status','analysis_reason')}:
                    results[path]=(entry,obs)
            return results

    def write(self,identity,rows):
        if not rows:return
        with self.db.transaction() as c:
            self.fence(c)
            for paths in chunks(rows):
                c.execute('DELETE FROM kn.source_checkpoints WHERE project_id=? AND job_id=? AND path_digest IN ('+placeholders(len(paths))+')',self.pid,self.job,*(digest(path) for path in paths))
            insert_rows(c,'source_checkpoints',('project_id','job_id','path_digest','source_identity','payload','digest'),((self.pid,self.job,digest(path),identity,canonical_json([path,entry,obs]),digest([path,entry,obs])) for path,(entry,obs) in rows.items()))
