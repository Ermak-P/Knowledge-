"""SQL Server storage. A project row is the publication serialization fence."""
import hashlib
import re
import secrets
import uuid
import threading
from collections import OrderedDict
from datetime import datetime, timezone
from contextlib import contextmanager
from importlib.resources import files
from knowledge.shared.util import canonical_json, digest, loads, require, KnowledgeError, fit_read_response, JsonBudget
from knowledge.shared.record_schema import empty, validate_records
from knowledge.shared.operations import reject_secrets
from .domain import ROLES, bounded_text, integer, proposal_records, links, context, verified_patch
from .source_storage import file_rows, file_entry, publish_files
from . import retrieval_diagnostics as rd
from knowledge.shared import read_metrics
from .indexes import (insert_rows, update_claim_indexes,
                      affected_records, context_subset, source_matches, chunks, placeholders, record_subset, update_evidence_paths)


class SqlServer:
    def __init__(self, connection_string, connect=None, *, snapshot_reads=False):
        require(bool(connection_string), 'missing-sql-connection')
        if connect is None:
            import pyodbc
            connect = pyodbc.connect
        self.connect = connect
        self.connection_string = connection_string
        self.snapshot_reads=snapshot_reads
        self._schema_ready=False
        self._source_cache=OrderedDict()
        self._source_cache_lock=threading.Lock()

    @contextmanager
    def transaction(self, *, snapshot=False):
        db = self.connect(self.connection_string, autocommit=True, timeout=5)
        try:
            # Set session isolation outside any ODBC-managed transaction.
            # Otherwise SNAPSHOT can fail with SQL Server error 3951.
            db.autocommit = True
            db.timeout = 30
            cursor = db.cursor()
            if read_metrics.active.get() is not None:cursor=read_metrics.TimedCursor(cursor)
            cursor.execute('SET IMPLICIT_TRANSACTIONS OFF; IF @@TRANCOUNT>0 ROLLBACK TRANSACTION; SET XACT_ABORT ON; SET NOCOUNT ON; SET LOCK_TIMEOUT 5000; SET ANSI_NULLS ON; SET ANSI_PADDING ON; SET ANSI_WARNINGS ON; SET ARITHABORT ON; SET CONCAT_NULL_YIELDS_NULL ON; SET QUOTED_IDENTIFIER ON; SET NUMERIC_ROUNDABORT OFF; SET TRANSACTION ISOLATION LEVEL '+('SNAPSHOT' if snapshot else 'READ COMMITTED')+';')
            db.autocommit = False
            yield cursor
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    def enable_snapshot_reads(self):
        # Must run outside a transaction with an appropriately privileged DBA
        # identity. A dedicated SQL database is assumed by the installer.
        db=self.connect(self.connection_string,autocommit=True,timeout=5)
        try:
            db.autocommit=True
            db.execute('SET IMPLICIT_TRANSACTIONS OFF; IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;')
            db.execute('ALTER DATABASE CURRENT SET ALLOW_SNAPSHOT_ISOLATION ON')
        finally:db.close()

    SCHEMA_VERSION = 9

    @staticmethod
    def _check_json_support(c):
        level=c.execute('SELECT compatibility_level FROM sys.databases WHERE database_id=DB_ID()').fetchone()
        require(level is not None and level[0]>=130,'sql-compatibility-level-below-130')
        try:
            row=c.execute("SELECT item FROM OPENJSON(?) WITH (item int '$.item')",'[{"item":7}]').fetchone()
        except Exception as exc:
            # Do not expose SQL/driver details; retain transient connection or
            # timeout errors for the normal retry path.
            if exc.args and str(exc.args[0]) in ('42000','S0002','42S02'):
                raise KnowledgeError('sql-openjson-unavailable') from exc
            raise
        require(row is not None and row[0]==7,'sql-openjson-unavailable')

    def initialize(self):
        """Create only the Knowledge schema in the operator-provided database.

        Existing versions are never upgraded or destroyed. Concurrent service
        starts share one transaction-owned lock before inspecting the schema.
        """
        with self.transaction() as c:
            c.execute("SELECT TOP (1) object_id FROM sys.objects").fetchall()
            c.execute("IF @@TRANCOUNT=0 BEGIN TRANSACTION;")
            self.entity_lock(c,'knowledge-schema-v1')
            present=c.execute("SELECT OBJECT_ID('kn.schema_version','U')").fetchone()[0]
            if present is None:
                require(not c.execute("SELECT TOP (1) object_id FROM sys.objects WHERE schema_id=SCHEMA_ID('kn')").fetchone(),
                        'knowledge-schema-not-empty')
                self._check_json_support(c)
                c.execute("IF SCHEMA_ID('kn') IS NULL EXEC('CREATE SCHEMA kn AUTHORIZATION dbo')")
                c.execute(files('knowledge.server').joinpath('schema.sql').read_text(encoding='utf-8'))
            self._check_schema(c)
            if present is not None:self._check_json_support(c)
        self._schema_ready=True

    def _check_schema(self,c):
        require([r[0] for r in c.execute('SELECT version FROM kn.schema_version')]==[self.SCHEMA_VERSION],
                'unsupported-server-schema')

    def check_schema(self):
        with self.transaction() as c:
            require(c.execute("SELECT OBJECT_ID('kn.schema_version','U')").fetchone()[0] is not None,
                    'knowledge-schema-not-initialized')
            self._check_schema(c)
            self._check_json_support(c)
        self._schema_ready=True

    def _provision(self, organization, project, principal, role, days, organization_admin, token, *, enroll=False):
        for value in (organization, project, principal):
            bounded_text(value)
        require(role in ROLES, 'invalid-role')
        integer(days, 1, 365)
        hashed=self.token_digest(token)
        with self.transaction() as c:
            if enroll:
                c.execute('SELECT TOP (1) object_id FROM sys.objects').fetchall()
                c.execute('IF @@TRANCOUNT=0 BEGIN TRANSACTION;')
                self.entity_lock(c,'knowledge-project-enrollment')
                prior=c.execute('SELECT principal_id,revoked,CASE WHEN expires_at>SYSUTCDATETIME() THEN 1 ELSE 0 END FROM kn.tokens WITH (UPDLOCK,HOLDLOCK) WHERE digest=?',hashed).fetchone()
                if prior:
                    require(not prior[1] and prior[2],'bootstrap-member-token-inactive')
                    owner=c.execute('SELECT name FROM kn.principals WHERE id=?',prior[0]).fetchone()
                    require(owner and owner[0]==principal,'bootstrap-member-token-owner-mismatch')
            else:prior=None
            def entity(table, name):
                row = c.execute(f'SELECT id FROM kn.{table} WHERE name=?',name).fetchone()
                if not row:
                    row=c.execute(f'SELECT id FROM kn.{table} WITH (UPDLOCK,HOLDLOCK) WHERE name=?',name).fetchone()
                if row:return row[0]
                return c.execute(f'INSERT INTO kn.{table}(name) OUTPUT inserted.id VALUES(?)', name).fetchone()[0]
            org = entity('organizations', organization)
            row = c.execute('SELECT id,organization_id FROM kn.projects WITH (UPDLOCK,HOLDLOCK) WHERE name=?', project).fetchone()
            if row:
                require(row[1] == org, 'project-organization-mismatch')
                pid = row[0]
            else:
                pid = c.execute('INSERT INTO kn.projects(organization_id,name) OUTPUT inserted.id VALUES(?,?)', org, project).fetchone()[0]
            c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
            uid = entity('principals', principal)
            row = c.execute('SELECT role FROM kn.memberships WITH (UPDLOCK,HOLDLOCK) WHERE project_id=? AND principal_id=?', pid, uid).fetchone()
            if row:
                if enroll:
                    # An initialization retry must never elevate or overwrite
                    # a membership changed by an operator.
                    require(ROLES[row[0]]>=ROLES['contributor'],'forbidden')
                else:c.execute('UPDATE kn.memberships SET role=? WHERE project_id=? AND principal_id=?', role, pid, uid)
            else:
                c.execute('INSERT INTO kn.memberships VALUES(?,?,?)', pid, uid, role)
            if not prior:
                c.execute('INSERT INTO kn.tokens(digest,principal_id,expires_at) VALUES(?,?,DATEADD(day,?,SYSUTCDATETIME()))', hashed, uid, days)
            if organization_admin and not c.execute('SELECT principal_id FROM kn.organization_admins WITH (UPDLOCK,HOLDLOCK) WHERE organization_id=? AND principal_id=?',org,uid).fetchone():
                c.execute('INSERT INTO kn.organization_admins VALUES(?,?)',org,uid)
            if not enroll or not row or not prior:self.audit(c,pid,uid,'provision',role)
        return token

    def provision(self,organization,project,principal,role,days=30,organization_admin=False):
        return self._provision(organization,project,principal,role,days,organization_admin,secrets.token_urlsafe(32))

    def enroll(self,organization,project,principal,token):
        # Only the operator-authorized, allowlisted bootstrap route calls this.
        return self._provision(organization,project,principal,'admin',30,False,token,enroll=True)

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

    def authorize(self, c, token, project, role, write, *, snapshot=False):
        bounded_text(token, 256)
        bounded_text(project)
        # Membership and token locks keep permission checks valid until commit.
        user = c.execute('SELECT principal_id FROM kn.tokens WITH (HOLDLOCK) WHERE digest=? AND revoked=0 AND expires_at>SYSUTCDATETIME()', self.token_digest(token)).fetchone()
        require(user, 'unauthorized')
        hints = 'XLOCK,HOLDLOCK,ROWLOCK' if write else '' if snapshot else 'HOLDLOCK,ROWLOCK'
        identity=c.execute('SELECT id FROM kn.projects WHERE name=?',project).fetchone()
        require(identity,'forbidden')
        # Force one physical fence for API readers/writers and
        # workers; name-index and clustered-index key locks are not equivalent.
        hints=(hints+',' if hints else '')+'INDEX(PK_kn_projects)'
        p=c.execute(f'SELECT id,organization_id,generation FROM kn.projects WITH ({hints}) WHERE id=?',identity[0]).fetchone()
        require(p,'forbidden')
        member = c.execute('SELECT role FROM kn.memberships WITH (HOLDLOCK) WHERE project_id=? AND principal_id=?', p[0], user[0]).fetchone()
        require(member and ROLES[member[0]] >= ROLES[role], 'forbidden')
        return p[0], p[1], p[2], user[0]

    @staticmethod
    def entity_lock(c, resource):
        # Shared project fence keeps worker/publication invariants stable.
        # A transaction-owned SQL application lock serializes only the
        # independent enqueue kind or individual rule key.
        row=c.execute("DECLARE @r int; EXEC @r=sp_getapplock @Resource=?,@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=5000; SELECT @r",resource).fetchone()
        require(row and row[0]>=0,'entity-lock-unavailable')

    @staticmethod
    def audit(c, pid, actor, action, reference):
        c.execute('INSERT INTO kn.audit(project_id,actor,action,reference) VALUES(?,?,?,?)', pid, actor, action, reference)

    @staticmethod
    def records(c, pid, active_only=False):
        records = empty()
        for identifier, kind, payload, hashed in c.execute("SELECT id,kind,payload,digest FROM kn.records_data WHERE project_id=? AND (?=0 OR lifecycle='active') ORDER BY id", pid,int(active_only)):
            record = loads(payload)
            require(record.get('id')==identifier and digest(record) == hashed, 'record-integrity-failure')
            records[kind].append(record)
        return records

    @staticmethod
    def states(c,pid):
        return {i:{'lifecycle':state,'successor':successor} for i,state,successor in c.execute(
            'SELECT id,lifecycle,successor FROM kn.records WHERE project_id=?',pid)}

    def publish(self,c,pid,actor,generation,patch):
        existing,revisions=affected_records(c,pid,patch)
        changes={r['id']:(group,r) for group in patch for r in patch[group]}
        old={r['id']:r for group in existing for r in existing[group]}
        changes={i:(group,r) for i,(group,r) in changes.items() if old.get(i)!=r}
        new=[];history=[];updates=[]
        for identifier,(group,record) in changes.items():
            bounded_text(identifier,300);bounded_text(record['type'],128)
            payload,hashed=canonical_json(record),digest(record)
            revision=1
            if identifier in old:
                revision=revisions[identifier]+1
                updates.append((record['type'],record.get('status'),revision,pid,identifier))
            else:
                new.append((pid,identifier,group,record['type'],record.get('status'),'active',None,revision))
            history.append((pid,identifier,revision,payload,hashed,actor))
        insert_rows(c,'revisions',('project_id','id','revision','payload','digest','actor'),history)
        insert_rows(c,'records',('project_id','id','kind','type','status','lifecycle','successor','revision'),new)
        for args in updates:c.execute('UPDATE kn.records SET type=?,status=?,revision=? WHERE project_id=? AND id=?',*args)
        for part in chunks(changes):
            c.execute('DELETE FROM kn.record_links WHERE project_id=? AND source_id IN ('+placeholders(len(part))+')',pid,*part)
        edges=[]
        for identifier,(group,record) in changes.items():
            edges.extend((pid,identifier,target,relation) for target,relation in links(group,record))
        insert_rows(c,'record_links',('project_id','source_id','target_id','relation'),edges)
        update_claim_indexes(c,pid,[r for group,r in changes.values() if group=='claims'])
        update_evidence_paths(c,pid,[r for group,r in changes.values() if group=='evidence'])
        if changes:
            c.execute('UPDATE kn.projects SET generation=generation+1 WHERE id=? AND generation=?',pid,generation)
        return generation+bool(changes)

    @staticmethod
    def verified_ids(c,pid,records,source):
        if source.get('state')!='captured':return set()
        ids=[r['id'] for r in records['claims'] if r['status']=='CONFIRMED']
        verified=set()
        for part in chunks(ids):
            rows=c.execute('SELECT v.id FROM kn.claim_verifications v JOIN kn.records r ON r.project_id=v.project_id AND r.id=v.id AND r.revision=v.record_revision '
                           "WHERE v.project_id=? AND v.source_identity=? AND r.lifecycle='active' AND v.id IN ("+placeholders(len(part))+')',pid,source['identity'],*part)
            verified.update(i for i, in rows)
        return verified

    def _read_context(self,c,pid,request,generation):
        value=request.get('task')
        task=bounded_text(value.strip() if isinstance(value,str) else value,10000,multiline=True)
        source=self.source_status(c,pid)
        expected=request.get('expected_source_revision')
        if expected is not None:
            require(isinstance(expected,str) and re.fullmatch('[a-f0-9]{40}',expected),'invalid-expected-source-revision')
            if source.get('state')=='captured' and source.get('revision')!=expected:
                rd.count('source_revision_mismatch')
        from .domain import source_hints
        aliases=[]
        if request.get('use_dictionary') is True:
            from .engineering import expand
            aliases=expand(self,c,pid,task,source)
            task=(task+' '+' '.join(a['canonical'] for a in aliases))[:10000].strip()
            request={**request,'task':task,'use_dictionary':False}
        records,truncated=context_subset(c,pid,task,request.get('include_unconfirmed',True) is True,source,source_hints(request),diagnose=request.get('retrieval_diagnostics',False))
        result=context(records,request,generation,source,self.verified_ids(c,pid,records,source),truncated)
        budget=integer(request.get('max_bytes',16000),1024,65536)
        if aliases:
            candidate={**result,'dictionary_aliases':aliases}
            if len(canonical_json(candidate).encode())<=budget:result=candidate
        # A freshly initialized workspace has derived evidence before
        # any human-reviewed claims. Return bounded lexical observations
        # as a separate, explicitly unverified result, not claim records.
        if (result.get('result')=='no-match' and source.get('state')=='captured'
                and request.get('include_unconfirmed',True) is True):
            candidate={**result,'result':'source-match','source_observations':[],
                       'source_authority':'captured-git-lexical-only'}
            tracker=JsonBudget(candidate,budget)
            matches=source_matches(c,pid,task,integer(request.get('max_items',10),1,50))
            rd.count('fallback_candidates',len(matches))
            rd.private_record('fallback',matches)
            for item in matches:
                if not tracker.append('source_observations',item):rd.count('fallback_byte_limit')
            if candidate['source_observations']:result=candidate
        elif rd.active.get() is not None and result.get('claims'):
            rd.count('fallback_skipped_claim_match')
        result=fit_read_response(result,budget)
        if rd.active.get() is not None:
            rd.count('delivered_claims',len(result.get('claims',[])))
            rd.count('delivered_evidence',len(result.get('evidence',[])))
            rd.count('delivered_source_observations',len(result.get('source_observations',[])))
        return rd.attach(result,rd.active.get(),budget) if request.get('retrieval_diagnostics',False) else result

    def execute(self, token, project, action, request):
        roles = {'status':'reader','context':'reader','lookup':'reader','rules':'reader','proposals':'reviewer','proposal':'reviewer','history':'reader',
                 'submit':'contributor','review':'reviewer','enqueue':'contributor','add_rule':'contributor','jobs':'reader','audit':'admin','source_status':'reader','source_context':'reader'}
        roles.update({'batch_submit':'contributor','batch_review':'reviewer','batch_get':'reviewer','batches':'reviewer',
                      'document_scope':'admin','document_register':'reviewer','document_invalidate':'reviewer','document_get':'reader','document_search':'reader','document_list':'reader','document_review_next':'reviewer','document_review_submit':'reviewer',
                      'symbols':'reader','impact':'reader','tests':'reader','capabilities':'reader',
                      'decisions':'reader','traceability':'reader','dictionary':'reader','runtime':'reader','test_runs':'reader','test_cases':'reader','engineering_save':'admin',
                      'architecture':'reader','gaps':'reader'})
        require(action in roles, 'unsupported-action')
        require(isinstance(request, dict), 'invalid-request')
        if not self._schema_ready:self.check_schema()
        write = action in {'submit','review','enqueue','add_rule','batch_submit','batch_review','document_scope','document_register','document_invalidate','document_review_submit','engineering_save'}
        snapshot=self.snapshot_reads and not write
        with self.transaction(snapshot=snapshot) as c:
            pid, org, generation, actor = self.authorize(c, token, project, roles[action], write and action not in ('enqueue','add_rule'),snapshot=snapshot)
            if action in ('batch_submit','batch_review','batch_get','batches'):
                from . import review_batches as batches
                if action=='batch_submit':return batches.submit(self,c,pid,actor,generation,request)
                if action=='batch_review':return batches.review(self,c,pid,actor,generation,request)
                if action=='batch_get':
                    row,batch=batches.get(c,pid,bounded_text(request.get('id'),64))
                    return {'ok':True,'state':row[2],'expected_generation':row[1],'batch':batch}
                after=request.get('after','');require(isinstance(after,str) and len(after)<=64,'invalid-cursor')
                limit=integer(request.get('limit',50),1,100)
                rows=c.execute('SELECT TOP (?) id,state,expected_generation FROM kn.review_batches WHERE project_id=? AND id>? ORDER BY id',limit,pid,after).fetchall()
                return {'ok':True,'items':[{'id':i,'state':s,'expected_generation':g} for i,s,g in rows],'next_after':rows[-1][0] if len(rows)==limit else None}
            if action=='test_cases':
                from .engineering import cases_page
                return cases_page(c,pid,request)
            if action in ('decisions','traceability','dictionary','runtime','test_runs','engineering_save'):
                from . import engineering
                return engineering.save(self,c,pid,actor,request) if action=='engineering_save' else engineering.read(self,c,pid,action,request)
            if action in ('document_review_next','document_review_submit'):
                from . import document_review
                return document_review.next_chunk(c,pid) if action=='document_review_next' else document_review.submit(self,c,pid,actor,generation,request)
            if action.startswith('document_'):
                from .documents import execute
                return execute(self,c,pid,actor,action,request)
            if action=='gaps':
                source=self.source_status(c,pid)
                stats={
                    'pending_batches':c.execute("SELECT COUNT_BIG(*) FROM kn.review_batches WHERE project_id=? AND state='pending'",pid).fetchone()[0],
                    'documents_requiring_registration':c.execute("SELECT COUNT_BIG(*) FROM kn.documents WHERE project_id=? AND state<>'available'",pid).fetchone()[0],
                    'advisory_claims':c.execute("SELECT COUNT_BIG(*) FROM kn.records WHERE project_id=? AND kind='claims' AND lifecycle='active' AND status<>'CONFIRMED'",pid).fetchone()[0],
                    'dead_jobs':c.execute("SELECT COUNT_BIG(*) FROM kn.jobs WHERE project_id=? AND state='dead'",pid).fetchone()[0],
                    'dead_jobs_over_90_days':c.execute("SELECT COUNT_BIG(*) FROM kn.jobs WHERE project_id=? AND state='dead' AND finished_at<=DATEADD(day,-90,SYSUTCDATETIME())",pid).fetchone()[0]}
                return {'ok':True,'result':'server-coverage-summary','source':source,'counts':stats,'partial':True,'absence_not_proven':True,'scope':'project-wide counts, not query-specific proof'}
            if action in ('symbols','impact','tests','architecture'):
                from . import semantic
                source=self.source_status(c,pid)
                return (semantic.architecture(c,pid,source,request) if action=='architecture'
                        else semantic.query(c,pid,source,action,request))
            if action=='capabilities':
                return {'ok':True,'backend':'mssql-server','schema':self.SCHEMA_VERSION,'actions':sorted(roles),'source_scope':'captured-local-git-reference','partial':True}
            if action == 'status':
                return {'ok':True,'generation':generation,'records':c.execute('SELECT COUNT_BIG(*) FROM kn.records WHERE project_id=?',pid).fetchone()[0],
                        'source_verification':'historical-records-unverified','source':self.source_status(c,pid)}
            if action == 'source_status':
                return {'ok':True,**self.source_status(c,pid)}
            if action == 'source_context':
                value=request.get('task')
                task=bounded_text(value.strip() if isinstance(value,str) else value,10000,multiline=True)
                limit=integer(request.get('max_items',10),1,50)
                matches=source_matches(c,pid,task,limit)
                return {'ok':True,'partial':True,'mode':'lexical-only','observations':matches,'source':self.source_status(c,pid)}
            if action == 'context':
                enabled=request.get('retrieval_diagnostics',False)
                require(type(enabled) is bool,'invalid-retrieval-diagnostics')
                with rd.requested(enabled):
                    return self._read_context(c,pid,request,generation)
            if action == 'lookup':
                identifier = bounded_text(request.get('id'),300)
                kind = request.get('kind')
                require(kind in empty(), 'unsupported-record-kind')
                row = c.execute('SELECT payload,digest,revision,lifecycle FROM kn.records_data WHERE project_id=? AND id=? AND kind=?',pid,identifier,kind).fetchone()
                record = loads(row[0]) if row else None
                verified_source=None
                if row:
                    require(record.get('id')==identifier and digest(record)==row[1], 'record-integrity-failure')
                    if kind == 'claims':
                        source=self.source_status(c,pid)
                        if identifier not in self.verified_ids(c,pid,{'claims':[record]},source):
                            record=dict(record,status='NEEDS_HUMAN_CONFIRMATION',last_verified=None)
                        else:
                            verified_source=source
                return {'ok':True,'result':'found' if row else 'no-match','record':record,'revision':row[2] if row else None,'partial':True,'freshness':'reviewed-captured-git-revision' if kind=='claims' and record and record['status']=='CONFIRMED' else 'server-source-not-verified','lifecycle':row[3] if row else None,'verification_source':verified_source}
            if action == 'history':
                identifier=bounded_text(request.get('id'),300)
                limit=integer(request.get('limit',20),1,100)
                before=integer(request.get('before',2**63-1),1,2**63-1)
                rows=c.execute('SELECT TOP (?) r.revision,r.payload,r.digest,r.review_key,s.review_id,r.lifecycle,r.successor,s.reason,s.source,v.source_identity,v.source_revision FROM kn.revisions r LEFT JOIN kn.review_details s ON s.project_id=r.project_id AND s.review_key=r.review_key LEFT JOIN kn.claim_verifications v ON v.project_id=r.project_id AND v.id=r.id AND v.record_revision=r.revision WHERE r.project_id=? AND r.id=? AND r.revision<? ORDER BY r.revision DESC',limit,pid,identifier,before).fetchall()
                result=[]
                for revision,payload,hashed,key,rid,state,successor,reason,source,identity,source_revision in rows:
                    record=loads(payload)
                    require(digest(record)==hashed,'revision-integrity-failure')
                    require((key is None)==(rid is None) and (key is None or (reason is not None and source is not None and state is not None)),'revision-integrity-failure')
                    metadata=None if key is None else dict(review_id=rid,lifecycle=state,successor=successor,reason=reason,source=loads(source))
                    result.append({'revision':revision,'record':record,'review':metadata,'verification':{'identity':identity,'revision':source_revision.strip()} if identity and source_revision else None})
                return {'ok':True,'partial':True,'freshness':'historical-only','items':result,'next_before':result[-1]['revision'] if len(result)==limit else None}
            if action == 'proposal':
                identifier=bounded_text(request.get('id'),64)
                row=c.execute('SELECT author,expected_generation,state,COALESCE(payload,CONVERT(nvarchar(max),DECOMPRESS(archive_payload))) FROM kn.proposals WHERE project_id=? AND id=?',pid,identifier).fetchone()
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
                    self.authorize(c,token,project,'admin',False)
                if scope=='organization':
                    require(c.execute('SELECT principal_id FROM kn.organization_admins WITH (HOLDLOCK) WHERE organization_id=? AND principal_id=?',org,actor).fetchone(),'organization-admin-required')
                    c.execute('SELECT id FROM kn.organizations WITH (UPDLOCK,HOLDLOCK) WHERE id=?',org).fetchone()
                statement=bounded_text(request.get('statement'),4000,multiline=True)
                reject_secrets(statement)
                owner=actor if scope=='personal' else None
                rule_project=None if scope=='organization' else pid
                hashed=digest(statement)
                self.entity_lock(c,'kn-rule:'+digest([org,rule_project,owner,scope,hashed]))
                row=c.execute('SELECT id FROM kn.rules WHERE organization_id=? AND (project_id=? OR (project_id IS NULL AND ? IS NULL)) AND scope=? AND digest=? AND (principal_id=? OR (principal_id IS NULL AND ? IS NULL))',org,rule_project,rule_project,scope,hashed,owner,owner).fetchone()
                if not row:
                    c.execute('INSERT INTO kn.rules(organization_id,project_id,principal_id,scope,digest,statement,actor) VALUES(?,?,?,?,?,?,?)',org,rule_project,owner,scope,hashed,statement,actor)
                    self.audit(c,pid,actor,'rule',hashed)
                return {'ok':True,'duplicate':bool(row)}
            if action == 'submit':
                patch=proposal_records(request.get('records'))
                from knowledge.shared.confluence import is_binding
                require(not any(is_binding(e.get('source')) for e in patch['evidence']),'confluence-requires-native-source-binding')
                expected=integer(request.get('expected_generation'),0,2**63-1)
                identifier=digest([actor,expected,patch])
                row=c.execute('SELECT state FROM kn.proposals WHERE project_id=? AND id=?',pid,identifier).fetchone()
                if row:
                    return {'ok':True,'id':identifier,'state':row[0]}
                require(expected==generation,'generation-conflict')
                affected_records(c,pid,patch)
                c.execute("INSERT INTO kn.proposals(project_id,id,author,expected_generation,state,payload) VALUES(?,?,?,?,'pending',?)",pid,identifier,actor,expected,canonical_json(patch))
                self.audit(c,pid,actor,'submit',identifier)
                return {'ok':True,'id':identifier,'state':'pending'}
            if action == 'review':
                identifier=bounded_text(request.get('id'),64)
                decision=request.get('decision')
                require(decision in ('approved','rejected'),'invalid-decision')
                row=c.execute('SELECT author,expected_generation,state,COALESCE(payload,CONVERT(nvarchar(max),DECOMPRESS(archive_payload))) FROM kn.proposals WHERE project_id=? AND id=?',pid,identifier).fetchone()
                require(row,'not-found')
                require(row[0]!=actor,'self-review-forbidden')
                if row[2]==decision:
                    return {'ok':True,'state':decision,'generation':generation}
                require(row[2]=='pending','already-reviewed')
                if decision=='approved':
                    require(row[1]==generation,'generation-conflict')
                    patch=proposal_records(loads(row[3]))
                    require(digest([row[0],row[1],patch])==identifier,'proposal-integrity-failure')
                    confirm=request.get('confirm_source',False)
                    require(type(confirm) is bool,'invalid-confirmation')
                    source=None
                    if confirm:
                        source=self.source_status(c,pid)
                        require(source.get('state')=='captured' and request.get('source_revision')==source['revision']
                                and request.get('source_identity')==source['identity'],'source-snapshot-conflict')
                        existing,_=affected_records(c,pid,patch)
                        active,_,_=record_subset(c,pid,[r['id'] for r in existing['evidence']],active=True)
                        existing['evidence']=active['evidence']
                        def entry(path):
                            return file_entry(c,pid,path)
                        patch=verified_patch(patch,existing,entry,actor,datetime.now(timezone.utc).date().isoformat())
                    generation=self.publish(c,pid,actor,generation,patch)
                    if source:
                        for claim in patch['claims']:
                            claim_id=claim['id']
                            revision=c.execute('SELECT revision FROM kn.records WHERE project_id=? AND id=?',pid,claim_id).fetchone()[0]
                            c.execute('INSERT INTO kn.claim_verifications(project_id,id,record_revision,source_identity,source_revision,actor) VALUES(?,?,?,?,?,?)',pid,claim_id,revision,source['identity'],source['revision'],actor)
                            self.audit(c,pid,actor,'source-confirmed',claim['id'])

                c.execute('UPDATE kn.proposals SET state=?,reviewer=?,archive_payload=COMPRESS(payload),payload=NULL WHERE project_id=? AND id=?',decision,actor,pid,identifier)
                self.audit(c,pid,actor,decision,identifier)
                return {'ok':True,'state':decision,'generation':generation}
            if action == 'enqueue':
                return self.enqueue(c,pid,actor,request)
            if action in ('proposals','jobs','audit'):
                limit=integer(request.get('limit',50),1,100)
                # Explicit bounded feeds; no raw private job payloads for peers.
                query={'proposals':'SELECT TOP (?) id,state,expected_generation FROM kn.proposals WHERE project_id=? ORDER BY id',
                       'jobs':"SELECT TOP (?) id,state,kind,attempts,last_error,result FROM (SELECT id,state,kind,attempts,last_error,result,COALESCE(finished_at,available_at) AS ordering FROM kn.jobs WHERE project_id=? AND author=? UNION ALL SELECT id,'done',kind,attempts,NULL,result,finished_at FROM kn.job_receipts WHERE project_id=? AND author=?) j ORDER BY ordering DESC,id",
                       'audit':'SELECT TOP (?) sequence,action,reference,created_at FROM kn.audit WHERE project_id=? ORDER BY sequence DESC'}[action]
                args=(limit,pid,actor,pid,actor) if action=='jobs' else (limit,pid)
                rows=c.execute(query,*args).fetchall()
                return {'ok':True,'items':[[str(v) if not isinstance(v,(str,int,type(None))) else v for v in row] for row in rows]}
            raise AssertionError(action)

    def enqueue(self,c,pid,actor,request):
        kind=request.get('kind')
        require(kind in ('personal-rule','refresh-source','refresh-semantic','source-lesson'),'unsupported-job-kind')
        key=bounded_text(request.get('key'),128)
        if kind=='personal-rule':
            payload={'statement':bounded_text(request.get('statement'),4000,multiline=True)}
            reject_secrets(payload['statement'])
        elif kind=='source-lesson':
            from .lessons import normalize
            payload=normalize(request.get('observation'))
        else:payload={}
        identifier=digest([actor,kind,key])
        self.entity_lock(c,'kn-job:'+digest([pid,kind if kind in ('refresh-source','refresh-semantic') else identifier]))
        row=c.execute('SELECT state,payload FROM kn.jobs WHERE project_id=? AND id=?',pid,identifier).fetchone()
        if row:
            require(loads(row[1])==payload,'idempotency-conflict')
            return {'ok':True,'id':identifier,'state':row[0]}
        receipt=c.execute('SELECT request_digest FROM kn.job_receipts WHERE project_id=? AND id=?',pid,identifier).fetchone()
        if receipt:
            require(bytes(receipt[0])==bytes.fromhex(digest(payload)),'idempotency-conflict')
            return {'ok':True,'id':identifier,'state':'done'}
        if kind in ('refresh-source','refresh-semantic'):
            # A running worker may already have captured an older Git ref.
            # Coalesce waiting refreshes, but allow one subsequent refresh.
            # Same-key retries above remain idempotent even while running.
            pending=c.execute("SELECT TOP (1) id,state FROM kn.jobs WHERE project_id=? AND kind=? AND state='pending' ORDER BY available_at,id",pid,kind).fetchone()
            if pending:
                return {'ok':True,'id':pending[0],'state':pending[1],'coalesced':True}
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
            p=c.execute('SELECT organization_id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
            job=c.execute("SELECT author,kind,payload FROM kn.jobs WITH (UPDLOCK,HOLDLOCK) WHERE project_id=? AND id=? AND state='pending'",pid,identifier).fetchone()
            if not job:
                return True
            actor,kind,raw=job
            c.execute("UPDATE kn.jobs SET state='running',attempts=attempts+1 WHERE project_id=? AND id=?",pid,identifier)
            role=c.execute('SELECT role FROM kn.memberships WITH (HOLDLOCK) WHERE project_id=? AND principal_id=?',pid,actor).fetchone()
            state='dead'
            if role and ROLES[role[0]]>=ROLES['contributor'] and kind=='personal-rule':
                try:
                    payload=loads(raw)
                    require(isinstance(payload,dict) and set(payload)=={'statement'},'invalid-job-payload')
                    statement=bounded_text(payload['statement'],4000,multiline=True)
                    reject_secrets(statement)
                except KnowledgeError:
                    c.execute("UPDATE kn.jobs SET state='dead',finished_at=SYSUTCDATETIME(),last_error='invalid-job-payload' WHERE project_id=? AND id=?",pid,identifier)
                    self.audit(c,pid,actor,'job-dead',identifier)
                    return True
                hashed=digest(statement)
                if not c.execute("SELECT id FROM kn.rules WHERE organization_id=? AND project_id=? AND principal_id=? AND scope='personal' AND digest=?",p[0],pid,actor,hashed).fetchone():
                    c.execute("INSERT INTO kn.rules(organization_id,project_id,principal_id,scope,digest,statement,actor) VALUES(?,?,?,'personal',?,?,?)",p[0],pid,actor,hashed,statement,actor)
                state='done'
            c.execute('UPDATE kn.jobs SET state=?,finished_at=SYSUTCDATETIME(),last_error=? WHERE project_id=? AND id=?',state,None if state=='done' else 'insufficient-role',pid,identifier)
            self.audit(c,pid,actor,'job-'+state,identifier)
            return True

    @staticmethod
    def source_status(c,pid):
        row=c.execute('SELECT revision,[identity],captured_at FROM kn.source_snapshots WHERE project_id=?',pid).fetchone()
        return {'state':'captured','revision':row[0].strip(),'identity':row[1],'captured_at':row[2].isoformat()+'Z','freshness':'trusted-local-ref-only'} if row else {'state':'missing'}

    def source_work_once(self,configs):
        from .discovery import scan, unchanged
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
            c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
            job=c.execute("""SELECT author,attempts FROM kn.jobs WHERE project_id=? AND id=?
                AND ((state='pending' AND available_at<=SYSUTCDATETIME()) OR (state='running' AND lease_until<=SYSUTCDATETIME()))""",pid,identifier).fetchone()
            active=c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND kind='refresh-source' AND state='running' AND lease_until>SYSUTCDATETIME()",pid).fetchone()
            if not job or active:
                return True
            actor,attempts=job
            member=c.execute('SELECT role FROM kn.memberships WHERE project_id=? AND principal_id=?',pid,actor).fetchone()
            if attempts>=3 or name not in configs or not member or ROLES[member[0]]<ROLES['contributor']:
                c.execute("UPDATE kn.jobs SET state='dead',finished_at=SYSUTCDATETIME(),lease_id=NULL,lease_until=NULL,last_error='attempt-limit-or-insufficient-role' WHERE project_id=? AND id=?",pid,identifier)
                c.execute('DELETE FROM kn.source_checkpoints WHERE project_id=? AND job_id=?',pid,identifier)
                self.audit(c,pid,actor,'job-dead',identifier)
                return True
            lease=str(uuid.uuid4())
            c.execute("UPDATE kn.jobs SET state='running',attempts=attempts+1,lease_id=?,lease_until=DATEADD(minute,20,SYSUTCDATETIME()) WHERE project_id=? AND id=?",lease,pid,identifier)
            old=c.execute('SELECT metadata FROM kn.source_snapshots WHERE project_id=?',pid).fetchone()
            previous=loads(old[0]) if old else None
        error=None
        try:
            from .leases import heartbeat
            config={k:configs[name][k] for k in ('root','ref')}
            with heartbeat(self,pid,identifier,lease):
                if unchanged(config,previous):
                    metadata=dict(previous,changed_count=0)
                    rows=old_rows=None  # zero source-file reads on unchanged ref/policy
                else:
                    with self.transaction() as c:
                        c.execute('SELECT id FROM kn.projects WITH (HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
                        require(c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND id=? AND lease_id=? AND state='running' AND lease_until>SYSUTCDATETIME()",pid,identifier,lease).fetchone(),'source-lease-expired')
                        old_rows={p:(entry,None) for p,entry in self.source_inventory(c,pid,previous)}
                    baseline=dict(previous,files={p:v[0] for p,v in old_rows.items()}) if previous else None
                    from .source_checkpoint import Checkpoint
                    metadata,rows=scan(config,baseline,old_rows,Checkpoint(self,pid,identifier,lease))
        except Exception as exc:
            error=exc.code if isinstance(exc,KnowledgeError) and len(exc.code)<=80 else type(exc).__name__[:80]
        with self.transaction() as c:
            c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
            current=c.execute("SELECT id FROM kn.jobs WHERE project_id=? AND id=? AND state='running' AND lease_id=? AND lease_until>SYSUTCDATETIME()",pid,identifier,lease).fetchone()
            if not current:
                return True  # expired owners cannot publish
            member=c.execute('SELECT role FROM kn.memberships WHERE project_id=? AND principal_id=?',pid,actor).fetchone()
            if error or not member or ROLES[member[0]]<ROLES['contributor']:
                state='dead' if attempts>=2 or not member or ROLES[member[0]]<ROLES['contributor'] else 'pending'
                c.execute("UPDATE kn.jobs SET state=?,finished_at=CASE WHEN ?='dead' THEN SYSUTCDATETIME() ELSE NULL END,lease_id=NULL,lease_until=NULL,last_error=?,available_at=DATEADD(second,30,SYSUTCDATETIME()) WHERE project_id=? AND id=?",state,state,error or 'insufficient-role',pid,identifier)
                if state=='dead':c.execute('DELETE FROM kn.source_checkpoints WHERE project_id=? AND job_id=?',pid,identifier)
                self.audit(c,pid,actor,'job-'+state,identifier)
                return True
            changed_inventory=rows is not None
            if changed_inventory:publish_files(c,pid,old_rows,rows)
            if old:
                c.execute('UPDATE kn.source_snapshots SET revision=?,[identity]=?,metadata=?,captured_at=SYSUTCDATETIME() WHERE project_id=?',metadata['revision'],metadata['identity'],canonical_json(metadata),pid)
            else:
                c.execute('INSERT INTO kn.source_snapshots(project_id,revision,[identity],metadata) VALUES(?,?,?,?)',pid,metadata['revision'],metadata['identity'],canonical_json(metadata))
            c.execute("UPDATE kn.jobs SET state='done',finished_at=SYSUTCDATETIME(),lease_id=NULL,lease_until=NULL,last_error=NULL WHERE project_id=? AND id=?",pid,identifier)
            c.execute('DELETE FROM kn.source_checkpoints WHERE project_id=? AND job_id=?',pid,identifier)
            self.audit(c,pid,actor,'source-refreshed',identifier)
        if changed_inventory:self.remember_inventory(pid,metadata['identity'],rows)
        return True

    def source_inventory(self,c,pid,previous):
        key=(pid,previous['identity']) if previous else None
        with self._source_cache_lock:
            cached=self._source_cache.get(key)
            if cached is not None:
                self._source_cache.move_to_end(key)
                return list(cached[0].items())
        return file_rows(c,pid)

    def remember_inventory(self,pid,identity,rows):
        # Never publish an uncommitted inventory. Bound by total encoded bytes,
        # not just project count; large projects fall back to SQL after restart.
        entries={p:entry for p,(entry,_) in rows.items()}
        size=len(canonical_json(entries).encode('utf-8'))
        with self._source_cache_lock:
            for k in list(self._source_cache):
                if k[0]==pid:self._source_cache.pop(k)
            if size>16*1024*1024:return
            self._source_cache[(pid,identity)]=(entries,size)
            while len(self._source_cache)>8 or sum(v[1] for v in self._source_cache.values())>64*1024*1024:
                self._source_cache.popitem(last=False)

    def compact_jobs(self):
        from .job_retention import compact_jobs
        return compact_jobs(self)

    def metrics(self):
        with self.transaction() as c:
            rows=c.execute("SELECT kind,state,SUM(n) FROM (SELECT kind,state,COUNT_BIG(*) n FROM kn.jobs GROUP BY kind,state UNION ALL SELECT kind,'done',COUNT_BIG(*) FROM kn.job_receipts GROUP BY kind) j GROUP BY kind,state").fetchall()
            values=['# TYPE knowledge_jobs gauge']
            for kind,state,count in rows:
                if kind in ('personal-rule','refresh-source','refresh-semantic','source-lesson') and state in ('pending','running','done','dead'):
                    values.append(f'knowledge_jobs{{kind="{kind}",state="{state}"}} {count}')
            oldest=c.execute("SELECT COALESCE(MAX(DATEDIFF_BIG(second,available_at,SYSUTCDATETIME())),0) FROM kn.jobs WHERE state='pending' AND available_at<=SYSUTCDATETIME()").fetchone()[0]
            overdue=c.execute("SELECT COUNT_BIG(*) FROM kn.jobs WHERE state='dead' AND finished_at<=DATEADD(day,-90,SYSUTCDATETIME())").fetchone()[0]
            values.extend(['# TYPE knowledge_dead_jobs_over_90_days gauge',f'knowledge_dead_jobs_over_90_days {overdue}'])
            values.extend(['# TYPE knowledge_oldest_ready_job_seconds gauge',f'knowledge_oldest_ready_job_seconds {oldest}'])
            return ('\n'.join(values)+'\n').encode()
