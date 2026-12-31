"""Durable leased jobs for Roslyn and source-verified semantic lessons."""
import uuid
from knowledge.shared.util import loads,canonical_json,digest,require,KnowledgeError
from .domain import ROLES
from .leases import heartbeat
from . import semantic,lessons,review_batches


def run_once(db,configs):
    if not configs:return False
    marks=','.join('?' for _ in configs)
    with db.transaction() as c:
        row=c.execute(f"""SELECT TOP (1) j.project_id,j.id,p.name FROM kn.jobs j JOIN kn.projects p ON p.id=j.project_id
            WHERE p.name IN ({marks}) AND j.kind IN ('refresh-semantic','source-lesson')
            AND ((j.state='pending' AND j.available_at<=SYSUTCDATETIME()) OR (j.state='running' AND j.lease_until<=SYSUTCDATETIME()))
            AND NOT EXISTS (SELECT 1 FROM kn.jobs x WHERE x.project_id=j.project_id AND x.kind=j.kind AND x.state='running' AND x.lease_until>SYSUTCDATETIME())
            ORDER BY j.available_at,j.project_id,j.id""",*configs).fetchone()
        if not row:return False
        pid,identifier,name=row
        c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
        job=c.execute("SELECT author,attempts,kind,payload FROM kn.jobs WHERE project_id=? AND id=? AND ((state='pending' AND available_at<=SYSUTCDATETIME()) OR (state='running' AND lease_until<=SYSUTCDATETIME()))",pid,identifier).fetchone()
        if not job:return True
        actor,attempts,kind,payload=job
        if c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND kind=? AND state='running' AND lease_until>SYSUTCDATETIME()",pid,kind).fetchone():return True
        member=c.execute('SELECT role FROM kn.memberships WHERE project_id=? AND principal_id=?',pid,actor).fetchone()
        if attempts>=3 or not member or ROLES[member[0]]<ROLES['contributor']:
            c.execute("UPDATE kn.jobs SET state='dead',finished_at=SYSUTCDATETIME(),lease_id=NULL,lease_until=NULL,last_error='attempt-limit-or-insufficient-role' WHERE project_id=? AND id=?",pid,identifier)
            db.audit(c,pid,actor,'job-dead',identifier);return True
        lease=str(uuid.uuid4());c.execute("UPDATE kn.jobs SET state='running',attempts=attempts+1,lease_id=?,lease_until=DATEADD(minute,20,SYSUTCDATETIME()) WHERE project_id=? AND id=?",lease,pid,identifier)
    error=None;snapshot=None;value=None
    try:
        with heartbeat(db,pid,identifier,lease):
            with db.transaction() as c:
                c.execute('SELECT id FROM kn.projects WITH (HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
                row=c.execute('SELECT metadata,captured_at FROM kn.source_snapshots WHERE project_id=?',pid).fetchone()
                require(row,'primary-snapshot-unavailable');snapshot=loads(row[0]);snapshot['captured_at']=row[1].isoformat()+'Z'
                payload=loads(payload)
                if kind=='source-lesson':
                    payload=lessons.normalize(payload)
                    from .source_storage import file_rows
                    files=file_rows(c,pid,digest(payload['path']))
                else:files=db.source_inventory(c,pid,snapshot)
                snapshot['files']=dict(files)
            value=lessons.build(configs[name],snapshot,payload) if kind=='source-lesson' else semantic.build(configs[name],snapshot)
    except Exception as exc:error=exc.code if isinstance(exc,KnowledgeError) and len(exc.code)<=80 else type(exc).__name__[:80]
    with db.transaction() as c:
        generation=c.execute('SELECT generation FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()[0]
        job=c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND id=? AND state='running' AND lease_id=? AND lease_until>SYSUTCDATETIME()",pid,identifier,lease).fetchone()
        if not job:return True
        member=c.execute('SELECT role FROM kn.memberships WHERE project_id=? AND principal_id=?',pid,actor).fetchone()
        if not member or ROLES[member[0]]<ROLES['contributor']:error='insufficient-role'
        if not error:
            current=db.source_status(c,pid)
            if current.get('identity')!=snapshot['identity']:error='source-snapshot-conflict'
        if error:
            state='dead' if attempts>=2 or error in ('insufficient-role','lesson-evidence-unverified','lesson-not-in-primary-source','semantic-not-configured','invalid-source-lesson','memory-secret-denied') else 'pending'
            c.execute("UPDATE kn.jobs SET state=?,finished_at=CASE WHEN ?='dead' THEN SYSUTCDATETIME() ELSE NULL END,lease_id=NULL,lease_until=NULL,last_error=?,available_at=DATEADD(second,30,SYSUTCDATETIME()) WHERE project_id=? AND id=?",state,state,error,pid,identifier)
            db.audit(c,pid,actor,'job-'+state,identifier);return True
        if kind=='source-lesson':
            lesson_id=value['operations'][-1]['id'];key=digest([snapshot['identity'],payload])
            prior=c.execute('SELECT proposal FROM kn.lesson_admissions WHERE project_id=? AND id=?',pid,key).fetchone()
            if prior:result={'proposal':prior[0],'duplicate':True}
            elif c.execute('SELECT id FROM kn.records WHERE project_id=? AND id=?',pid,lesson_id).fetchone():result={'duplicate':True,'record':lesson_id}
            else:
                try:
                    proposal=review_batches.submit(db,c,pid,actor,generation,{'batch':value,'expected_generation':generation})['id']
                except KnowledgeError as exc:
                    # No SQL changes precede batch validation. A permanent
                    # graph conflict is observable and never poisons the queue.
                    c.execute("UPDATE kn.jobs SET state='dead',finished_at=SYSUTCDATETIME(),lease_id=NULL,lease_until=NULL,last_error=? WHERE project_id=? AND id=?",exc.code,pid,identifier)
                    db.audit(c,pid,actor,'job-dead',identifier);return True
                c.execute('INSERT INTO kn.lesson_admissions VALUES(?,?,?)',pid,key,proposal)
                result={'proposal':proposal,'state':'pending-human-review'}
        else:
            db.publish_semantic(c,pid,value)
            result={'symbols':len(value[1]),'relationships':len(value[2]),'gaps':value[0]['gap_count'],'revision':value[0]['revision'],
                    'source_identity':value[0]['identity'],
                    'semantic':{key:value[0][key] for key in ('solution','target','configuration','evaluated')}}
        c.execute("UPDATE kn.jobs SET state='done',finished_at=SYSUTCDATETIME(),lease_id=NULL,lease_until=NULL,last_error=NULL,result=? WHERE project_id=? AND id=?",canonical_json(result),pid,identifier)
        db.audit(c,pid,actor,'job-done',identifier)
    return True
