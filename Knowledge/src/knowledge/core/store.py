"""SQLite is the sole canonical store, queue, plan and import journal.

All participating writers use BEGIN IMMEDIATE (bounded contention). Readers use
one snapshot. SQLite rollback journaling and FULL sync provide atomic commit;
apply and acknowledgment are deliberately separate durable transactions.
"""
from .read_metrics import measured,span
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import unicodedata
from . import validation
from . import lifecycle as life
from . import plan_receipts
from .project import Project, safe_path, safe_tree
from .util import canonical_json, digest, fingerprint, loads, require, KnowledgeError
from .sqlite_snapshot import Connection, view
from .storage_codec import pack, pack_candidate

GROUPS = {'claims': 'knowledge/claims', 'evidence': 'evidence', 'relationships': 'knowledge/relationships'}
GIT_BATCH_LIMIT = 100
KINDS = {'claims': 'claim', 'evidence': 'evidence', 'relationships': 'relationship'}
SCHEMAS = Path(__file__).resolve().parents[1] / 'schemas'
_schema_snapshot=ContextVar('knowledge-validation-schema-snapshot',default=None)


@contextmanager
def validation_schemas():
    """Trusted package schemas read once per transaction, never across commits."""
    token=_schema_snapshot.set({})
    try:yield
    finally:_schema_snapshot.reset(token)


def empty():
    return {g: [] for g in GROUPS}


def checkpoint(phase):
    """Internal fault-injection seam. No user input or environment activation."""


def normalized(statement):
    """Historical operational-memory identity; intentionally unchanged."""
    return ' '.join(unicodedata.normalize('NFKC', statement).casefold().split())


def shape(records):
    require(isinstance(records, dict) and set(records) == set(GROUPS), 'invalid-record-groups')
    ids = set()
    with validation_schemas() if _schema_snapshot.get() is None else nullcontext():
        cache = _schema_snapshot.get()
        for group, items in records.items():
            require(isinstance(items, list), 'invalid-record-list')
            kind = KINDS[group]
            path = SCHEMAS / (kind + '.schema.json')
            if path not in cache:
                schema = loads(path.read_text(encoding='utf-8'))
                hashed = hashlib.sha256(json.dumps(schema, sort_keys=True).encode()).hexdigest()
                supported = {validation.SCHEMA_HASHES[kind]}
                if kind == 'evidence':
                    supported.update((validation.CONFLUENCE_EVIDENCE_SCHEMA, validation.CONFLUENCE_STAGE2_SCHEMA))
                require(hashed in supported, 'invalid-dataset', [str(path) + ': unsupported schema'])
                validation.check_schema(schema)
                cache[path] = schema
            for item in items:
                issues = validation.schema_errors(item, cache[path])
                require(not issues, 'invalid-record', issues)
                require(item['id'] not in ids, 'duplicate-record-id')
                ids.add(item['id'])


@measured('graph_validation')
def validate_records(records):
    shape(records)
    indexed = {KINDS[group]: {item['id']:item for item in items} for group,items in records.items()}
    names = {item['id']:GROUPS[group]+'/'+str(index)+'.json' for group,items in records.items() for index,item in enumerate(items)}
    # Reject values that cannot be persisted as canonical UTF-8 JSON.
    canonical_json(records)
    errors, warnings = validation.validate_graph(indexed, names)
    require(not errors, 'invalid-dataset', errors)
    return warnings


def candidate(value, *, historical=False):
    if isinstance(value,dict) and value.get('version')==2:
        return life.envelope(value)
    require(historical, 'unsupported-candidate-version')
    require(isinstance(value, dict) and set(value) == {'version', 'operation', 'records'}, 'invalid-candidate-envelope')
    require(type(value['version']) is int and value['version'] == 1, 'unsupported-candidate-version')
    require(value['operation'] == 'add', 'unsupported-operation')
    shape(value['records'])
    from .confluence import is_binding
    require(not any(is_binding(e.get('source')) for e in value['records']['evidence']),'confluence-requires-source-binding')
    require(bool(value['records']['claims']), 'candidate-requires-claims')
    for claim in value['records']['claims']:
        require(bool(claim['evidence']), 'candidate-requires-evidence')
    return deepcopy(value)


def create_tables(db, identity, *, historical=False):
    db.executescript("""
        BEGIN IMMEDIATE;
        CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE records(id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE queue(id TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL, binding TEXT);
        CREATE TABLE plans(id TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL);
        CREATE TABLE history(sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL);
    """)
    db.executemany('INSERT INTO metadata VALUES (?,?)', [('format','knowledge-sqlite-v1'),('project',identity)])
    if not historical:life.initialize_revisions(db)


def publish_directory(staged, project):
    """Publish a committed database under the exclusive control gate."""
    from .runtime_paths import data_entries
    safe_tree(project.base)
    require(not data_entries(project.base), 'store-publication-target-not-empty')
    try:
        os.rename(staged / 'store.sqlite3', project.db)
    except OSError as e:
        raise KnowledgeError('store-publication-conflict') from e
    if os.name=='posix':
        fd=os.open(project.base,os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


class Store:
    def __init__(self, root):
        self.project = Project(root)
        self.base, self.path = self.project.base, self.project.db

    @contextmanager
    def connection(self,write=False, *, repository_guard=True):
        from .coordination import gate
        from .access import require_maintainer, readonly
        if write:
            require_maintainer()
        with gate(self.project.root, readonly=readonly(), global_store=getattr(self.project, 'global_store', False)):
            with self._connection(write) as db:
                if write and repository_guard:
                    from .repository_binding import guard
                    guard(self,db,bind_empty=True)
                yield db

    @contextmanager
    def canonical_connection(self):
        """Read the authoritative graph and verify committed ownership only.

        Pending proposals, PREPARED plans and audit history cannot contribute
        to canonical results. Full validation remains mandatory for writes,
        recovery, export and explicit validate().
        """
        from .coordination import gate
        from .access import readonly
        with gate(self.project.root, readonly=readonly(), global_store=getattr(self.project, 'global_store', False)):
            with self._connection(scope='canonical') as db:
                from .repository_binding import guard
                guard(self,db)
                yield db

    @contextmanager
    def observation_connection(self):
        """Read a checksummed scan or independently validated passive memory."""
        from .coordination import gate
        from .access import readonly
        with gate(self.project.root, readonly=readonly(), global_store=getattr(self.project, 'global_store', False)):
            with self._connection(scope='observation') as db:
                yield db

    def progress_connection(self):
        """Read-only source telemetry, never candidate or canonical validation.

        Keep path, project identity and maintenance boundaries. The authorizer
        prevents accidental expansion into the canonical graph/queue hot path.
        All authoritative operations continue through connection().
        """
        return self._telemetry_connection({'confluence_command_state','confluence_work','confluence_seen','confluence_pages'})

    def scan_counts(self):
        tables = ('records', 'queue', 'plans')
        with self._telemetry_connection(set(tables)) as db:
            return {table: db.execute('SELECT count(*) FROM ' + table).fetchone()[0] for table in tables}

    def has_revisions(self):
        with self._telemetry_connection(set()) as db:
            return life.enabled(db)

    @contextmanager
    def _telemetry_connection(self, tables):
        from .coordination import gate
        from .access import readonly, verify_readable_database
        with gate(self.project.root, readonly=readonly(), global_store=getattr(self.project, 'global_store', False)):
            self._safe_database_paths(readonly());require(self.path.is_file(),'knowledge-absent');db=None
            try:
                if readonly():
                    verify_readable_database(self.path)
                db=sqlite3.connect(self.path.as_uri()+'?mode=ro',uri=True,timeout=0.15,factory=Connection)
                allowed=tables | {'metadata','sqlite_master'}
                def authorize(action,table,column,database,trigger):
                    if action==sqlite3.SQLITE_READ:return sqlite3.SQLITE_OK if table in allowed else sqlite3.SQLITE_DENY
                    if action==sqlite3.SQLITE_PRAGMA:return sqlite3.SQLITE_OK if table in ('page_size','page_count','freelist_count') and column is None else sqlite3.SQLITE_DENY
                    return sqlite3.SQLITE_OK if action in (sqlite3.SQLITE_SELECT,sqlite3.SQLITE_FUNCTION,sqlite3.SQLITE_TRANSACTION) else sqlite3.SQLITE_DENY
                db.set_authorizer(authorize);db.execute('BEGIN')
                metadata=dict(db.execute("SELECT key,value FROM metadata WHERE key IN ('format','project','p1','migration')"))
                require(metadata.get('format')=='knowledge-sqlite-v1','unsupported-store-format')
                require(metadata.get('project')==self.project.identity,'project-identity-mismatch',
                        {'database':str(self.path),'expected_identity':self.project.identity,
                         'stored_identity':metadata.get('project'),
                         'next_action':'Use knowledge.core.maintain_cli identity-inventory and an explicitly approved identity-preview/apply. Restart, MCP registration and fresh scan cannot repair database identity. Existing data may already be present.'})
                require(metadata.get('p1') in (None,'1'),'unsupported-extension-version')
                legacy=self.project.root/'.ai'
                require(not legacy.exists() or not any(legacy.iterdir()) or 'migration' in metadata,'ambiguous-dual-stores')
                yield db
                db.commit()
            except sqlite3.OperationalError as error:
                raise KnowledgeError('store-busy-retry' if 'locked' in str(error) else 'database-unavailable-or-corrupt') from error
            except sqlite3.DatabaseError as error:
                raise KnowledgeError('corrupt-database') from error
            finally:
                if db is not None:db.close()

    @contextmanager
    def discovery_checkpoint_connection(self):
        """Provisional checkpoint writes have no authority over canonical tables."""
        from .coordination import gate
        from . import discovery_checkpoint
        from .access import require_maintainer
        require_maintainer()
        with gate(self.project.root):
            safe_tree(self.base)
            db = None
            try:
                db = sqlite3.connect(self.path.as_uri()+'?mode=rw', uri=True, timeout=0.15,factory=Connection)
                db.execute('PRAGMA foreign_keys=ON')
                db.execute('PRAGMA synchronous=FULL')
                db.execute('BEGIN IMMEDIATE')
                metadata = dict(db.execute("SELECT key,value FROM metadata WHERE key IN ('format','project','p1','migration')"))
                require(metadata.get('format') == 'knowledge-sqlite-v1', 'unsupported-store-format')
                require(metadata.get('project') == self.project.identity, 'project-identity-mismatch')
                require(metadata.get('p1') == '1', 'upgrade-required')
                legacy = self.project.root/'.ai'
                require(not legacy.exists() or not any(legacy.iterdir()) or 'migration' in metadata, 'ambiguous-dual-stores')

                if not discovery_checkpoint.exists(db):
                    discovery_checkpoint.create(db)

                def authorize(action, table, column, database, trigger):
                    if action == sqlite3.SQLITE_READ and table in ('sqlite_master', 'scans') and not trigger:
                        return sqlite3.SQLITE_OK
                    if action in (sqlite3.SQLITE_READ, sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_DELETE):
                        return sqlite3.SQLITE_OK if table in ('discovery_runs', 'discovery_chunks') and not trigger else sqlite3.SQLITE_DENY
                    return sqlite3.SQLITE_OK if action in (sqlite3.SQLITE_SELECT, sqlite3.SQLITE_TRANSACTION) else sqlite3.SQLITE_DENY

                db.set_authorizer(authorize)
                yield db
                checkpoint('before-commit')
                db.commit()
            except sqlite3.OperationalError as error:
                raise KnowledgeError('store-busy-retry' if 'locked' in str(error) else 'database-unavailable-or-corrupt') from error
            except sqlite3.DatabaseError as error:
                raise KnowledgeError('corrupt-database') from error
            finally:
                if db is not None:
                    db.close()

    @contextmanager
    def discovery_completion_connection(self):
        """Validate and compute against one SQLite snapshot, then promote to write.

        A concurrent write prevents promotion and the caller can retry from the
        durable checkpoint. The read phase holds no reserved writer lock.
        """
        from .coordination import gate
        with gate(self.project.root):
            with self._connection(write=True, deferred=True) as db:
                yield db

    def record_primary_fetch(self, ref, revision, remote):
        """Record a successful verified fetch without validating/repacking the queue."""
        from .coordination import gate
        from .repository_binding import baseline, verify, remote_key
        from .discovery_source import primary_head
        from .publication import FETCH_KEY
        with gate(self.project.root):
            with self._connection(write=True,scope='fetch-observation') as db:
                require(remote_key(self.project.root)==remote and
                        primary_head(self.project.root)[:2]==(ref,revision),'repository-ref-changed-during-fetch')
                verify(self.project.root,baseline(db),revision,allow_remote_change=True)
                db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',
                           (FETCH_KEY,canonical_json({'at':life.now(),'branch':ref,'revision':revision})))

    @contextmanager
    def connection_for_remote_check(self):
        """Narrow telemetry writer; callers hold the project execution lease."""
        from .coordination import gate
        with gate(self.project.root):
            with self._connection(write=True,scope='fetch-observation') as db:
                yield db

    @contextmanager
    def _connection(self, write=False, deferred=False, scope='full'):
        require(scope in ('full', 'canonical', 'observation','fetch-observation') and (not write or scope in ('full','fetch-observation')), 'invalid-connection-scope')
        from .access import require_maintainer, readonly, verify_readable_database
        if write:
            require_maintainer()
        read_only = readonly() or scope in ('canonical','observation')
        self._safe_database_paths(read_only)
        require(self.path.is_file(), 'knowledge-absent')
        db = None
        try:
            if read_only:
                verify_readable_database(self.path)
            from . import physical_snapshot
            opened=physical_snapshot.capture(self.path) if scope=='canonical' else None
            with span('sqlite_open'):
                db = sqlite3.connect(self.path.as_uri() + ('?mode=ro' if read_only else '?mode=rw'),
                                     uri=True, timeout=0.15, factory=Connection)
                db.execute('PRAGMA foreign_keys=ON')
                db.execute('PRAGMA synchronous=FULL')
                if scope=='canonical':
                    # Connection-local, read-only mapping reduces page-copy
                    # overhead for exact sqlite3_serialize hashing. SQLite
                    # may safely ignore it on builds without mmap support.
                    db.execute('PRAGMA mmap_size=201326592')
                db.execute('BEGIN IMMEDIATE' if write and not deferred else 'BEGIN')
            if scope=='full':require(db.execute('PRAGMA quick_check').fetchone() == ('ok',), 'corrupt-database')
            metadata = dict(db.execute("SELECT key,value FROM metadata WHERE key IN ('format','project','p1','migration')"))
            require(metadata.get('format') == 'knowledge-sqlite-v1', 'unsupported-store-format')
            require(metadata.get('project') == self.project.identity, 'project-identity-mismatch',
                    {'database':str(self.path),'expected_identity':self.project.identity,
                     'stored_identity':metadata.get('project'),
                     'next_action':'Use knowledge.core.maintain_cli identity-inventory and an explicitly approved identity-preview/apply. Restart, MCP registration and fresh scan cannot repair database identity. Existing data may already be present.'})
            legacy_base = self.project.root/'.ai'
            if legacy_base.exists() and any(legacy_base.iterdir()):
                require('migration' in metadata, 'ambiguous-dual-stores')
            if scope=='canonical':physical_snapshot.bind(db,self.path,opened)
            extension=metadata.get('p1')
            require(extension in (None,'1'),'unsupported-extension-version')
            with validation_schemas():
                if scope=='full' or (scope=='canonical' and extension is None):self._check_control(db)
                elif scope=='canonical':
                    from .read_snapshot import validate
                    validate(self, db)
                yield db
                if getattr(db,'_physical_streamed',False):
                    require(physical_snapshot.capture(self.path)==opened,'database-changed-during-read')
                if write:
                    checkpoint('before-commit')
                db.commit()
        except sqlite3.OperationalError as e:
            if 'locked' in str(e):
                raise KnowledgeError('store-busy-retry') from e
            raise KnowledgeError('database-unavailable-or-corrupt') from e
        except sqlite3.DatabaseError as e:
            raise KnowledgeError('corrupt-database') from e
        finally:
            if db is not None:
                db.close()

    def _safe_database_paths(self, read_only):
        if read_only:
            safe_path(self.path)
            for suffix in ('-journal', '-wal', '-shm'):
                safe_path(self.path.with_name(self.path.name + suffix))
        else:
            safe_tree(self.base)

    def _check_aux_control(self,db):
        """Independent control validators, also required for graph-only seals."""
        from .confluence import validate_control
        validate_control(db)
        from .engineering_records import validate_control as validate_engineering
        validate_engineering(db)
        from .identity_migration import validate_archive
        archive=validate_archive(db)
        from .cr_workflow import validate_workflows
        validate_workflows(db,self.project.identity)
        from .operations import validated_view
        validated_view(db)
        from .transfers import PREFIX,validate as validate_transfer
        for key,payload in db.execute('SELECT key,value FROM metadata WHERE key LIKE ?', (PREFIX+'%',)):
            validate_transfer(loads(payload),key)
        return archive

    @measured('receipt_validation')
    def _check_control(self, db, *, canonical_only=False, streaming=False):
        """Validate the control records inside the store's current SQL snapshot."""
        from .confluence import validate_candidate
        archive=self._check_aux_control(db)
        checked = {}
        native_checked = set()

        def validated(item,raw=None):
            # A byte-identical queue payload already validated in this SQL
            # snapshot can reuse its immutable validation result. Noncanonical
            # or changed bytes always take the canonical validation path.
            if streaming:
                normalized=candidate(item,historical=True);hashed=digest(normalized)
                return hashed,normalized,hashed
            key=raw if raw is not None and raw in checked else canonical_json(item)
            if key not in checked:
                normalized=candidate(item,historical=True)
                checked[key]=(normalized,digest(normalized))
            return key,*checked[key]

        def validate_native(item,key):
            if streaming:validate_candidate(db,item,fresh=False)
            elif key not in native_checked:
                validate_candidate(db,item,fresh=False)
                native_checked.add(key)

        legacy_ids = {}
        row = db.execute("SELECT value FROM metadata WHERE key='migration'").fetchone()
        if row:
            manifest=loads(row[0])
            require(isinstance(manifest,dict) and isinstance(manifest.get('legacy_queue'),list), 'corrupt-migration-manifest')
            for item in manifest['legacy_queue']:
                require(isinstance(item,dict) and isinstance(item.get('id'),str) and 'payload' in item, 'corrupt-migration-manifest')
                legacy_ids[item['id']]=validated(item['payload'])[2]

        def valid_identity(cid, hashed):
            return cid == hashed or legacy_ids.get(cid) == hashed

        plans = {}
        included_ids = {}
        fields={'version','project','base','candidates','included','skipped','blocked'}
        plan_sql='SELECT id,payload,status FROM plans' + (" WHERE status!='PREPARED'" if canonical_only else '')
        for pid, payload, state in db.execute(plan_sql):
            plan = loads(payload)
            require(isinstance(plan,dict) and set(plan)==(fields|{'resolved','deduplication'} if plan.get('version')==2 else fields), 'corrupt-plan')
            require(fingerprint(plan)==pid and state in ('PREPARED','COMMITTED','ACKNOWLEDGED') and
                    plan['version'] in (1,2) and plan['project']==self.project.identity and
                    isinstance(plan['base'],str) and isinstance(plan['candidates'],dict) and
                    all(isinstance(plan[k],list) for k in ('included','skipped','blocked')), 'corrupt-plan')
            for cid,item in plan['candidates'].items():
                key,_,hashed=validated(item)
                require(valid_identity(cid,hashed),'corrupt-plan-candidate')
                validate_native(item,key)
            if plan['version']==2:
                require(set(plan['resolved'])==set(plan['candidates']),'corrupt-resolved-candidates')
                for value in plan['resolved'].values():
                    if value is not None:validated(value)
            require(plan['included']==(list(plan['candidates']) if not plan['blocked'] else []), 'corrupt-plan-inclusion')
            plans[pid]=(None if streaming else plan,state)
            included_ids[pid]=set(plan['included'])
        from functools import lru_cache
        @lru_cache(maxsize=1)
        def plan_payload(pid):
            return loads(db.execute('SELECT payload FROM plans WHERE id=?',(pid,)).fetchone()[0]) if streaming else plans[pid][0]
        # Migration validates all pending candidates but retains only IDs and
        # SQL-backed lookups, not their full payloads and plan copies.
        owned_ids=set().union(*included_ids.values()) if streaming else None
        queue=[];queued={}
        def queue_rows():
            sql='SELECT id,payload,status,binding FROM queue'
            if not canonical_only:
                yield from db.execute(sql)
                return
            # Verify all imported rows (including corrupt extra bindings), plus
            # pending rows owned by a COMMITTED plan before acknowledgment.
            yield from db.execute(sql + " WHERE status='imported' OR binding IS NOT NULL")
            owned=sorted(set().union(*included_ids.values()))
            for offset in range(0,len(owned),500):
                ids=owned[offset:offset+500]
                yield from db.execute(sql + " WHERE status!='imported' AND binding IS NULL AND id IN ("+
                                      ','.join('?' for _ in ids)+')',ids)
        for cid, payload, status, binding in queue_rows():
            raw=loads(payload)
            key,item,hashed=validated(raw,payload)
            if not canonical_only and not streaming:item=deepcopy(item)
            validate_native(item,key if item==raw else canonical_json(item))
            require(valid_identity(cid,hashed) and status in ('pending','imported','rejected','deferred'), 'corrupt-queue')
            require((status == 'imported') == (binding is not None), 'corrupt-queue-binding')
            if binding:
                bound=plans.get(binding)
                require(bound is not None and bound[1] in ('COMMITTED','ACKNOWLEDGED') and
                        cid in included_ids[binding] and plan_payload(binding)['candidates'][cid]==item, 'corrupt-queue-binding')
            if not canonical_only and not streaming:queue.append((cid,status,payload,item))
            if not streaming:queued[cid]=(status,raw,binding)
            elif cid in owned_ids:queued[cid]=(status,None,binding)
        if streaming:
            class QueueLookup(dict):
                def get(self,cid,default=None):
                    row=super().get(cid)
                    if row is None:return default
                    return row[0],loads(db.execute('SELECT payload FROM queue WHERE id=?',(cid,)).fetchone()[0]),row[2]
            queued=QueueLookup(queued)
        if not canonical_only:
            for payload, in db.execute('SELECT payload FROM history'):
                require(isinstance(loads(payload),dict),'corrupt-history')

        if life.enabled(db):
            if not canonical_only:
                from .discovery_reconciliation import validate_capture_receipts,candidate_refreshes
                if streaming:
                    from .discovery_reconciliation import validate_capture_receipt
                    for key,payload in db.execute("SELECT key,value FROM metadata WHERE key LIKE 'capture-observation-v1:%'"):
                        validate_capture_receipt(key,loads(payload))
                    candidate_refreshes(db,streaming=True)
                else:
                    view(db,'capture-receipts',lambda:validate_capture_receipts(db));candidate_refreshes(db,{cid:row[1] for cid,row in queued.items()})
                from .providers import semantic_bindings
                semantic_bindings(db)
            revisions={};states={}
            for identifier,number,payload in db.execute('SELECT id,revision,payload FROM revisions ORDER BY id,revision'):
                row=loads(payload);prior=states.get(identifier)
                require(isinstance(row,dict) and row.get('id')==identifier and row.get('revision')==number
                        and type(number) is int and number==(prior['revision']+1 if prior else 1)
                        and row.get('kind') in GROUPS and (prior is None or prior['kind']==row['kind'])
                        and isinstance(row.get('record'),dict) and row['record'].get('id')==identifier
                        and row.get('lifecycle') in ('active','retired','superseded')
                        and isinstance(row.get('reason'),str) and bool(row['reason'].strip())
                        and (row.get('source') is None or isinstance(row['source'],dict))
                        and isinstance(row.get('plan'),str), 'corrupt-revision-history')
                revisions[identifier,number]=None if streaming else row;states[identifier]=row
            if streaming:
                class RevisionLookup(dict):
                    def __getitem__(self,key):
                        super().__getitem__(key)
                        return loads(db.execute('SELECT payload FROM revisions WHERE id=? AND revision=?',key).fetchone()[0])
                    def get(self,key,default=None):return self[key] if key in self else default
                revisions=RevisionLookup(revisions)
            view(db,'latest-revisions',lambda:states)
            rows=view(db,'canonical-rows',lambda:[(i,k,loads(p)) for i,k,p in db.execute('SELECT id,kind,payload FROM records ORDER BY id')])
            require(set(states)=={r[0] for r in rows},'revision-identity-mismatch')
            for identifier,kind,payload in rows:
                require(states[identifier]['record']==payload and states[identifier]['kind']==kind,'canonical-revision-mismatch')
            receipts={pid:None for pid, in db.execute('SELECT plan FROM receipts')} if streaming else dict(db.execute('SELECT plan,payload FROM receipts'))
            require(set(receipts)=={pid for pid,(_,state) in plans.items() if state!='PREPARED'},'receipt-plan-mismatch')
            self._records(db, copy=False)
            unowned=set(revisions)
            if archive is not None:
                for payload, in db.execute("SELECT payload FROM identity_archive WHERE source_table='revisions'"):
                    identifier,number,raw=loads(payload);key=(identifier,number)
                    require(revisions.get(key)==loads(raw),'identity-archived-revision-mismatch')
                    unowned.discard(key)
            for pid,payload in (db.execute('SELECT plan,payload FROM receipts') if streaming else receipts.items()):
                plan=plan_payload(pid);state=plans[pid][1]
                require(plan_receipts.matches(pid,payload,plan),'receipt-plan-mismatch')
                self._verify_committed(pid,plan,state,queued,revisions,unowned)
            for key in unowned:
                row=revisions[key]
                require(key[1]==1 and row['plan']=='upgrade' and row['lifecycle']=='active'
                        and row.get('successor') is None and row['source'] is None
                        and row['reason'] in ('preserved historical payload; verification time unknown',
                                              'preserved P0 payload; verification time unknown'),
                        'unowned-historical-revision')
            if not streaming:
                view(db,'historical-revisions',lambda:revisions)
                view(db,'receipt-plans',lambda:[(pid,plans[pid][0]) for pid in sorted(receipts)])
        if not canonical_only:
            if not streaming:view(db,'validated-queue',lambda:queue)
            from .confluence_sync import validate_relations
            validate_relations(db,((cid,status,raw,loads(raw)) for cid,raw,status,_ in queue_rows()) if streaming else queue)
        return queue

    def init(self):
        from .access import require_maintainer
        from .coordination import gate
        require_maintainer()
        with gate(self.project.root, exclusive=True):return self._init()

    def _init(self):
        if self.path.exists():
            return self.validate()
        require(not (self.project.root/'.ai').exists(), 'legacy-store-present-use-migration')
        safe_tree(self.base)
        from .runtime_paths import ignore_runtime
        ignore_runtime(self.project.runtime)
        self.project.runtime.temp.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='knowledge-init-',dir=self.project.runtime.temp) as tmp:
            staged = Path(tmp)/'store.sqlite3'
            db = sqlite3.connect(staged)
            try:
                db.execute('PRAGMA synchronous=FULL')
                create_tables(db, self.project.identity)
                from .repository_binding import initial
                initial(db,self.project.root)
                db.commit()
            finally:
                db.close()
            checkpoint('init-before-publish')
            publish_directory(Path(tmp),self.project)
            checkpoint('init-after-publish')
        return self.validate()

    @measured('sqlite_records')
    def _records(self, db, *, copy=True):
        def build():
            records=empty()
            for identifier,kind,item in view(db,'canonical-rows',lambda:[(i,k,loads(p)) for i,k,p in db.execute('SELECT id,kind,payload FROM records ORDER BY id')]):
                require(kind in GROUPS,'corrupt-record-kind')
                require(isinstance(item,dict) and item.get('id')==identifier,'corrupt-record-identity')
                records[kind].append(item)
            if life.enabled(db):life.validate_model(records,life.latest(db, copy=False))
            else:validate_records(records)
            from .confluence import is_binding,verify_evidence
            for evidence in records['evidence']:
                if is_binding(evidence['source']):verify_evidence(db,evidence,fresh=False)
            return records
        records=view(db,'validated-records',build)
        return deepcopy(records) if copy else records

    def validate(self):
        with self.connection() as db:
            records = self._records(db)
            from .confluence import integrity
            integrity(db)
            return {'ok': True, 'counts': {g:len(v) for g,v in records.items()},
                    'warning': 'Structural validation does not prove truth, authority or freshness.'}

    def _queue_rows(self, db):
        return view(db,'validated-queue',lambda:self._check_control(db))

    def submit(self, value, semantic_binding=None, *, review_approval=None):
        item = candidate(value)
        from . import lesson_review
        if lesson_review.protected(item):
            require(review_approval==lesson_review.approval_for(self,item),'exact-lesson-review-approval-required')
        else:
            require(review_approval is None,'invalid-lesson-review-approval')
        if semantic_binding is not None:
            from .providers import validate_semantic_binding
            validate_semantic_binding(semantic_binding)
        cid = digest(item)
        with self.connection(True) as db:
            require(life.enabled(db),'upgrade-required')
            from .repository_binding import guard
            guard(self,db)
            self._records(db)
            from .confluence import is_binding,validate_candidate
            if is_binding(item.get('source')):validate_candidate(db,item)
            # _check_control has checked every row in this same snapshot. Keep
            # the old table traversal order and exact raw TEXT equality, including
            # predecessor IDs/noncanonical JSON; a digest never replaces equality.
            queued=self._queue_rows(db)
            serialized=canonical_json(item)
            row=next((r for r in queued if r[0]==cid or r[2]==serialized),None)
            if row:
                if review_approval is not None:
                    db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)',(lesson_review.RECEIPT+cid,review_approval))
                require(row[3]==item,'candidate-identity-conflict')
                if semantic_binding is not None:
                    from .providers import semantic_bindings
                    require(semantic_bindings(db).get(row[0])==semantic_binding,'candidate-semantic-binding-conflict')
                return {'ok':True,'candidate':row[0],'result':'duplicate','status':row[1]}
            db.execute('INSERT INTO queue VALUES (?,?,?,NULL)', (cid,pack(canonical_json(item)),'pending'))
            if review_approval is not None:
                db.execute('INSERT INTO metadata VALUES (?,?)',(lesson_review.RECEIPT+cid,review_approval))
            from .confluence_sync import note_candidate
            note_candidate(db,cid,item)
            if semantic_binding is not None:
                from .providers import SEMANTIC_PREFIX
                db.execute('INSERT INTO metadata VALUES (?,?)',(SEMANTIC_PREFIX+cid,canonical_json(semantic_binding)))
                checkpoint('semantic-candidate-written')
            if item['source'] is not None and not is_binding(item['source']):
                from .discovery_source import inventory
                from .discovery_reconciliation import proposal_identity,refresh_pending
                signature=proposal_identity(item)
                if any(status=='pending' and prior.get('source') is not None
                       and prior['source']['identity']!=item['source']['identity'] and proposal_identity(prior)==signature
                       for _,status,_,prior in queued):
                    if item['source']['kind']=='primary-commit':
                        from .discovery import current_primary_candidates
                        current=cid in current_primary_candidates(self,db,{cid:item})
                    else:current=inventory(self.project.root)['identity']==item['source']['identity']
                    if current:refresh_pending(db,cid,item)
            checkpoint('queue-written')
            return {'ok':True,'candidate':cid,'result':'submitted','status':'pending'}


    def submit_git_batch(self, values):
        """Atomically admit bounded Git observations for one source snapshot.

        Receipts follow input order, including duplicates. The caller can
        replay the original payloads if delivery acknowledgments were lost.
        """
        from .confluence import is_binding
        from .discovery_source import inventory
        from .discovery_reconciliation import CandidateIndex, refresh_pending, _write_refreshes

        require(isinstance(values, list) and 1 <= len(values) <= GIT_BATCH_LIMIT, 'invalid-git-candidate-batch-size')
        items = []
        identity = None
        for index, value in enumerate(values):
            try:
                item = candidate(value)
                from .lesson_review import protected
                require(not protected(item),'exact-lesson-review-approval-required')
                source = item.get('source')
                require(source is not None and not is_binding(source),
                        'incompatible-git-candidate-batch')
                if identity is None:
                    identity = source['identity']
                require(source['identity']==identity, 'incompatible-git-candidate-batch')
            except KnowledgeError as error:
                raise KnowledgeError(error.code, {'index': index, 'details': error.details}) from error
            items.append(item)

        with self.discovery_completion_connection() as db:
            require(life.enabled(db), 'upgrade-required')
            from .repository_binding import guard
            guard(self,db)
            self._records(db)
            queue = self._queue_rows(db)
            by_id = {}
            by_payload = {}
            for position, (cid, status, raw, item) in enumerate(queue):
                row = (position, cid, status, item)
                by_id[cid] = row
                by_payload.setdefault(raw, row)
            pending = []
            receipts = []
            for item in items:
                cid = digest(item)
                serialized = canonical_json(item)
                matches = [row for row in (by_id.get(cid), by_payload.get(serialized)) if row is not None]
                if matches:
                    _, existing, status, registered = min(matches, key=lambda row: row[0])
                    require(registered==item, 'candidate-identity-conflict')
                    receipts.append({'ok':True,'candidate':existing,'result':'duplicate','status':status})
                    continue
                row = (len(queue)+len(pending), cid, 'pending', item)
                by_id[cid] = by_payload[serialized] = row
                pending.append((cid, serialized, item))
                receipts.append({'ok':True,'candidate':cid,'result':'submitted','status':'pending'})
            if pending:
                index = CandidateIndex(db, (row for row in queue if row[3].get('source') is not None))
                refreshes = []
                for cid, _, item in pending:
                    refresh_pending(db,cid,item,index,staged=refreshes)
                require(inventory(self.project.root)['identity']==identity, 'source-changed-before-candidate-batch')
                replacements={row['replacement'] for row in refreshes}
                db.executemany('INSERT INTO queue VALUES (?,?,?,NULL)',
                               ((cid,pack_candidate(db,raw,cid in replacements),'pending') for cid,raw,_ in pending))
                _write_refreshes(db, refreshes)
                checkpoint('queue-written')
        return receipts

    def _preview(self, db, source_identity=None, progress=None, *, source_snapshot=None,
                 reconcile_git=False, observe_source=None, primary_scan_id=None):
        tick=progress or (lambda *args,**kwargs:None)
        from .repository_binding import guard
        guard(self,db)
        tick('loading-canonical-knowledge')
        current = self._records(db)
        tick('loading-candidate-operations')
        queued=view(db,'validated-queue',lambda:self._check_control(db))
        pending = {cid:item for cid,status,raw,item in sorted(queued) if status=='pending'}
        tick('candidate-loading-complete', processed_candidates=len(pending), total_candidates=len(pending))
        from .discovery_reconciliation import candidate_refreshes
        refreshed=candidate_refreshes(db)
        skipped=[dict(candidate=cid,reason='source-refreshed',replacement=refreshed[cid]['replacement']) for cid in pending if cid in refreshed]
        pending={cid:item for cid,item in pending.items() if cid not in refreshed}
        overlap=[]
        if primary_scan_id is not None:
            from . import publication
            scan=publication.current_scan(self,db,primary_scan_id)
            info=publication.scope(db,scan)
            selected={cid:item for cid,item in pending.items() if cid in info['eligible']}
            skipped=[row for row in skipped if row['candidate'] in scan['candidates']]
            # An unrelated old pending proposal must not block publication,
            # but do not silently choose between overlapping reviewed edits.
            from .plan_deduplication import operations
            targets={op['id'] for item in selected.values() for op in operations(item)}
            if targets:
                overlap=[cid for cid,item in pending.items() if cid not in selected and
                         any(op['id'] in targets for op in operations(item))]
            pending=selected

        from . import lesson_review
        require(all(not lesson_review.protected(item) or
                    (item.get('source') or {}).get('kind')=='primary-commit'
                    for item in pending.values()),'exact-lesson-review-approval-required')
        from .confluence import pending_partition
        pending,source_skipped,blocked=pending_partition(db,pending)
        if overlap:blocked.append({'code':'pending-review-overlap','details':{'count':len(overlap),'next_action':'Review overlapping pending candidates before importing.'}})
        skipped.extend(source_skipped)
        primary={cid:item for cid,item in pending.items() if (item.get('source') or {}).get('kind')=='primary-commit'}
        if primary:
            from .discovery import current_primary_candidates
            valid=current_primary_candidates(self,db,primary)
            stale=primary.keys()-valid
            skipped.extend({'candidate':cid,'reason':'primary-source-drift','details':{'next_action':'Refresh automatic Discovery of the remote default.'}} for cid in sorted(stale))
            pending={cid:item for cid,item in pending.items() if cid not in stale}
            if stale and not pending:blocked.append({'code':'source-drift-before-commit-rescan-required','details':{'next_action':'Refresh automatic Discovery of the remote default.'}})
        if reconcile_git:
            from . import discovery_source, git_reconciliation
            if source_snapshot is None and any(git_reconciliation.local(item) for item in pending.values()):
                tick('verifying-current-source-inventory')
                source_snapshot = discovery_source.inventory(self.project.root)
            if source_snapshot is not None:
                if observe_source:
                    observe_source(source_snapshot)
                tick('reconciling-git-sources', discovered_files=len(source_snapshot['files']),
                     total_candidates=len(pending))
                pending, deferred = git_reconciliation.partition(
                    db, self.project.root, pending, source_snapshot, tick)
                skipped.extend(deferred)
                if deferred and not pending:
                    from collections import Counter
                    blocked.append({'code': 'source-drift-before-commit-rescan-required',
                                    'details': {'dispositions': dict(Counter(row['reason'] for row in deferred)),
                                                'next_action': 'Inspect plan dispositions to identify the required source refresh or review.'}})
        if db.execute("SELECT 1 FROM plans WHERE status='COMMITTED' LIMIT 1").fetchone():
            blocked=[{'code':'pending-acknowledgment-recover-first','details':None}]
        revisions = life.latest(db)
        resolved,diagnostic=dict.fromkeys(pending),{'counts':{},'groups':[]}
        try:
            if not blocked:
                from .providers import verify_semantic_bindings
                bindings=verify_semantic_bindings(db,pending)
                tick('validating-source-bindings', total_candidates=len(pending))
                verified = pending.values()
                if reconcile_git:
                    verified = (item for item in verified if not git_reconciliation.local(item))
                life.verify_source_bindings(self,verified,db,git_identity=source_identity)
                from .plan_deduplication import reconcile
                from .persistence_identity import recovery_projection
                tick('loading-scan-artifacts')
                derived,preferred=recovery_projection(db,pending)
                from .trust import project_candidate
                evidence_by_id={e['id']:e for e in current['evidence']}
                derived={cid:project_candidate(value,evidence_by_id) for cid,value in derived.items()}
                resolved,diagnostic,conflicts=reconcile(current,derived,revisions,bindings,preferred=preferred,project=self.project.identity,progress=tick)
                blocked.extend(conflicts)
                if not blocked:
                    tick('validating-operations',total_operations=diagnostic['counts']['proposed_operations'])
                    life.simulate(self,db,{cid:v for cid,v in resolved.items() if v is not None},
                                  check_source=False,records=current,revisions=revisions)
        except KnowledgeError as e:blocked=[{'code':e.code,'details':e.details}]
        base=fingerprint({'records':current, 'revisions':revisions})
        if not blocked and bindings:base=fingerprint({'canonical':base,'semantic_bindings':bindings})
        return {'version':2,'project':self.project.identity,'base':base,
                'candidates':pending,'included':list(pending) if not blocked else [],'skipped':skipped,'blocked':blocked,
                'resolved':resolved,'deduplication':diagnostic}

    def prepare(self, _source_identity=None, progress=None, *, source_snapshot=None,
                reconcile_git=False, observe_source=None, primary_scan_id=None, track_import=False):
        tick=progress or (lambda *args,**kwargs:None)
        tick('loading-store')
        with self.connection(True) as db:
            require(life.enabled(db),'upgrade-required')
            preview = self._preview(db,_source_identity,tick,source_snapshot=source_snapshot,
                                    reconcile_git=reconcile_git,observe_source=observe_source,primary_scan_id=primary_scan_id)
            tick('building-final-plan')
            tick('generating-fingerprint')
            payload = canonical_json(preview)
            pid = 'sha256:' + hashlib.sha256(payload.encode('utf-8')).hexdigest()
            tick('persisting-plan', total_candidates=len(preview['candidates']) + len(preview['skipped']))
            db.execute('INSERT OR IGNORE INTO plans VALUES (?,?,?)',(pid,pack(payload),'PREPARED'))
            if db.execute('SELECT status FROM plans WHERE id=?', (pid,)).fetchone() == ('PREPARED',):
                from .plan_storage import PREPARED_PREFIX, SERIES_PREFIX
                db.execute('INSERT OR IGNORE INTO metadata VALUES (?,?)',
                           (PREPARED_PREFIX + pid, str(life.now())))
                scope = 'primary-publication' if primary_scan_id is not None else 'git-reconciliation' if reconcile_git else 'canonical'
                if preview['blocked']:
                    scope += '-blocked'
                if _source_identity:
                    scope += '-' + digest(_source_identity)
                db.execute('INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value '
                           'WHERE value<>excluded.value', (SERIES_PREFIX + scope, pid))
            if primary_scan_id is not None or track_import:
                from .publication import record_attempt
                record_attempt(db,'primary' if primary_scan_id is not None else 'manual',pid,primary_scan_id,bool(preview['blocked']))
        tick('blocked' if preview['blocked'] else 'prepared')
        return {'ok':not preview['blocked'],'fingerprint':pid,**preview}

    def duplicate_diagnostics(self,group=None):
        from .plan_deduplication import reconcile,operations
        from .providers import semantic_bindings
        from .discovery_reconciliation import candidate_refreshes
        with self.connection() as db:
            pending={cid:item for cid,status,raw,item in sorted(view(db,'validated-queue',lambda:self._check_control(db))) if status=='pending'}
            require(life.enabled(db),'upgrade-required')
            refreshed=candidate_refreshes(db)
            pending={cid:v for cid,v in pending.items() if cid not in refreshed}
            from .persistence_identity import recovery_projection
            derived,preferred=recovery_projection(db,pending)
            from .trust import project_candidate
            evidence_by_id={e['id']:e for e in self._records(db,copy=False)['evidence']}
            derived={cid:project_candidate(value,evidence_by_id) for cid,value in derived.items()}
            _,report,_=reconcile(self._records(db),derived,life.latest(db),semantic_bindings(db),preferred,self.project.identity)
            if group is None:return report['counts'],report['groups']
            found=next((g for g in report['groups'] if g['group']==group),None);require(found is not None,'unknown-duplicate-group')
            rows=[]
            for cid in found['candidates']:
                item=pending[cid];ops=operations(item);evidence={o['id']:o['payload'] for o in ops if o['kind']=='evidence' and o['payload']}
                for index,op in enumerate(ops):
                    if op['kind']=='claims' and op['payload'] and digest(op['payload']['statement']) in found.get('statement_hashes',[found['statement_hash']]):
                        for eid in op['payload']['evidence']:
                            rows.append({'candidate':cid,'operation':index,'claim':op['id'],'evidence':eid,'source':evidence.get(eid,{}).get('source'),'group':group})
            return report['counts'],rows

    def candidate_text(self,identifier,operation=None,plan=None):
        from .plan_deduplication import operations
        require(isinstance(identifier,str) and 0<len(identifier)<=256,'invalid-candidate-identifier')
        with self.connection() as db:
            if plan:
                value,_=self._plan(db,plan)
                require(identifier in value['candidates'],'unknown-plan-candidate')
                item=value.get('resolved',value['candidates'])[identifier]
            else:
                row=db.execute('SELECT payload FROM queue WHERE id=?',(identifier,)).fetchone()
                require(row is not None,'unknown-candidate',{'argument':'candidate','next_invocation':{'section':'candidates'}})
                item=loads(row[0])
            if operation is not None:
                require(type(operation) is int and operation>=0 and item is not None,'invalid-candidate-operation')
                items=operations(item)
                require(operation<len(items),'invalid-candidate-operation',{'argument':'operation','available_operations':len(items)})
                item=items[operation]
            return canonical_json(item)

    def plan_dispositions(self, pid):
        with self._telemetry_connection({'plans'}) as db:
            plan, _ = self._plan(db, pid)
        included = set(plan['included'])
        resolved = plan.get('resolved', plan['candidates'])
        rows = [{'candidate': cid, 'disposition': ('blocked-by-plan' if cid not in included else
                  'coalesced' if resolved[cid] is None else 'included')}
                for cid in plan['candidates']]
        rows.extend({**row, 'disposition': 'skipped'} for row in plan['skipped'])
        return rows

    def _plan(self, db, pid):
        require(isinstance(pid,str) and re.fullmatch(r'sha256:[a-f0-9]{64}',pid), 'invalid-fingerprint')
        row = db.execute('SELECT payload,status FROM plans WHERE id=?',(pid,)).fetchone()
        require(row is not None, 'unknown-plan')
        value = loads(row[0])
        require(fingerprint(value) == pid, 'corrupt-plan')
        return value,row[1]

    def apply(self, pid, approval, *, source_snapshot=None, reconcile_git=False, primary_scan_id=None):
        require(approval == pid, 'exact-approval-required')
        with self.connection(True) as db:
            require(life.enabled(db),'upgrade-required')
            plan,state = self._plan(db,pid)
            if state != 'PREPARED':
                return {'ok':True,'state':state,'fingerprint':pid,'result':'already-committed'}
            require(not plan['blocked'], 'blocked-plan')
            require(plan['version']==2,'stale-plan-prepare-again')
            preview=self._preview(db,source_snapshot=source_snapshot,reconcile_git=reconcile_git,primary_scan_id=primary_scan_id)
            require(preview == plan, 'stale-plan-prepare-again')
            for cid in plan['included']:
                value=plan['resolved'][cid]
                if value is not None:life.apply_item(self,db,value,pid)
            self._records(db)
            from .providers import verify_semantic_bindings
            verify_semantic_bindings(db,plan['candidates'])
            sources = plan['candidates'].values()
            if reconcile_git:
                from . import discovery_source, git_reconciliation
                sources = [item for item in sources if not git_reconciliation.local(item)]
                require(source_snapshot is not None or len(sources) == len(plan['candidates']),
                        'source-snapshot-required')
                if source_snapshot is not None:
                    require(discovery_source.inventory(self.project.root)['identity'] == source_snapshot['identity'],
                            'source-drift-before-commit-rescan-required',
                            {'next_action': 'Prepare against the current source and review a new fingerprint.'})
            life.verify_source_bindings(self,sources,db)
            db.execute('INSERT INTO receipts VALUES (?,?)',(pid,plan_receipts.reference(pid)))
            db.execute("UPDATE plans SET status='COMMITTED' WHERE id=?",(pid,))
            from .plan_storage import APPROVAL_PREFIX, PREPARED_PREFIX
            db.executemany('DELETE FROM metadata WHERE key=?', ((prefix + pid,) for prefix in (PREPARED_PREFIX, APPROVAL_PREFIX)))
            # Keep the series head pointing to the last plan after commit. An
            # earlier preparation must not become active again by implication.
            from .confluence_sync import record_applied
            record_applied(db,plan,pid)
            db.execute('INSERT INTO history(payload) VALUES (?)',(pack(canonical_json({'event':'import','fingerprint':pid,'candidates':plan['included']})),))
        checkpoint('after-canonical-commit')
        return {'ok':True,'state':'COMMITTED','fingerprint':pid,'acknowledgment_required':True}

    @measured('receipt_ownership')
    def _verify_committed(self, pid, plan, state, queued, revisions, unowned):
        expected=('pending',None) if state=='COMMITTED' else ('imported',pid)
        for cid in plan['included']:
            row=queued.get(cid)
            require(row is not None and row[1]==plan['candidates'][cid] and
                    (row[0],row[2])==expected, 'acknowledgment-ownership-mismatch')
            effective=plan.get('resolved',plan['candidates'])[cid]
            if effective is None:continue
            if effective['version']==1:
                for kind,records in effective['records'].items():
                    for record in records:
                        versions=(revisions[key] for key in revisions if key[0]==record['id'])
                        require(any(v['record']==record and v['kind']==kind for v in versions),'historical-receipt-payload-mismatch')
                continue
            for op in effective['operations']:
                key=(op['id'],op['expected']+1)
                owned=revisions.get(key)
                require(owned is not None,'missing-committed-revision')
                previous=revisions.get((op['id'],op['expected']))
                require((op['action']=='add' and op['expected']==0) or
                        (op['action']!='add' and previous is not None and previous['lifecycle']==
                         ('retired' if op['action']=='reactivate' else 'active')),'historical-revision-ownership-mismatch')
                record,lifecycle,successor=life.resulting_record(op,previous['record'] if previous else None)
                require(key in unowned and owned['plan']==pid and owned['lifecycle']==lifecycle
                        and owned.get('successor')==successor and owned['reason']==effective['reason']
                        and owned.get('source')==effective['source'],'historical-revision-ownership-mismatch')
                require(owned['record']==record and owned['kind']==op['kind'],'historical-receipt-payload-mismatch')
                unowned.remove(key)

    def acknowledge(self, pid):
        with self.connection(True) as db:
            plan,state = self._plan(db,pid)
            require(life.enabled(db),'upgrade-required')
            require(state in ('COMMITTED','ACKNOWLEDGED'), 'plan-not-committed')
            for cid in plan['included']:
                db.execute("UPDATE queue SET status='imported',binding=? WHERE id=?",(pid,cid))
            db.execute("UPDATE plans SET status='ACKNOWLEDGED' WHERE id=?",(pid,))
            checkpoint('acknowledgment-written')
        return {'ok':True,'state':'ACKNOWLEDGED','fingerprint':pid}

    def recover(self):
        with self.connection() as db:
            self._records(db)
            pending = [r[0] for r in db.execute("SELECT id FROM plans WHERE status='COMMITTED' ORDER BY id")]
        # Each acknowledgment revalidates ownership under the write lock.
        return {'ok':True,'recovered':[self.acknowledge(pid) for pid in pending],
                'note':'Uncommitted SQLite mutations roll back on reopen; prepared plans remain unapplied.'}

    def status(self):
        from .discovery_reconciliation import candidate_refreshes
        from .identity_migration import summary
        with self.connection() as db:
            self._records(db)
            revised=life.enabled(db)
            return {'ok':True,'project':self.project.describe(),'identity_history':summary(db),
                    'queue':[{'id':i,'status':s,'binding':b} for i,s,b in db.execute('SELECT id,status,binding FROM queue ORDER BY id')],
                    'plans':[{'fingerprint':i,'state':s} for i,s in db.execute('SELECT id,status FROM plans ORDER BY id')],
                    'history':[loads(p) for p, in db.execute('SELECT payload FROM history ORDER BY sequence')],
                    'candidate_refreshes':list(candidate_refreshes(db).values()) if revised else [],
                    'p1':revised,
                    'revisions':life.latest(db) if revised else {},
                    'reviews':[loads(p) for p, in db.execute('SELECT payload FROM reviews ORDER BY sequence')] if revised else []}

    def _export_extension(self,db):
        if not life.enabled(db):return {}
        return {'view':'all-latest-with-lifecycle; use context for trusted current',
                'revisions':[loads(p) for p, in db.execute('SELECT payload FROM revisions ORDER BY id,revision')],
                'reviews':[loads(p) for p, in db.execute('SELECT payload FROM reviews ORDER BY sequence')],
                'receipts':[{'fingerprint':i,'plan':plan} for i,plan in plan_receipts.plans(db)]}

    def export(self):
        from .cr_workflow import export_workflows
        from .identity_migration import summary
        from .confluence import export as export_confluence
        with self.connection() as db:
            from .engineering_records import all_records
            engineering=all_records(db)
            return {'ok':True,'records':self._records(db),'identity_history':summary(db),
                    **({'engineering':engineering} if any(engineering.values()) else {}),
                    'queue':[{'id':i,'payload':loads(p),'status':s,'binding':b} for i,p,s,b in db.execute('SELECT * FROM queue ORDER BY id')],
                    'history':[loads(p) for p, in db.execute('SELECT payload FROM history ORDER BY sequence')],**self._export_extension(db),**export_workflows(self,db),**export_confluence(db)}

    def lookup(self, kind, identifier):
        require(kind in GROUPS, 'unsupported-record-kind')
        with self.canonical_connection() as db:
            records = self._records(db)
            item = next((r for r in records[kind] if r['id']==identifier),None)
            if life.enabled(db):
                from .discovery_freshness import freshness
                state=life.latest(db).get(identifier)
                from .trust import effective_claim
                if item and kind=='claims':
                    item=effective_claim(item,{e['id']:e for e in records['evidence']})
                return {'ok':True,'result':'found' if item else 'no-match','record':item,'revision':state,
                        'freshness':freshness(self.project.root,item,records,db=db) if item and kind=='claims' else None}
        return {'ok':True,'result':'found' if item else 'no-match','record':item}

    def context(self, task, max_bytes=16000, max_items=10, include_unconfirmed=False, *, source_paths=(), primary=False):
        from .context_delivery import context
        return context(self,task,max_bytes,max_items,include_unconfirmed,source_paths,primary=primary)
