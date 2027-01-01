"""Typed scope-local edges with bounded directional index seeks."""
from knowledge.shared.semantic_contract import EDGES
from knowledge.shared.util import digest, require
from .indexes import insert_rows
from .semantic_storage import ERROR

# Persisted codes are append-only; do not derive them from set ordering.
KINDS=('calls','declares','di_registration','implements','implements_member','inherits','overrides','project_reference','references')
CODES={kind:i for i,kind in enumerate(KINDS)}
assert set(KINDS)==EDGES


def publish(c,pid,scope,nodes,edges,encoder):
    ids={n['id']:i for i,n in enumerate(sorted(nodes,key=lambda n:digest(n['id'])),1)}
    require(len(ids)==len(nodes),ERROR)
    insert_rows(c,'semantic_node_ids',('project_id','scope','node_key','node_hash','public_id'),
                ((pid,scope,i,digest(public),public) for public,i in ids.items()))
    def rows():
        for i,e in enumerate(edges):
            require(set(e)=={'from','to','kind','evidence'} and e['kind'] in CODES and
                    e['from'] in ids and e['to'] in ids,ERROR)
            proof=encoder.proof(e['evidence'])
            yield pid,scope,i,ids[e['from']],ids[e['to']],CODES[e['kind']],proof['file_id'],proof['line'],proof['column'],bytes.fromhex(digest(e))
    insert_rows(c,'semantic_edges',('project_id','scope','ordinal','source_key','target_key','kind','file_id','line','[column]','digest'),rows())


def frontier(c,pid,scope,roots,direction):
    require(direction in ('outgoing','incoming') and len(roots)<=32,ERROR)
    if not roots:return []
    outgoing=direction=='outgoing'
    endpoint,neighbor,index=('source_key','target_key','IX_semantic_from') if outgoing else ('target_key','source_key','IX_semantic_to')
    source,target=('n.public_id','b.public_id') if outgoing else ('b.public_id','n.public_id')
    values=','.join(f'({i},CONVERT(char(64),?))' for i in range(len(roots)))
    # Known frontier cardinality; each directional index covers the bounded
    # edge read. Reuse the root mapping instead of joining it a second time.
    sql=(f"SELECT f.value,e.ordinal,b.node_hash,{source},{target},e.kind,e.file_id,e.line,e.[column],e.digest "
         f"FROM (VALUES {values}) f(ord,value) "
         "JOIN kn.semantic_node_ids n WITH (FORCESEEK) ON n.project_id=? AND n.scope=CONVERT(char(64),?) AND n.node_hash=f.value "
         f"CROSS APPLY (SELECT TOP (101) ordinal,{neighbor},kind,file_id,line,[column],digest FROM kn.semantic_edges "
         f"WITH (INDEX({index}),FORCESEEK) WHERE project_id=n.project_id AND scope=n.scope AND {endpoint}=n.node_key ORDER BY ordinal) e "
         f"JOIN kn.semantic_node_ids b WITH (FORCESEEK) ON b.project_id=n.project_id AND b.scope=n.scope AND b.node_key=e.{neighbor} "
         "ORDER BY f.ord,e.ordinal OPTION (FORCE ORDER, LOOP JOIN)")
    result=[];checked={}
    for r in c.execute(sql,*roots,pid,scope):
        for public,hashed in ((r[3 if outgoing else 4],r[0]),(r[4 if outgoing else 3],r[2])):
            if public not in checked:checked[public]=digest(public)
            require(checked[public]==hashed,ERROR)
        result.append((r[0],r[1],r[2],tuple(r[3:9]),bytes(r[9]).hex()))
    return result


def decode(reader,rows):
    packed=[]
    for (src,dst,kind,file,line,col),hashed in rows:
        require(type(kind) is int and 0<=kind<len(KINDS),ERROR)
        packed.append(({'from':src,'to':dst,'kind':KINDS[kind],
                        'evidence':{'file_id':file,'line':line,'column':col}},hashed))
    return reader.decode_values(packed,'edge')
