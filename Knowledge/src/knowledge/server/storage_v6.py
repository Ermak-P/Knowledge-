"""Transactional migration of v5 data into shared document bodies,
file references and a revision-backed engineering registry.
"""
from knowledge.core import confluence as cf
from knowledge.core.util import loads, digest, require
from . import documents
from .semantic_storage import Encoder, checked


def migrate_documents(c,pid):
    after=''
    while True:
        rows=c.execute('SELECT TOP (4) snapshot,id,version,content_hash,metadata,content FROM kn.document_versions WHERE project_id=? AND snapshot>? ORDER BY snapshot',pid,after).fetchall()
        if not rows:break
        for snapshot,sid,version,hashed,raw,text in rows:
            meta=loads(raw)
            require(meta['snapshot']==snapshot and meta['identity']==sid and meta['version']==version
                    and meta['content_hash']==hashed and cf.normalize(text)==(text,hashed),
                    'confluence-snapshot-integrity-failure')
            row=c.execute('SELECT content FROM kn.document_bodies WHERE project_id=? AND content_hash=?',pid,hashed).fetchone()
            if row:require(row[0]==text,'confluence-content-hash-conflict')
            else:c.execute('INSERT INTO kn.document_bodies(project_id,content_hash,content) VALUES(?,?,?)',pid,hashed,text)
        after=rows[-1][0]


def migrate_graph(c,pid,scope,raw,hashed,source_identity):
    meta=checked(raw,hashed)
    require(meta['identity']==source_identity,'semantic-index-integrity-failure')
    encoder=Encoder(meta['revision'])
    compact=encoder.encode(meta,'graph')
    # Stable keyset scan. Avoid reading all graph objects simultaneously.
    for table,key,kind,start in (('semantic_nodes','id','node',''),('semantic_edges','ordinal','edge',-1),('semantic_di','id','di','')):
        after=start
        while True:
            rows=c.execute('SELECT TOP (100) '+key+',payload,digest FROM kn.'+table+' WHERE project_id=? AND scope=? AND '+key+'>? ORDER BY '+key,pid,scope,after).fetchall()
            if not rows:break
            for i,body,checksum in rows:
                value=checked(body,checksum)
                if kind=='di':require(i==checksum,'semantic-index-integrity-failure')
                if kind=='node':require(digest(value['id'])==i,'semantic-index-integrity-failure')
                c.execute('UPDATE kn.'+table+' SET payload=? WHERE project_id=? AND scope=? AND '+key+'=?',
                          encoder.encode(value,kind),pid,scope,i)
            after=rows[-1][0]
    encoder.publish_files(c,pid,scope)
    c.execute('UPDATE kn.semantic_graphs SET metadata=? WHERE project_id=? AND scope=?',compact,pid,scope)


def verify_engineering(c,pid):
    kind,id_='',''
    while True:
        rows=c.execute("""SELECT TOP (8) r.kind,r.id,r.revision,r.origin,r.status,r.payload,r.digest,
                          h.origin,h.payload,h.digest
            FROM kn.engineering_current r LEFT JOIN kn.engineering_history h
              ON h.project_id=r.project_id AND h.kind=r.kind AND h.id=r.id AND h.revision=r.revision
            WHERE r.project_id=? AND (r.kind>? OR (r.kind=? AND r.id>?))
            ORDER BY r.kind,r.id""",pid,kind,kind,id_).fetchall()
        if not rows:break
        for k,i,v,origin,status,raw,hashed,h_origin,h_raw,h_hash in rows:
            current=loads(raw)
            require(h_raw is not None and h_origin==origin and h_hash==hashed==digest(current)
                    and loads(h_raw)==current and current['kind']==k and current['id']==i
                    and current['revision']==v and current['data'].get('status')==status,
                    'engineering-current-history-mismatch')
        kind,id_=rows[-1][:2]


def upgrade(c):
    for pid, in c.execute('SELECT id FROM kn.projects').fetchall():
        migrate_documents(c,pid)
        for scope,raw,hashed,source_identity in c.execute('SELECT scope,metadata,digest,source_identity FROM kn.semantic_graphs WHERE project_id=?',pid).fetchall():
            migrate_graph(c,pid,scope,raw,hashed,source_identity)
        verify_engineering(c,pid)
    # Backfill and validation precede destructive DDL in the same transaction.
    c.execute('ALTER TABLE kn.document_versions ADD CONSTRAINT FK_document_versions_body FOREIGN KEY(project_id,content_hash) REFERENCES kn.document_bodies(project_id,content_hash)')
    c.execute('ALTER TABLE kn.document_versions DROP COLUMN content')
    c.execute('ALTER TABLE kn.engineering_current ADD CONSTRAINT FK_engineering_current_history FOREIGN KEY(project_id,kind,id,revision) REFERENCES kn.engineering_history(project_id,kind,id,revision)')
    c.execute("""
        DECLARE @sql nvarchar(max)=N'';
        SELECT @sql=@sql+N'ALTER TABLE kn.engineering_current DROP CONSTRAINT '+QUOTENAME(name)+N';'
        FROM sys.check_constraints WHERE parent_object_id=OBJECT_ID('kn.engineering_current')
          AND (parent_column_id=COLUMNPROPERTY(OBJECT_ID('kn.engineering_current'),'payload','ColumnId')
               OR definition LIKE '%[[]payload[]]%');
        IF LEN(@sql)>0 EXEC sys.sp_executesql @sql;
        ALTER TABLE kn.engineering_current DROP COLUMN payload,digest,origin;
    """)
    c.execute('ALTER TABLE kn.semantic_di DROP COLUMN digest')
    # DDL CREATE VIEW must be in a separate batch.
    c.execute("""CREATE VIEW kn.engineering_current_data AS
        SELECT r.project_id,r.kind,r.id,r.revision,r.status,h.origin,h.payload,h.digest
        FROM kn.engineering_current r JOIN kn.engineering_history h
          ON h.project_id=r.project_id AND h.kind=r.kind AND h.id=r.id AND h.revision=r.revision""")
