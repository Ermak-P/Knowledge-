"""Git inventory and bounded lexical .NET observations. Source is data."""
import hashlib
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from .util import digest, require, KnowledgeError
RUNTIME_DIR=".knowledge"
from . import source_reader

VERSION='dotnet-lexical-v3'
EXCLUDED={'.git','.knowledge','.ai','.venv','.local','node_modules','vendor','packages','bin','obj','dist','build','.vs','TestResults'}
SUFFIXES={'.cs','.csproj','.props','.targets','.sln','.json','.jsonc','.md','.yaml','.yml','.xml','.config'}
LIMIT=512000


PRIMARY_BLOB_LIMIT=12*1024*1024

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

def extract(root,path,entry,raw=None):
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
                                 statement=statement,subject=subject,method=VERSION,content_hash=entry['hash'],unsupported=scope_unsupported))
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
                key=m[1]+':'+str(m[2])
                emit('persistence',key,f'{project_name} contains {m[1]}'+(f'<{m[2]}>' if m[2] else '')+' persistence/configuration syntax.',index,m[2] or m[1])
            offset+=len(line)
        return observations,'partial','lexical extraction only; no Roslyn symbol resolution, preprocessor or runtime proof'
    return [],'partial','bounded content preview; source regions remain unanalyzed' if metadata['partial'] else 'inventory/content hash only; semantic extractor unavailable for this file type'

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
