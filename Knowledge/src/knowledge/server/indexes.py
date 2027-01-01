"""Transactional inverted indexes and graph neighborhood reads for SQL Server.

All identifiers are bound parameters. Search indexes are derived from canonical
records, installed atomically, and maintained with publication.
"""
import re
from knowledge.shared.util import canonical_json, digest, loads, require
from knowledge.shared.record_schema import empty
from .domain import links, merged_records, bounded_text, integer
from . import retrieval_diagnostics as rd

BATCH=100
MAX_TERMS=128
CANDIDATE_LIMIT=250


def chunks(values,size=BATCH):
    values=list(values)
    for start in range(0,len(values),size):
        yield values[start:start+size]


def placeholders(n):
    return ','.join('?' for _ in range(n))


def insert_rows(c, table, columns, rows, *, max_bytes=4*1024*1024):
    # Explicit table/column names come exclusively from internal callers.
    # Stay below SQL Server's 2100-parameter and 1000-row VALUES limits.
    batch=[];size=0
    def flush():
        if batch:
            expression=','.join('('+placeholders(len(columns))+')' for _ in batch)
            c.execute('INSERT INTO kn.'+table+'('+','.join(columns)+') VALUES '+expression,
                      *(value for item in batch for value in item))
            batch.clear()
    cap=min(1000,2000//len(columns),BATCH)
    for row in rows:
        weight=sum(max(len(v.encode('utf-8')),len(v.encode('utf-16-le'))) if isinstance(v,str) else len(v) if isinstance(v,bytes) else 32 for v in row)
        if len(batch)>=cap or size+weight>max_bytes:
            flush();size=0
        batch.append(row);size+=weight
    flush()


def terms(text):
    return sorted({digest(word) for word in re.findall(r'\w+',text.casefold())})


def query_terms(task):
    return terms(task)[:MAX_TERMS]


def update_claim_indexes(c,pid,records):
    records=list(records)
    for ids in chunks([r['id'] for r in records]):
        for table in ('claim_terms','claim_statements'):
            c.execute('DELETE FROM kn.'+table+' WHERE project_id=? AND id IN ('+placeholders(len(ids))+')',pid,*ids)
    insert_rows(c,'claim_statements',('project_id','id','statement_digest'),
                ((pid,r['id'],digest(r['statement'])) for r in records))
    insert_rows(c,'claim_terms',('project_id','term','id'),
                ((pid,bytes.fromhex(t),r['id']) for r in records for t in terms(r['statement'])))


def clear_source_indexes(c,pid,path_ids):
    for ids in chunks(path_ids):
        for table in ('source_terms','source_observations'):
            c.execute('DELETE FROM kn.'+table+' WHERE project_id=? AND path_digest IN ('+placeholders(len(ids))+')',pid,*ids)


def clear_source_index(c,pid,path_id):
    clear_source_indexes(c,pid,[path_id])


def insert_source_indexes(c,pid,files):
    """Files already exist. Insert parent observations before term rows."""
    from .source_storage import observation,proof_hash
    files=list(files)
    def data():
        for path_id,path,entry,observations in files:
            for i,item in enumerate(observations):
                value=observation(item,path,entry)
                yield pid,path_id,i,value['line'],value['statement'],value['category'],int(value['unsupported']),proof_hash(value,path,entry['hash'])
    insert_rows(c,'source_observations',('project_id','path_digest','ordinal','line','statement','category','unsupported','digest'),data())
    insert_rows(c,'source_terms',('project_id','term','path_digest','ordinal'),
                ((pid,bytes.fromhex(t),path_id,i) for path_id,_,_,observations in files for i,item in enumerate(observations) for t in terms(item['statement'])))


def insert_source_index(c,pid,path_id,observations,*,path,entry):
    insert_source_indexes(c,pid,[(path_id,path,entry,list(observations))])


def claim_candidates(c,pid,task,include_unconfirmed,source=None,paths=()):
    ts=[bytes.fromhex(t) for t in query_terms(task)]
    if not ts and not paths:return []
    condition='';verification=()
    if not include_unconfirmed:
        if not source or source.get('state')!='captured':return []
        condition=" AND r.status='CONFIRMED' AND EXISTS (SELECT 1 FROM kn.claim_verifications v WHERE v.project_id=r.project_id AND v.id=r.id AND v.record_revision=r.revision AND v.source_identity=?)"
        verification=(source['identity'],)
    # Rank indexed lexical IDs and exact evidence-path hints. Only selected
    # record/evidence payloads are materialized.
    if paths:
        selections=[];args=[]
        if ts:
            selections.append('SELECT id,COUNT_BIG(*) AS score FROM kn.claim_terms WHERE project_id=? AND term IN ('+placeholders(len(ts))+') GROUP BY id');args.extend((pid,*ts))
        selections.append("SELECT l.source_id,COUNT_BIG(*)+128 AS score FROM kn.evidence_paths e JOIN kn.record_links l ON l.project_id=e.project_id AND l.target_id=e.id AND l.relation='evidence' WHERE e.project_id=? AND e.path_digest IN ("+placeholders(len(paths))+') GROUP BY l.source_id');args.extend((pid,*(digest(p) for p in paths)))
        rows=c.execute('SELECT TOP (?) t.id,SUM(t.score) score FROM ('+' UNION ALL '.join(selections)+") t JOIN kn.records r ON r.project_id=? AND r.id=t.id WHERE r.lifecycle='active'"+condition+' GROUP BY t.id ORDER BY score DESC,t.id',CANDIDATE_LIMIT,*args,pid,*verification).fetchall()
    else:
        rows=c.execute('SELECT TOP (?) t.id,COUNT_BIG(*) AS score FROM kn.claim_terms t '
            'JOIN kn.records r ON r.project_id=t.project_id AND r.id=t.id '
            'WHERE t.project_id=? AND r.lifecycle=\'active\' AND t.term IN ('+placeholders(len(ts))+')'+condition+
            ' GROUP BY t.id ORDER BY score DESC,t.id',CANDIDATE_LIMIT,pid,*ts,*verification).fetchall()
    return [row[0] for row in rows]


def record_subset(c,pid,ids,*,active=False):
    records=empty();states={};revs={}
    for part in chunks(sorted(set(ids))):
        for identifier,kind,raw,hashed,state,successor,revision in c.execute(
            'SELECT id,kind,payload,digest,lifecycle,successor,revision FROM kn.records_data WHERE project_id=? AND id IN ('+placeholders(len(part))+')'+(" AND lifecycle='active'" if active else ''),pid,*part):
            record=loads(raw)
            require(record.get('id')==identifier and digest(record)==hashed,'record-integrity-failure')
            records[kind].append(record)
            states[identifier]={'lifecycle':state,'successor':successor};revs[identifier]=revision
    return records,states,revs


def context_subset(c,pid,task,include_unconfirmed,source=None,paths=(),*,diagnose=False):
    ids=claim_candidates(c,pid,task,include_unconfirmed,source,paths)
    records,_,_=record_subset(c,pid,ids,active=True)
    evidence_ids={e for claim in records['claims'] for e in claim['evidence']}
    evidence,_,_=record_subset(c,pid,evidence_ids,active=True)
    records['evidence']=evidence['evidence']
    observed=rd.active.get()
    if observed is not None:
        rd.count('sql_candidates',len(ids))
        if not ids:rd.count('no_sql_candidate')
        if not include_unconfirmed:rd.count('sql_authority_filter_active')
        if not include_unconfirmed and (not source or source.get('state')!='captured'):
            rd.count('sql_authority_scope_unavailable')
        elif diagnose and not include_unconfirmed and not ids:
            # One bounded, explicitly requested probe. Never return advisory
            # IDs to the client or alter the selected candidate set.
            rd.count('sql_authority_probe')
            if claim_candidates(c,pid,task,True,source,paths):
                rd.count('sql_authority_probe_match')
        if observed.private:
            claims={r['id']:r for r in records['claims']}
            proofs={r['id']:r for r in records['evidence']}
            rd.private_record('candidates',[{'claim':claims[i],'evidence':[proofs[e] for e in claims[i]['evidence'] if e in proofs]}
                                           for i in ids if i in claims])
    return records,len(ids)==CANDIDATE_LIMIT


def source_matches(c,pid,task,limit):
    ts=[bytes.fromhex(t) for t in query_terms(task)]
    if not ts:return []
    rows=c.execute('SELECT TOP (?) f.path,f.content_hash,o.line,o.statement,o.category,o.unsupported,o.digest FROM '
        '(SELECT t.path_digest,t.ordinal,COUNT_BIG(*) score FROM kn.source_terms t '
        'WHERE t.project_id=? AND t.term IN ('+placeholders(len(ts))+') GROUP BY t.path_digest,t.ordinal) s '
        'JOIN kn.source_observations o ON o.project_id=? AND o.path_digest=s.path_digest AND o.ordinal=s.ordinal '
        'JOIN kn.source_files f ON f.project_id=o.project_id AND f.path_digest=o.path_digest '
        'ORDER BY s.score DESC,s.path_digest,s.ordinal',limit,pid,*ts,pid).fetchall()
    from .source_storage import proof_hash
    matches=[]
    for path,hashed,line,statement,category,unsupported,checksum in rows:
        item=dict(line=line,statement=statement,category=category,unsupported=bool(unsupported))
        require(proof_hash(item,path,hashed)==checksum,'source-index-integrity-failure')
        matches.append(dict(path=path,content_hash=hashed,line=line,statement=statement,category=category))
    return matches


def affected_records(c,pid,patch):
    # Every graph constraint is local to a weakly connected component,
    # except globally unique active claim statements (checked separately).
    # Include both old and newly introduced edges, including successors.
    changed={r['id'] for group in patch for r in patch[group]}
    seeds=changed|{target for group in patch for r in patch[group] for target,_ in links(group,r)}
    existing,states,revisions=graph_neighborhood(c,pid,seeds)
    merged_records(existing,patch,states)
    for claim in patch['claims']:
        for identifier, in c.execute('SELECT s.id FROM kn.claim_statements s JOIN kn.records r ON r.project_id=s.project_id AND r.id=s.id '
            "WHERE s.project_id=? AND s.statement_digest=? AND r.lifecycle='active'",pid,digest(claim['statement'])):
            require(identifier in changed,'duplicate-statement')
    return existing,revisions


def graph_neighborhood(c,pid,seeds):
    seen=set();frontier=set(seeds)
    while frontier:
        part=sorted(frontier)[:BATCH]
        frontier.difference_update(part);seen.update(part)
        marks=placeholders(len(part))
        rows=c.execute('SELECT source_id,target_id FROM kn.record_links WHERE project_id=? AND source_id IN ('+marks+') '
            'UNION SELECT source_id,target_id FROM kn.record_links WHERE project_id=? AND target_id IN ('+marks+')',pid,*part,pid,*part)
        frontier.update(i for row in rows for i in row if i not in seen)
    existing,states,revisions=record_subset(c,pid,seen)
    return existing,states,revisions


def update_evidence_paths(c,pid,records):
    records=list(records)
    for ids in chunks([r['id'] for r in records]):
        c.execute('DELETE FROM kn.evidence_paths WHERE project_id=? AND id IN ('+placeholders(len(ids))+')',pid,*ids)
    insert_rows(c,'evidence_paths',('project_id','id','path_digest'),((pid,r['id'],digest(r['source'])) for r in records if isinstance(r['source'],str)))
