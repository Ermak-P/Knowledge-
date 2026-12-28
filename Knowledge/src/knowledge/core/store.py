"""SQLite is the sole canonical store, queue, plan and import journal.

All participating writers use BEGIN IMMEDIATE (bounded contention). Readers use
one snapshot. SQLite rollback journaling and FULL sync provide atomic commit;
apply and acknowledgment are deliberately separate durable transactions.
"""
from .read_metrics import measured,span
from contextlib import contextmanager
from copy import deepcopy
import os
from pathlib import Path
import sqlite3
import tempfile
from . import validation
from . import lifecycle as life
from . import plan_receipts, store_control, store_plans, candidate_admission
from .project import Project, safe_path, safe_tree
from .util import canonical_json, loads, require, KnowledgeError
from .sqlite_snapshot import Connection, view

# Retain the original import surface while validation lives below the store.
from .record_schema import GROUPS, KINDS, SCHEMAS, validation_schemas, empty, shape, validate_records
from .util import normalized
GIT_BATCH_LIMIT = candidate_admission.GIT_BATCH_LIMIT


def checkpoint(phase):
    """Internal fault-injection seam. No user input or environment activation."""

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
        CREATE INDEX queue_status_id ON queue(status,id);
        CREATE INDEX queue_binding ON queue(binding) WHERE binding IS NOT NULL;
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
                           (FETCH_KEY,canonical_json({'at':life.now(),'branch':ref,'revision':revision,**({'remote':remote} if remote else {})})))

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
            if scope=='full':
                with span('db_quick_check'):
                    require(db.execute('PRAGMA quick_check').fetchone() == ('ok',), 'corrupt-database')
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
                if scope=='full' or (scope=='canonical' and extension is None):
                    with span('db_control_validation'):self._check_control(db)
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
        return store_control.ControlValidator(self, db, candidate, canonical_only=canonical_only, streaming=streaming).validate()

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
        return candidate_admission.submit(self, value, semantic_binding, review_approval=review_approval, checkpoint=checkpoint, candidate=candidate)


    def submit_git_batch(self, values):
        """Atomically admit bounded Git observations for one source snapshot.

        Receipts follow input order, including duplicates. The caller can
        replay the original payloads if delivery acknowledgments were lost.
        """
        return candidate_admission.submit_git_batch(self, values, checkpoint=checkpoint, candidate=candidate)

    def _preview(self, db, source_identity=None, progress=None, *, source_snapshot=None,
                 reconcile_git=False, observe_source=None, primary_scan_id=None):
        return store_plans._preview(self, db, source_identity, progress, source_snapshot=source_snapshot,
                                    reconcile_git=reconcile_git, observe_source=observe_source, primary_scan_id=primary_scan_id)

    def prepare(self, _source_identity=None, progress=None, *, source_snapshot=None,
                reconcile_git=False, observe_source=None, primary_scan_id=None, track_import=False):
        return store_plans.prepare(self, _source_identity, progress, source_snapshot=source_snapshot,
                                  reconcile_git=reconcile_git, observe_source=observe_source,
                                  primary_scan_id=primary_scan_id, track_import=track_import)

    def duplicate_diagnostics(self,group=None):
        return store_plans.duplicate_diagnostics(self, group)

    def candidate_text(self,identifier,operation=None,plan=None):
        return store_plans.candidate_text(self, identifier, operation, plan)

    def plan_dispositions(self, pid):
        return store_plans.plan_dispositions(self, pid)

    def _plan(self, db, pid):
        return store_plans._plan(self, db, pid)

    def apply(self, pid, approval, *, source_snapshot=None, reconcile_git=False, primary_scan_id=None):
        return store_plans.apply(self, pid, approval, source_snapshot=source_snapshot,
                                reconcile_git=reconcile_git, primary_scan_id=primary_scan_id, checkpoint=checkpoint)

    @measured('receipt_ownership')
    def _verify_committed(self, pid, plan, state, queued, revisions, unowned):
        return store_control.verify_committed(pid, plan, state, queued, revisions, unowned)

    def acknowledge(self, pid):
        return store_plans.acknowledge(self, pid, checkpoint=checkpoint)

    def recover(self):
        return store_plans.recover(self)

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
            if item and kind == 'claims':
                from .trust import effective_claim
                item = effective_claim(item, {e['id']:e for e in records['evidence']})
            if life.enabled(db):
                from .discovery_freshness import freshness
                state=life.latest(db).get(identifier)
                return {'ok':True,'result':'found' if item else 'no-match','record':item,'revision':state,
                        'freshness':freshness(self.project.root,item,records,db=db) if item and kind=='claims' else None}
        return {'ok':True,'result':'found' if item else 'no-match','record':item}

    def context(self, task, max_bytes=16000, max_items=10, include_unconfirmed=False, *, source_paths=(), primary=False):
        from .context_delivery import context
        return context(self,task,max_bytes,max_items,include_unconfirmed,source_paths,primary=primary)
