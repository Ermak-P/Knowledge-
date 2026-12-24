from contextlib import closing
"""Exact-approved lifecycle tooling for root-bound Knowledge state.

Execution lease -> exclusive maintenance gate -> SQLite backup/read snapshots.
No competing Knowledge writer and no canonical SQL mutation. Restore touches only
owned metadata; a durable fence prevents ordinary access to a partial restore.
"""
from contextlib import contextmanager
import hashlib,json,os,platform,shutil,sqlite3,stat,tempfile,uuid,zipfile
from pathlib import Path
from .. import __version__
from .project import Project,safe_path,safe_tree
from .coordination import gate
from .execution_lock import ProjectExecutionLock
from .runtime_paths import INFRASTRUCTURE, data_entries, move_entries, storage_files
from .store import Store
from .sqlite_snapshot import Connection
from .util import loads,read_text,canonical_json,digest,fingerprint,require,KnowledgeError,write_json
# Separate bounds for compressed archives, expanded contents and individual members.
MAX_BYTES=16*1024**3
MAX_MEMBER_BYTES=8*1024**3
MAX_MANIFEST_BYTES=16*1024**2
BLOCK_BYTES=1024**2
MAX_MEMBERS=10000
SUPPORTED_PRODUCTS=('0.3.0rc1','0.4.0rc1','0.4.0rc2','0.4.0rc3','0.4.0rc4',__version__)

def valid_marker(value):
    if value is None:return True
    if not isinstance(value,dict) or type(value.get('version')) is not int or value['version']!=1 or value.get('product') not in SUPPORTED_PRODUCTS:return False
    formats=value.get('formats')
    return isinstance(formats,dict) and set(formats)=={'knowledge','extension','harness'} and formats['knowledge'] in (None,'knowledge-sqlite-v1') and formats['extension'] in (None,1) and formats['harness'] in (None,1) and type(value.get('database_rewrite')) is bool and value['database_rewrite'] is False and isinstance(value.get('transaction'),str) and len(value['transaction'])==32


def fault(phase):pass

def sha(data):return hashlib.sha256(data).hexdigest()
def file_hash(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream,'sha256').hexdigest()


def space_for(directory, size):
    require(shutil.disk_usage(directory).free >= size,'maintenance-insufficient-disk-space')


def profile():return 'windows' if os.name=='nt' else platform.system().lower()

@contextmanager
def frozen(root,recovery=False):
    from .access import require_maintainer
    require_maintainer()
    project=Project(root);lock=None;project._maintenance_reservations=[]
    lock=ProjectExecutionLock(project.root).acquire()
    project._maintenance_execution=lock
    try:
        with gate(project.root,exclusive=True,recovery=recovery):
            for relative in ('.knowledge/store.sqlite3',):
                path=project.root/relative
                if not path.exists():continue
                connection=sqlite3.connect(path.as_uri()+'?mode=rw',uri=True,timeout=.15,factory=Connection)
                try:connection.execute('BEGIN IMMEDIATE')
                except sqlite3.OperationalError as error:
                    connection.close();raise KnowledgeError('maintenance-sqlite-busy') from error
                project._maintenance_reservations.append(connection)
            with tempfile.TemporaryDirectory(prefix='knowledge-maintenance-') as tmp:
                project._maintenance_tmp=Path(tmp)
                yield project
    finally:
        release_reservations(project)
        if lock:lock.close()

def release_reservations(project):
    for connection in getattr(project,'_maintenance_reservations',[]):
        connection.rollback();connection.close()
    project._maintenance_reservations=[]


def source_identity(root):
    files={};ignored={'.git','.knowledge','.harness','.maintenance','.venv','.local','.opencode','bin','obj','node_modules','__pycache__','TestResults'}
    def enumeration_error(error):
        raise error
    try:
        for directory,dirs,names in os.walk(root,followlinks=False,onerror=enumeration_error):
            dirs[:]=[n for n in dirs if n not in ignored and not n.startswith('.')]
            for name in dirs:safe_path(Path(directory)/name)
            for name in names:
                p=Path(directory)/name
                if name.startswith('.') or p.suffix.lower() in ('.zip','.pyc','.dll','.pdb','.exe','.png','.jpg','.pdf'):continue
                safe_path(p)
                files[p.relative_to(root).as_posix()]=file_hash(p)
    except OSError as error:
        try:path=Path(error.filename).relative_to(root).as_posix() if error.filename else '.'
        except ValueError:path='.'
        raise KnowledgeError('maintenance-source-incomplete',{'path':path,'errno':error.errno,'coverage':'incomplete'}) from error
    return digest(files)

def database_counts(db, project, corrupt_error):
    require(db.execute('PRAGMA quick_check').fetchone()==('ok',),corrupt_error)
    metadata=dict(db.execute('SELECT key,value FROM metadata'))
    require(metadata.get('project')==project.identity and metadata.get('format')=='knowledge-sqlite-v1' and metadata.get('p1') in (None,'1'),'backup-database-incompatible')
    store=Store(project.root);store._check_control(db);store._records(db)
    tables=[r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
    require(all(t.replace('_','').isalnum() for t in tables),'unsafe-database-table')
    return {t:db.execute('SELECT count(*) FROM "'+t+'"').fetchone()[0] for t in tables}


def database(path,project,destination):
    db=sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,timeout=.15,factory=Connection)
    try:
        counts = database_counts(db, project, 'maintenance-database-corrupt')
        legacy=project.root/'.ai'
        require(not (legacy.exists() and any(legacy.iterdir())) or db.execute("SELECT 1 FROM metadata WHERE key='migration'").fetchone() is not None,'ambiguous-dual-stores')
        space_for(destination.parent,path.stat().st_size)
        with closing(sqlite3.connect(destination)) as target:
            db.backup(target,pages=256);target.commit()
        return counts
    except sqlite3.DatabaseError as e:raise KnowledgeError('maintenance-database-corrupt') from e
    finally:db.close()

def snapshot(project,allow_absent=False):
    files={};counts={};first=source_identity(project.root)
    work=project._maintenance_tmp/uuid.uuid4().hex;work.mkdir()
    total=0
    for folder in ('.knowledge',):
        base=project.root/folder;safe_tree(base)
        if not base.exists():continue
        for path in sorted(storage_files(base)):
            if path.name in ('writer.lock','init.lock') or path.name.endswith(('.sqlite3-journal','.sqlite3-wal','.sqlite3-shm')):continue
            require(not any(word in path.name.casefold() for word in ('credential','secret','privatekey')) and path.suffix.lower() not in ('.pem','.key','.pfx'),'backup-sensitive-file')
            rel=path.relative_to(project.root).as_posix()
            size=path.stat().st_size
            total+=size
            require(size<=MAX_MEMBER_BYTES and total<=MAX_BYTES and len(files)<MAX_MEMBERS-1,'backup-too-large')
            target=work/str(len(files))
            if rel == '.knowledge/store.sqlite3':
                counts[folder]=database(path,project,target)
            else:
                space_for(work,size)
                shutil.copyfile(path,target)
            files[rel]=target
    require(files or allow_absent,'maintenance-state-absent')
    require(sum(p.stat().st_size for p in files.values())<=MAX_BYTES,'backup-too-large')
    require(first==source_identity(project.root),'source-changed-during-maintenance')
    marker=project.runtime.maintenance/'product-state.json';safe_path(marker)
    product_state=loads(read_text(marker)) if marker.exists() else None
    require(valid_marker(product_state),'unsupported-maintenance-version')
    extension=None
    if '.knowledge' in counts:
        with closing(sqlite3.connect((project.root/'.knowledge/store.sqlite3').as_uri()+'?mode=ro',uri=True,factory=Connection)) as db:extension=1 if dict(db.execute('SELECT key,value FROM metadata')).get('p1')=='1' else None
    formats={'knowledge':'knowledge-sqlite-v1' if '.knowledge' in counts else None,'extension':extension,'harness':None}
    return dict(version=1,project=project.identity,root=str(project.root),platform=profile(),product=__version__,formats=formats,source=first,files={p:file_hash(data) for p,data in files.items()},counts=counts,product_state=product_state),files

def absent_destination(path,root):
    path=Path(path).absolute();safe_path(path)
    require(not path.exists(),'destination-must-be-absent')
    require(not any(path.is_relative_to(root/p) for p in ('.knowledge','.harness')),'destination-inside-live-state')
    return path

def preview(root,operation,destination=None,archive=None,recovery=None):
    require(operation in ('backup','upgrade','restore'),'unsupported-maintenance-operation')
    if operation != 'restore':
        project = Project(root)
        project.runtime.check_legacy()
        require(data_entries(project.base), 'maintenance-state-absent')
    with frozen(root) as project:
        state,_=snapshot(project,operation=='restore')
        value=dict(version=1,operation=operation,project=project.identity,root=str(project.root),state=state,product=__version__)
        if operation in ('backup','upgrade'):value['destination']=str(absent_destination(destination,project.root))
        else:
            manifest,_=read_backup(archive,project)
            value.update(archive=str(Path(archive).absolute()),archive_sha256=file_hash(Path(archive)),manifest=manifest,recovery=str(absent_destination(recovery,project.root)))
        if operation=='upgrade':value['transition']={'from':state['product_state'].get('product') if state['product_state'] else None,'to':__version__,'formats_unchanged':True}
        return {'ok':True,'preview':value,'fingerprint':fingerprint(value),'quiescence':'execution lease, exclusive gate; ordinary writers/readers refused during apply','relocation':'root-bound state; package transfer and fresh-project initialization supported'}

def create_backup(project,path,state,files):
    path=absent_destination(path,project.root);path.parent.mkdir(parents=True,exist_ok=True);safe_path(path.parent)
    sizes={name:source.stat().st_size for name,source in files.items()}
    manifest={**state,'archive_version':2,'file_count':len(files),'file_sizes':sizes,
              'cross_store':'exclusive participating-writer freeze; SQLite backup API; same-root/same-OS restore'}
    raw=canonical_json(manifest).encode('utf-8')
    require(len(raw)<=MAX_MANIFEST_BYTES and sum(sizes.values())+len(raw)<=MAX_BYTES,'backup-too-large')
    space_for(path.parent,sum(sizes.values())+len(raw))
    tmp=path.with_name(path.name+'.'+uuid.uuid4().hex+'.tmp')
    try:
        with zipfile.ZipFile(tmp,'x',zipfile.ZIP_DEFLATED,allowZip64=True) as z:
            z.writestr('MANIFEST.json',raw)
            for rel,source in files.items():z.write(source,rel)
        read_backup(tmp,project)
        require(not path.exists(),'destination-must-be-absent')
        os.link(tmp,path)
    finally:
        if tmp.exists():tmp.unlink()
    return dict(path=str(path),sha256=file_hash(path),manifest=manifest)


def read_backup(archive,project,*,destination=None):
    """Validate through bounded streaming extraction. Return manifest and hashes.

    With a destination, leave verified files there for the restore transaction.
    Without one, remove the isolated verification copy before returning.
    """
    path=Path(archive).absolute();safe_path(path);require(path.is_file() and path.stat().st_size<=MAX_BYTES,'backup-unavailable-or-too-large')
    if destination is None:
        with tempfile.TemporaryDirectory(prefix='knowledge-verify-') as tmp:
            return read_backup(path,project,destination=Path(tmp)/'verified')
    destination=Path(destination)
    safe_path(destination);require(not destination.exists(),'backup-extraction-destination-exists')
    destination.mkdir(parents=True)
    try:
        with zipfile.ZipFile(path) as z:
            infos=z.infolist()
            require(len(infos)<=MAX_MEMBERS and sum(i.file_size for i in infos)<=MAX_BYTES and
                    all(i.file_size<=MAX_MEMBER_BYTES for i in infos),'backup-too-large')
            names=[i.filename for i in infos];require(len(names)==len(set(n.casefold() for n in names)),'backup-member-collision')
            require('MANIFEST.json' in names,'backup-manifest-missing')
            require(z.getinfo('MANIFEST.json').file_size<=MAX_MANIFEST_BYTES,'backup-manifest-too-large')
            for info in infos:
                p=Path(info.filename)
                require(not p.is_absolute() and all(part not in ('','.','..') for part in info.filename.split('/')) and
                        '\\' not in info.filename and ':' not in info.filename and not info.is_dir(),'unsafe-backup-path')
                require(stat.S_IFMT(info.external_attr>>16) in (0,stat.S_IFREG),'backup-links-denied')
                require(info.filename=='MANIFEST.json' or p.parts[0]=='.knowledge','unsafe-backup-path')
                require(p.parts[0]!='.knowledge' or (len(p.parts)>1 and p.parts[1].casefold() not in INFRASTRUCTURE),
                        'backup-runtime-infrastructure-conflict')
                safe_path(project.root/p)
            with z.open('MANIFEST.json') as stream:
                raw=stream.read(MAX_MANIFEST_BYTES+1)
            require(len(raw)<=MAX_MANIFEST_BYTES,'backup-manifest-too-large')
            manifest=loads(raw.decode('utf-8'))
            require(isinstance(manifest,dict) and isinstance(manifest.get('files'),dict) and isinstance(manifest.get('counts'),dict),'invalid-backup-manifest')
            require(type(manifest.get('archive_version')) is int and type(manifest.get('version')) is int,'unsupported-backup-version')
            require(manifest['archive_version'] in (1,2) and manifest['version']==1 and isinstance(manifest.get('formats'),dict) and set(manifest['formats'])=={'knowledge','extension','harness'} and manifest['formats']['knowledge'] in (None,'knowledge-sqlite-v1') and manifest['formats']['extension'] in (None,1) and manifest['formats']['harness'] is None,'unsupported-backup-version')
            require(manifest['project']==project.identity and manifest['root']==str(project.root),'backup-project-mismatch-no-relocation')
            require(manifest.get('product') in SUPPORTED_PRODUCTS and valid_marker(manifest.get('product_state')),'unsupported-backup-product')
            require(manifest['platform']==profile(),'cross-platform-state-restore-unsupported')
            require(set(names)=={'MANIFEST.json',*manifest['files']},'backup-inventory-mismatch')
            require(len(manifest['files'])==manifest['file_count'],'backup-count-mismatch')
            sizes={name:z.getinfo(name).file_size for name in manifest['files']}
            if manifest['archive_version']==2:
                require(sizes==manifest.get('file_sizes'),'backup-size-mismatch')
            space_for(destination,sum(sizes.values()))
            for name,expected in manifest['files'].items():
                target=destination/name;safe_path(target);target.parent.mkdir(parents=True,exist_ok=True)
                hashed=hashlib.sha256();size=0
                with z.open(name) as incoming,target.open('xb') as outgoing:
                    while block:=incoming.read(BLOCK_BYTES):
                        size+=len(block);require(size<=sizes[name],'backup-size-mismatch')
                        hashed.update(block);outgoing.write(block)
                    outgoing.flush();os.fsync(outgoing.fileno())
                require(size==sizes[name] and hashed.hexdigest()==expected,'backup-checksum-mismatch')
                if name=='.knowledge/store.sqlite3':
                    require(validate_database_file(target,project)==manifest['counts'].get('.knowledge'),'backup-semantic-count-mismatch')
            return manifest,dict(manifest['files'])
    except BaseException as error:
        shutil.rmtree(destination,ignore_errors=True)
        if isinstance(error,(zipfile.BadZipFile,KeyError,UnicodeError)):
            raise KnowledgeError('invalid-backup') from error
        raise


def validate_database_file(path,project):
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro',uri=True,factory=Connection)) as db:
        try:return database_counts(db,project,'backup-database-corrupt')
        except sqlite3.DatabaseError as error:raise KnowledgeError('backup-database-corrupt') from error


def apply(root,value,approval):
    require(isinstance(value,dict) and type(value.get('version')) is int and value.get('version')==1,'unsupported-maintenance-preview')
    require(approval==fingerprint(value),'maintenance-approval-required')
    with frozen(root) as project:
        require(value['project']==project.identity and value['root']==str(project.root) and value['product']==__version__,'maintenance-project-or-version-mismatch')
        op=value['operation'];require(op in ('backup','upgrade','restore'),'unsupported-maintenance-operation')
        state,files=snapshot(project,op=='restore')
        for path in (project.runtime.maintenance/'transactions').glob('*/journal.json'):
            prior=loads(read_text(path))
            if prior.get('status')=='COMPLETED' and prior.get('preview')==value and prior.get('approval')==approval:
                expected=prior.get('desired_files',value['state']['files'])
                require(state['files']==expected and state['source']==value['state']['source'],'stale-maintenance-preview')
                return dict(ok=True,status='COMPLETED',result='already-completed',transaction=prior['id'])
        require(state==value['state'],'stale-maintenance-preview')
        if op=='backup':return dict(ok=True,operation=op,backup=create_backup(project,value['destination'],state,files))
        txn=uuid.uuid4().hex;base=project.runtime.maintenance/'transactions'/txn;base.mkdir(parents=True);safe_path(base)
        journal=dict(version=1,id=txn,operation=op,project=project.identity,status='PREPARED',preview=value,approval=approval)
        try:
            if op in ('upgrade',):
                journal['backup']=create_backup(project,value['destination'],state,files)
            else:
                require(file_hash(Path(value['archive']))==value['archive_sha256'],'backup-changed-after-preview')
                manifest,_=read_backup(value['archive'],project,destination=base/'staged')
                require(manifest==value['manifest'] and file_hash(Path(value['archive']))==value['archive_sha256'],'backup-changed-after-preview')
                saved=absent_destination(value['recovery'],project.root);saved.mkdir(parents=True);journal['saved']=str(saved)
                journal['desired_files']=manifest['files']
            write_json(base/'journal.json',journal, compact=True);write_json(project.runtime.fence,{'version':1,'transaction':txn,'project':project.identity}, compact=True)
        except BaseException:
            # A durable fence belongs to recovery. Otherwise only discard our private staging.
            if not project.runtime.fence.exists():
                shutil.rmtree(base,ignore_errors=True)
                if journal.get('saved'):
                    try:Path(journal['saved']).rmdir()
                    except OSError:pass
            raise
        fault('maintenance-prepared')
        return _finish(project,journal,base)

def _finish(project,journal,base):
    safe_tree(base)
    value=journal['preview']
    require(journal['id']==base.name and journal['operation']==value['operation'] and value['project']==project.identity and value['root']==str(project.root),'invalid-maintenance-journal')
    if journal['operation']=='restore':
        require(journal['saved']==value['recovery'] and journal['desired_files']==value['manifest']['files'],'invalid-restore-journal')
        safe_tree(Path(journal['saved']))
    require(value.get('product') in SUPPORTED_PRODUCTS,'unsupported-maintenance-journal-product')
    require(journal['version']==1 and journal['project']==project.identity and journal['approval']==fingerprint(value),'invalid-maintenance-journal')
    require(journal['operation'] in ('upgrade','restore') and value['state']['formats'].get('harness') is None, 'legacy-harness-maintenance-requires-original-runtime')
    require(all(p.startswith('.knowledge/') for p in value['state']['files']), 'legacy-harness-maintenance-requires-original-runtime')
    if journal['operation']=='restore':
        require(all(p.startswith('.knowledge/') for p in journal['desired_files']), 'legacy-harness-maintenance-requires-original-runtime')
        release_reservations(project)
        folder = '.knowledge'
        target=project.root/folder;staged=base/'staged'/folder;saved=Path(journal['saved'])/folder
        expected={p:h for p,h in journal['desired_files'].items() if p.startswith(folder+'/')}
        old={p:h for p,h in value['state']['files'].items() if p.startswith(folder+'/')}
        if not journal.get('knowledge_archived'):
            preserved = _folder_files(saved, project)
            if preserved != old or not saved.exists():
                live = _folder_files(target, project)
                require(not (preserved.keys() & live.keys()) and {**preserved, **live} == old,
                        'restore-intervening-state-conflict')
                require(_folder_files(staged, project) == expected, 'restore-staged-state-conflict')
                move_entries(target, saved)
                fault('restore-old-moved')
            journal['knowledge_archived'] = True
            write_json(base/'journal.json', journal, compact=True)
        require(_folder_files(saved, project) == old, 'restore-preserved-state-conflict')
        live, pending = _folder_files(target, project), _folder_files(staged, project)
        require(not (live.keys() & pending.keys()) and {**live, **pending} == expected,
                'restore-staged-state-conflict')
        if data_entries(staged):
            move_entries(staged, target)
            fault('restore-new-moved')
        require(_folder_files(target, project) == expected, 'restore-target-integrity-failed')
    else:
        current=snapshot(project)[0];marker=current['product_state']
        current['product']=value['state']['product'] # Finish an already-approved supported predecessor operation without changing its meaning.
        if marker and marker.get('transaction')==journal['id']:current['product_state']=value['state']['product_state']
        require(current==value['state'],'upgrade-intervening-state-conflict')
    marker_path=project.runtime.maintenance/'product-state.json'
    if journal['operation']=='restore':
        saved_marker=Path(journal['saved'])/'product-state-before-restore.json'
        if not saved_marker.exists():write_json(saved_marker,value['state']['product_state'], compact=True)
        marker=value['manifest']['product_state']
        if marker is None:
            if marker_path.exists():marker_path.unlink()
        else:write_json(marker_path,marker, compact=True)
    else:
        marker={'version':1,'product':value['product'],'formats':value['state']['formats'],'transaction':journal['id'],'database_rewrite':False}
        write_json(marker_path,marker, compact=True)
    fault('maintenance-committed')
    journal['status']='COMPLETED';write_json(base/'journal.json',journal, compact=True)
    (project.runtime.fence).unlink()
    return dict(ok=True,operation=journal['operation'],transaction=journal['id'],status='COMPLETED',backup=journal.get('backup'),replaced_state=journal.get('saved'),canonical_approval='unchanged; no auto-acknowledgment',source_files='preserved')

def _folder_files(base,project):
    if not base.exists():return {}
    result={};safe_tree(base)
    for p in sorted(storage_files(base)):
        if p.name in ('writer.lock','init.lock') or p.name.endswith(('.sqlite3-journal','.sqlite3-wal','.sqlite3-shm')):continue
        rel=base.name+'/'+p.relative_to(base).as_posix()
        # Backup-API copies are deterministic snapshots, including live DB control pages.
        if p.name=='store.sqlite3':
            with tempfile.TemporaryDirectory(prefix='knowledge-hash-') as tmp:
                copy=Path(tmp)/'snapshot.sqlite3';database(p,project,copy)
                result[rel]=file_hash(copy)
        else:result[rel]=file_hash(p)
    return result

def status(root):
    project=Project(root);base=project.runtime.maintenance;safe_tree(base)
    active=base/'active.json'
    identity=[]
    for path in sorted(base.glob('identity-*.json')):
        value=loads(read_text(path));identity.append({'transaction':value['id'],'state':value['state'],'workspace':value['preview']['workspace'],'journal':str(path)})
    return dict(ok=True,version=1,active=loads(read_text(active)) if active.exists() else None,transactions=[loads(read_text(p)) for p in sorted((base/'transactions').glob('*/journal.json'))],identity_transactions=identity)

def recover(root):
    # Identity migration uses its own source contract and rollback journal.
    marker=safe_path(Project(root).runtime.fence)
    if marker.exists():
        value=loads(read_text(marker))
        if value.get('kind')=='sqlite-identity-migration-v1':
            from .identity_migration import recover as identity_recover
            return identity_recover(root,value['transaction'])
    with frozen(root,recovery=True) as project:
        fence=project.runtime.fence;require(fence.exists(),'no-maintenance-to-recover')
        value=loads(read_text(fence));require(isinstance(value,dict) and type(value.get('version')) is int and value.get('version')==1 and value.get('project')==project.identity,'unsupported-maintenance-fence')
        txn=value['transaction'];require(isinstance(txn,str) and len(txn)==32 and all(c in '0123456789abcdef' for c in txn),'invalid-maintenance-transaction')
        base=project.runtime.maintenance/'transactions'/txn;safe_tree(base);journal=loads(read_text(base/'journal.json'))
        if journal['status']=='COMPLETED':fence.unlink();return dict(ok=True,status='COMPLETED',transaction=txn)
        return _finish(project,journal,base)
