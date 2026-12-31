"""Experimental, isolated SQL storage. Never installed by knowledge-init.

Use only with disposable benchmark databases; production never selects these
adapters. The public query traverser and integrity checks are shared with v8.
"""
from knowledge.server.indexes import insert_rows
from knowledge.server.semantic_storage import Reader,read_graph
from knowledge.server.semantic_storage import ERROR
from knowledge.shared.semantic_contract import EDGES
from knowledge.shared.util import canonical_json, digest, loads, require

# Append new kinds explicitly; do not derive persisted codes from set ordering.
KINDS=('calls','declares','di_registration','implements','implements_member','inherits','overrides','project_reference','references')
CODES={kind:i for i,kind in enumerate(KINDS)}
assert set(KINDS)==EDGES


def install(c):
    kinds=','.join(str(i) for i in range(len(KINDS)))
    c.execute(f"""
    CREATE TABLE kn.lab_node_ids(
      project_id int NOT NULL, scope char(64) NOT NULL, node_key int NOT NULL CHECK(node_key>0),
      node_hash char(64) NOT NULL, public_id varchar(68) COLLATE Latin1_General_100_BIN2 NOT NULL,
      PRIMARY KEY(project_id,scope,node_key), UNIQUE(project_id,scope,node_hash),
      FOREIGN KEY(project_id,scope,node_hash) REFERENCES kn.semantic_nodes(project_id,scope,id));
    CREATE TABLE kn.lab_edges(
      project_id int NOT NULL, scope char(64) NOT NULL, ordinal bigint NOT NULL,
      source_key int NOT NULL, target_key int NOT NULL,
      kind tinyint NOT NULL CHECK(kind IN ({kinds})), file_id int NOT NULL,
      line int NOT NULL CHECK(line>0), [column] int NOT NULL CHECK([column]>0),
      digest binary(32) NOT NULL, PRIMARY KEY(project_id,scope,ordinal),
      FOREIGN KEY(project_id,scope,source_key) REFERENCES kn.lab_node_ids(project_id,scope,node_key),
      FOREIGN KEY(project_id,scope,target_key) REFERENCES kn.lab_node_ids(project_id,scope,node_key),
      FOREIGN KEY(project_id,scope,file_id) REFERENCES kn.semantic_files(project_id,scope,file_id));
    CREATE INDEX IX_lab_from ON kn.lab_edges(project_id,scope,source_key,ordinal);
    CREATE INDEX IX_lab_to ON kn.lab_edges(project_id,scope,target_key,ordinal);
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
      manifest_digest char(64) NOT NULL,
      PRIMARY KEY(project_id,scope),
      FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope));
    """)


def frontier_output(rows,column):
    result=[];checked={}
    for r in rows:
        for public,hashed in ((r[3 if column=='source_id' else 4],r[0]),(r[4 if column=='source_id' else 3],r[2])):
            if public not in checked:checked[public]=digest(public)
            require(checked[public]==hashed,ERROR)
        result.append((r[0],r[1],r[2],tuple(r[3:9]),bytes(r[9]).hex()))
    return result


class TypedEdges:
    """Scope-local integer endpoints, stable kind codes, binary public digest."""

    @staticmethod
    def clear(c,pid,scope):
        c.execute('DELETE FROM kn.lab_edges WHERE project_id=? AND scope=?',pid,scope)
        c.execute('DELETE FROM kn.lab_node_ids WHERE project_id=? AND scope=?',pid,scope)

    @staticmethod
    def publish(c,pid,scope,nodes,edges,encoder):
        ids={n['id']:i for i,n in enumerate(sorted(nodes,key=lambda n:digest(n['id'])),1)}
        require(len(ids)==len(nodes),ERROR)
        insert_rows(c,'lab_node_ids',('project_id','scope','node_key','node_hash','public_id'),
                    ((pid,scope,i,digest(public),public) for public,i in ids.items()))
        def rows():
            for i,e in enumerate(edges):
                require(set(e)=={'from','to','kind','evidence'} and e['kind'] in CODES,ERROR)
                proof=encoder.proof(e['evidence'])
                yield pid,scope,i,ids[e['from']],ids[e['to']],CODES[e['kind']],proof['file_id'],proof['line'],proof['column'],bytes.fromhex(digest(e))
        insert_rows(c,'lab_edges',('project_id','scope','ordinal','source_key','target_key','kind','file_id','line','[column]','digest'),rows())

    @staticmethod
    def frontier(c,pid,scope,frontier,column,other):
        assert (column,other) in (('source_id','target_id'),('target_id','source_id'))
        endpoint,neighbor=('source_key','b') if column=='source_id' else ('target_key','a')
        sql=(f"SELECT f.value,e.ordinal,{neighbor}.node_hash,a.public_id,b.public_id,e.kind,e.file_id,e.line,e.[column],e.digest "
             "FROM OPENJSON(?) f JOIN kn.lab_node_ids n ON n.project_id=? AND n.scope=? AND n.node_hash=CONVERT(char(64),f.value) "
             "CROSS APPLY (SELECT TOP (101) ordinal,source_key,target_key,kind,file_id,line,[column],digest FROM kn.lab_edges "
             f"WHERE project_id=n.project_id AND scope=n.scope AND {endpoint}=n.node_key ORDER BY ordinal) e "
             "JOIN kn.lab_node_ids a ON a.project_id=n.project_id AND a.scope=n.scope AND a.node_key=e.source_key "
             "JOIN kn.lab_node_ids b ON b.project_id=n.project_id AND b.scope=n.scope AND b.node_key=e.target_key "
             "ORDER BY CONVERT(int,f.[key]),e.ordinal")
        return frontier_output(c.execute(sql,canonical_json(frontier),pid,scope),column)

    @staticmethod
    def all_rows(c,pid,scope):
        return [(tuple(r[:6]),bytes(r[6]).hex()) for r in c.execute(
            "SELECT a.public_id,b.public_id,e.kind,e.file_id,e.line,e.[column],e.digest FROM kn.lab_edges e "
            "JOIN kn.lab_node_ids a ON a.project_id=e.project_id AND a.scope=e.scope AND a.node_key=e.source_key "
            "JOIN kn.lab_node_ids b ON b.project_id=e.project_id AND b.scope=e.scope AND b.node_key=e.target_key "
            "WHERE e.project_id=? AND e.scope=? ORDER BY ordinal",pid,scope)]

    @staticmethod
    def decode(reader,rows):
        packed=[]
        for (src,dst,kind,file,line,col),hashed in rows:
            require(type(kind) is int and 0<=kind<len(KINDS),ERROR)
            value={'from':src,'to':dst,'kind':KINDS[kind],
                   'evidence':{'file_id':file,'line':line,'column':col}}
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


def graph_manifest(scope,identity,full_digest,hh,sh):
    return digest(['graph-parts-v1',scope,identity,full_digest,hh,sh])


def graph_parts(raw,scope,full_digest):
    value=loads(raw)
    summary={k:value.pop(k) for k in ('components','connections') if k in value}
    hh,sh=digest(value),digest(summary)
    return canonical_json(value),hh,canonical_json(summary),sh,graph_manifest(scope,value['identity'],full_digest,hh,sh)


def graph_header(header,hh,sh,manifest,scope,identity,full_digest):
    value=loads(header)
    require(isinstance(value,dict) and {'identity','solution','configuration','target','evaluated','revision'}<=value.keys(),ERROR)
    require(digest(value)==hh and value['identity']==identity and
            digest([value[k] for k in ('solution','configuration','target','evaluated')])==scope and
            not ({'components','connections'}&value.keys()) and
            graph_manifest(scope,identity,full_digest,hh,sh)==manifest,ERROR)
    return value


def graph_join(header,hh,summary,sh,manifest,scope,identity,full_digest):
    h=graph_header(header,hh,sh,manifest,scope,identity,full_digest)
    s=loads(summary)
    require(isinstance(s,dict) and digest(s)==sh and s.keys()<={'components','connections'},ERROR)
    return {**h,**s}


class SplitGraph:
    """Header-only query path; architecture still verifies full public graph."""
    catalog_metadata=staticmethod(lambda raw:raw)
    read_previous=staticmethod(read_graph)

    @staticmethod
    def clear(c,pid,scope):
        c.execute('DELETE FROM kn.lab_graph_split WHERE project_id=? AND scope=?',pid,scope)

    @staticmethod
    def publish(c,pid,scope,raw,full_digest):
        c.execute('INSERT INTO kn.lab_graph_split(project_id,scope,header,header_digest,summary,summary_digest,manifest_digest) VALUES(?,?,?,?,?,?,?)',
                  pid,scope,*graph_parts(raw,scope,full_digest))

    @staticmethod
    def candidates(c,pid,source,target,configuration,solution,*,header_only):
        sql=('SELECT g.scope,g.source_identity,g.digest,p.header,p.header_digest,p.summary_digest,p.manifest_digest'+
             ('' if header_only else ',p.summary')+
             ' FROM kn.semantic_graphs g LEFT JOIN kn.lab_graph_split p ON g.project_id=p.project_id AND g.scope=p.scope '
             'WHERE g.project_id=? AND g.source_identity=? AND g.target_framework=? AND g.build_configuration=?')
        args=[pid,source['identity'],target,configuration]
        if solution:
            sql+=' AND g.solution_key=?';args.append(digest(solution))
        for row in c.execute(sql,*args).fetchall():
            sid,identity,full_digest,h,hh,sh,manifest=row[:7]
            require(h is not None,ERROR)
            if header_only:
                value=graph_header(h,hh,sh,manifest,sid,identity,full_digest)
                reader=Reader(c,pid,sid,value['revision'])
            else:
                value=graph_join(h,hh,row[7],sh,manifest,sid,identity,full_digest)
                reader=Reader(c,pid,sid,value['revision'])
                value=reader.decode_values([(value,full_digest)],'graph')[0]
            yield sid,value,reader


def install_catalog(c):
    # The catalog retains only the header. Unlike J15's projection, the
    # architecture data has exactly one physical copy.
    c.execute("""
    CREATE TABLE kn.lab_graph_summary(
      project_id int NOT NULL, scope char(64) NOT NULL,
      header_digest char(64) NOT NULL, summary nvarchar(max) NOT NULL CHECK(ISJSON(summary)=1),
      summary_digest char(64) NOT NULL, manifest_digest char(64) NOT NULL,
      PRIMARY KEY(project_id,scope),
      FOREIGN KEY(project_id,scope) REFERENCES kn.semantic_graphs(project_id,scope))
    """)


class CompactCatalog:
    @staticmethod
    def catalog_metadata(raw):
        header=loads(raw)
        return canonical_json({k:v for k,v in header.items() if k not in ('components','connections')})

    @staticmethod
    def clear(c,pid,scope):
        c.execute('DELETE FROM kn.lab_graph_summary WHERE project_id=? AND scope=?',pid,scope)

    @staticmethod
    def publish(c,pid,scope,raw,full_digest):
        _,hh,summary,sh,manifest=graph_parts(raw,scope,full_digest)
        c.execute('INSERT INTO kn.lab_graph_summary(project_id,scope,header_digest,summary,summary_digest,manifest_digest) VALUES(?,?,?,?,?,?)',
                  pid,scope,hh,summary,sh,manifest)

    @staticmethod
    def decode(c,pid,row,header_only):
        sid,identity,full_digest,h,hh,sh,manifest=row[:7]
        require(hh is not None,ERROR)
        value=graph_header(h,hh,sh,manifest,sid,identity,full_digest)
        reader=Reader(c,pid,sid,value['revision'])
        if not header_only:
            value=graph_join(h,hh,row[7],sh,manifest,sid,identity,full_digest)
            value=reader.decode_values([(value,full_digest)],'graph')[0]
        return sid,value,reader

    @staticmethod
    def select(header_only):
        return ('SELECT g.scope,g.source_identity,g.digest,g.metadata,p.header_digest,p.summary_digest,p.manifest_digest'+
                ('' if header_only else ',p.summary')+
                ' FROM kn.semantic_graphs g LEFT JOIN kn.lab_graph_summary p ON g.project_id=p.project_id AND g.scope=p.scope')

    @classmethod
    def candidates(cls,c,pid,source,target,configuration,solution,*,header_only):
        sql=cls.select(header_only)+' WHERE g.project_id=? AND g.source_identity=? AND g.target_framework=? AND g.build_configuration=?'
        args=[pid,source['identity'],target,configuration]
        if solution:sql+=' AND g.solution_key=?';args.append(digest(solution))
        for row in c.execute(sql,*args).fetchall():
            yield cls.decode(c,pid,row,header_only)

    @classmethod
    def read_previous(cls,c,pid,scope,raw,hashed):
        row=c.execute(cls.select(False)+' WHERE g.project_id=? AND g.scope=?',pid,scope).fetchone()
        require(row is not None and row[2]==hashed and row[3]==raw,ERROR)
        _,meta,reader=cls.decode(c,pid,row,False)
        return meta,reader
