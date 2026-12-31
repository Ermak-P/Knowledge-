"""SQL Server storage. A project row is the publication serialization fence."""
import hashlib
import secrets
import uuid
import threading
from collections import OrderedDict
from datetime import datetime, timezone
from contextlib import contextmanager
from importlib.resources import files
from knowledge.core.util import canonical_json, digest, loads, require, KnowledgeError, fit_read_response
from knowledge.core.record_schema import empty, validate_records
from knowledge.core.operations import reject_secrets
from .domain import ROLES, bounded_text, integer, proposal_records, links, context, verified_patch
from .source_storage import file_rows, file_entry, write_file, register_partitions
from .indexes import (insert_rows, update_claim_indexes, insert_source_index, clear_source_index,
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

    def install(self):
        with self.transaction() as c:
            # Serialize installer instances, including when schema is absent.
            c.execute("SELECT TOP (1) object_id FROM sys.objects").fetchall()
            c.execute("IF @@TRANCOUNT=0 BEGIN TRANSACTION;")
            c.execute("DECLARE @r int; EXEC @r=sp_getapplock @Resource='knowledge-schema-v1', @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=5000; IF @r<0 THROW 50000, 'schema lock unavailable', 1;")
            c.execute("IF SCHEMA_ID('kn') IS NULL EXEC('CREATE SCHEMA kn AUTHORIZATION dbo')")
            c.execute(files('knowledge.server').joinpath('schema.sql').read_text(encoding='utf-8'))
            versions=[r[0] for r in c.execute('SELECT version FROM kn.schema_version')]
            require(versions in ([1],[2],[3],[4],[5],[6],[7]),'unsupported-server-schema')
            if versions==[1]:
                c.execute(files('knowledge.server').joinpath('schema_v2.sql').read_text(encoding='utf-8'))
                # Backfill existing preview data transactionally before declaring
                # the index version available. Iterate projects and bounded rows.
                for pid, in c.execute('SELECT id FROM kn.projects').fetchall():
                    self.rebuild_indexes(c,pid)
                c.execute('UPDATE kn.schema_version SET version=2')
            if versions in ([1],[2]):
                c.execute(files('knowledge.server').joinpath('schema_v3.sql').read_text(encoding='utf-8'))
                for pid, in c.execute('SELECT id FROM kn.projects').fetchall():
                    after=''
                    while True:
                        rows=c.execute("SELECT TOP (100) id,payload,digest FROM kn.records WHERE project_id=? AND kind='evidence' AND id>? ORDER BY id",pid,after).fetchall()
                        if not rows:break
                        records=[]
                        for identifier,raw,hashed in rows:
                            record=loads(raw);require(record['id']==identifier and digest(record)==hashed,'record-integrity-failure');records.append(record)
                        update_evidence_paths(c,pid,records);after=rows[-1][0]
                c.execute('UPDATE kn.schema_version SET version=3')
            if versions in ([1],[2],[3]):
                c.execute(files('knowledge.server').joinpath('schema_v4.sql').read_text(encoding='utf-8'))
                c.execute('UPDATE kn.schema_version SET version=4')
            if versions in ([1],[2],[3],[4]):
                c.execute(files('knowledge.server').joinpath('schema_v5.sql').read_text(encoding='utf-8'))
                from .storage_v5 import upgrade
                upgrade(c)
                c.execute('UPDATE kn.schema_version SET version=5')
            if versions in ([1],[2],[3],[4],[5]):
                c.execute(files('knowledge.server').joinpath('schema_v6.sql').read_text(encoding='utf-8'))
                from .storage_v6 import upgrade
                upgrade(c)
                c.execute('UPDATE kn.schema_version SET version=6')
            if versions in ([1],[2],[3],[4],[5],[6]):
                from .storage_v7 import upgrade
                upgrade(c)
                c.execute('UPDATE kn.schema_version SET version=7')

    def check_schema(self):
        with self.transaction() as c:
            require([r[0] for r in c.execute('SELECT version FROM kn.schema_version')]==[7],'run-server-install')

    def rebuild_indexes(self,c,pid):
        after=''
        while True:
            rows=c.execute("SELECT TOP (100) id,payload,digest FROM kn.records WHERE project_id=? AND kind='claims' AND id>? ORDER BY id",pid,after).fetchall()
            if not rows:break
            records=[]
            for identifier,raw,hashed in rows:
                record=loads(raw)
                require(record['id']==identifier and digest(record)==hashed,'record-integrity-failure')
                records.append(record)
            update_claim_indexes(c,pid,records,legacy=True)
            after=rows[-1][0]
        insert_rows(c,'record_links',('project_id','source_id','target_id','relation'),
                    [(pid,i,j,'successor') for i,j in c.execute("SELECT id,successor FROM kn.records WHERE project_id=? AND successor IS NOT NULL",pid).fetchall()])
        after=''
        while True:
            rows=c.execute('SELECT TOP (100) path_digest,observations FROM kn.source_files WHERE project_id=? AND path_digest>? ORDER BY path_digest',pid,after).fetchall()
            if not rows:break
            for key,raw in rows:
                insert_source_index(c,pid,key,loads(raw),legacy=True)
            after=rows[-1][0]

    def bind_migration(self,project,identity,token):
        bounded_text(identity,64)
        require(len(identity)==64 and all(ch in '0123456789abcdef' for ch in identity),'invalid-source-identity')
        with self.transaction() as c:
            pid,_,generation,actor=self.authorize(c,token,project,'admin',True)
            old=c.execute('SELECT source_identity FROM kn.migration_bindings WHERE project_id=?',pid).fetchone()
            if old:
                require(old[0]==identity,'migration-project-not-bound')
                return
            # Existing v1 imports require an explicit operator binding and
            # cannot be reapplied without a matching archived receipt.
            receipt=c.execute('SELECT digest FROM kn.migrations WHERE project_id=?',pid).fetchone()
            if receipt:
                # The original archive contains the exact source identity.
                rows=c.execute("SELECT payload FROM kn.legacy_rows WHERE project_id=? AND table_name='metadata'",pid)
                require(any(loads(raw)==['project',identity] for raw, in rows),'migration-project-not-bound')
            else:
                require(generation==0,'migration-target-not-empty')
            other=c.execute('SELECT project_id FROM kn.migration_bindings WITH (UPDLOCK,HOLDLOCK) WHERE source_identity=?',identity).fetchone()
            require(not other,'migration-source-already-bound')
            c.execute('INSERT INTO kn.migration_bindings VALUES(?,?)',pid,identity)
            self.audit(c,pid,actor,'migration-bind',identity)


    def provision(self, organization, project, principal, role, days=30, organization_admin=False):
        for value in (organization, project, principal):
            bounded_text(value)
        require(role in ROLES, 'invalid-role')
        integer(days, 1, 365)
        token = secrets.token_urlsafe(32)
        with self.transaction() as c:
            def entity(table, name):
                row = c.execute(f'SELECT id FROM kn.{table} WHERE name=?',name).fetchone()
                if not row:
                    row=c.execute(f'SELECT id FROM kn.{table} WITH (UPDLOCK,HOLDLOCK) WHERE name=?',name).fetchone()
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
            c.execute('SELECT id FROM kn.projects WITH (XLOCK,HOLDLOCK,ROWLOCK,INDEX(PK_kn_projects)) WHERE id=?',pid).fetchone()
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

    def authorize(self, c, token, project, role, write, *, snapshot=False):
        bounded_text(token, 256)
        bounded_text(project)
        # Membership and token locks keep permission checks valid until commit.
        user = c.execute('SELECT principal_id FROM kn.tokens WITH (HOLDLOCK) WHERE digest=? AND revoked=0 AND expires_at>SYSUTCDATETIME()', self.token_digest(token)).fetchone()
        require(user, 'unauthorized')
        hints = 'XLOCK,HOLDLOCK,ROWLOCK' if write else '' if snapshot else 'HOLDLOCK,ROWLOCK'
        identity=c.execute('SELECT id FROM kn.projects WHERE name=?',project).fetchone()
        require(identity,'forbidden')
        # Force one physical fence for API readers/writers, migration and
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

    def publish(self,c,pid,actor,generation,existing,patch,migration_states=None):
        if migration_states is None:
            existing,revisions=affected_records(c,pid,patch)
        else:
            revisions={}
        changes={r['id']:(group,r) for group in patch for r in patch[group]}
        old={r['id']:r for group in existing for r in existing[group]}
        changes={i:(group,r) for i,(group,r) in changes.items() if old.get(i)!=r}
        new=[];history=[];updates=[]
        for identifier,(group,record) in changes.items():
            bounded_text(identifier,300);bounded_text(record['type'],128)
            payload,hashed=canonical_json(record),digest(record)
            state=(migration_states or {}).get(identifier,{'lifecycle':'active','successor':None})
            revision=state.get('revision',1)
            if identifier in old:
                revision=revisions[identifier]+1
                updates.append((record['type'],record.get('status'),revision,pid,identifier))
            else:
                new.append((pid,identifier,group,record['type'],record.get('status'),state['lifecycle'],state.get('successor'),revision))
            # Legacy revision-aware snapshots insert the complete history separately.
            if migration_states is None or 'revision' not in state:
                history.append((pid,identifier,revision,payload,hashed,actor))
        insert_rows(c,'revisions',('project_id','id','revision','payload','digest','actor'),history)
        insert_rows(c,'records',('project_id','id','kind','type','status','lifecycle','successor','revision'),new)
        for args in updates:c.execute('UPDATE kn.records SET type=?,status=?,revision=? WHERE project_id=? AND id=?',*args)
        for part in chunks(changes):
            c.execute('DELETE FROM kn.record_links WHERE project_id=? AND source_id IN ('+placeholders(len(part))+')',pid,*part)
        edges=[]
        for identifier,(group,record) in changes.items():
            edges.extend((pid,identifier,target,relation) for target,relation in links(group,record))
            successor=(migration_states or {}).get(identifier,{}).get('successor')
            if successor:edges.append((pid,identifier,successor,'successor'))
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

    def execute(self, token, project, action, request):
        roles = {'status':'reader','context':'reader','lookup':'reader','rules':'reader','proposals':'reviewer','proposal':'reviewer','history':'reader',
                 'submit':'contributor','review':'reviewer','enqueue':'contributor','add_rule':'contributor','jobs':'reader','audit':'admin','source_status':'reader','source_context':'reader'}
        roles.update({'batch_submit':'contributor','batch_review':'reviewer','batch_get':'reviewer','batches':'reviewer',
                      'legacy_candidates':'reviewer','legacy_candidate':'reviewer','legacy_decide':'reviewer',
                      'document_scope':'admin','document_register':'reviewer','document_invalidate':'reviewer','document_get':'reader','document_search':'reader','document_list':'reader','document_review_next':'reviewer','document_review_submit':'reviewer',
                      'symbols':'reader','impact':'reader','tests':'reader','capabilities':'reader',
                      'decisions':'reader','traceability':'reader','dictionary':'reader','runtime':'reader','test_runs':'reader','test_cases':'reader','engineering_save':'admin',
                      'legacy_instructions':'admin','legacy_instruction_decide':'admin','architecture':'reader','gaps':'reader'})
        require(action in roles, 'unsupported-action')
        require(isinstance(request, dict), 'invalid-request')
        write = action in {'submit','review','enqueue','add_rule','batch_submit','batch_review','legacy_decide','document_scope','document_register','document_invalidate','document_review_submit','engineering_save','legacy_instruction_decide'}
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
            if action in ('legacy_instructions','legacy_instruction_decide'):
                from .engineering import legacy_rules
                return legacy_rules(self,c,pid,org,actor,action,request)
            if action=='test_cases':
                from .engineering import cases_page
                return cases_page(c,pid,request)
            if action in ('decisions','traceability','dictionary','runtime','test_runs','engineering_save'):
                from . import engineering
                return engineering.save(self,c,pid,actor,request) if action=='engineering_save' else engineering.read(self,c,pid,action,request)
            if action.startswith('legacy_'):
                from .legacy_inbox import execute
                return execute(self,c,pid,actor,generation,action,request)
            if action in ('document_review_next','document_review_submit'):
                from . import document_review
                return document_review.next_chunk(c,pid) if action=='document_review_next' else document_review.submit(self,c,pid,actor,generation,request)
            if action.startswith('document_'):
                from .documents import execute
                return execute(self,c,pid,actor,action,request)
            if action=='architecture':
                from .semantic import architecture
                return architecture(c,pid,self.source_status(c,pid),request)
            if action=='gaps':
                source=self.source_status(c,pid)
                stats={
                    'pending_batches':c.execute("SELECT COUNT_BIG(*) FROM kn.review_batches WHERE project_id=? AND state='pending'",pid).fetchone()[0],
                    'unreviewed_legacy_candidates':c.execute('SELECT COUNT_BIG(*) FROM kn.legacy_inbox WHERE project_id=? AND decision IS NULL',pid).fetchone()[0],
                    'documents_requiring_registration':c.execute("SELECT COUNT_BIG(*) FROM kn.documents WHERE project_id=? AND state<>'available'",pid).fetchone()[0],
                    'advisory_claims':c.execute("SELECT COUNT_BIG(*) FROM kn.records WHERE project_id=? AND kind='claims' AND lifecycle='active' AND status<>'CONFIRMED'",pid).fetchone()[0],
                    'dead_jobs':c.execute("SELECT COUNT_BIG(*) FROM kn.jobs WHERE project_id=? AND state='dead'",pid).fetchone()[0],
                    'dead_jobs_over_90_days':c.execute("SELECT COUNT_BIG(*) FROM kn.jobs WHERE project_id=? AND state='dead' AND finished_at<=DATEADD(day,-90,SYSUTCDATETIME())",pid).fetchone()[0]}
                return {'ok':True,'result':'server-coverage-summary','source':source,'counts':stats,'partial':True,'absence_not_proven':True,'scope':'project-wide counts, not query-specific proof'}
            if action in ('symbols','impact','tests'):
                from .semantic import query
                return query(c,pid,self.source_status(c,pid),action,request)
            if action=='capabilities':
                return {'ok':True,'backend':'mssql-server','schema':7,'actions':sorted(roles),'source_scope':'captured-local-git-reference','partial':True}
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
                value=request.get('task')
                task=bounded_text(value.strip() if isinstance(value,str) else value,10000,multiline=True)
                source=self.source_status(c,pid)
                from .domain import source_hints
                aliases=[]
                if request.get('use_dictionary') is True:
                    from .engineering import expand
                    aliases=expand(self,c,pid,task,source)
                    task=(task+' '+' '.join(a['canonical'] for a in aliases))[:10000].strip()
                    request={**request,'task':task,'use_dictionary':False}
                records,truncated=context_subset(c,pid,task,request.get('include_unconfirmed',True) is True,source,source_hints(request))
                result=context(records,request,generation,source,self.verified_ids(c,pid,records,source),truncated)
                budget=integer(request.get('max_bytes',16000),1024,65536)
                if aliases:
                    candidate={**result,'dictionary_aliases':aliases}
                    if len(canonical_json(candidate).encode())<=budget:result=candidate
                return fit_read_response(result,budget)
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
                rows=c.execute('SELECT TOP (?) r.revision,r.payload,r.digest,r.legacy_payload,v.source_identity,v.source_revision FROM kn.revisions r LEFT JOIN kn.claim_verifications v ON v.project_id=r.project_id AND v.id=r.id AND v.record_revision=r.revision WHERE r.project_id=? AND r.id=? AND r.revision<? ORDER BY r.revision DESC',limit,pid,identifier,before).fetchall()
                from .storage_v5 import restore_envelope
                result=[]
                for revision,payload,hashed,legacy,identity,source_revision in rows:
                    record=loads(payload)
                    require(digest(record)==hashed,'revision-integrity-failure')
                    result.append({'revision':revision,'record':record,'legacy':restore_envelope(legacy,record),'verification':{'identity':identity,'revision':source_revision.strip()} if identity and source_revision else None})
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
                from knowledge.core.confluence import is_binding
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
                    generation=self.publish(c,pid,actor,generation,empty(),patch)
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
            if rows is None:
                old_rows=rows={}
            for path in old_rows.keys()-rows.keys():
                clear_source_index(c,pid,digest(path))
                c.execute('DELETE FROM kn.source_files WHERE project_id=? AND path_digest=?',pid,digest(path))
            if changed_inventory:register_partitions(c,pid,(entry for entry,_ in rows.values()))
            for path,(entry,obs) in rows.items():
                if old_rows.get(path)==(entry,obs):
                    continue
                if obs is None:
                    write_file(c,pid,path,entry,True)
                    continue
                if path in old_rows:clear_source_index(c,pid,digest(path))
                write_file(c,pid,path,entry,path in old_rows)
                insert_source_index(c,pid,digest(path),obs,path=path,entry=entry)
            if changed_inventory:c.execute('DELETE FROM kn.source_partitions WHERE project_id=? AND NOT EXISTS (SELECT 1 FROM kn.source_files f WHERE f.project_id=kn.source_partitions.project_id AND f.partition_key=kn.source_partitions.partition_key)',pid)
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
        from .storage_v5 import compact_jobs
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
