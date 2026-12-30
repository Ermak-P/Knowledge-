"""SQL Server storage. A project row is the publication serialization fence."""
import hashlib
import secrets
import threading
import uuid
from collections import OrderedDict
from contextlib import contextmanager
from importlib.resources import files
from knowledge.core.util import canonical_json, digest, loads, require
from knowledge.core.record_schema import empty, validate_records
from .domain import ROLES, bounded_text, integer, proposal_records, merged_records, links, context


class SqlServer:
    def __init__(self, connection_string, connect=None):
        require(bool(connection_string), 'missing-sql-connection')
        if connect is None:
            import pyodbc
            connect = pyodbc.connect
        self.connect = connect
        self.connection_string = connection_string
        self.cache = OrderedDict()
        self.cache_lock = threading.Lock()

    @contextmanager
    def transaction(self):
        db = self.connect(self.connection_string, autocommit=False, timeout=5)
        try:
            db.timeout = 30
            cursor = db.cursor()
            cursor.execute('SET XACT_ABORT ON; SET NOCOUNT ON; SET LOCK_TIMEOUT 5000;')
            yield cursor
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def install(self):
        with self.transaction() as c:
            # Serialize installer instances, including when schema is absent.
            c.execute("DECLARE @r int; EXEC @r=sp_getapplock @Resource='knowledge-schema-v1', @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=5000; IF @r<0 THROW 50000, 'schema lock unavailable', 1;")
            c.execute("IF SCHEMA_ID('kn') IS NULL EXEC('CREATE SCHEMA kn AUTHORIZATION dbo')")
            c.execute(files('knowledge.server').joinpath('schema.sql').read_text(encoding='utf-8'))
            require([r[0] for r in c.execute('SELECT version FROM kn.schema_version')] == [1], 'unsupported-server-schema')

    def provision(self, organization, project, principal, role, days=30, organization_admin=False):
        for value in (organization, project, principal):
            bounded_text(value)
        require(role in ROLES, 'invalid-role')
        integer(days, 1, 365)
        token = secrets.token_urlsafe(32)
        with self.transaction() as c:
            def entity(table, name):
                row = c.execute(f'SELECT id FROM kn.{table} WITH (UPDLOCK,HOLDLOCK) WHERE name=?', name).fetchone()
                if row:
                    return row[0]
                return c.execute(f'INSERT INTO kn.{table}(name) OUTPUT inserted.id VALUES(?)', name).fetchone()[0]
            org = entity('organizations', organization)
            row = c.execute('SELECT id,organization_id FROM kn.projects WITH (UPDLOCK,HOLDLOCK) WHERE name=?', project).fetchone()
            if row:
                require(row[1] == org, 'project-organization-mismatch')
                pid = row[0]
            else:
                pid = c.execute('INSERT INTO kn.projects(organization_id,name) OUTPUT inserted.id VALUES(?,?)', org, project).fetchone()[0]
            c.execute('SELECT id FROM kn.projects WITH (UPDLOCK,HOLDLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
            uid = entity('principals', principal)
            row = c.execute('SELECT role FROM kn.memberships WITH (UPDLOCK,HOLDLOCK) WHERE project_id=? AND principal_id=?', pid, uid).fetchone()
            if row:
                c.execute('UPDATE kn.memberships SET role=? WHERE project_id=? AND principal_id=?', role, pid, uid)
            else:
                c.execute('INSERT INTO kn.memberships VALUES(?,?,?)', pid, uid, role)
            c.execute('INSERT INTO kn.tokens(digest,principal_id,expires_at) VALUES(?,?,DATEADD(day,?,SYSUTCDATETIME()))', self.token_digest(token), uid, days)
            if organization_admin and not c.execute('SELECT principal_id FROM kn.organization_admins WITH (UPDLOCK,HOLDLOCK) WHERE organization_id=? AND principal_id=?',org,uid).fetchone():
                c.execute('INSERT INTO kn.organization_admins VALUES(?,?)',org,uid)
            self.audit(c, pid, uid, 'provision', role)
        return token

    @staticmethod
    def token_digest(token):
        return hashlib.sha256(token.encode('utf-8')).hexdigest()

    def revoke(self, token):
        with self.transaction() as c:
            c.execute('UPDATE kn.tokens SET revoked=1 WHERE digest=?', self.token_digest(token))

    def revoke_principal(self, principal):
        bounded_text(principal)
        with self.transaction() as c:
            row=c.execute('SELECT id FROM kn.principals WHERE name=?',principal).fetchone()
            require(row,'not-found')
            c.execute('UPDATE kn.tokens SET revoked=1 WHERE principal_id=?',row[0])

    def authorize(self, c, token, project, role, write):
        bounded_text(token, 256)
        bounded_text(project)
        # Membership and token locks keep permission checks valid until commit.
        user = c.execute('SELECT principal_id FROM kn.tokens WITH (HOLDLOCK) WHERE digest=? AND revoked=0 AND expires_at>SYSUTCDATETIME()', self.token_digest(token)).fetchone()
        require(user, 'unauthorized')
        hints = 'UPDLOCK,HOLDLOCK' if write else 'HOLDLOCK'
        identity=c.execute('SELECT id FROM kn.projects WHERE name=?',project).fetchone()
        require(identity,'forbidden')
        # Force one physical fence for API readers/writers, migration and
        # workers; name-index and clustered-index key locks are not equivalent.
        p=c.execute(f'SELECT id,organization_id,generation FROM kn.projects WITH ({hints},INDEX(PK_kn_projects)) WHERE id=?',identity[0]).fetchone()
        require(p,'forbidden')
        member = c.execute('SELECT role FROM kn.memberships WITH (HOLDLOCK) WHERE project_id=? AND principal_id=?', p[0], user[0]).fetchone()
        require(member and ROLES[member[0]] >= ROLES[role], 'forbidden')
        return p[0], p[1], p[2], user[0]

    @staticmethod
    def audit(c, pid, actor, action, reference):
        c.execute('INSERT INTO kn.audit(project_id,actor,action,reference) VALUES(?,?,?,?)', pid, actor, action, reference)

    @staticmethod
    def records(c, pid, active_only=False):
        records = empty()
        for identifier, kind, payload, hashed in c.execute("SELECT id,kind,payload,digest FROM kn.records WHERE project_id=? AND (?=0 OR lifecycle='active') ORDER BY id", pid,int(active_only)):
            record = loads(payload)
            require(record.get('id')==identifier and digest(record) == hashed, 'record-integrity-failure')
            records[kind].append(record)
        return records

    @staticmethod
    def states(c,pid):
        return {i:{'lifecycle':state,'successor':successor} for i,state,successor in c.execute(
            'SELECT id,lifecycle,successor FROM kn.records WHERE project_id=?',pid)}

    def cached_active(self,c,pid,generation):
        key=(pid,generation)
        with self.cache_lock:
            cached=self.cache.get(key)
            if cached is not None:
                self.cache.move_to_end(key)
                return cached
        records=self.records(c,pid,active_only=True)
        if len(canonical_json(records).encode())<=4*1024*1024:
            with self.cache_lock:
                self.cache[key]=records
                self.cache.move_to_end(key)
                while len(self.cache)>8:
                    self.cache.popitem(last=False)
        return records

    def publish(self, c, pid, actor, generation, existing, patch, migration_states=None):
        if migration_states is None:
            merged_records(existing, patch,self.states(c,pid))
        changes = {r['id']: (group, r) for group in patch for r in patch[group]}
        old = {r['id']: r for group in existing for r in existing[group]}
        changes = {i: (group, r) for i, (group, r) in changes.items() if old.get(i) != r}
        for identifier, (group, record) in changes.items():
            bounded_text(identifier, 300)
            bounded_text(record['type'], 128)
            payload, hashed = canonical_json(record), digest(record)
            if identifier in old:
                revision = c.execute('UPDATE kn.records SET type=?,status=?,revision=revision+1,payload=?,digest=? OUTPUT inserted.revision WHERE project_id=? AND id=?',
                                     record['type'], record.get('status'), payload, hashed, pid, identifier).fetchone()[0]
            else:
                revision = 1
                c.execute('INSERT INTO kn.records(project_id,id,kind,type,status,revision,payload,digest) VALUES(?,?,?,?,?,?,?,?)',
                          pid, identifier, group, record['type'], record.get('status'), revision, payload, hashed)
            c.execute('INSERT INTO kn.revisions(project_id,id,revision,payload,digest,actor) VALUES(?,?,?,?,?,?)', pid, identifier, revision, payload, hashed, actor)
        if migration_states is not None:
            for identifier,state in migration_states.items():
                c.execute('UPDATE kn.records SET lifecycle=?,successor=? WHERE project_id=? AND id=?',state['lifecycle'],state.get('successor'),pid,identifier)
        for identifier, (group, record) in changes.items():
            c.execute('DELETE FROM kn.record_links WHERE project_id=? AND source_id=?', pid, identifier)
            for target, relation in links(group, record):
                c.execute('INSERT INTO kn.record_links VALUES(?,?,?,?)', pid, identifier, target, relation)
        if changes:
            c.execute('UPDATE kn.projects SET generation=generation+1 WHERE id=? AND generation=?', pid, generation)
        return generation + bool(changes)

    def execute(self, token, project, action, request):
        roles = {'status':'reader','context':'reader','lookup':'reader','rules':'reader','proposals':'reviewer','proposal':'reviewer','history':'reader',
                 'submit':'contributor','review':'reviewer','enqueue':'contributor','add_rule':'contributor','jobs':'reader','audit':'admin','source_status':'reader','source_context':'reader'}
        require(action in roles, 'unsupported-action')
        require(isinstance(request, dict), 'invalid-request')
        write = action in {'submit','review','enqueue','add_rule'}
        with self.transaction() as c:
            pid, org, generation, actor = self.authorize(c, token, project, roles[action], write)
            if action == 'status':
                return {'ok':True,'generation':generation,'records':c.execute('SELECT COUNT_BIG(*) FROM kn.records WHERE project_id=?',pid).fetchone()[0],
                        'source_verification':'historical-records-unverified','source':self.source_status(c,pid)}
            if action == 'source_status':
                return {'ok':True,**self.source_status(c,pid)}
            if action == 'source_context':
                value=request.get('task')
                task=bounded_text(value.strip() if isinstance(value,str) else value,10000,multiline=True)
                words=set(task.casefold().split())
                limit=integer(request.get('max_items',10),1,50)
                # Read lexical observations only; no claim of compiler binding
                # or current upstream state. Never expose raw source contents.
                matches=[]
                for raw, in c.execute("SELECT observations FROM kn.source_files WHERE project_id=? AND observations<>N'[]' ORDER BY path_digest",pid):
                    for item in loads(raw):
                        if words & set(item['statement'].casefold().split()):
                            matches.append({k:item[k] for k in ('path','line','statement','content_hash','category')})
                            if len(matches)>=limit:
                                break
                    if len(matches)>=limit:
                        break
                return {'ok':True,'partial':True,'mode':'lexical-only','observations':matches,'source':self.source_status(c,pid)}
            if action == 'context':
                return context(self.cached_active(c,pid,generation),request,generation,self.source_status(c,pid))
            if action == 'lookup':
                identifier = bounded_text(request.get('id'),300)
                kind = request.get('kind')
                require(kind in empty(), 'unsupported-record-kind')
                row = c.execute('SELECT payload,digest,revision,lifecycle FROM kn.records WHERE project_id=? AND id=? AND kind=?',pid,identifier,kind).fetchone()
                record = loads(row[0]) if row else None
                if row:
                    require(digest(record)==row[1], 'record-integrity-failure')
                    if kind == 'claims':
                        record=dict(record,status='NEEDS_HUMAN_CONFIRMATION',last_verified=None)
                return {'ok':True,'result':'found' if row else 'no-match','record':record,'revision':row[2] if row else None,'partial':True,'freshness':'server-source-not-verified','lifecycle':row[3] if row else None}
            if action == 'history':
                identifier=bounded_text(request.get('id'),300)
                limit=integer(request.get('limit',20),1,100)
                before=integer(request.get('before',2**63-1),1,2**63-1)
                rows=c.execute('SELECT TOP (?) revision,payload,digest,legacy_payload FROM kn.revisions WHERE project_id=? AND id=? AND revision<? ORDER BY revision DESC',limit,pid,identifier,before).fetchall()
                result=[]
                for revision,payload,hashed,legacy in rows:
                    record=loads(payload)
                    require(digest(record)==hashed,'revision-integrity-failure')
                    result.append({'revision':revision,'record':record,'legacy':loads(legacy) if legacy else None})
                return {'ok':True,'partial':True,'freshness':'historical-only','items':result,'next_before':result[-1]['revision'] if len(result)==limit else None}
            if action == 'proposal':
                identifier=bounded_text(request.get('id'),64)
                row=c.execute('SELECT author,expected_generation,state,payload FROM kn.proposals WHERE project_id=? AND id=?',pid,identifier).fetchone()
                require(row,'not-found')
                patch=loads(row[3])
                require(digest([row[0],row[1],patch])==identifier,'proposal-integrity-failure')
                return {'ok':True,'id':identifier,'state':row[2],'expected_generation':row[1],'records':patch}
            if action == 'rules':
                limit=integer(request.get('limit',50),1,100)
                after=integer(request.get('after',0),0,2**63-1)
                rows=c.execute("SELECT TOP (?) id,scope,statement FROM kn.rules WHERE organization_id=? AND id>? AND (scope='organization' OR (project_id=? AND (scope='project' OR principal_id=?))) ORDER BY id",limit,org,after,pid,actor).fetchall()
                return {'ok':True,'rules':[{'scope':s,'statement':t} for _,s,t in rows],'next_after':rows[-1][0] if len(rows)==limit else None}
            if action == 'add_rule':
                scope = request.get('scope')
                require(scope in ('personal','project','organization'),'invalid-scope')
                if scope=='project':
                    self.authorize(c,token,project,'admin',True)
                if scope=='organization':
                    require(c.execute('SELECT principal_id FROM kn.organization_admins WITH (HOLDLOCK) WHERE organization_id=? AND principal_id=?',org,actor).fetchone(),'organization-admin-required')
                    c.execute('SELECT id FROM kn.organizations WITH (UPDLOCK,HOLDLOCK) WHERE id=?',org).fetchone()
                statement=bounded_text(request.get('statement'),4000,multiline=True)
                owner=actor if scope=='personal' else None
                rule_project=None if scope=='organization' else pid
                hashed=digest(statement)
                row=c.execute('SELECT id FROM kn.rules WHERE organization_id=? AND (project_id=? OR (project_id IS NULL AND ? IS NULL)) AND scope=? AND digest=? AND (principal_id=? OR (principal_id IS NULL AND ? IS NULL))',org,rule_project,rule_project,scope,hashed,owner,owner).fetchone()
                if not row:
                    c.execute('INSERT INTO kn.rules(organization_id,project_id,principal_id,scope,digest,statement,actor) VALUES(?,?,?,?,?,?,?)',org,rule_project,owner,scope,hashed,statement,actor)
                    self.audit(c,pid,actor,'rule',hashed)
                return {'ok':True,'duplicate':bool(row)}
            if action == 'submit':
                patch=proposal_records(request.get('records'))
                expected=integer(request.get('expected_generation'),0,2**63-1)
                identifier=digest([actor,expected,patch])
                row=c.execute('SELECT state FROM kn.proposals WHERE project_id=? AND id=?',pid,identifier).fetchone()
                if row:
                    return {'ok':True,'id':identifier,'state':row[0]}
                require(expected==generation,'generation-conflict')
                merged_records(self.records(c,pid),patch,self.states(c,pid))
                c.execute("INSERT INTO kn.proposals(project_id,id,author,expected_generation,state,payload) VALUES(?,?,?,?,'pending',?)",pid,identifier,actor,expected,canonical_json(patch))
                self.audit(c,pid,actor,'submit',identifier)
                return {'ok':True,'id':identifier,'state':'pending'}
            if action == 'review':
                identifier=bounded_text(request.get('id'),64)
                decision=request.get('decision')
                require(decision in ('approved','rejected'),'invalid-decision')
                row=c.execute('SELECT author,expected_generation,state,payload FROM kn.proposals WHERE project_id=? AND id=?',pid,identifier).fetchone()
                require(row,'not-found')
                require(row[0]!=actor,'self-review-forbidden')
                if row[2]==decision:
                    return {'ok':True,'state':decision,'generation':generation}
                require(row[2]=='pending','already-reviewed')
                if decision=='approved':
                    require(row[1]==generation,'generation-conflict')
                    patch=proposal_records(loads(row[3]))
                    require(digest([row[0],row[1],patch])==identifier,'proposal-integrity-failure')
                    generation=self.publish(c,pid,actor,generation,self.records(c,pid),patch)
                c.execute('UPDATE kn.proposals SET state=?,reviewer=? WHERE project_id=? AND id=?',decision,actor,pid,identifier)
                self.audit(c,pid,actor,decision,identifier)
                return {'ok':True,'state':decision,'generation':generation}
            if action == 'enqueue':
                return self.enqueue(c,pid,actor,request)
            if action in ('proposals','jobs','audit'):
                limit=integer(request.get('limit',50),1,100)
                # Explicit bounded feeds; no raw private job payloads for peers.
                query={'proposals':'SELECT TOP (?) id,state,expected_generation FROM kn.proposals WHERE project_id=? ORDER BY id',
                       'jobs':'SELECT TOP (?) id,state,kind,attempts FROM kn.jobs WHERE project_id=? AND author=? ORDER BY available_at DESC,id',
                       'audit':'SELECT TOP (?) sequence,action,reference,created_at FROM kn.audit WHERE project_id=? ORDER BY sequence DESC'}[action]
                args=(limit,pid,actor) if action=='jobs' else (limit,pid)
                rows=c.execute(query,*args).fetchall()
                return {'ok':True,'items':[[str(v) if not isinstance(v,(str,int,type(None))) else v for v in row] for row in rows]}
            raise AssertionError(action)

    def enqueue(self,c,pid,actor,request):
        kind=request.get('kind')
        require(kind in ('personal-rule','refresh-source'),'unsupported-job-kind')
        key=bounded_text(request.get('key'),128)
        payload={'statement':bounded_text(request.get('statement'),4000,multiline=True)} if kind=='personal-rule' else {}
        identifier=digest([actor,kind,key])
        row=c.execute('SELECT state,payload FROM kn.jobs WHERE project_id=? AND id=?',pid,identifier).fetchone()
        if row:
            require(loads(row[1])==payload,'idempotency-conflict')
            return {'ok':True,'id':identifier,'state':row[0]}
        if kind=='refresh-source':
            active=c.execute("SELECT TOP (1) id,state FROM kn.jobs WHERE project_id=? AND kind='refresh-source' AND state IN ('pending','running') ORDER BY available_at,id",pid).fetchone()
            if active:
                return {'ok':True,'id':active[0],'state':active[1],'coalesced':True}
        c.execute("INSERT INTO kn.jobs(project_id,id,author,kind,payload,state) VALUES(?,?,?,?,?,'pending')",pid,identifier,actor,kind,canonical_json(payload))
        self.audit(c,pid,actor,'enqueue',identifier)
        return {'ok':True,'id':identifier,'state':'pending'}

    def work_once(self):
        # Claim and apply in the SAME short transaction: rollback restores the
        # job if a process dies. No external side effects or LLM inside it.
        with self.transaction() as c:
            row=c.execute("SELECT TOP (1) project_id,id FROM kn.jobs WHERE kind='personal-rule' AND state='pending' AND available_at<=SYSUTCDATETIME() ORDER BY available_at,project_id,id").fetchone()
            if not row:
                return False
            pid,identifier=row
            p=c.execute('SELECT organization_id FROM kn.projects WITH (UPDLOCK,HOLDLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
            job=c.execute("SELECT author,kind,payload FROM kn.jobs WITH (UPDLOCK,HOLDLOCK) WHERE project_id=? AND id=? AND state='pending'",pid,identifier).fetchone()
            if not job:
                return True
            actor,kind,raw=job
            c.execute("UPDATE kn.jobs SET state='running',attempts=attempts+1 WHERE project_id=? AND id=?",pid,identifier)
            role=c.execute('SELECT role FROM kn.memberships WITH (HOLDLOCK) WHERE project_id=? AND principal_id=?',pid,actor).fetchone()
            state='dead'
            if role and ROLES[role[0]]>=ROLES['contributor'] and kind=='personal-rule':
                statement=bounded_text(loads(raw)['statement'],4000,multiline=True)
                hashed=digest(statement)
                if not c.execute("SELECT id FROM kn.rules WHERE organization_id=? AND project_id=? AND principal_id=? AND scope='personal' AND digest=?",p[0],pid,actor,hashed).fetchone():
                    c.execute("INSERT INTO kn.rules(organization_id,project_id,principal_id,scope,digest,statement,actor) VALUES(?,?,?,'personal',?,?,?)",p[0],pid,actor,hashed,statement,actor)
                state='done'
            c.execute('UPDATE kn.jobs SET state=? WHERE project_id=? AND id=?',state,pid,identifier)
            self.audit(c,pid,actor,'job-'+state,identifier)
            return True

    @staticmethod
    def source_status(c,pid):
        row=c.execute('SELECT revision,[identity],captured_at FROM kn.source_snapshots WHERE project_id=?',pid).fetchone()
        return {'state':'captured','revision':row[0].strip(),'identity':row[1],'captured_at':row[2].isoformat()+'Z','freshness':'trusted-local-ref-only'} if row else {'state':'missing'}

    def source_work_once(self,configs):
        from .discovery import scan
        # Choose a project whose prior lease expired or which has no active
        # source writer. All admission/lease transitions use the project fence.
        if not configs:
            return False
        placeholders=','.join('?' for _ in configs)
        with self.transaction() as c:
            row=c.execute(f"""SELECT TOP (1) j.project_id,j.id,p.name FROM kn.jobs j JOIN kn.projects p ON p.id=j.project_id
                WHERE p.name IN ({placeholders}) AND j.kind='refresh-source' AND ((j.state='pending' AND j.available_at<=SYSUTCDATETIME())
                  OR (j.state='running' AND j.lease_until<=SYSUTCDATETIME()))
                AND NOT EXISTS (SELECT 1 FROM kn.jobs x WHERE x.project_id=j.project_id AND x.kind=j.kind AND x.state='running' AND x.lease_until>SYSUTCDATETIME())
                ORDER BY j.available_at,j.project_id,j.id""",*configs).fetchone()
            if not row:
                return False
            pid,identifier,name=row
            c.execute('SELECT id FROM kn.projects WITH (UPDLOCK,HOLDLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
            job=c.execute("""SELECT author,attempts FROM kn.jobs WHERE project_id=? AND id=?
                AND ((state='pending' AND available_at<=SYSUTCDATETIME()) OR (state='running' AND lease_until<=SYSUTCDATETIME()))""",pid,identifier).fetchone()
            active=c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND kind='refresh-source' AND state='running' AND lease_until>SYSUTCDATETIME()",pid).fetchone()
            if not job or active:
                return True
            actor,attempts=job
            member=c.execute('SELECT role FROM kn.memberships WHERE project_id=? AND principal_id=?',pid,actor).fetchone()
            if attempts>=3 or name not in configs or not member or ROLES[member[0]]<ROLES['contributor']:
                c.execute("UPDATE kn.jobs SET state='dead',lease_id=NULL,lease_until=NULL WHERE project_id=? AND id=?",pid,identifier)
                self.audit(c,pid,actor,'job-dead',identifier)
                return True
            lease=str(uuid.uuid4())
            c.execute("UPDATE kn.jobs SET state='running',attempts=attempts+1,lease_id=?,lease_until=DATEADD(minute,20,SYSUTCDATETIME()) WHERE project_id=? AND id=?",lease,pid,identifier)
            old=c.execute('SELECT metadata FROM kn.source_snapshots WHERE project_id=?',pid).fetchone()
            old_rows={p:(loads(raw),loads(obs)) for p,raw,obs in c.execute('SELECT path,payload,observations FROM kn.source_files WHERE project_id=?',pid)}
            previous=dict(loads(old[0]),files={p:v[0] for p,v in old_rows.items()}) if old else None
        error=None
        try:
            metadata,rows=scan(configs[name],previous,old_rows)
        except Exception as exc:
            error=type(exc).__name__
        with self.transaction() as c:
            c.execute('SELECT id FROM kn.projects WITH (UPDLOCK,HOLDLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
            current=c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND id=? AND state='running' AND lease_id=? AND lease_until>SYSUTCDATETIME()",pid,identifier,lease).fetchone()
            if not current:
                return True  # expired owners cannot publish
            member=c.execute('SELECT role FROM kn.memberships WHERE project_id=? AND principal_id=?',pid,actor).fetchone()
            if error or not member or ROLES[member[0]]<ROLES['contributor']:
                state='dead' if attempts>=2 or not member or ROLES[member[0]]<ROLES['contributor'] else 'pending'
                c.execute("UPDATE kn.jobs SET state=?,lease_id=NULL,lease_until=NULL,available_at=DATEADD(second,30,SYSUTCDATETIME()) WHERE project_id=? AND id=?",state,pid,identifier)
                self.audit(c,pid,actor,'job-'+state,identifier)
                return True
            for path in old_rows.keys()-rows.keys():
                c.execute('DELETE FROM kn.source_files WHERE project_id=? AND path_digest=?',pid,digest(path))
            for path,(entry,obs) in rows.items():
                if old_rows.get(path)==(entry,obs):
                    continue
                args=(canonical_json(entry),canonical_json(obs),pid,digest(path))
                if path in old_rows:
                    c.execute('UPDATE kn.source_files SET payload=?,observations=? WHERE project_id=? AND path_digest=?',*args)
                else:
                    c.execute('INSERT INTO kn.source_files(project_id,path_digest,path,payload,observations) VALUES(?,?,?,?,?)',pid,digest(path),path,*args[:2])
            if old:
                c.execute('UPDATE kn.source_snapshots SET revision=?,[identity]=?,metadata=?,captured_at=SYSUTCDATETIME() WHERE project_id=?',metadata['revision'],metadata['identity'],canonical_json(metadata),pid)
            else:
                c.execute('INSERT INTO kn.source_snapshots(project_id,revision,[identity],metadata) VALUES(?,?,?,?)',pid,metadata['revision'],metadata['identity'],canonical_json(metadata))
            c.execute("UPDATE kn.jobs SET state='done',lease_id=NULL,lease_until=NULL WHERE project_id=? AND id=?",pid,identifier)
            self.audit(c,pid,actor,'source-refreshed',identifier)
        return True

    def metrics(self):
        with self.transaction() as c:
            rows=c.execute('SELECT kind,state,COUNT_BIG(*) FROM kn.jobs GROUP BY kind,state').fetchall()
            values=['# TYPE knowledge_jobs gauge']
            for kind,state,count in rows:
                if kind in ('personal-rule','refresh-source') and state in ('pending','running','done','dead'):
                    values.append(f'knowledge_jobs{{kind="{kind}",state="{state}"}} {count}')
            oldest=c.execute("SELECT COALESCE(MAX(DATEDIFF_BIG(second,available_at,SYSUTCDATETIME())),0) FROM kn.jobs WHERE state='pending' AND available_at<=SYSUTCDATETIME()").fetchone()[0]
            values.extend(['# TYPE knowledge_oldest_ready_job_seconds gauge',f'knowledge_oldest_ready_job_seconds {oldest}'])
            return ('\n'.join(values)+'\n').encode()
