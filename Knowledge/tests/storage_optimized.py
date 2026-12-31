"""J27/J28 candidate read implementations for the isolated compact SQL layout."""
from hashlib import sha256
from knowledge.server.semantic_storage import Reader,ERROR
from knowledge.shared.util import digest,loads,require
from storage_prototype import TypedEdges,CompactCatalog,frontier_output,graph_manifest


class SeekEdges(TypedEdges):
    """Use known frontier cardinality and existing endpoint indexes.

    The query takes at most 32 hashes. VALUES preserves that cardinality for
    the optimizer rather than the fixed OPENJSON estimate. Enforce seeks
    on the bounded, equality-constrained lookups, including both endpoints.
    No extra indexes, stored columns, or relaxed integrity checks.
    """
    @staticmethod
    def frontier(c,pid,scope,frontier,column,other):
        require((column,other) in (('source_id','target_id'),('target_id','source_id')),ERROR)
        if not frontier:return []
        require(len(frontier)<=32,ERROR)
        endpoint,neighbor,index=('source_key','b','IX_lab_from') if column=='source_id' else ('target_key','a','IX_lab_to')
        values=','.join(f'({i},CONVERT(char(64),?))' for i in range(len(frontier)))
        sql=(f"SELECT f.value,e.ordinal,{neighbor}.node_hash,a.public_id,b.public_id,e.kind,e.file_id,e.line,e.[column],e.digest "
             f"FROM (VALUES {values}) f(ord,value) "
             "JOIN kn.lab_node_ids n WITH (FORCESEEK) ON n.project_id=? AND n.scope=CONVERT(char(64),?) AND n.node_hash=f.value "
             "CROSS APPLY (SELECT TOP (101) ordinal,source_key,target_key,kind,file_id,line,[column],digest FROM kn.lab_edges "
             f"WITH (INDEX({index}),FORCESEEK) WHERE project_id=n.project_id AND scope=n.scope AND {endpoint}=n.node_key ORDER BY ordinal) e "
             "JOIN kn.lab_node_ids a WITH (FORCESEEK) ON a.project_id=n.project_id AND a.scope=n.scope AND a.node_key=e.source_key "
             "JOIN kn.lab_node_ids b WITH (FORCESEEK) ON b.project_id=n.project_id AND b.scope=n.scope AND b.node_key=e.target_key "
             "ORDER BY f.ord,e.ordinal")
        return frontier_output(c.execute(sql,*frontier,pid,scope),column)


def checked_part(raw,hashed):
    """Canonical SQL writes already contain the bytes that were hashed.

    Parsing remains strict. Whitespace/key-order differences fall back to
    canonical hashing, preserving the previous decoded-value contract.
    """
    value=loads(raw)
    require(sha256(raw.encode('utf-8')).hexdigest()==hashed or digest(value)==hashed,ERROR)
    return value


def checked_header(row):
    sid,identity,full_digest,raw,hh,sh,manifest=row[:7]
    require(hh is not None,ERROR)
    value=checked_part(raw,hh)
    require(isinstance(value,dict) and {'identity','solution','configuration','target','evaluated','revision'}<=value.keys(),ERROR)
    require(value['identity']==identity and
            digest([value[k] for k in ('solution','configuration','target','evaluated')])==sid and
            not ({'components','connections'}&value.keys()) and
            graph_manifest(sid,identity,full_digest,hh,sh)==manifest,ERROR)
    return value


class FastCatalog(CompactCatalog):
    """One header validation, no reserialization of the encoded parts.

    Full architecture reads still decode every proof and verify the full
    public graph digest. Header-only reads retain the prior manifest boundary.
    """
    @staticmethod
    def decode(c,pid,row,header_only):
        sid,_,full_digest,_,_,sh,_=row[:7]
        value=checked_header(row)
        reader=Reader(c,pid,sid,value['revision'])
        if not header_only:
            summary=checked_part(row[7],sh)
            require(isinstance(summary,dict) and summary.keys()<={'components','connections'},ERROR)
            value=reader.decode_values([({**value,**summary},full_digest)],'graph')[0]
        return sid,value,reader
