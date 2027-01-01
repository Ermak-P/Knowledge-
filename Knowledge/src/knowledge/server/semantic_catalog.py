"""Graph header and architecture summary; each is stored exactly once."""
from hashlib import sha256
from knowledge.shared.util import canonical_json,digest,loads,require
from .semantic_storage import Reader,ERROR


def manifest(scope,identity,full_digest,hh,sh):
    return digest(['graph-parts-v1',scope,identity,full_digest,hh,sh])


def parts(raw,scope,full_digest):
    header=loads(raw)
    summary={k:header.pop(k) for k in ('components','connections') if k in header}
    hh,sh=digest(header),digest(summary)
    return canonical_json(header),hh,canonical_json(summary),sh,manifest(scope,header['identity'],full_digest,hh,sh)


def checked_part(raw,hashed):
    require(raw is not None and hashed is not None,ERROR)
    value=loads(raw)
    require(sha256(raw.encode('utf-8')).hexdigest()==hashed or digest(value)==hashed,ERROR)
    return value


def decode(c,pid,row,*,header_only):
    sid,identity,full_digest,raw,hh,sh,expected=row[:7]
    value=checked_part(raw,hh)
    require(isinstance(value,dict) and {'identity','solution','configuration','target','evaluated','revision'}<=value.keys(),ERROR)
    require(value['identity']==identity and
            digest([value[k] for k in ('solution','configuration','target','evaluated')])==sid and
            not ({'components','connections'}&value.keys()) and manifest(sid,identity,full_digest,hh,sh)==expected,ERROR)
    reader=Reader(c,pid,sid,value['revision'])
    if not header_only:
        summary=checked_part(row[7],sh)
        require(isinstance(summary,dict) and summary.keys()<={'components','connections'},ERROR)
        value=reader.decode_values([({**value,**summary},full_digest)],'graph')[0]
    return sid,value,reader


def select(header_only):
    return ('SELECT g.scope,g.source_identity,g.digest,g.metadata,p.header_digest,p.summary_digest,p.manifest_digest'+
            ('' if header_only else ',p.summary')+
            ' FROM kn.semantic_graphs g LEFT JOIN kn.semantic_graph_summary p ON g.project_id=p.project_id AND g.scope=p.scope')


def candidates(c,pid,source,target,configuration,solution,*,header_only):
    sql=select(header_only)+' WHERE g.project_id=? AND g.source_identity=? AND g.target_framework=? AND g.build_configuration=?'
    args=[pid,source['identity'],target,configuration]
    if solution:sql+=' AND g.solution_key=?';args.append(digest(solution))
    for row in c.execute(sql,*args).fetchall():
        yield decode(c,pid,row,header_only=header_only)


def read_graph(c,pid,scope):
    row=c.execute(select(False)+' WHERE g.project_id=? AND g.scope=?',pid,scope).fetchone()
    require(row is not None,ERROR)
    _,meta,reader=decode(c,pid,row,header_only=False)
    return meta,reader
