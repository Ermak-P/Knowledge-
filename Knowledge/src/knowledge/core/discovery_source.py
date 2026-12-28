"""Git inventory and bounded lexical .NET observations. Source is data."""
import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from .util import digest, require, KnowledgeError
from .runtime_paths import DIRECTORY as RUNTIME_DIR
from . import source_reader

VERSION='dotnet-lexical-v3'
EXCLUDED={'.git','.knowledge','.ai','.venv','.local','node_modules','vendor','packages','bin','obj','dist','build','.vs','TestResults'}
SUFFIXES={'.cs','.csproj','.props','.targets','.sln','.json','.jsonc','.md','.yaml','.yml','.xml','.config'}
LIMIT=512000


def has_git(root):
    root=Path(root).absolute()
    # Sandboxed workspaces can expose empty .git mount placeholders. They are
    # not repository metadata and must not disable filesystem-only capture.
    return any((p/'.git').is_file() or (p/'.git/HEAD').is_file() for p in (root,*root.parents))


def git_process(root,*args,input=None):
    command=['git','-c','core.fsmonitor=false','-C',str(root),*args]
    # A Git subprocess must never inherit an MCP named-pipe input. Regular
    # output files also avoid communicate() waiting forever on inherited pipes
    # after a Windows wrapper has timed out and been terminated.
    with tempfile.TemporaryFile() as incoming,tempfile.TemporaryFile() as output,tempfile.TemporaryFile() as errors:
        if input is not None:incoming.write(input);incoming.seek(0)
        try:
            process=subprocess.Popen(command,stdin=incoming if input is not None else subprocess.DEVNULL,stdout=output,stderr=errors,env={**os.environ,'GIT_OPTIONAL_LOCKS':'0','GIT_TERMINAL_PROMPT':'0'})
        except FileNotFoundError as e:raise KnowledgeError('git-unavailable-for-existing-checkout') from e
        try:process.wait(timeout=15)
        except subprocess.TimeoutExpired as e:
            process.kill();process.wait(timeout=3);raise KnowledgeError('git-operation-timeout') from e
        output.seek(0);errors.seek(0);stdout=output.read(16*1024*1024+1);stderr=errors.read(1024*1024+1)
        require(len(stdout)<=16*1024*1024 and len(stderr)<=1024*1024,'git-output-too-large')
        return subprocess.CompletedProcess(command,process.returncode,stdout,stderr)


def git(root,*args,required=False):
    if not has_git(root):
        require(not required,'invalid-git-range-or-checkout');return None
    p=git_process(root,*args)
    if required:require(p.returncode==0,'invalid-git-range-or-checkout')
    return p.stdout.decode('utf-8','replace').strip() if p.returncode==0 else None


def git_blob(data,algorithm):
    return hashlib.new(algorithm,b'blob '+str(len(data)).encode()+b'\0'+data).hexdigest()


def base_source_matches(data,observation,snapshot):
    """Compare a Git blob and prior raw evidence without mixing hash domains."""
    hashed=lambda b:'sha256:'+hashlib.sha256(b).hexdigest()
    if hashed(data)==observation['content_hash']:return True
    entry=snapshot['files'].get(observation['path'],{})
    head=entry.get('head_blob')
    if entry.get('hash')!=observation['content_hash'] or not head:return False
    if git_blob(data,'sha256' if len(head)==64 else 'sha1')!=head:return False
    # This also recovers prior-release CRLF evidence, which retained its raw
    # digest and HEAD identity but had no explicit normalized working blob.
    return b'\r' not in data and hashed(data.replace(b'\n',b'\r\n'))==observation['content_hash']


def _partition(files):
    # Resolve nearest projects by lexical directory ancestry. The old nested
    # scan compared every source with every project, repeatedly constructing
    # Paths, which becomes quadratic in large multi-project repositories.
    projects_by_directory={}
    for path in files:
        if path.endswith('.csproj'):
            projects_by_directory.setdefault(Path(path).parent,[]).append(path)
    for projects in projects_by_directory.values():
        projects.sort()
    nearest_by_directory={}
    for p,item in files.items():
        directory=Path(p).parent
        if directory not in nearest_by_directory:
            nearest_by_directory[directory]=next((projects_by_directory[parent] for parent in (directory,*directory.parents)
                                                   if parent in projects_by_directory),[])
        nearest=nearest_by_directory[directory]
        if nearest:
            is_project=p.endswith('.csproj')
            item['partition']=p if is_project else nearest[0]
            item['partition_ambiguous']=not is_project and len(nearest)>1

def _file_exclusion(relative,config):
    path=PurePosixPath(relative);suffix=path.suffix.lower()
    rule=source_reader.exclusion(relative,config)
    if rule:return rule
    if suffix not in SUFFIXES or re.search(r'(?i)(secret|credential|\.env|\.g\.cs|\.designer\.cs)',path.name):
        return {'reason':'EXCLUDED_GENERATED' if suffix in SUFFIXES else 'EXCLUDED_BINARY','rule':'default-extension/generated/credential-filter'}
    return None


def _directory_exclusion(relative,config):
    name=PurePosixPath(relative).name
    rule=source_reader.exclusion(relative+'/',config)
    included=any(source_reader.matches(relative+'/',pattern) or pattern.startswith(relative+'/') for pattern in config['include'])
    administrative=name.casefold() in {'.git',RUNTIME_DIR,'.ai','.venv','.local','.harness','.maintenance'}
    if administrative or ((name in EXCLUDED or name.startswith('.')) and not included):
        return rule or {'reason':'EXCLUDED_GENERATED','rule':'default-directory-filter'}
    return rule


def _project_scope(root,relative,entry,config,raw=None):
    if Path(relative).suffix.lower() not in ('.csproj','.props','.targets'):return
    try:
        text,_=source_reader.read(root,relative,entry,config,raw=raw)
        project_xml=ET.fromstring(text)
        custom=any(tag in ('Import','EnableDefaultCompileItems') or (tag=='Compile' and 'Include' in node.attrib)
                   for node in project_xml.iter() for tag in (node.tag.rsplit('}',1)[-1],))
        sdk=project_xml.attrib.get('Sdk','')
        if custom or (relative.lower().endswith('.csproj') and not sdk.startswith('Microsoft.NET.Sdk')):
            entry['negative_scope_reason']='custom source inclusion/import/SDK requires manual coverage validation'
    except (ET.ParseError,KnowledgeError,UnicodeError):entry['negative_scope_reason']='unverifiable project/source-inclusion XML'


def inventory_policy(root):
    return {**source_reader.policy(root,LIMIT),'excluded_dirs':sorted(EXCLUDED),'suffixes':sorted(SUFFIXES)}


def primary_head(root,refresh=False,*,binding=None,expected_remote=None):
    """Fetch into an isolated ref; advance the tracked ref only after validation."""
    ref=git(root,'symbolic-ref','--quiet','refs/remotes/origin/HEAD')
    prefix='refs/remotes/origin/'
    if not ref or not ref.startswith(prefix) or ref==prefix+'HEAD':
        require(binding is None or not binding.get('primary',True),'repository-primary-unavailable')
        if binding is not None:
            from .repository_binding import verify
            verify(root,binding)
        return None,None,'primary-branch-unavailable'
    revision=git(root,'rev-parse','--verify',ref+'^{commit}')
    state='cached'
    if refresh:
        import uuid
        from .repository_binding import verify
        if binding is not None:
            verify(root,binding,revision,allow_remote_change=True)
        staged='refs/knowledge/fetch/'+uuid.uuid4().hex
        try:
            try:
                result=git_process(root,'fetch','--refmap=','--no-tags','--no-recurse-submodules',
                                   '--no-write-fetch-head','origin','+refs/heads/'+ref[len(prefix):]+':'+staged)
                if result.returncode==0:
                    incoming=git(root,'rev-parse','--verify',staged+'^{commit}',required=True)
                    verify(root,binding,incoming,allow_remote_change=True)
                    if expected_remote is not None:
                        from .repository_binding import remote_key, check_history
                        require(remote_key(root)==expected_remote,'repository-remote-changed-during-fetch')
                        if revision:check_history(root,revision,incoming,primary=True)
                    require(git_process(root,'update-ref',ref,incoming,revision or '0'*len(incoming)).returncode==0,
                            'repository-ref-changed-during-fetch')
                    revision=incoming
                    state='fetched'
            except KnowledgeError as error:
                if error.code!='git-operation-timeout':raise
        finally:
            git_process(root,'update-ref','-d',staged)
        if state=='cached':
            from .repository_binding import remote_key
            require(binding is None or binding['remote'] is not None or not remote_key(root),
                    'repository-remote-unverified')
            verify(root,binding,revision)
    return ref,revision,state if revision else 'primary-branch-unavailable'


# Bounded raw Git objects, never checkout filters, symlinks or a working tree.
# The shared Git subprocess already enforces a 16 MiB output ceiling.
PRIMARY_BLOB_LIMIT=12*1024*1024


def primary_blobs(root,entries):
    items=list(entries.items());offset=0
    while offset<len(items):
        end=offset;size=0
        while end<len(items) and end-offset<512:
            entry=items[end][1];length=entry['bytes']
            require(type(length) is int and 0<=length<=PRIMARY_BLOB_LIMIT,'invalid-primary-blob-size')
            if end>offset and size+length>PRIMARY_BLOB_LIMIT:break
            size+=length;end+=1
        batch=items[offset:end];offset=end
        request=b''.join(entry['primary_blob'].encode('ascii')+b'\n' for _,entry in batch)
        result=git_process(root,'cat-file','--batch',input=request)
        require(result.returncode==0,'primary-blob-unavailable')
        cursor=0
        for path,entry in batch:
            boundary=result.stdout.find(b'\n',cursor)
            require(boundary>=cursor,'invalid-primary-blob-response')
            header=result.stdout[cursor:boundary].decode('ascii').split()
            oid=entry['primary_blob'];length=entry['bytes'];cursor=boundary+1
            require(header==[oid,'blob',str(length)] and result.stdout[cursor+length:cursor+length+1]==b'\n','invalid-primary-blob-response')
            raw=result.stdout[cursor:cursor+length];cursor+=length+1
            require(git_blob(raw,'sha256' if len(oid)==64 else 'sha1')==oid,'corrupt-primary-blob')
            yield path,raw
        require(cursor==len(result.stdout),'invalid-primary-blob-response')


def primary_inventory(root,ref,revision,previous=None,*,listing=None):
    root=Path(root);config=inventory_policy(root);files={};excluded={}
    old=previous['files'] if previous and previous['policy']==config else {}
    if listing is None:
        result=git_process(root,'ls-tree','-r','-z','-l',revision)
        require(result.returncode==0,'primary-tree-unavailable')
        listing=result.stdout
    needed={}
    for row in listing.decode('utf-8').split('\0'):
        if not row:continue
        meta,relative=row.split('\t',1);mode,kind,oid,length=meta.split()
        path=PurePosixPath(relative)
        require(not path.is_absolute() and '..' not in path.parts and '\\' not in relative,'invalid-primary-tree-path')
        blocked_parent=False
        for parent in reversed(path.parents):
            if parent==PurePosixPath('.'):continue
            directory=parent.as_posix()
            if directory in excluded or (rule:=_directory_exclusion(directory,config)):
                if directory not in excluded:excluded[directory]={'path':directory,'status':'excluded','kind':'directory',**rule}
                blocked_parent=True;break
        if blocked_parent:continue
        rule=_file_exclusion(relative,config)
        if mode not in ('100644','100755') or kind!='blob':
            rule={'reason':'linked or non-regular Git object','rule':'non-regular-git-object'}
        if rule:
            excluded[relative]={'path':relative,'status':'excluded','kind':'file',**rule};continue
        length=int(length)
        require(re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}',oid) is not None,'invalid-primary-blob')
        entry={'primary_blob':oid,'head_blob':oid,'working_blob':oid,'git_blob':oid,'git_state':'committed',
               'bytes':length,'partition':'.'}
        if length>min(config['max_hash_bytes'],PRIMARY_BLOB_LIMIT):
            entry.update(hash=None,status='blocked',reason='FILE_TOO_LARGE',reason_code='FILE_TOO_LARGE',stage='inventory',
                         retry_eligible=False,limit_bytes=min(config['max_hash_bytes'],PRIMARY_BLOB_LIMIT))
        elif relative in old and old[relative].get('primary_blob')==oid:
            entry={**old[relative],**entry};entry.pop('partition_ambiguous',None)
        else:
            needed[relative]=entry
        files[relative]=entry
    for relative,raw in primary_blobs(root,needed):
        entry=files[relative]
        entry.update(hash='sha256:'+hashlib.sha256(raw).hexdigest(),status='not-analyzed')
        source_reader._classify(entry,raw[:4096],relative,config)
        _project_scope(root,relative,entry,config,raw)
    _partition(files)
    core={'index_blobs':{},'policy':config,'extractor':VERSION,'files':{p:{k:v for k,v in entry.items() if k!='status'} for p,entry in sorted(files.items())},
          'exclusions':sorted(excluded.values(),key=lambda x:x['path']),'revision':revision,'dirty':[],'primary_ref':ref}
    return {'identity':digest(core),**core,'files':files,'delta':None,'snapshot_kind':'primary-commit'}


def primary_current(root,snapshot):
    ref,revision,_=primary_head(root)
    return (snapshot.get('snapshot_kind')=='primary-commit' and snapshot.get('primary_ref')==ref
            and revision is not None and snapshot['revision']==revision and snapshot['policy']==inventory_policy(root))


def inventory(root,base=None,head=None,*,lf_hashes=None):
    root=Path(root); files={}; excluded=[];errors=[];repo=has_git(root);blobs={};lf_blobs={}
    config=source_reader.policy(root,LIMIT)
    def gap(error,phase='enumerate'):
        path=Path(error.filename) if error.filename else root
        try:relative=path.relative_to(root).as_posix()
        except ValueError:relative='.'
        value={'path':relative,'phase':phase,'stage':phase,'errno':error.errno,'scope':'.','reason':'included source unavailable; negative proof blocked',
               'reason_code':'ACCESS_DENIED' if isinstance(error,PermissionError) else 'UNREADABLE','retry_eligible':False}
        if value not in errors:errors.append(value)
    object_format=git(root,'rev-parse','--show-object-format',required=True) if repo else None
    require(not repo or object_format in ('sha1','sha256'),'unsupported-git-object-format')
    for folder,dirs,names in os.walk(root,followlinks=False,onerror=gap):
        parent=Path(folder)
        for name in list(dirs):
            p=parent/name
            relative=p.relative_to(root).as_posix()
            rule=_directory_exclusion(relative,config)
            try:excluded_dir=p.is_symlink() or p.is_junction()
            except OSError as error:
                gap(error,'inspect-directory');dirs.remove(name);continue
            if excluded_dir or rule:
                excluded.append({'path':relative,'status':'excluded','kind':'directory',
                                 **(rule or {'reason':'EXCLUDED_GENERATED','rule':'default-directory-filter'})})
                dirs.remove(name)
        for name in names:
            p=parent/name; rel=p.relative_to(root).as_posix();suffix=p.suffix.lower()
            rule=_file_exclusion(rel,config)
            if rule:
                excluded.append({'path':rel,'status':'excluded','kind':'file',**rule});continue
            try:
                if p.is_symlink():
                    excluded.append({'path':rel,'status':'excluded','reason':'linked file'});continue
                item=source_reader.fingerprint(p,config,object_format,relative=rel,classify=True,lf_hashes=lf_hashes)
                blobs[rel]=item.pop('working_blob',None);lf_blobs[rel]=item.pop('lf_blob',None)
                files[rel]={**item,'partition':'.'}
                _project_scope(root,rel,files[rel],config)
            except (KnowledgeError,OSError) as error:
                # Source-change/integrity failures still abort; unsafe paths and
                # unreadable files remain explicit coverage gaps.
                if isinstance(error,KnowledgeError):
                    if error.code not in ('unsafe-filesystem-object','linked-path','unsupported-windows-path'):raise
                    details={'reason':error.code,'reason_code':'UNSAFE_PATH'}
                else:
                    code='ACCESS_DENIED' if isinstance(error,PermissionError) else 'UNREADABLE'
                    details={'reason':code,'reason_code':code,'errno':error.errno}
                files[rel]={'hash':None,'status':'blocked','partition':'.',**details,'stage':'inventory',
                            'retry_eligible':False,'exception':type(error).__name__}
    _partition(files)
    revision=git(root,'rev-parse','--verify','HEAD')
    delta=None
    if base or head:
        require(base is not None and head is not None,'base-and-head-required')
        b=git(root,'rev-parse','--verify',base+'^{commit}',required=True);h=git(root,'rev-parse','--verify',head+'^{commit}',required=True)
        require(h==revision,'checkout-requested-head-first')
        git(root,'merge-base','--is-ancestor',b,h,required=True)
        delta={'base':b,'head':h,'committed':git(root,'diff','--name-status','-M',b,h,required=True)}
    dirty=[];index_blobs={}
    if repo:
        dirty_raw=git_process(root,'status','--porcelain=v1','-z','--untracked-files=all')
        require(dirty_raw.returncode==0,'invalid-git-range-or-checkout')
        fields=iter(dirty_raw.stdout.decode('utf-8','replace').split('\0'))
        for item in fields:
            if len(item)<4:continue
            status=item[:2];path=item[3:]
            original=next(fields) if 'R' in status or 'C' in status else None
            if path not in files:
                if status.strip()!='D':continue
                deleted=Path(path)
                if deleted.suffix not in SUFFIXES or any(p in EXCLUDED or p.startswith('.') for p in deleted.parts):continue
            dirty.append({'path':path,'status':status,'original':original})
        index_raw=git_process(root,'ls-files','--stage','-z')
        require(index_raw.returncode==0,'invalid-git-range-or-checkout')
        for entry in index_raw.stdout.decode('utf-8','replace').split('\0'):
            if '\t' not in entry:continue
            meta,path=entry.split('\t',1)
            if path not in files:continue
            index_blobs.setdefault(path,[]).append(meta)
            if not meta.endswith(' 0'):files[path].update(status='blocked',reason='unmerged Git index requires resolution')

    if revision:
        head_raw=git_process(root,'ls-tree','-r','-z',revision);require(head_raw.returncode==0,'invalid-git-range-or-checkout')
        head_blobs={}
        for entry in head_raw.stdout.decode('utf-8','replace').split('\0'):
            if '\t' in entry:
                meta,path=entry.split('\t',1);head_blobs[path]=meta.split()[-1]
        dirty_paths={d['path'] for d in dirty}
        # Without --no-index Git never reports tracked paths as ignored.
        # Supplying every tracked path makes check-ignore quadratic on big trees.
        unindexed=[p for p in files if p not in index_blobs]
        ignored_paths=set()
        if unindexed:
            ignored_raw=git_process(root,'check-ignore','--stdin','-z',input=b''.join(p.encode('utf-8')+b'\0' for p in unindexed))
            require(ignored_raw.returncode in (0,1),'invalid-git-range-or-checkout')
            ignored_paths.update(ignored_raw.stdout.decode('utf-8','replace').split('\0'))
        for path,entry in files.items():
            blob=blobs.get(path)
            indexed=index_blobs.get(path,[]);head_blob=head_blobs.get(path)
            entry['working_blob']=blob
            # Git status compares in Git's attribute/filter domain. Independently
            # prove the only normalization we use; retain raw evidence hashes.
            if blob!=head_blob and path not in dirty_paths and lf_blobs.get(path)==head_blob:
                blob=lf_blobs[path]
            entry['git_blob']=blob
            if entry['hash'] is None:
                entry.update(git_state='unverifiable',head_blob=head_blob);continue
            if head_blob is None or blob!=head_blob or path in dirty_paths:
                ignored=path in ignored_paths
                entry['git_state']='ignored' if ignored else 'untracked' if not indexed else 'staged-or-unstaged'
                if path not in dirty_paths:dirty.append({'path':path,'status':'!!' if ignored else '??' if not indexed else ' M','original':None})
            else:entry['git_state']='committed'
            entry['head_blob']=head_blob
    dirty.sort(key=lambda d:d['path'])
    core={'index_blobs':index_blobs,'policy':{**config,'excluded_dirs':sorted(EXCLUDED),'suffixes':sorted(SUFFIXES)},'extractor':VERSION,'files':{p:{k:v for k,v in item.items() if k!='status'} for p,item in sorted(files.items())},'exclusions':sorted(excluded,key=lambda x:x['path']), 'revision':revision,'dirty':dirty}
    if errors:core['coverage_errors']=sorted(errors,key=lambda e:(e['path'],e['phase'],e['errno'] or 0))
    return {'identity':digest(core),**core,'files':files,'delta':delta,'snapshot_kind':'working-tree-with-hashes' if dirty else 'committed' if revision else 'filesystem-no-history'}


def extract(root,path,entry,raw=None):
    from .persistence_identity import POLICY,LEGACY
    identity_policy=entry.pop('_identity_policy',POLICY)
    config=entry.pop('_source_policy',None)
    text,metadata=source_reader.read(root,path,entry,config if config is not None else source_reader.policy(root,LIMIT),raw=raw)
    entry.update(metadata,processing_status='partial' if metadata['partial'] else 'processed')
    lines=text.splitlines(); project=entry['partition']
    project_name=(Path(project).stem+' ['+project+']') if project!='.' else 'root [.]'
    observations=[]
    scope_unsupported=entry.get('partition_ambiguous',False)
    def emit(category,key,statement,line,subject):
        anchor=lines[line-1].strip()
        identifier='scan.'+digest(['identity-v3',project,category,key])[:32]
        observations.append(dict(id=identifier,category=category,project=project,path=path,line=line,anchor=anchor,
                                 statement=statement,subject=subject,legacy_id='scan.'+digest([Path(project).stem if project!='.' else 'root',category,key.split('.')[-1].split('`')[0] if category=='declaration' else key])[:32],method=VERSION,content_hash=entry['hash'],unsupported=scope_unsupported))
    if path.endswith('.csproj'):
        try: tree=ET.fromstring(text)
        except ET.ParseError:return [],'partial','invalid project XML'
        xml_code=re.sub(r'<!--.*?-->',lambda m:''.join('\n' if c=='\n' else ' ' for c in m[0]),text,flags=re.S)
        for index,line in enumerate(xml_code.splitlines(),1):
            if '<Project ' in line:emit('project','project',f'{project_name} declares a .NET project using {tree.attrib.get("Sdk","an unspecified SDK")}.',index,project_name)
            for tag in ('ProjectReference','PackageReference'):
                m=re.search(r'<'+tag+r'\b[^>]*Include="([^"]+)"',line)
                if m:emit('dependency',tag+':'+m[1],f'{project_name} declares {tag} {m[1]}.',index,m[1])
        return observations,'analyzed',None
    if path.endswith('.cs'):
        code,literals=csharp_masks(text)
        contexts=declaration_contexts(code)
        namespace_pattern=r'\bnamespace\s+((?:[^\W\d]|_)\w*(?:\.(?:[^\W\d]|_)\w*)*)\s*([;{])'
        if len(re.findall(r'\bnamespace\b',code))!=len(re.findall(namespace_pattern,code)):
            scope_unsupported=True
        offset=0
        literal_lines=literals.splitlines()
        for index,line in enumerate(code.splitlines(keepends=True),1):
            for m in re.finditer(r'\b(class|interface|record)\s+(\w+)(?:\s*<[^>]+>)?\s*(?::\s*([^\{]+))?',line):
                kind,name,bases=m.groups();bases=(bases or '').strip()
                qualified=contexts.get(offset+m.start(),name)
                emit('declaration',qualified,f'{project_name} declares {kind} {qualified}'+(f' with declared bases {bases}' if bases else '')+'.',index,name)
                if re.search(r'\bpartial\s*$',line[:m.start()]) or (kind=='record' and name in ('class','struct')):observations[-1]['unsupported']=True
            for m in re.finditer(r'\bAdd(Scoped|Singleton|Transient)\s*<([^>]+)>',line):
                emit('wiring',m[2].split(',')[0].strip(),f'{project_name} contains Add{m[1]}<{m[2]}> registration syntax.',index,m[2].split(',')[0].strip())
            for m in re.finditer(r'\b(MapGet|MapPost|MapPut|MapDelete|Route|HttpGet|HttpPost|HttpPut|HttpDelete)\s*\(\s*"([^"]*)"',literal_lines[index-1]):
                if not line[m.start():m.start()+1].strip():continue
                emit('routing',Path(path).stem+':'+m[1]+':'+m[2],f'{project_name} declares {m[1]} route literal "{m[2]}" in {Path(path).stem}.',index,m[2])
            for m in re.finditer(r'\b(AddDbContext|UseSqlServer|UseSqlite|GetConnectionString)\s*(?:<([^>]+)>)?\s*\(',line):
                key=(Path(path).stem+':' if identity_policy==LEGACY else '')+m[1]+':'+str(m[2])
                emit('persistence',key,f'{project_name} contains {m[1]}'+(f'<{m[2]}>' if m[2] else '')+' persistence/configuration syntax.',index,m[2] or m[1])
                observations[-1]['identity_policy']=identity_policy
            offset+=len(line)
        return observations,'partial','lexical extraction only; no Roslyn symbol resolution, preprocessor or runtime proof'
    return [],'partial','bounded content preview; source regions remain unanalyzed' if metadata['partial'] else 'inventory/content hash only; semantic extractor unavailable for this file type'


def _validate_snapshot(snapshot):
    core={k:v for k,v in snapshot.items() if k not in ('identity','delta','snapshot_kind')}
    core['files']={p:{k:v for k,v in item.items() if k!='status'} for p,item in snapshot['files'].items()}
    require(digest(core)==snapshot['identity'],'corrupt-scan-snapshot')


def _group_observations(by_file):
    groups = {}
    for path in sorted(by_file):
        for observation in by_file[path]:
            groups.setdefault(observation['id'], []).append(observation)
    ambiguous = {}
    observations = []
    for identifier, members in groups.items():
        first = members[0]
        if first.get('unsupported') or (len(members) > 1 and not all(
                equivalent_occurrence(first, other) for other in members[1:])):
            ambiguous[identifier] = members
        elif len(members) > 1:
            observations.append(dict(first, occurrences=[occurrence(o) for o in members]))
        else:
            observations.append(first)
    return observations, ambiguous


def _extract_path(root, state, path, raw=None):
    from .persistence_identity import LEGACY
    state['coverage'][path]['_identity_policy']=state.get('identity_policy',LEGACY)
    state['coverage'][path]['_source_policy']=state['snapshot']['policy']
    try:observations,status,reason=extract(root,path,state['coverage'][path],raw=raw) if raw is not None else extract(root,path,state['coverage'][path])
    except (OSError,UnicodeError) as error:
        reason='ACCESS_DENIED' if isinstance(error,PermissionError) else 'INVALID_ENCODING' if isinstance(error,UnicodeError) else 'UNREADABLE'
        observations,status=[],'blocked'
        state['coverage'][path].update(reason_code=reason,stage='extract',exception=type(error).__name__,
                                       processing_status='failed',retry_eligible=isinstance(error,OSError))
    except KnowledgeError as error:
        if error.code not in ('FILE_TOO_LARGE','INVALID_ENCODING','UNSUPPORTED_ENCODING','EXTRACTION_FAILED','EXCLUDED_BINARY'):
            if error.code == 'FILE_CHANGED_DURING_SCAN':
                raise KnowledgeError('source-changed-during-scan-restart', error.details) from error
            raise  # Integrity, ownership and linked-path violations are fatal.
        observations,status,reason=[],'excluded' if error.code=='EXCLUDED_BINARY' else 'blocked',error.code
        state['coverage'][path].update(error.details or {},processing_status='excluded' if status=='excluded' else 'failed')
    except (ValueError,TypeError,RuntimeError) as error:
        observations,status,reason=[],'blocked','EXTRACTION_FAILED'
        state['coverage'][path].update(reason_code=reason,stage='extract',exception=type(error).__name__,processing_status='failed',retry_eligible=False)
    state['coverage'][path].pop('_source_policy',None)
    state['coverage'][path].pop('_identity_policy',None)
    state['coverage'][path].update(status=status, reason=reason)
    return observations


def csharp_masks(text):
    """Keep offsets/newlines: code masks literals+comments; literals masks comments.

    Interpolation contents are conservatively opaque. Normal, verbatim, raw
    strings and character literals cannot manufacture declarations or comments.
    """
    code=list(text);literals=list(text);length=len(text);i=0
    def blank(start,end,comment=False):
        for k in range(start,end):
            if text[k] not in '\r\n':
                code[k]=' '
                if comment:literals[k]=' '
    while i<length:
        if text.startswith('//',i):
            end=text.find('\n',i+2);end=length if end<0 else end
            blank(i,end,True);i=end;continue
        if text.startswith('/*',i):
            end=text.find('*/',i+2);end=length if end<0 else end+2
            blank(i,end,True);i=end;continue
        if text[i] not in ('"',"'"):i+=1;continue
        start=i;quote=text[i]
        count=1
        while i+count<length and text[i+count]==quote:count+=1
        if quote=='"' and count>=3:
            end=text.find('"'*count,i+count);i=length if end<0 else end+count
        else:
            verbatim=quote=='"' and (i>0 and text[i-1]=='@' or i>1 and text[i-2:i]=='@$')
            i+=1
            while i<length:
                if verbatim and text.startswith('""',i):i+=2;continue
                if not verbatim and text[i]=='\\':i+=2;continue
                if text[i]==quote:i+=1;break
                i+=1
            i=min(i,length)
        blank(start,i)
    return ''.join(code),''.join(literals)


def declaration_contexts(code):
    """Qualified lexical type identity; no compiler binding is claimed.

    Partial declarations with the same qualified identity are withheld as a group.
    Braces in strings/comments have already been masked.
    """
    token=re.compile(r'\bnamespace\s+((?:[^\W\d]|_)\w*(?:\.(?:[^\W\d]|_)\w*)*)\s*([;{])|\b(class|interface|record)\s+(\w+)(?:\s*<([^>]+)>)?|[{}]')
    stack=[];file_namespace='';pending=None;result={}
    for m in token.finditer(code):
        if m[1]:
            if m[2]==';':file_namespace=m[1]
            else:stack.append(('namespace',m[1]))
        elif m[3]:
            name=m[4]+('`'+str(len(m[5].split(','))) if m[5] else '')
            prefix=[file_namespace] if file_namespace else []
            prefix.extend(name for kind,name in stack if kind in ('namespace','type'))
            result[m.start()]='.'.join([*prefix,name]);pending=('type',name)
        elif m[0]=='{':stack.append(pending or ('block',''));pending=None
        elif m[0]=='}':
            if stack:stack.pop()
            pending=None
    return result


def negative_coverage_gaps(snapshot):
    """Excluded source is not negative evidence. No excluded content is loaded.

    Administrative storage is exempt. Other excluded source/output directories
    block negative proof: arbitrary Compile Include rules may make them live.
    """
    projects=[p for p in snapshot['files'] if p.endswith('.csproj')]
    result=[{'project':project,'path':error['path'],'reason':error['reason']} for error in snapshot.get('coverage_errors',[]) for project in projects or ['.']]
    administrative={'.maintenance','.harness','.knowledge-control.lock','.git','.gitignore','.gitattributes','.editorconfig','.knowledge','.ai','.venv','.local','.vs','TestResults'}
    for excluded in snapshot['exclusions']:
        path=Path(excluded['path'])
        if any(part.casefold() in administrative for part in path.parts):continue
        relevant=path.suffix.lower() in {'.cs','.csproj','.props','.targets','.fs','.vb','.razor','.json','.jsonc','.config'} or not path.suffix
        if not relevant:continue
        for project in projects or ['.']:
            directory=Path(project).parent
            if directory==path.parent or directory in path.parents or directory==Path('.'):
                result.append({'project':project,'path':str(path),'reason':'excluded potentially live source/configuration; no absence proof'})
    for path,entry in snapshot['files'].items():
        if entry.get('negative_scope_reason'):
            affected=[path] if path.endswith('.csproj') else projects
            result.extend({'project':project,'path':path,'reason':entry['negative_scope_reason']} for project in affected)
        if entry['status']=='blocked':result.append({'project':entry['partition'],'path':path,'reason':entry.get('reason','blocked source')})
    return result


def occurrence(observation):
    return {k:observation[k] for k in ('path','line','anchor','content_hash')}


def aggregate_observations(state,observations,path,index=None):
    """Chunk-local index is reconstructed from the durable ordered checkpoint."""
    if index is None:index={o['id']:o for o in state['observations']}
    ambiguous=set(state.get('ambiguous',[]))
    for observation in observations:
        identifier=observation['id'];prior=index.get(identifier)
        if prior and equivalent_occurrence(prior,observation):
            prior.setdefault('occurrences',[occurrence(prior)]).append(occurrence(observation));continue
        if prior or identifier in ambiguous or observation.get('unsupported'):
            ambiguous.add(identifier)
            if identifier in index:
                del index[identifier]
                state['observations']=[o for o in state['observations'] if o['id']!=identifier]
            state.setdefault('gaps',[]).append({'id':identifier,'reason':'ambiguous lexical identity: all members withheld','path':path});continue
        index[identifier]=observation;state['observations'].append(observation)
    state['ambiguous']=sorted(ambiguous)


def equivalent_occurrence(first,second):
    # These claims only assert that one file contains literal syntax; multiple
    # identical occurrences support the same assertion, not distinct type owners.
    from .persistence_identity import POLICY
    keys=('id','project','category','statement','subject')
    if first['category']!='persistence' or first.get('identity_policy')!=POLICY or second.get('identity_policy')!=POLICY:keys+=('path',)
    return first['category']!='declaration' and not first.get('unsupported') and not second.get('unsupported') and all(first[k]==second[k] for k in keys)
