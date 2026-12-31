"""Lossless compact source-file metadata and minimal derived observations."""
from knowledge.shared.util import canonical_json, digest, loads, require

FIELDS=('primary_blob','hash','bytes','partition','analysis_status')
COLUMNS='primary_blob,content_hash,byte_count,partition_key,analysis_status'
ALIASES=('head_blob','working_blob','git_blob')
REASONS=('lexical extraction only; no Roslyn symbol resolution, preprocessor or runtime proof','invalid project XML','bounded content preview; source regions remain unanalyzed','inventory/content hash only; semantic extractor unavailable for this file type')
# Preserve absent vs null and any noncanonical aliases from historical imports.

def pack(entry):
    rest=dict(entry);flags=0
    values=[]
    for i,k in enumerate(FIELDS):
        if k in rest:
            flags|=1<<i
            values.append(rest.pop(k))
        else:values.append(None)
    for i,k in enumerate(ALIASES,5):
        if k in rest and 'primary_blob' in entry and rest[k]==entry['primary_blob']:
            flags|=1<<i;rest.pop(k)
    if rest.get('git_state')=='committed':
        flags|=256;rest.pop('git_state')
    if rest.get('analysis_reason') in REASONS:
        flags|=(1+REASONS.index(rest.pop('analysis_reason'))) << 9
    return canonical_json(rest),flags,*values


def unpack(raw,flags,*values):
    entry=loads(raw)
    for i,(k,v) in enumerate(zip(FIELDS,values)):
        if flags&(1<<i):entry[k]=v
    for i,k in enumerate(ALIASES,5):
        if flags&(1<<i):entry[k]=entry['primary_blob']
    if flags&256:entry['git_state']='committed'
    reason=flags>>9
    if reason:entry['analysis_reason']=REASONS[reason-1]
    return entry


def file_rows(c,pid,path_id=None):
    sql='SELECT f.path,f.payload,f.field_mask,f.primary_blob,f.content_hash,f.byte_count,p.path,f.analysis_status,f.partition_key,f.path_digest FROM kn.source_files f LEFT JOIN kn.source_partitions p ON p.project_id=f.project_id AND p.partition_key=f.partition_key WHERE f.project_id=?'
    args=[pid]
    if path_id is not None:sql+=' AND f.path_digest=?';args.append(path_id)
    result=[]
    for path,*row,key,path_hash in c.execute(sql,*args):
        require(digest(path)==path_hash and (key is None or row[5] is not None and bytes(key).hex()==digest(row[5])),'source-storage-integrity-failure')
        result.append((path,unpack(*row)))
    return result


def file_entry(c,pid,path):
    rows=file_rows(c,pid,digest(path))
    return rows[0][1] if rows and rows[0][0]==path else None


def register_partitions(c,pid,entries):
    paths={entry.get('partition') for entry in entries}-{None}
    for path in sorted(paths):
        key=bytes.fromhex(digest(path))
        prior=c.execute('SELECT path FROM kn.source_partitions WHERE project_id=? AND partition_key=?',pid,key).fetchone()
        if prior:require(prior[0]==path,'source-partition-hash-conflict')
        else:c.execute('INSERT INTO kn.source_partitions(project_id,partition_key,path) VALUES(?,?,?)',pid,key,path)


def write_file(c,pid,path,entry,exists):
    values=list(pack(entry))
    values[5]=bytes.fromhex(digest(values[5])) if values[5] is not None else None
    if exists:
        c.execute('UPDATE kn.source_files SET payload=?,field_mask=?,primary_blob=?,content_hash=?,byte_count=?,partition_key=?,analysis_status=? WHERE project_id=? AND path_digest=?',*values,pid,digest(path))
    else:
        c.execute('INSERT INTO kn.source_files(project_id,path_digest,path,payload,field_mask,'+COLUMNS+') VALUES(?,?,?,?,?,?,?,?,?,?)',pid,digest(path),path,*values)


def observation(item,path,entry):
    # These are regenerable derived lexical index records. Preserve all public
    # search fields and the uncertainty marker; source, hash live on the file.
    require(item['path']==path and item['content_hash']==entry.get('hash'),'source-index-file-mismatch')
    result={k:item[k] for k in ('line','statement','category')}
    result['unsupported']=bool(item.get('unsupported',False))
    return result


def proof_hash(item,path,hashed):
    return digest({**item,'path':path,'content_hash':hashed})
