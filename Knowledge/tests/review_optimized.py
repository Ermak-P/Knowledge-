"""J31: nullable review references in revision core; shared metadata once."""
from knowledge.shared.util import loads,require

CORE_COLUMNS=('project_id','id','revision','payload','digest','actor','created_at')
REVIEW_COLUMNS=('review_id','lifecycle','successor')
KEYED_COLUMNS=('review_key','lifecycle','successor')


def install_inline(c):
    c.execute("""
    CREATE TABLE kn.lab_review_inline_shared(
      project_id int NOT NULL,review_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
      reason nvarchar(max) NOT NULL,source nvarchar(max) NOT NULL CHECK(ISJSON(source)=1 OR source=N'null'),
      PRIMARY KEY(project_id,review_id),
      FOREIGN KEY(project_id,review_id) REFERENCES kn.review_batches(project_id,id));
    CREATE TABLE kn.lab_revision_inline(
      project_id int NOT NULL,id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,revision bigint NOT NULL,
      payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,actor int NULL,
      created_at datetime2 NOT NULL,review_id char(64) COLLATE Latin1_General_100_BIN2 NULL,
      lifecycle varchar(16) NULL,successor nvarchar(300) COLLATE Latin1_General_100_BIN2 NULL,
      PRIMARY KEY(project_id,id,revision),
      FOREIGN KEY(project_id,review_id) REFERENCES kn.lab_review_inline_shared(project_id,review_id),
      CHECK((review_id IS NULL AND lifecycle IS NULL AND successor IS NULL)
            OR (review_id IS NOT NULL AND lifecycle IS NOT NULL)));
    """)


def install_keyed(c):
    c.execute("""
    CREATE TABLE kn.lab_review_keyed_shared(
      project_id int NOT NULL,review_key int NOT NULL CHECK(review_key>0),
      review_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
      reason nvarchar(max) NOT NULL,source nvarchar(max) NOT NULL CHECK(ISJSON(source)=1 OR source=N'null'),
      PRIMARY KEY(project_id,review_key),UNIQUE(project_id,review_id),
      FOREIGN KEY(project_id,review_id) REFERENCES kn.review_batches(project_id,id));
    CREATE TABLE kn.lab_revision_keyed(
      project_id int NOT NULL,id nvarchar(300) COLLATE Latin1_General_100_BIN2 NOT NULL,revision bigint NOT NULL,
      payload nvarchar(max) NOT NULL CHECK(ISJSON(payload)=1),digest char(64) NOT NULL,actor int NULL,
      created_at datetime2 NOT NULL,review_key int NULL,
      lifecycle varchar(16) NULL,successor nvarchar(300) COLLATE Latin1_General_100_BIN2 NULL,
      PRIMARY KEY(project_id,id,revision),
      FOREIGN KEY(project_id,review_key) REFERENCES kn.lab_review_keyed_shared(project_id,review_key),
      CHECK((review_key IS NULL AND lifecycle IS NULL AND successor IS NULL)
            OR (review_key IS NOT NULL AND lifecycle IS NOT NULL)));
    """)


def review_keys(shared):
    """Deterministic experiment keys, separately allocated per project."""
    counts={};keys={}
    for pid,rid,*_ in sorted(shared):
        counts[pid]=counts.get(pid,0)+1
        require((pid,rid) not in keys,'review-prototype-conflict')
        keys[pid,rid]=counts[pid]
    return keys


def keyed_rows(rows,refs,keys):
    for row in inline_rows(rows,refs):
        rid=row[7]
        if rid is None:
            yield row
        else:
            require((row[0],rid) in keys,'review-prototype-invalid')
            yield (*row[:7],keys[row[0],rid],*row[8:])


def inline_rows(rows,refs):
    by_key={r[:3]:r[3:] for r in refs}
    require(len(by_key)==len(refs),'review-prototype-conflict')
    for row in rows:
        meta=by_key.pop(row[:3],None)
        require((meta is None)==(row[7] is None),'review-prototype-invalid')
        yield (*row[:7],*(meta or (None,None,None)))
    require(not by_key,'review-prototype-invalid')


def read_history(c,variant,pid,ident,*,limit=None,before=2**63-1):
    top='TOP (?) ' if limit is not None else ''
    params=([limit] if limit is not None else [])+[pid,ident,before]
    end=' WHERE r.project_id=? AND r.id=? AND r.revision<? ORDER BY r.revision DESC'
    verification=' LEFT JOIN kn.claim_verifications v ON v.project_id=r.project_id AND v.id=r.id AND v.record_revision=r.revision'
    fields='r.revision,r.payload,r.digest,r.actor,r.created_at,'
    base='SELECT '+top+fields
    if variant=='v8':
        sql=base+'r.review_metadata,v.source_identity,v.source_revision FROM kn.lab_revision_full r'+verification+end
        return [(*r[:5],loads(r[5]) if r[5] else None,*r[6:]) for r in c.execute(sql,*params)]
    if variant=='normalized':
        sql=(base+'l.review_id,l.lifecycle,l.successor,s.reason,s.source,v.source_identity,v.source_revision '
             'FROM kn.lab_revision_core r LEFT JOIN kn.lab_review_refs l ON l.project_id=r.project_id AND l.id=r.id AND l.revision=r.revision '
             'LEFT JOIN kn.lab_review_shared s ON s.project_id=l.project_id AND s.review_id=l.review_id')
    elif variant=='inline':
        sql=(base+'r.review_id,r.lifecycle,r.successor,s.reason,s.source,v.source_identity,v.source_revision '
             'FROM kn.lab_revision_inline r LEFT JOIN kn.lab_review_inline_shared s WITH (FORCESEEK) '
             'ON s.project_id=r.project_id AND s.review_id=r.review_id')
    elif variant=='keyed':
        sql=(base+'s.review_id,r.lifecycle,r.successor,s.reason,s.source,v.source_identity,v.source_revision,r.review_key '
             'FROM kn.lab_revision_keyed r LEFT JOIN kn.lab_review_keyed_shared s WITH (FORCESEEK) '
             'ON s.project_id=r.project_id AND s.review_key=r.review_key')
    else:raise ValueError('unknown revision layout')
    value=[]
    for r in c.execute(sql+verification+end,*params):
        if variant=='keyed':require((r[5] is None)==(r[12] is None),'review-prototype-integrity-failure')
        require(r[5] is None or (r[8] is not None and r[9] is not None),'review-prototype-integrity-failure')
        value.append((*r[:5],None if r[5] is None else dict(review_id=r[5],lifecycle=r[6],successor=r[7],reason=r[8],source=loads(r[9])),*r[10:12]))
    return value


def wire_batches(rows,max_bytes=4*1024*1024):
    """Bound transient parameter size, not SQL stored values."""
    from knowledge.shared.util import canonical_json
    parts=[];size=2
    for row in rows:
        encoded=canonical_json(row)
        weight=len(encoded.encode('utf-16-le'))+2
        if parts and size+weight>max_bytes:
            yield '['+','.join(parts)+']';parts=[];size=2
        parts.append(encoded);size+=weight
    if parts:yield '['+','.join(parts)+']'


_CORE_TYPES=('int','nvarchar(300)','bigint','nvarchar(max)','char(64)','int','datetime2(7)')
_SHARED_COLUMNS=('project_id','review_key','review_id','reason','source')
_SHARED_TYPES=('int','int','char(64)','nvarchar(max)','nvarchar(max)')


def insert_json_sql(table,columns,types):
    # All identifiers and SQL types are fixed internal declarations. JSON is
    # only a transient bound parameter. Every value is projected into the
    # same typed physical columns and constraints as the VALUES path.
    names=','.join('['+col+']' for col in columns)
    fields=','.join(f"[{col}] {kind} '$[{i}]'" for i,(col,kind) in enumerate(zip(columns,types)))
    return f'INSERT INTO kn.{table}({names}) SELECT {names} FROM OPENJSON(?) WITH ({fields});'


def wire_record(row):
    return (*row[:6],row[6].isoformat(),*row[7:])


def bulk_insert(c,variant,records,shared,refs,keys):
    if variant=='v8':
        sql=insert_json_sql('lab_revision_full',(*CORE_COLUMNS,'review_metadata'),(*_CORE_TYPES,'nvarchar(max)'))
        for batch in wire_batches(wire_record(r) for r in records):c.execute(sql,batch)
        return
    require(variant=='keyed','review-prototype-invalid')
    shared_sql=insert_json_sql('lab_review_keyed_shared',_SHARED_COLUMNS,_SHARED_TYPES)
    revision_sql=insert_json_sql('lab_revision_keyed',(*CORE_COLUMNS,*KEYED_COLUMNS),(*_CORE_TYPES,'int','varchar(16)','nvarchar(300)'))
    common=iter(wire_batches((p,keys[p,rid],rid,reason,source) for p,rid,reason,source in shared))
    # Combine the final shared insert and the first revisions in one round
    # trip. All shared parents are written before any revision references.
    pending=next(common,'[]')
    for batch in common:
        c.execute(shared_sql,pending);pending=batch
    revisions=iter(wire_batches(wire_record(r) for r in keyed_rows(records,refs,keys)))
    first=next(revisions,'[]')
    c.execute(shared_sql+revision_sql,pending,first)
    for batch in revisions:c.execute(revision_sql,batch)
