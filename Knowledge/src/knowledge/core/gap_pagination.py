"""Disposable, version-bound diagnostics cursors, never knowledge authority.

No cursor stores a result or authorizes a skipped verification. Offsets select
a fresh bounded window in an identical dataset. A client can always restart.
"""
import hashlib
import re
from . import discovery_source as git, read_projection
from .project import safe_path
from .util import canonical_json, digest, KnowledgeError, require

VERSION=1
MAX_ARTIFACT_BYTES=64*1024*1024
CURSOR=re.compile(r'g1\.([0-9]{1,10})\.([0-9]{1,10})\.([a-f0-9]{64})')


def file_digest(path,limit):
    size=path.stat().st_size
    require(size<=limit,'gaps-cursor-artifact-budget')
    sha=hashlib.sha256()
    with path.open('rb') as stream:
        remaining=size
        while remaining:
            raw=stream.read(min(remaining,1024*1024))
            require(raw,'gaps-source-changed-during-read')
            remaining-=len(raw);sha.update(raw)
    require(path.stat().st_size==size,'gaps-source-changed-during-read')
    return sha.hexdigest()


def semantic_stamp(store):
    # The sidecar is disposable. Even an invalid sidecar must not suppress
    # the diagnostic that the graph is unavailable. Bind its bytes without
    # opening a SQLite connection or trusting its contents.
    try:
        path=safe_path(store.project.runtime.temp/'semantic-index-v1.sqlite3')
        files=[path,path.with_name(path.name+'-journal'),path.with_name(path.name+'-wal')]
        return [(p.name,file_digest(p,read_projection.MAX_LOGICAL_BYTES) if p.is_file() else 'absent')
                for p in map(safe_path,files)]
    except OSError:return 'unavailable'
    except KnowledgeError as error:
        if error.code in ('gaps-cursor-artifact-budget','gaps-source-changed-during-read'):raise
        return ['unavailable',error.code]


def source_stamp(store,evidence):
    # Primary evidence is read from the immutable Git tree, not a dirty
    # checkout. CR receipts are the only mutable external files on this path.
    artifacts=[];remaining=MAX_ARTIFACT_BYTES
    for path in sorted({e['source'] for e in evidence.values()
                        if e.get('provenance',{}).get('method')=='update-by-cr-v1'
                        and isinstance(e.get('source'),str)
                        and re.fullmatch(r'\.knowledge/update-cr/[a-f0-9]{32}/[a-f0-9]{64}\.json',e['source'])}):
        try:
            candidate=safe_path(store.project.root/path)
            if not candidate.is_file():artifacts.append((path,'missing'));continue
            size=candidate.stat().st_size
            if size>git.LIMIT:artifacts.append((path,'oversized',size));continue
            require(size<=remaining,'gaps-cursor-artifact-budget')
            with candidate.open('rb') as stream:raw=stream.read(size)
            require(len(raw)==size and candidate.stat().st_size==size,'gaps-source-changed-during-read')
            remaining-=len(raw);artifacts.append((path,hashlib.sha256(raw).hexdigest()))
        except OSError:artifacts.append((path,'unavailable'))
    return digest([git.primary_head(store.project.root)[:2],git.inventory_policy(store.project.root),semantic_stamp(store),artifacts])


def version(store,db,source,filters,window):
    raw=read_projection.logical_digest(db)
    require(raw is not None,'gaps-cursor-state-unavailable',{'next_action':'Narrow or repair the store before continuing the diagnostic traversal.'})
    # Exact logical raw storage (including all candidates, revisions and
    # schemas), except the two independently checked live-fetch telemetry keys.
    return digest([VERSION,store.project.identity,str(store.path),read_projection.release(),raw,source,filters,window])


def encode(stamp,start,row):
    return f'g1.{start}.{row}.{digest([stamp,start,row])}'


def decode(cursor,stamp):
    if cursor is None:return 0,0
    require(isinstance(cursor,str) and len(cursor)<=100,'invalid-gaps-cursor')
    match=CURSOR.fullmatch(cursor);require(match is not None,'invalid-gaps-cursor')
    start,row=map(int,match.groups()[:2])
    require(cursor==encode(stamp,start,row),'stale-gaps-cursor',
            {'next_action':'Restart knowledge_gaps without cursor; project, data, source or filters changed.'})
    return start,row


def result(info,rows,stamp,start,row,total,window,max_items,max_bytes):
    require(type(max_items) is int and 1<=max_items<=100 and type(max_bytes) is int and 256<=max_bytes<=1000000,'invalid-engineering-budget')
    require(row<=len(rows),'invalid-gaps-cursor')
    end=min(total,start+window)
    fresh_next=encode(stamp,end,0) if end<total else None
    def render(n):
        returned=rows[row:row+n];left=len(rows)-row-len(returned)
        return {**info,'gaps':returned,'matched_count':len(rows),'found_count':len(rows),
                'returned_count':len(returned),'remaining_gap_count':left,'gap_offset':row,
                'next_cursor':fresh_next,'details_cursor':encode(stamp,start,row+len(returned)) if left else None,
                'partial':bool(fresh_next or left)}
    # Include cursor/report overhead in the response byte budget, not just rows.
    for n in range(min(max_items,len(rows)-row),-1,-1):
        value=render(n)
        if len(canonical_json(value).encode())<=max_bytes:
            if n==0 and value['remaining_gap_count']:
                value['details_need_larger_budget']=True
                if len(canonical_json(value).encode())>max_bytes:break
            return value
    return {'ok':True,'result':'engineering-byte-budget','partial':True,'gaps':[]}
