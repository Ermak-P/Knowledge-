"""Transactional v6 -> v7 compaction. No historical business record is discarded."""
from knowledge.core.util import canonical_json, digest, loads, require
from knowledge.core.confluence import normalize
from . import documents, engineering, source_storage
from .semantic_storage import read_graph


def drop_column_checks(c,table,column):
    # Identifiers here are fixed internal schema names.
    rows=c.execute('SELECT name FROM sys.check_constraints WHERE parent_object_id=OBJECT_ID(?) AND (parent_column_id=COLUMNPROPERTY(OBJECT_ID(?),?,\'ColumnId\') OR definition LIKE ?)',
                   'kn.'+table,'kn.'+table,column,'%[[]'+column+'[]]%').fetchall()
    for name, in rows:c.execute('ALTER TABLE kn.'+table+' DROP CONSTRAINT ['+name.replace(']',']]')+']')


def migrate_records(c):
    # Check every current duplicate against its exact immutable revision before
    # reorganizing the FK direction. SQL comparisons alone can ignore spaces.
    after_pid,after_id=0,''
    while True:
        rows=c.execute("""SELECT TOP (100) r.project_id,r.id,r.payload,r.digest,h.payload,h.digest
            FROM kn.records r LEFT JOIN kn.revisions h ON h.project_id=r.project_id AND h.id=r.id AND h.revision=r.revision
            WHERE r.project_id>? OR (r.project_id=? AND r.id>?) ORDER BY r.project_id,r.id""",after_pid,after_pid,after_id).fetchall()
        if not rows:break
        for pid,i,raw,h,old,old_h in rows:
            require(old is not None and h==old_h==digest(loads(raw)) and loads(raw)==loads(old),'record-current-history-mismatch')
        after_pid,after_id=rows[-1][:2]
    # Historical rows must have been attached to a valid record before migration.
    for name, in c.execute("SELECT name FROM sys.foreign_keys WHERE parent_object_id=OBJECT_ID('kn.revisions') AND referenced_object_id=OBJECT_ID('kn.records')").fetchall():
        c.execute('ALTER TABLE kn.revisions DROP CONSTRAINT ['+name.replace(']',']]')+']')
    c.execute('ALTER TABLE kn.revisions ADD CONSTRAINT FK_revisions_project FOREIGN KEY(project_id) REFERENCES kn.projects(id)')
    c.execute('ALTER TABLE kn.records ADD CONSTRAINT FK_records_revision FOREIGN KEY(project_id,id,revision) REFERENCES kn.revisions(project_id,id,revision)')
    c.execute('DROP INDEX IX_records_kind ON kn.records')
    drop_column_checks(c,'records','payload')
    c.execute('ALTER TABLE kn.records DROP COLUMN payload,digest')
    c.execute('CREATE INDEX IX_records_kind ON kn.records(project_id,kind,status) INCLUDE(type,revision,lifecycle)')
    c.execute("""CREATE VIEW kn.records_data AS
        SELECT r.*,h.payload,h.digest FROM kn.records r JOIN kn.revisions h ON h.project_id=r.project_id AND h.id=r.id AND h.revision=r.revision""")


def migrate_source(c,pid):
    after=''
    while True:
        rows=c.execute('SELECT TOP (100) path_digest,path,payload FROM kn.source_files WHERE project_id=? AND path_digest>? ORDER BY path_digest',pid,after).fetchall()
        if not rows:break
        source_storage.register_partitions(c,pid,(loads(row[2]) for row in rows))
        for key,path,raw in rows:
            entry=loads(raw);require(digest(path)==key,'source-index-file-mismatch')
            # Validate original observation digests before materializing the
            # derived search projection. Every removed detail is regenerable.
            after_ordinal=-1
            while True:
                obs=c.execute('SELECT TOP (100) ordinal,payload,digest FROM kn.source_observations WHERE project_id=? AND path_digest=? AND ordinal>? ORDER BY ordinal',pid,key,after_ordinal).fetchall()
                if not obs:break
                for ordinal,body,h in obs:
                    item=loads(body);require(digest(item)==h,'source-index-integrity-failure')
                    value=source_storage.observation(item,path,entry)
                    c.execute('UPDATE kn.source_observations SET line=?,statement=?,category=?,unsupported=?,digest=? WHERE project_id=? AND path_digest=? AND ordinal=?',value['line'],value['statement'],value['category'],int(value['unsupported']),source_storage.proof_hash(value,path,entry['hash']),pid,key,ordinal)
                after_ordinal=obs[-1][0]
            packed=source_storage.pack(entry)
            require(source_storage.unpack(*packed)==entry,'source-storage-integrity-failure')
            source_storage.write_file(c,pid,path,entry,True)
        after=rows[-1][0]


def migrate_documents(c,pid):
    after=''
    while True:
        rows=c.execute('SELECT TOP (4) content_hash,content FROM kn.document_bodies WHERE project_id=? AND content_hash>? ORDER BY content_hash',pid,after).fetchall()
        if not rows:break
        for h,text in rows:
            require(normalize(text)==(text,h),'confluence-snapshot-integrity-failure')
            c.execute('UPDATE kn.document_bodies SET utf16_hash=?,char_count=? WHERE project_id=? AND content_hash=?',documents.body_digest(text),len(text),pid,h)
        after=rows[-1][0]
    for table,key,query in (
        ('document_versions','snapshot','SELECT TOP (100) v.snapshot AS row_key,v.id,v.version,v.snapshot,v.content_hash,v.metadata FROM kn.document_versions v WHERE v.project_id=? AND v.snapshot>? ORDER BY v.snapshot'),
        ('documents','id','SELECT TOP (100) d.id AS row_key,d.id,d.version,d.snapshot,v.content_hash,d.metadata FROM kn.documents d LEFT JOIN kn.document_versions v ON v.project_id=d.project_id AND v.snapshot=d.snapshot COLLATE Latin1_General_100_BIN2 AND v.id=d.id AND v.version=d.version WHERE d.project_id=? AND d.id>? ORDER BY d.id')):
        after=''
        while True:
            rows=c.execute(query,pid,after).fetchall()
            if not rows:break
            for i,sid,version,snapshot,h,raw in rows:
                meta=loads(raw);packed=documents.pack_metadata(meta)
                require(documents.unpack_metadata(packed,sid,version,snapshot,h)==meta,'confluence-snapshot-integrity-failure')
                c.execute('UPDATE kn.'+table+' SET metadata=? WHERE project_id=? AND '+key+'=?',packed,pid,i)
            after=rows[-1][0]


def migrate_engineering(c,pid):
    kind,id_,revision='','',0
    while True:
        rows=c.execute("""SELECT TOP (8) kind,id,revision,payload,digest FROM kn.engineering_history WHERE project_id=?
            AND (kind>? OR (kind=? AND (id>? OR (id=? AND revision>?)))) ORDER BY kind,id,revision""",pid,kind,kind,id_,id_,revision).fetchall()
        if not rows:break
        for k,i,v,raw,h in rows:
            row=engineering.checked(raw,h);body,cases=engineering.payload_parts(row)
            require((row['kind'],row['id'],row['revision'])==(k,i,v),'engineering-record-integrity-failure')
            engineering.insert_cases(c,pid,row,cases)
            c.execute('UPDATE kn.engineering_history SET payload=?,payload_digest=?,wire_bytes=? WHERE project_id=? AND kind=? AND id=? AND revision=?',canonical_json(body),digest(body),len(canonical_json(row).encode()),pid,k,i,v)
        kind,id_,revision=rows[-1][:3]


def binary_terms(c,table,pk,secondary):
    # Rebuild small fixed-width keys without changing textual API digests.
    c.execute('ALTER TABLE kn.'+table+' ADD term_binary binary(32) NULL')
    c.execute('UPDATE kn.'+table+' SET term_binary=CONVERT(binary(32),term,2)')
    c.execute('ALTER TABLE kn.'+table+' ALTER COLUMN term_binary binary(32) NOT NULL')
    if secondary:c.execute('DROP INDEX '+secondary[0]+' ON kn.'+table)
    name=c.execute("SELECT name FROM sys.key_constraints WHERE parent_object_id=OBJECT_ID(?) AND type='PK'",'kn.'+table).fetchone()[0]
    c.execute('ALTER TABLE kn.'+table+' DROP CONSTRAINT ['+name.replace(']',']]')+']')
    c.execute('ALTER TABLE kn.'+table+' DROP COLUMN term')
    c.execute("EXEC sp_rename 'kn."+table+".term_binary','term','COLUMN'")
    c.execute('ALTER TABLE kn.'+table+' ADD CONSTRAINT PK_'+table+' PRIMARY KEY('+pk+')')
    if secondary:c.execute('CREATE INDEX '+secondary[0]+' ON kn.'+table+'('+secondary[1]+')')


def upgrade(c):
    from importlib.resources import files
    c.execute(files('knowledge.server').joinpath('schema_v7.sql').read_text(encoding='utf-8'))
    migrate_records(c)
    for pid, in c.execute('SELECT id FROM kn.projects').fetchall():
        migrate_source(c,pid)
        migrate_documents(c,pid)
        migrate_engineering(c,pid)
        for scope,raw,h in c.execute('SELECT scope,metadata,digest FROM kn.semantic_graphs WHERE project_id=?',pid).fetchall():
            meta,_=read_graph(c,pid,scope,raw,h)
            if 'projects' in meta:
                projects=meta.pop('projects')
                meta['compiled_project_count']=len(projects)
                if len(projects)==100:meta['compiled_project_count_lower_bound']=True
                packed=loads(raw);packed.pop('projects');packed['compiled_project_count']=meta['compiled_project_count']
                if len(projects)==100:packed['compiled_project_count_lower_bound']=True
                c.execute('UPDATE kn.semantic_graphs SET metadata=?,digest=?,solution_key=? WHERE project_id=? AND scope=?',canonical_json(packed),digest(meta),digest(meta['solution']),pid,scope)
            else:c.execute('UPDATE kn.semantic_graphs SET solution_key=? WHERE project_id=? AND scope=?',digest(meta['solution']),pid,scope)
    c.execute('ALTER TABLE kn.source_files ALTER COLUMN field_mask int NOT NULL')
    c.execute('ALTER TABLE kn.source_files ADD CONSTRAINT FK_source_partition FOREIGN KEY(project_id,partition_key) REFERENCES kn.source_partitions(project_id,partition_key)')
    c.execute('CREATE INDEX IX_source_files_partition ON kn.source_files(project_id,partition_key)')
    for column,typ in (('line','int'),('statement','nvarchar(max)'),('category','varchar(64)'),('unsupported','bit')):
        c.execute('ALTER TABLE kn.source_observations ALTER COLUMN '+column+' '+typ+' NOT NULL')
    drop_column_checks(c,'source_observations','payload')
    c.execute('ALTER TABLE kn.source_observations DROP COLUMN payload')
    c.execute('ALTER TABLE kn.document_bodies ALTER COLUMN utf16_hash binary(32) NOT NULL')
    c.execute('ALTER TABLE kn.document_bodies ALTER COLUMN char_count int NOT NULL')
    c.execute("""CREATE VIEW kn.document_data AS SELECT d.*,v.content_hash FROM kn.documents d
        JOIN kn.document_versions v ON v.project_id=d.project_id AND v.snapshot=d.snapshot COLLATE Latin1_General_100_BIN2 AND v.id=d.id AND v.version=d.version""")
    c.execute('ALTER TABLE kn.semantic_graphs ALTER COLUMN solution_key char(64) NOT NULL')
    c.execute('CREATE INDEX IX_semantic_selection ON kn.semantic_graphs(project_id,source_identity,target_framework,build_configuration,solution_key)')
    for table,pk,secondary in (
        ('document_terms','project_id,term,id',('IX_document_terms_id','project_id,id')),
        ('claim_terms','project_id,term,id',('IX_claim_terms_id','project_id,id')),
        ('source_terms','project_id,term,path_digest,ordinal',('IX_source_terms_path','project_id,path_digest,ordinal')),
        ('engineering_terms','project_id,kind,term,id',('IX_engineering_terms_id','project_id,kind,id')),
        ('semantic_names','project_id,scope,term,id',None)):
        binary_terms(c,table,pk,secondary)
    c.execute('ALTER TABLE kn.engineering_history ALTER COLUMN payload_digest char(64) NOT NULL')
    c.execute('ALTER TABLE kn.engineering_history ALTER COLUMN wire_bytes int NOT NULL')
    c.execute("""ALTER VIEW kn.engineering_current_data AS SELECT r.project_id,r.kind,r.id,r.revision,r.status,h.origin,h.payload,h.digest,h.payload_digest,h.wire_bytes
        FROM kn.engineering_current r JOIN kn.engineering_history h ON h.project_id=r.project_id AND h.kind=r.kind AND h.id=r.id AND h.revision=r.revision""")
    # Rebuild only engineering terms. The other converted indexes have identical keys.
    for pid, in c.execute('SELECT id FROM kn.projects').fetchall():
        for raw,h in c.execute('SELECT payload,digest FROM kn.engineering_current_data WHERE project_id=?',pid).fetchall():
            engineering.index(c,pid,engineering.read_record(c,pid,raw,h))
    for table in ('proposals','review_batches'):
        c.execute('ALTER TABLE kn.'+table+' ALTER COLUMN payload nvarchar(max) NULL')
        c.execute("UPDATE kn."+table+" SET archive_payload=COMPRESS(payload),payload=NULL WHERE state IN ('approved','rejected')")
        c.execute("ALTER TABLE kn."+table+" ADD CONSTRAINT CK_"+table+"_archive CHECK((state='pending' AND payload IS NOT NULL AND archive_payload IS NULL) OR (state IN ('approved','rejected') AND payload IS NULL AND archive_payload IS NOT NULL))")
