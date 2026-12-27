"""K22: disposable, read-only three-layer view, never canonical claims."""
from pathlib import PurePosixPath
import hashlib
import os
import re
from . import discovery_source as git, engineering_records as er
from .project import safe_path
from .util import require, digest, KnowledgeError

MAX_PATHS=2000
MAX_FILE=512*1024
MAX_BYTES_READ=8*1024*1024
DECL=re.compile(r'\b(?:class|struct|interface|record(?:\s+struct)?|enum|delegate)\s+([A-Za-z_]\w*)')


def changes(root,*args):
    result=git.git_process(root,*args)
    require(result.returncode==0,'overlay-git-diff-failed')
    parts=result.stdout.decode('utf-8').split('\0')
    require(parts.pop()=='' and len(parts)%2==0,'overlay-invalid-diff')
    require(len(parts)//2<=MAX_PATHS,'overlay-path-budget')
    return {path:status for status,path in zip(parts[::2],parts[1::2])}


def index_entries(root,paths):
    # The status of a path is unchanged when its staged bytes or mode change.
    # Record every stage (including conflicts) for the observed changed paths.
    # Use one Git invocation without a potentially huge argv on Windows.
    if not paths:return {}
    result=git.git_process(root,'ls-files','--stage','-z')
    require(result.returncode==0,'overlay-index-unavailable')
    entries={};requested={path.encode('utf-8'):path for path in paths}
    for row in result.stdout.split(b'\0'):
        if not row:continue
        header,path=row.split(b'\t',1)
        if path not in requested:continue
        name=requested[path]
        mode,oid,stage=header.decode('ascii').split()
        require(er.revision(oid) and stage in ('0','1','2','3'),'overlay-invalid-index')
        entries.setdefault(name,[]).append({'mode':mode,'blob':oid,'stage':int(stage)})
    return entries


def layers(root):
    ref,base,_=git.primary_head(root)
    require(base,'overlay-primary-unavailable')
    head=git.git(root,'rev-parse','HEAD',required=True)
    branch=git.git(root,'symbolic-ref','--quiet','HEAD') or 'detached'
    index=changes(root,'diff','--cached','--name-status','-z','--no-renames',head,'--')
    fork=git.git(root,'merge-base',base,head,required=True)
    require(er.revision(fork),'overlay-merge-base-unavailable')
    feature=changes(root,'diff','--name-status','-z','--no-renames',fork,head,'--')
    primary_delta=changes(root,'diff','--name-status','-z','--no-renames',fork,base,'--')
    difference=changes(root,'diff','--name-status','-z','--no-renames',base,head,'--')
    dirty=changes(root,'diff','--name-status','-z','--no-renames','--')
    r=git.git_process(root,'ls-files','--others','--exclude-standard','-z')
    require(r.returncode==0,'overlay-untracked-unavailable')
    for p in r.stdout.decode('utf-8').split('\0'):
        if p:dirty.setdefault(p,'?')
    paths=set(feature)|set(primary_delta)|set(difference)|set(index)|set(dirty)
    require(len(paths)<=MAX_PATHS,'overlay-path-budget')
    return ref,base,head,branch,fork,feature,primary_delta,difference,index,dirty,index_entries(root,paths)


def eligible(p,policy):
    return er.path_valid(p) and not git._file_exclusion(p,policy) and not any(git._directory_exclusion(q.as_posix(),policy) for q in PurePosixPath(p).parents if q!=PurePosixPath('.'))


def tree_blobs(root,commit,paths):
    """Batch literal paths, with an argv cap safe for Windows CreateProcess."""
    found={};batch=[];size=0
    def read(items):
        if not items:return
        requested=set(items)
        r=git.git_process(root,'--literal-pathspecs','ls-tree','-z',commit,'--',*items)
        require(r.returncode==0,'overlay-tree-unavailable')
        for row in r.stdout.decode('utf-8').split('\0'):
            if not row:continue
            header,path=row.split('\t',1);mode,kind,oid=header.split()
            if path in requested and kind=='blob' and mode in ('100644','100755'):
                require(er.revision(oid),'overlay-invalid-tree-blob');found[path]=oid
    for path in paths:
        # Account for quoting and UTF-16 code units; leave command/root headroom.
        cost=len(path.encode('utf-16-le'))+8
        if batch and (size+cost>16000 or len(batch)>=128):
            read(batch);batch=[];size=0
        batch.append(path);size+=cost
    read(batch)
    return found


def tree_blob(root,commit,path):
    return tree_blobs(root,commit,[path]).get(path)


def file_stamp(info):
    return info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns


def read_current(root,path,remaining):
    used=0
    try:
        p=safe_path(root/path)
        if not p.exists():return {'state':'deleted'},0
        if not p.is_file():return {'state':'not-regular'},0
        original=p.stat();size=original.st_size
        if size>min(MAX_FILE,remaining):return {'state':'byte-budget'},0
        with p.open('rb') as f:
            if file_stamp(os.fstat(f.fileno()))!=file_stamp(original):return {'state':'changed-during-read'},0
            # Never read a budget+1 sentinel: account for every physical byte
            # even on a racing file; fstat detects growth/truncation.
            raw=f.read(size);used=len(raw)
            if used!=size or file_stamp(os.fstat(f.fileno()))!=file_stamp(original):
                return {'state':'changed-during-read'},used
        safe_path(p)
        if file_stamp(p.stat())!=file_stamp(original):return {'state':'changed-during-read'},used
        value={'state':'observed','content_hash':'sha256:'+hashlib.sha256(raw).hexdigest(),'bytes':used}
        # Only bounded lexical identifiers, not raw diffs or secret-bearing configuration.
        if path.casefold().endswith('.cs'):
            try:value['lexical_type_hints']=sorted(set(DECL.findall(raw.decode('utf-8-sig'))))[:64]
            except UnicodeError:value['lexical_type_hints']=[]
        return value,used
    except (OSError,KnowledgeError):return {'state':'unavailable'},used


def overlay(store,query='',*,max_items=20,max_bytes=16000):
    require(isinstance(query,str) and len(query)<=1024,'invalid-overlay-query')
    if not store.path.is_file():return {'ok':True,'result':'knowledge-absent','partial':True,'changes':[]}
    root=store.project.root
    # Guard project identity even though the overlay is ephemeral.
    with store.canonical_connection() as db:
        initial=layers(root);ref,base,head,branch,fork,feature,primary_delta,difference,index,dirty,staged_entries=initial
        policy=git.inventory_policy(root);paths=sorted(set(feature)|set(primary_delta)|set(difference)|set(index)|set(dirty))
        allowed=[p for p in paths if eligible(p,policy)];rows=[];remaining=MAX_BYTES_READ
        q=query.casefold();observations={}
        if q:allowed.sort(key=lambda p:(q not in p.casefold(),p))
        # Scope query by exact path/name or lexical declaration. Never promote
        # lexical hints to symbols/claims. Bound all IO even on large branches.
        for path in allowed:
            if len(observations)>=128:break
            current,used=read_current(root,path,remaining);remaining-=used
            if current['state']=='changed-during-read':return {'ok':True,'result':'overlay-changed-during-read','partial':True,'changes':[]}
            observations[path]=current
            if q and q not in path.casefold() and not any(q in n.casefold() for n in current.get('lexical_type_hints',[])):continue
            if len(rows)>=max_items+1:continue
            rows.append({'path':path,
                         'feature_change':feature.get(path),'primary_since_fork':primary_delta.get(path),'head_vs_primary':difference.get(path),'staged_change':index.get(path),'working_change':dirty.get(path),
                         'index_entries':staged_entries.get(path,[]),'worktree':current,'authority':'temporary-worktree-observation','primary_claims_may_not_apply':True})
        selected_paths=[row['path'] for row in rows]
        primary_blobs=tree_blobs(root,base,selected_paths)
        head_blobs=primary_blobs if head==base else tree_blobs(root,head,selected_paths)
        for row in rows:
            row.update(primary_blob=primary_blobs.get(row['path']),head_blob=head_blobs.get(row['path']))
        # Re-read observed bytes before publishing (clean status alone does not
        # detect edits to an already dirty file). No cache survives a query.
        verification_remaining=MAX_BYTES_READ
        for path,value in observations.items():
            if value['state']=='byte-budget':continue
            # The second pass can never allocate more than the observed size.
            # For deleted/unavailable paths, also detect a new regular file.
            limit=min(verification_remaining,value.get('bytes',0))
            current,used=read_current(root,path,limit);verification_remaining-=used
            if current!=value:
                return {'ok':True,'result':'overlay-changed-during-read','partial':True,'changes':[]}
        if initial!=layers(root) or policy!=git.inventory_policy(root) or (ref,base)!=git.primary_head(root)[:2] or head!=git.git(root,'rev-parse','HEAD',required=True) or branch!=(git.git(root,'symbolic-ref','--quiet','HEAD') or 'detached'):
            return {'ok':True,'result':'overlay-changed-during-read','partial':True,'changes':[]}
        info={'ok':True,'result':'feature-overlay','primary_ref':ref,'primary_revision':base,'head_revision':head,'branch':branch,'merge_base':fork,
              'fingerprint':digest([initial,observations]),'scope':'local-remote-tracking-and-worktree','canonical_writes':False,
              'feature_count':len(feature),'primary_since_fork_count':len(primary_delta),'head_vs_primary_count':len(difference),'staged_count':len(index),'working_count':len(dirty),'excluded_count':len(paths)-len(allowed),
              'unexamined_count':len(allowed)-len(observations),'read_budget_bytes':MAX_BYTES_READ,'read_bytes':MAX_BYTES_READ-remaining,
              'verification_read_bytes':MAX_BYTES_READ-verification_remaining,'budget_skipped_count':sum(x['state']=='byte-budget' for x in observations.values()),'partial':len(allowed)>len(observations) or any(x['state'] not in ('observed','deleted') for x in observations.values()),
              'absence_not_proven':True,'note':'Primary facts describe primary only; feature and dirty observations are temporary. Query again after edits, branch switch, rollback or compaction.'}
        return er.bounded(info,'changes',rows,max_items,max_bytes)
