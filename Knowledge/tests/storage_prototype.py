"""Experimental, isolated SQL storage. Never installed by knowledge-init.

Use only with disposable benchmark databases; production never selects these
adapters. The public query traverser and integrity checks are shared with v8.
"""
from knowledge.server.indexes import insert_rows, chunks, placeholders
from knowledge.server.semantic_storage import ERROR
from knowledge.shared.semantic_contract import EDGES
from knowledge.shared.util import canonical_json, digest, loads, require

KINDS=tuple(sorted(EDGES))


def install(c):
    kinds=','.join(str(i) for i in range(len(KINDS)))
    c.execute(f"""
    CREATE TABLE kn.lab_edges(
      project_id int NOT NULL, scope char(64) NOT NULL, ordinal bigint NOT NULL,
      source_id char(64) NOT NULL, target_id char(64) NOT NULL,
      kind tinyint NOT NULL CHECK(kind IN ({kinds})), file_id int NOT NULL,
      line int NOT NULL CHECK(line>0), [column] int NOT NULL CHECK([column]>0),
      digest char(64) NOT NULL, PRIMARY KEY(project_id,scope,ordinal),
      FOREIGN KEY(project_id,scope,source_id) REFERENCES kn.semantic_nodes(project_id,scope,id),
      FOREIGN KEY(project_id,scope,target_id) REFERENCES kn.semantic_nodes(project_id,scope,id),
      FOREIGN KEY(project_id,scope,file_id) REFERENCES kn.semantic_files(project_id,scope,file_id));
    CREATE INDEX IX_lab_from ON kn.lab_edges(project_id,scope,source_id,ordinal);
    CREATE INDEX IX_lab_to ON kn.lab_edges(project_id,scope,target_id,ordinal);
    CREATE TABLE kn.lab_review_shared(
      project_id int NOT NULL, review_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
      reason nvarchar(max) NOT NULL, source nvarchar(max) NOT NULL CHECK(ISJSON(source)=1 OR source=N'null'),
      PRIMARY KEY(project_id,review_id),
      FOREIGN KEY(project_id,review_id) REFERENCES kn.review_batches(project_id,id));
    CREATE TABLE kn.lab_review_refs(
      project_id int NOT NULL, id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
      revision bigint NOT NULL, review_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
      lifecycle varchar(16) NOT NULL, successor nvarchar(300) COLLATE Latin1_General_100_BIN2 NULL,
      PRIMARY KEY(project_id,id,revision),
      FOREIGN KEY(project_id,id,revision) REFERENCES kn.revisions(project_id,id,revision),
      FOREIGN KEY(project_id,review_id) REFERENCES kn.lab_review_shared(project_id,review_id));
    CREATE TABLE kn.lab_review_baseline(
      project_id int NOT NULL,id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,
      revision bigint NOT NULL, review_metadata nvarchar(max) NULL CHECK(review_metadata IS NULL OR ISJSON(review_metadata)=1),
      PRIMARY KEY(project_id,id,revision));
    CREATE TABLE kn.lab_graph_split(
      project_id int NOT NULL, scope char(64) NOT NULL, header nvarchar(max) NOT NULL,
      header_digest char(64) NOT NULL, summary nvarchar(max) NOT NULL, summary_digest char(64) NOT NULL,
      PRIMARY KEY(project_id,scope),
      FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));
    """)


class TypedEdges:
    """Keep public IDs only in the existing node JSON; batch recover by hash."""

    @staticmethod
    def clear(c,pid,scope):
        c.execute('DELETE FROM kn.lab_edges WHERE project_id=? AND scope=?',pid,scope)

    @staticmethod
    def publish(c,pid,scope,edges,encoder):
        def rows():
            for i,e in enumerate(edges):
                require(set(e)=={'from','to','kind','evidence'} and e['kind'] in KINDS,ERROR)
                proof=encoder.proof(e['evidence'])
                yield pid,scope,i,digest(e['from']),digest(e['to']),KINDS.index(e['kind']),proof['file_id'],proof['line'],proof['column'],digest(e)
        insert_rows(c,'lab_edges',('project_id','scope','ordinal','source_id','target_id','kind','file_id','line','[column]','digest'),rows())

    @staticmethod
    def frontier(c,pid,scope,frontier,column,other):
        assert (column,other) in (('source_id','target_id'),('target_id','source_id'))
        sql=(f"SELECT f.value,e.ordinal,e.{other},e.source_id,e.target_id,e.kind,e.file_id,e.line,e.[column],e.digest "
             "FROM OPENJSON(?) f CROSS APPLY "
             f"(SELECT TOP (101) ordinal,source_id,target_id,kind,file_id,line,[column],digest FROM kn.lab_edges "
             f"WHERE project_id=? AND scope=? AND {column}=CONVERT(char(64),f.value) ORDER BY ordinal) e "
             "ORDER BY CONVERT(int,f.[key]),e.ordinal")
        return [(r[0],r[1],r[2],tuple(r[3:9]),r[9]) for r in c.execute(sql,canonical_json(frontier),pid,scope)]

    @staticmethod
    def decode(reader,rows):
        rows=list(rows)
        ids={i for (source,target,*_),_ in rows for i in (source,target)}
        # The cache belongs to one scope and one query only.
        public=getattr(reader,'public_ids',{})
        for group in chunks(sorted(ids-public.keys())):
            for i,value in reader.c.execute(
                "SELECT n.id,j.public_id FROM kn.semantic_nodes n CROSS APPLY OPENJSON(n.payload) "
                "WITH (public_id nvarchar(max) '$.id') j WHERE n.project_id=? AND n.scope=? AND n.id IN ("+placeholders(len(group))+')',
                reader.pid,reader.scope,*group):
                require(digest(value)==i,ERROR)
                public[i]=value
        require(ids<=public.keys(),ERROR)
        reader.public_ids=public
        packed=[]
        for (src,dst,kind,file,line,col),hashed in rows:
            require(type(kind) is int and 0<=kind<len(KINDS),ERROR)
            value={'from':public[src],'to':public[dst],'kind':KINDS[kind],
                   'evidence':{'file_id':file,'line':line,'column':col}}
            # Same full-public-object hash verification as v8.
            packed.append((value,hashed))
        return reader.decode_values(packed,'edge')


def review_parts(rows):
    """Split only metadata emitted by the actual review API, preserving nulls."""
    common={};links=[]
    for pid,i,rev,raw in rows:
        if raw is None:continue
        value=loads(raw)
        require(set(value)=={'review_id','reason','source','lifecycle','successor'},'review-prototype-invalid')
        key=pid,value['review_id']
        pair=value['reason'],canonical_json(value['source'])
        require(key not in common or common[key]==pair,'review-prototype-conflict')
        common[key]=pair
        links.append((pid,i,rev,key[1],value['lifecycle'],value['successor']))
    return [(*key,*pair) for key,pair in common.items()],links


def publish_reviews(c,rows):
    shared,refs=review_parts(rows)
    insert_rows(c,'lab_review_baseline',('project_id','id','revision','review_metadata'),rows)
    insert_rows(c,'lab_review_shared',('project_id','review_id','reason','source'),shared)
    insert_rows(c,'lab_review_refs',('project_id','id','revision','review_id','lifecycle','successor'),refs)


def reviews(c,pid,identifier,*,split=False):
    if not split:
        return [(rev,loads(raw) if raw else None) for rev,raw in c.execute(
            'SELECT revision,review_metadata FROM kn.lab_review_baseline WHERE project_id=? AND id=? ORDER BY revision DESC',pid,identifier)]
    return [(rev,None if rid is None else dict(review_id=rid,lifecycle=state,successor=succ,reason=reason,source=loads(src)))
            for rev,rid,state,succ,reason,src in c.execute("""
            SELECT r.revision,l.review_id,l.lifecycle,l.successor,s.reason,s.source FROM kn.revisions r
            LEFT JOIN kn.lab_review_refs l ON l.project_id=r.project_id AND l.id=r.id AND l.revision=r.revision
            LEFT JOIN kn.lab_review_shared s ON s.project_id=l.project_id AND s.review_id=l.review_id
            WHERE r.project_id=? AND r.id=? ORDER BY r.revision DESC
            """,pid,identifier)]


def graph_parts(raw):
    value=loads(raw)
    summary={k:value.pop(k) for k in ('components','connections') if k in value}
    return canonical_json(value),digest(value),canonical_json(summary),digest(summary)


def graph_join(header,hhash,summary,shash):
    h,s=loads(header),loads(summary)
    require(digest(h)==hhash and digest(s)==shash and not(h.keys()&s.keys()),ERROR)
    return {**h,**s}
