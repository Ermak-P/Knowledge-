"""Explicit SQLite identity migration; historical rows never carry live authority.

Only this module accepts a caller-supplied old identity. Ordinary Store access
keeps its identity checks. Publication replaces directories under the existing
maintenance fence, never source SQL rows. No model/provider or Harness dependency.
"""
from contextlib import closing
from base64 import b64encode
from copy import copy
import os
import hashlib
from pathlib import Path, PureWindowsPath
import shutil
import re
import sqlite3
from .project import Project, safe_path, safe_tree
from .store import Store, create_tables
from . import maintenance as m
from .util import require, loads, canonical_json, digest, fingerprint, write_json
from .sqlite_snapshot import Connection, view
from . import confluence as cf
from . import confluence_sync as cs
from . import confluence_command as cc
from . import discovery_history, discovery_checkpoint, discovery_cache, metadata_types
from .record_schema import shape, empty

KEY = 'sqlite-identity-migration-v1'
RULE = 'canonical-and-revisions-active-control-objects-historical-v1'
CORE = {'metadata': ('key','value'), 'records': ('id','kind','payload'),
        'queue': ('id','payload','status','binding'), 'plans': ('id','payload','status'),
        'history': ('sequence','payload')}
P1 = {'revisions': ('id','revision','payload'), 'scans': ('id','payload'),
      'reviews': ('sequence','payload'), 'receipts': ('plan','payload')}
DISCOVERY = {
    'discovery_runs': ('id','initial','initial_hash','sequence','tail'),
    'discovery_chunks': ('scan','sequence','payload','checksum'),
    'discovery_file_cache': ('path','binding','payload','checksum'),
    discovery_history.TABLE: ('digest','payload'),
}
DISCOVERY_SQL = {**discovery_checkpoint.TABLE_SQL, 'discovery_file_cache': discovery_cache.TABLE_SQL,
                 discovery_history.TABLE: discovery_history.TABLE_SQL}
DISCOVERY_BLOBS = {'discovery_runs':1, 'discovery_chunks':2}
OPS = {'operational_current': ('id','revision','payload'),
       'operational_history': ('id','revision','payload'), 'operational_events': ('id','payload')}
P1_SQL = {
    'revisions':'CREATE TABLE revisions(id TEXT, revision INTEGER, payload TEXT NOT NULL, PRIMARY KEY(id,revision))',
    'scans':'CREATE TABLE scans(id TEXT PRIMARY KEY,payload TEXT NOT NULL)',
    'reviews':'CREATE TABLE reviews(sequence INTEGER PRIMARY KEY,payload TEXT NOT NULL)',
    'receipts':'CREATE TABLE receipts(plan TEXT PRIMARY KEY,payload TEXT NOT NULL)'}
OPS_SQL = {
    'operational_current':'CREATE TABLE operational_current(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL)',
    'operational_history':'CREATE TABLE operational_history(id TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(id,revision))',
    'operational_events':'CREATE TABLE operational_events(id TEXT PRIMARY KEY, payload TEXT NOT NULL)'}


def fault(phase):
    """Internal future regression seam; no user/environment activation."""


def _validate_source(db, project, identity):
    # Only source validation has an identity exception; return no Store handle.
    store=Store(project.root)
    store.project=copy(project);store.project.identity=identity
    store._check_control(db,streaming=True);store._records(db,copy=False);cf.integrity(db)


def _validate_staged(project, base):
    store=Store(project.root);store.base=Path(base);store.path=safe_path(store.base/'store.sqlite3')
    with closing(sqlite3.connect(store.path.as_uri()+'?mode=ro',uri=True,factory=Connection)) as db:
        configure_stream(db);db.execute('BEGIN')
        require(db.execute('PRAGMA integrity_check').fetchall()==[('ok',)],'identity-destination-integrity-failed')
        markers=dict(db.execute("SELECT key,value FROM metadata WHERE key IN ('project','format','p1')"))
        require(markers.get('project')==project.identity and markers.get('format')=='knowledge-sqlite-v1' and markers.get('p1')=='1','identity-destination-identity-mismatch')
        store._check_control(db,streaming=True);store._records(db,copy=False);cf.integrity(db)


def configure_stream(db):
    db.execute('PRAGMA temp_store=FILE')
    db.execute('PRAGMA cache_size=-8192')
    db.execute('PRAGMA mmap_size=0')


def iter_rows(db,table,columns):
    # Tables and columns come only from the recognized schema. Every logical
    # row is decoded once; packed payloads retain exact logical UTF-8 bytes.
    cursor=db.execute('SELECT * FROM "'+table+'" ORDER BY '+','.join(str(i+1) for i in range(len(columns))))
    try:
        blob=DISCOVERY_BLOBS.get(table)
        for n,row in enumerate(cursor):
            require(all(v is None or type(v) in (str,int) or (i==blob and type(v) is bytes) for i,v in enumerate(row)), 'identity-unsupported-sql-value')
            if blob is not None:
                require(type(row[blob]) is bytes,'identity-unsupported-sql-value')
                row=(*row[:blob],{'base64':b64encode(row[blob]).decode('ascii')},*row[blob+1:])
            yield row
            if n%256==255 and isinstance(db,Connection):db.invalidate()
    finally:cursor.close()


def recognized_schema(db, old):
    """Read and validate the source schema without running its DDL."""
    require(isinstance(old,str) and re.fullmatch('[a-f0-9]{64}',old),'invalid-old-project-identity')
    require(db.execute('PRAGMA integrity_check').fetchall()==[('ok',)],'identity-source-integrity-failed')
    schema=list(db.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name"))
    source_tables={n for t,n,_,_ in schema if t=='table'}
    require(set(CORE)<=source_tables,'identity-source-missing-core-tables')
    metadata=dict(db.execute("SELECT key,value FROM metadata WHERE key IN ('project','format','p1','operations','confluence-schema','confluence-sync-schema','confluence-command-schema')"))
    require(metadata.get('project')==old,'identity-source-identity-mismatch',
            {'expected_old_identity':old,'stored_identity':metadata.get('project')})
    require(metadata.get('format')=='knowledge-sqlite-v1' and metadata.get('p1') in (None,'1')
            and metadata.get('operations') in (None,'1'),'identity-unsupported-format')
    require(metadata.get('confluence-schema') in (None,*cf.SUPPORTED_SCHEMAS),'identity-unsupported-confluence-version')
    require(metadata.get('confluence-sync-schema') in (None,cs.SCHEMA),'identity-unsupported-confluence-sync-version')
    require(metadata.get(cc.META) in (None,cc.SCHEMA),'identity-unsupported-confluence-command-version')
    require(not any(t in ('trigger','view') for t,_,_,_ in schema),'identity-unknown-schema-object')
    # Queue performance indexes were added to the canonical schema without a
    # format bump. Older stores may legitimately lack them; if present they
    # still must match the exact trusted DDL below.
    optional_queue_indexes={'queue_status_id','queue_binding'}
    indexes=set(optional_queue_indexes)
    if metadata.get('confluence-schema') in cf.SUPPORTED_SCHEMAS:indexes.update(cf.INDEX_SQL)
    if metadata.get('confluence-sync-schema')==cs.SCHEMA:indexes.update(cs.INDEX_SQL)
    if metadata.get(cc.META)==cc.SCHEMA:indexes.update(cc.INDEX_SQL)
    require(all(t!='index' or sql is None or n in indexes for t,n,_,sql in schema),'identity-unknown-index')
    checkpoints={'discovery_runs','discovery_chunks'}
    require(not (source_tables & checkpoints) or checkpoints <= source_tables, 'identity-incomplete-discovery-checkpoint-schema')
    extensions={t:columns for t,columns in DISCOVERY.items() if t in source_tables and metadata.get('p1')=='1'}
    expected={**CORE,**(P1 if metadata.get('p1')=='1' else {}),**extensions,
              **(OPS if metadata.get('operations')=='1' else {}),**(cf.schema_tables(metadata['confluence-schema']) if metadata.get('confluence-schema') else {}),**(cs.TABLES if metadata.get('confluence-sync-schema') else {}),**(cc.TABLES if metadata.get(cc.META) else {})}
    require(source_tables==set(expected),'identity-unknown-or-missing-table')
    # Recognize constraints/indexes as well as column names. Never execute DDL
    # from a supplied source while constructing the destination.
    with closing(sqlite3.connect(':memory:')) as known:
        create_tables(known,'schema-only',historical=True)
        for table,sql in {**P1_SQL,**OPS_SQL,**DISCOVERY_SQL}.items():
            if table in expected:known.execute(sql)
        if metadata.get('confluence-schema'):
            for sql in cf.schema_sql(metadata['confluence-schema']):known.execute(sql)
        if metadata.get('confluence-sync-schema'):
            for sql in (*cs.TABLE_SQL.values(),*cs.INDEX_SQL.values()):known.execute(sql)
        if metadata.get(cc.META):
            for sql in (*cc.TABLE_SQL.values(),*cc.INDEX_SQL.values()):known.execute(sql)
        normalize=lambda sql:re.sub(r'\s+','',sql or '').casefold()
        present_indexes={n for t,n,_,_ in schema if t=='index'}
        recognized=[(t,n,parent,normalize(sql)) for t,n,parent,sql in known.execute('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name')
                    if t!='index' or n not in optional_queue_indexes or n in present_indexes]
        require([(t,n,parent,normalize(sql)) for t,n,parent,sql in schema]==recognized,'identity-unrecognized-schema-definition')
    return schema,expected


def validate_inventory_row(db, table, row, previous, project, knowledge_base, increment, unresolved):
    """Check typed historical rows during the streaming identity inventory."""
    if table=='metadata':
        key,payload=row;metadata_types.validate(key,payload)
        if key.startswith('operational-transfer:'):increment('transfer_states',loads(payload)['phase'])
        if key.startswith('update-by-cr:'):
            value=loads(payload);increment('cr_states',value['state'])
            for item in value['artifacts']:
                relative=Path(item['path']).relative_to('.knowledge');p=safe_path((knowledge_base or project.base)/relative)
                require(p.is_file() and 'sha256:'+m.file_hash(p)==item['hash'],'identity-missing-or-changed-cr-artifact',{'path':str(p)})
    elif table=='revisions':
        identifier,revision,payload=row;v=loads(payload)
        require(v['id']==identifier and v['revision']==revision and revision==(previous[1]+1 if previous and previous[0]==identifier else 1)
            and v['lifecycle'] in ('active','retired','superseded'),'identity-corrupt-revision-history')
        records=empty();records[v['kind']]=[v['record']];shape(records);previous=(identifier,revision)
    elif table=='scans':
        identifier,payload=row;state=discovery_history.decode(db,identifier,payload)
        require(isinstance(state,dict) and state.get('id')==identifier and re.fullmatch('[a-f0-9]{64}',identifier)
            and state.get('extractor') in ('dotnet-lexical-v1','dotnet-lexical-v2','dotnet-lexical-v3')
            and isinstance(state.get('snapshot'),dict) and isinstance(state.get('coverage'),dict)
            and isinstance(state.get('observations'),list) and type(state.get('complete')) is bool,'identity-unsupported-scan')
    elif table=='discovery_runs':
        from .discovery import _load_checkpoint
        require(_load_checkpoint(db,row[0]) is not None,'identity-corrupt-discovery-checkpoint')
    elif table in ('operational_current','operational_events'):
        item=loads(row[-1]);label=item.get('status','event-without-version' if 'version' not in item else str(item['version']))
        increment('operational_statuses' if table=='operational_current' else 'operational_event_versions',label)
    elif table=='records' and row[1]=='evidence':
        evidence=loads(row[2])
        for field in ('source','location'):
            ref=evidence.get(field)
            if isinstance(ref,dict):ref=ref.get('reference')
            if isinstance(ref,str) and (Path(ref).is_absolute() or PureWindowsPath(ref).is_absolute()):
                unresolved.append({'id':row[0],'field':field,'reference_hash':digest(ref),'disposition':'preserved unchanged; absolute binding unresolved'})
    return previous


def inventory_connection(db, project, old, knowledge_base=None, *, legacy=False):
    configure_stream(db)

    schema,expected=recognized_schema(db,old)
    manifest={};counts={'record_kinds':{},'queue_dispositions':{},'plan_states':{},'cr_states':{},'transfer_states':{}}
    groups={'records':(1,'record_kinds'),'queue':(2,'queue_dispositions'),'plans':(2,'plan_states')}
    unresolved=[];global_hash=hashlib.sha256();global_hash.update(b'{');logical_bytes=0
    # Same logical digest as the v1 JSON map, with a compact per-table seal
    # instead of a list of every hash. Legacy pending journals remain readable.
    def increment(group,key):counts[group][key]=counts[group].get(key,0)+1
    for table,columns in sorted(expected.items()):
        require(tuple(r[1] for r in db.execute('PRAGMA table_info("'+table+'")'))==columns,
                'identity-unsupported-table-columns',{'table':table})
        if manifest:global_hash.update(b',')
        global_hash.update(canonical_json(table).encode()+b':[')
        hashed=hashlib.sha256();total=0;previous=None;old_hashes=[] if legacy else None
        if table in ('operational_current','operational_events'):
            counts['operational_statuses' if table=='operational_current' else 'operational_event_versions']={}
        for row in iter_rows(db,table,columns):
            body=canonical_json(row).encode();h=hashlib.sha256(body).digest();logical_bytes+=len(body)
            if total:global_hash.update(b',')
            global_hash.update(body);hashed.update(h);total+=1
            if legacy:old_hashes.append(h.hex())
            if table in groups:
                column,group=groups[table];increment(group,row[column])
            previous=validate_inventory_row(db,table,row,previous,project,knowledge_base,increment,unresolved)
        global_hash.update(b']')
        manifest[table]={'columns':list(columns),'count':total,
            **({'rows':old_hashes} if legacy else {'rows_digest':hashed.hexdigest()}),
            'disposition':'active-identical-and-archived' if table in ('records','revisions','history') or table in cf.TABLES else 'historical-only'}
    global_hash.update(b'}')
    _validate_source(db,project,old)
    return {'schema':[list(row) for row in schema],'tables':manifest,'counts':counts,'unresolved_evidence':unresolved,
            'old_identity':old,'logical_identity':global_hash.hexdigest(),**({} if legacy else {'logical_row_bytes':logical_bytes})},expected


def inventory(root, old, *, legacy=False):
    project=Project(root);safe_tree(project.base)
    require(project.db.is_file(),'knowledge-absent')
    safe_path(project.base/'store.sqlite3-wal')
    with closing(sqlite3.connect(project.db.as_uri()+'?mode=ro',uri=True,timeout=.15,factory=Connection)) as db:
        db.execute('BEGIN');result,_=inventory_connection(db,project,old,legacy=legacy)
    return {'ok':True,'database':str(project.db),'root':str(project.root),
            'expected_identity':project.identity,**result,'read_only':True}


def files(folder):
    from .runtime_paths import storage_files
    result={};safe_tree(folder)
    if folder.exists():
        for p in sorted(storage_files(folder)):
            # SQLite SHM and lock files are volatile coordination, not artifacts.
            # Originals are still archived by directory rename, never deleted.
            if p.name in ('writer.lock','init.lock') or p.name.endswith('-shm'):continue
            primary='store.sqlite3'
            if primary and p.parent==folder and p.name in (primary,primary+'-wal',primary+'-journal'):continue
            result[p.relative_to(folder).as_posix()]=m.file_hash(p)
    return result


def outside(raw,project):
    path=Path(raw).absolute();require('..' not in path.parts,'parent-traversal-not-allowed');safe_tree(path)
    require(not path.is_relative_to(project.root) and not project.root.is_relative_to(path),'identity-workspace-must-be-outside-project')
    require(not path.exists(),'identity-workspace-must-be-absent')
    safe_path(path.parent);require(path.parent.is_dir(),'identity-workspace-parent-must-exist')
    require(path.parent.stat().st_dev==project.root.stat().st_dev,'identity-cutover-requires-same-volume')
    return path


def preview(root,old,workspace):
    no_hot_journal(Project(root))
    with m.frozen(root) as project:
        return _preview(project,old,workspace)


def _preview(project,old,workspace,*,legacy=False):
    require(old!=project.identity,'identity-already-matches')
    require(not (project.root/'.ai').exists(),'identity-legacy-state-requires-separate-resolution')
    work=outside(workspace,project)
    result=inventory(project.root,old,legacy=legacy)
    existing=m.status(project.root)
    require(all(j.get('status')=='COMPLETED' for j in existing['transactions']),'identity-existing-maintenance-recovery-required')
    identity_journals=list((project.runtime.maintenance).glob('identity-*.json'))
    require(all(loads(p.read_text(encoding='utf-8')).get('state') in ('COMPLETED','ROLLED_BACK') for p in identity_journals),'identity-existing-migration-recovery-required')
    artifacts={'knowledge':files(project.base),
               'maintenance':files(project.runtime.maintenance)}
    value={'version':1,'operation':'sqlite-identity-migration','rule':RULE,'root':str(project.root),
           'new_identity':project.identity,'old_identity':old,'workspace':str(work),
           'source':result,'artifacts':artifacts,
           'mapping':{'records':'active byte-identical payloads','revisions':'active identical lifecycle history',
                      'history':'active immutable audit events',
                      'other_rows':'identity_archive; read with identity-history; never execution authority',
                      '.knowledge/*':str(work/'knowledge-original'),
                      'absolute_evidence':'unchanged and unresolved; no old root inferred, no freshness asserted'},
           'collision_policy':'in-place only; exact approved source, no unrelated destination merge'}
    return {'ok':True,'preview':value,'fingerprint':fingerprint(value),
            'warning':'Old queue/plans/sessions and all operational memory become accessible history only. Revalidation/re-enrollment is explicit; no automatic apply or grant.'}

def no_hot_journal(project):
    for relative in ('.knowledge/store.sqlite3-journal',):
        path=safe_path(project.root/relative)
        require(not path.exists() or path.stat().st_size==0,'identity-unresolved-rollback-journal',
                {'path':str(path),'next_action':'Use the original runtime recovery procedure first; this migration does not delete recovery journals.'})


def physical_copy(source,target):
    """Preserve pre-release physical bytes including WAL/journal, plus API snapshot."""
    if not source.exists():return {}
    safe_tree(source);target.mkdir(mode=0o700);manifest={}
    from .runtime_paths import storage_files
    for p in sorted(storage_files(source)):
        relative=p.relative_to(source);dest=target/relative
        if p.name in ('writer.lock','init.lock'):continue
        dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        before=m.file_hash(p);shutil.copyfile(p,dest)
        with dest.open('r+b') as stream:os.fsync(stream.fileno())
        require(before==m.file_hash(dest)==m.file_hash(p),'identity-physical-source-changing')
        manifest[relative.as_posix()]=before
    return manifest


def validate_archive(db):
    return view(db,'identity-archive',lambda:_validate_archive(db))


def _validate_archive(db):
    row=db.execute('SELECT value FROM metadata WHERE key=?',(KEY,)).fetchone()
    has=db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='identity_archive'").fetchone()
    require(bool(row)==bool(has),'identity-archive-marker-mismatch')
    if not row:return None
    known={**CORE,**P1,**DISCOVERY,**OPS,**cf.TABLES,**cs.TABLES,**cc.TABLES}
    value=loads(row[0]);require(isinstance(value,dict) and value.get('version') in (1,2) and value.get('rule')==RULE
        and (value.get('new_identity'),)==db.execute("SELECT value FROM metadata WHERE key='project'").fetchone()
        and isinstance(value.get('tables'),dict) and set(CORE)<=set(value['tables'])<=set(known),'identity-corrupt-archive-marker')
    actual={}
    legacy=value['version']==1
    for table,entry in value['tables'].items():
        require(isinstance(entry,dict) and entry.get('columns')==list(known[table]) and type(entry.get('count')) is int and entry['count']>=0
            and (isinstance(entry.get('rows'),list) and len(entry['rows'])==entry['count'] and all(isinstance(h,str) and re.fullmatch('[a-f0-9]{64}',h) for h in entry['rows']) if legacy else
                 isinstance(entry.get('rows_digest'),str) and re.fullmatch('[a-f0-9]{64}',entry['rows_digest'])), 'identity-corrupt-archive-table')
        actual[table]=[0,hashlib.sha256()]
    for table,ordinal,payload in db.execute('SELECT source_table,ordinal,payload FROM identity_archive ORDER BY source_table,ordinal'):
        require(table in actual,'identity-unknown-archived-table');entry=value['tables'][table];state=actual[table]
        require(ordinal==state[0] and ordinal<entry['count'],'identity-archive-order-mismatch')
        h=digest(loads(payload));state[0]+=1
        if legacy:require(h==entry['rows'][ordinal],'identity-archive-content-mismatch')
        else:state[1].update(bytes.fromhex(h))
    require(all(count==value['tables'][t]['count'] and (legacy or hashed.hexdigest()==value['tables'][t]['rows_digest']) for t,(count,hashed) in actual.items()),'identity-archive-content-mismatch')
    return value


def stage(project,snapshot,source,work,txn):
    staged=work/'staged';staged.mkdir();tables=source['tables'];legacy='rows' in tables['metadata']
    with closing(sqlite3.connect((work/'source.sqlite3').as_uri()+'?mode=ro',uri=True,factory=Connection)) as original, closing(sqlite3.connect(staged/'store.sqlite3')) as db:
        original.execute('BEGIN');configure_stream(original);configure_stream(db)
        db.execute('PRAGMA synchronous=FULL');create_tables(db,project.identity,historical=True)
        if 'revisions' in tables:
            for table in P1:db.execute(P1_SQL[table])
            db.execute("INSERT INTO metadata VALUES ('p1','1')")
        active={'records','history'}|({'revisions'} if 'revisions' in tables else set())
        if 'confluence_pages' in tables:
            version='2' if 'confluence_blobs' in tables else '1'
            for sql in cf.schema_sql(version):db.execute(sql)
            active.update(cf.schema_tables(version));db.execute("INSERT INTO metadata VALUES ('confluence-schema',?)",(version,))
        from .repository_binding import baseline, KEY as REPOSITORY_KEY
        binding=baseline(original)
        if binding is not None:db.execute('INSERT INTO metadata VALUES (?,?)',(REPOSITORY_KEY,canonical_json(binding)))
        db.execute('CREATE TABLE identity_archive(source_table TEXT NOT NULL,ordinal INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(source_table,ordinal))')
        for table,entry in tables.items():
            hashed=hashlib.sha256();count=0
            for row in iter_rows(original,table,entry['columns']):
                raw=canonical_json(row);h=hashlib.sha256(raw.encode()).digest()
                if legacy:require(count<entry['count'] and h.hex()==entry['rows'][count],'identity-backup-mismatch')
                hashed.update(h);db.execute('INSERT INTO identity_archive VALUES (?,?,?)',(table,count,raw));count+=1
                if table in active:
                    if table=='confluence_pages':
                        value=loads(row[-1])
                        if value.get('analysis_checkpoint'):
                            value.update(archived_analysis_checkpoint=value['analysis_checkpoint'],analysis_checkpoint=None,analysis_offset=0,processing_status='ANALYSIS_REQUIRED')
                        row=(*row[:-1],canonical_json(value))
                    db.execute('INSERT INTO '+table+' VALUES ('+','.join('?' for _ in row)+')',row)
            require(count==entry['count'] and (legacy or hashed.hexdigest()==entry['rows_digest']),'identity-backup-mismatch')
            fault('identity-staged-table')
        manifest={'version':1 if legacy else 2,'rule':RULE,'transaction':txn,'old_identity':source['old_identity'],
                  'new_identity':project.identity,'tables':tables,'original_database':str(work/'source.sqlite3'),
                  'artifacts':snapshot['artifacts'],'workspace':str(work)}
        db.execute('INSERT INTO metadata VALUES (?,?)',(KEY,canonical_json(manifest)))
        # Compare byte-identical logical rows of the active canonical graph
        # against the validated source seal before any publication.
        for table in ('records','revisions','history'):
            if table not in tables:continue
            entry=tables[table];hashed=hashlib.sha256();count=0
            for row in iter_rows(db,table,entry['columns']):
                h=bytes.fromhex(digest(row));hashed.update(h)
                if legacy:require(count<entry['count'] and h.hex()==entry['rows'][count],'identity-active-preservation-failed')
                count+=1
            require(count==entry['count'] and (legacy or hashed.hexdigest()==entry['rows_digest']),'identity-active-preservation-failed')
        if 'revisions' not in tables:
            from .lifecycle import initialize_revisions
            initialize_revisions(db)
        db.commit()
    config=project.base/'discovery.json'
    if config.exists():shutil.copyfile(config,staged/'discovery.json')
    _validate_staged(project,staged)
    return staged

def journal_path(project,tid):
    require(isinstance(tid,str) and re.fullmatch('[a-f0-9]{32}',tid),'invalid-identity-transaction')
    return safe_path(project.runtime.maintenance/('identity-'+tid+'.json'))


def read_journal(project,tid):
    journal=loads(journal_path(project,tid).read_text(encoding='utf-8'))
    value=journal['preview']
    require(journal.get('version')==1 and journal.get('kind')==KEY and journal.get('id')==tid
            and value.get('version')==1 and value.get('operation')=='sqlite-identity-migration' and value.get('rule')==RULE
            and journal.get('approval')==fingerprint(value) and digest(value)[:32]==tid
            and value.get('root')==str(project.root) and value.get('new_identity')==project.identity,'identity-invalid-recovery-journal')
    require('harness' not in value and 'harness' not in value['artifacts'], 'legacy-harness-identity-requires-original-runtime')
    work=Path(value['workspace'])
    require(work.is_absolute() and '..' not in work.parts and not work.is_relative_to(project.root)
            and not project.root.is_relative_to(work),'identity-invalid-recovery-workspace')
    safe_tree(work)
    return journal


def apply(root,value,approval):
    from .runtime_paths import move_entries
    require(isinstance(value,dict) and value.get('operation')=='sqlite-identity-migration' and value.get('rule')==RULE
            and value.get('version')==1 and approval==fingerprint(value),'exact-identity-preview-approval-required')
    no_hot_journal(Project(root))
    with m.frozen(root) as project:
        require(value['root']==str(project.root) and value['new_identity']==project.identity,'identity-destination-mismatch')
        tid=digest(value)[:32];jp=journal_path(project,tid)
        if jp.exists():
            prior=read_journal(project,tid)
            require(prior['preview']==value and prior['approval']==approval and prior['state']=='COMPLETED','identity-existing-transaction-requires-recovery')
            with Store(root).connection() as db:require(validate_archive(db)['transaction']==tid,'identity-completed-destination-conflict')
            return {'ok':True,'state':'COMPLETED','result':'already-completed','transaction':tid}
        legacy='rows' in value['source']['tables']['metadata']
        current=_preview(project,value['old_identity'],value['workspace'],legacy=legacy)['preview']
        require(current==value,'identity-stale-preview')
        work=Path(value['workspace'])
        # Estimate backup + archive + live rows before creating a transaction.
        # Compressed source rows may expand, so use logical bytes as well.
        physical=sum(p.stat().st_size for p in (project.db,project.base/'store.sqlite3-wal') if p.exists())
        m.space_for(work.parent,2*physical+3*value['source'].get('logical_row_bytes',physical))
        journal={'version':1,'kind':KEY,'id':tid,'preview':value,'approval':approval,'state':'BUILDING'}
        write_json(jp,journal, compact=True);work.mkdir(mode=0o700);fault('identity-building')
        with closing(sqlite3.connect(project.db.as_uri()+'?mode=ro',uri=True,factory=Connection)) as db:
            db.execute('BEGIN');source,_=inventory_connection(db,project,value['old_identity'],legacy=legacy)
            with closing(sqlite3.connect(work/'source.sqlite3')) as saved:db.backup(saved,pages=256)
        # The backup is validated under its original identity, never rewritten.
        with closing(sqlite3.connect((work/'source.sqlite3').as_uri()+'?mode=ro',uri=True,factory=Connection)) as db:
            backed,_=inventory_connection(db,project,value['old_identity'],legacy=legacy);require(backed==source,'identity-backup-mismatch')
        staged=stage(project,value,source,work,tid)
        physical={'knowledge':physical_copy(project.base,work/'physical-knowledge')}
        write_json(work/'physical-manifest.json',physical, compact=True)
        expected={'store.sqlite3':m.file_hash(staged/'store.sqlite3'),**files(staged)}
        require(inventory(root,value['old_identity'],legacy=legacy)==value['source'] and files(project.base)==value['artifacts']['knowledge'],'identity-source-changed-before-publication')
        journal.update(state='PREPARED',published_files=expected)
        write_json(jp,journal, compact=True)
        fence=project.runtime.fence;write_json(fence,{'version':1,'kind':KEY,'project':project.identity,'transaction':tid}, compact=True)
        fault('identity-fenced')
        m.release_reservations(project)
        move_entries(project.base, work/'knowledge-original')
        journal['knowledge_archived'] = True
        write_json(jp, journal, compact=True)
        fault('identity-old-knowledge-archived')
        move_entries(staged, project.base)
        fault('identity-published')
        _validate_staged(project,project.base)
        journal['state']='COMPLETED';write_json(jp,journal, compact=True);fault('identity-committed');fence.unlink()
        return {'ok':True,'state':'COMPLETED','transaction':tid,'backup':str(work/'source.sqlite3'),
                'original_state':str(work),'validation':'integrity, full product and row-preservation checks passed',
                'next_action':'Inspect identity-history; re-enroll operational instructions explicitly. Run knowledge_scan to reconcile retained canonical data; no candidate approval was transferred.'}


def rollback_value(project,journal):
    return {'version':1,'operation':'sqlite-identity-rollback','root':str(project.root),
            'transaction':journal['id'],'published_files':journal['published_files']}


def rollback_preview(root,tid):
    with m.frozen(root) as project:
        journal=read_journal(project,tid)
        require(journal['state']=='COMPLETED' and journal['preview']['new_identity']==project.identity,'identity-rollback-not-completed')
        actual={'store.sqlite3':m.file_hash(project.db),**files(project.base)}
        require(actual==journal['published_files'],'identity-rollback-new-state-changed')
        value=rollback_value(project,journal)
        return {'ok':True,'preview':value,'fingerprint':fingerprint(value),
                'warning':'Restores old identity and original state. Do not use after new project writes; preserve/backup those writes first.'}


def recover(root,tid,rollback=False,approval=None):
    from .runtime_paths import data_entries, move_entries

    with m.frozen(root,recovery=True) as project:
        jp=journal_path(project,tid);journal=read_journal(project,tid)
        value=journal['preview'];legacy='rows' in value['source']['tables']['metadata']
        work=Path(value['workspace']);safe_tree(work)
        require(not work.is_relative_to(project.root),'identity-invalid-recovery-workspace')
        fence=project.runtime.fence
        if fence.exists():
            active=loads(fence.read_text(encoding='utf-8'))
            require(active.get('kind')==KEY and active.get('project')==project.identity and active.get('transaction')==tid,'identity-unrelated-recovery-fence')
        if rollback:require(approval==fingerprint(rollback_value(project,journal)),'exact-identity-rollback-approval-required')
        if journal['state']=='COMPLETED' and not rollback:
            with Store(root).connection() as db:require(validate_archive(db)['transaction']==tid,'identity-completed-destination-conflict')
            _validate_staged(project,project.base);fence.unlink(missing_ok=True);return {'ok':True,'state':'COMPLETED','transaction':tid}
        require(journal['state'] in ('BUILDING','PREPARED','ROLLED_BACK') or rollback,'identity-unsupported-recovery-state')
        write_json(fence,{'version':1,'kind':KEY,'project':project.identity,'transaction':tid}, compact=True)
        m.release_reservations(project)
        original=work/'knowledge-original'
        if original.exists():
            if not journal.get('rollback_restoring'):
                archived = journal.get('knowledge_archived') or (
                    (original/'store.sqlite3').exists() and files(original) == value['artifacts']['knowledge'])
                if archived:
                    with closing(sqlite3.connect((original/'store.sqlite3').as_uri()+'?mode=ro',uri=True,factory=Connection)) as db:
                        old,_=inventory_connection(db,project,value['old_identity'],original,legacy=legacy)
                        require(old['logical_identity']==value['source']['logical_identity'],'identity-original-changed')
                    if data_entries(project.base):
                        remaining = work/'staged'
                        def published(base):
                            database = base/'store.sqlite3'
                            return {**({'store.sqlite3': m.file_hash(database)} if database.exists() else {}), **files(base)}
                        pieces = [published(base) for base in (project.base, remaining, work/'rolled-back-new')]
                        require(sum(map(len, pieces)) == len(journal['published_files']) and
                                {**pieces[0], **pieces[1], **pieces[2]} == journal['published_files'],
                                'identity-rollback-new-state-changed')
                        move_entries(project.base, work/'rolled-back-new')
                journal['rollback_restoring'] = True
                write_json(jp, journal, compact=True)
            prior, live = files(original), files(project.base)
            require(not (prior.keys() & live.keys()) and {**prior, **live} == value['artifacts']['knowledge'],
                    'identity-original-changed')
            move_entries(original, project.base)
        else:require(inventory(root,value['old_identity'],legacy=legacy)==value['source'],'identity-original-unavailable')
        require(inventory(root,value['old_identity'],legacy=legacy)==value['source'] and files(project.base)==value['artifacts']['knowledge'],'identity-rollback-validation-failed')
        journal['state']='ROLLED_BACK';write_json(jp,journal, compact=True);fence.unlink()
        return {'ok':True,'state':'ROLLED_BACK','transaction':tid,'warning':'Original identity mismatch is restored intentionally; no data was initialized or rescanned.'}


def history(root,table=None,cursor=0,limit=20,contents=False):
    require(type(cursor) is int and cursor>=0 and type(limit) is int and 1<=limit<=100,'invalid-history-page')
    with Store(root).connection() as db:
        manifest=validate_archive(db);require(manifest is not None,'identity-history-absent')
        if table is None:return {'ok':True,'manifest':manifest,'authority':'historical-only; no approvals/grants/process ownership'}
        require(table in manifest['tables'],'unknown-identity-history-table')
        rows=list(db.execute('SELECT ordinal,payload FROM identity_archive WHERE source_table=? ORDER BY ordinal LIMIT ? OFFSET ?',(table,limit,cursor)))
        return {'ok':True,'table':table,'columns':manifest['tables'][table]['columns'],
                'rows':[{'ordinal':n,'hash':digest(loads(p)),**({'values':loads(p)} if contents else {})} for n,p in rows],
                'next_cursor':cursor+limit if cursor+limit<manifest['tables'][table]['count'] else None,
                'total':manifest['tables'][table]['count'],'authority':'historical-only'}


def summary(db):
    value=validate_archive(db)
    if value is None:return None
    return {'transaction':value['transaction'],'old_identity':value['old_identity'],'new_identity':value['new_identity'],
            'tables':{t:{'count':entry['count'],'disposition':entry['disposition']} for t,entry in value['tables'].items()},
            'read_command':'knowledge.core.maintain_cli identity-history','authority':'historical-only'}
