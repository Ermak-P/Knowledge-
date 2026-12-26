"""A conservative, non-executable SDK project model for the Roslyn pilot.

All inputs come from the verified primary Git snapshot. This is not an MSBuild
evaluator; unsupported imports, evaluation and generated inputs are gaps.
"""
import hashlib
import posixpath
import re
import xml.etree.ElementTree as ET
from xml.parsers import expat
from pathlib import PurePosixPath
from . import discovery_source as git, source_reader
from .util import KnowledgeError, require

MAX_PROJECTS=256
MAX_FILES=12000
MAX_SOURCE_BYTES=64*1024*1024
TARGET=re.compile(r'net(8|9|10)\.0\Z')
CONFIGS=('Debug','Release')
PROPERTY_NAMES={'TargetFramework','TargetFrameworks','AssemblyName','OutputType','DefineConstants',
                'LangVersion','Nullable','ImplicitUsings','AllowUnsafeBlocks','EnableDefaultCompileItems',
                'DisableImplicitFrameworkReferences','DisableImplicitNamespaceImports','DisableImplicitFrameworkDefines'}
# These do not contribute source files, references, parse options or symbol binding.
IGNORED={'TreatWarningsAsErrors','WarningsAsErrors','WarningsNotAsErrors','NoWarn','WarningLevel',
         'GenerateDocumentationFile','DocumentationFile','IsPackable','IsTestProject','Description',
         'Authors','Company','Product','Version','VersionPrefix','VersionSuffix','RootNamespace',
         'Deterministic','Optimize','DebugType','DebugSymbols','GenerateAssemblyInfo',
         'GenerateTargetFrameworkAttribute','NuGetAudit','PackageId','Copyright','RepositoryUrl'}


def path_under(base,value):
    require(isinstance(value,str) and 0<len(value)<=512 and not any(c in value for c in ':*?$<>|\x00')
            and not value.startswith(('/','\\')),'unsupported-project-path')
    p=posixpath.normpath(posixpath.join(base,value.replace('\\','/')))
    require(p!='.' and not p.startswith('../') and p!='..' and not p.startswith('/'),'unsupported-project-path')
    return p


def conditions(node,configuration,target):
    text=node.get('Condition')
    if not text:return True
    match=re.fullmatch(r"""\s*'\$\((Configuration|TargetFramework)\)'\s*(==|!=)\s*'([^']+)'\s*""",text)
    require(match is not None,'unsupported-msbuild-condition')
    actual=configuration if match[1]=='Configuration' else target
    return (actual==match[3]) == (match[2]=='==')


def xml(text):
    require('<!DOCTYPE' not in text.upper() and '<!ENTITY' not in text.upper(),'unsupported-project-xml')
    try:return ET.fromstring(text)
    except ET.ParseError as exc:raise KnowledgeError('invalid-project-xml') from exc


def solution_projects(path,text):
    base=posixpath.dirname(path)
    if path.lower().endswith('.slnx'):
        root=xml(text);require(root.tag=='Solution','unsupported-solution-format')
        values=[node.get('Path') for node in root.iter('Project')]
    else:
        values=re.findall(r'^\s*Project\("[^"]+"\)\s*=\s*"[^"]*"\s*,\s*"([^"]+)"',text,re.M)
    return sorted({path_under(base,p) for p in values if isinstance(p,str) and p.lower().endswith('.csproj')})


def constants(target,config,extra):
    major=int(TARGET.fullmatch(target)[1])
    result={'TRACE','NET','NETCOREAPP',f'NET{major}_0'}
    if config=='Debug':result.add('DEBUG')
    result.update(f'NET{i}_0_OR_GREATER' for i in range(5,major+1))
    result.update(f'NETCOREAPP{i}_{j}_OR_GREATER' for i,j in [(1,0),(1,1),(2,0),(2,1),(2,2),(3,0),(3,1)])
    result.update(x for x in re.split(r'[;,\s]+',extra.replace('$(DefineConstants)','')) if x)
    require(all(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',x) for x in result),'unsupported-define-constants')
    return sorted(result)


def project_model(path,text,configuration,target):
    root=xml(text)
    require(root.tag=='Project' and root.attrib=={'Sdk':'Microsoft.NET.Sdk'},'unsupported-project-sdk')
    # Expat is used only to obtain physical start locations for XML elements.
    # DTDs/entities were rejected above; it never loads external references.
    locations=[]
    parser=expat.ParserCreate()
    parser.StartElementHandler=lambda name,attrs:locations.append((parser.CurrentLineNumber,parser.CurrentColumnNumber+1))
    try:parser.Parse(text,True)
    except expat.ExpatError as exc:raise KnowledgeError('invalid-project-xml') from exc
    positions=dict(zip(root.iter(),locations,strict=True))
    properties={};references=[];frameworks=[];reference_locations={}
    for group in root:
        require(group.tag in ('PropertyGroup','ItemGroup') and not set(group.attrib)-{'Condition','Label'},
                'unsupported-msbuild-project')
        if not conditions(group,configuration,target):continue
        for node in group:
            if not conditions(node,configuration,target):continue
            if group.tag=='PropertyGroup':
                require(not list(node) and not set(node.attrib)-{'Condition'},'unsupported-msbuild-property')
                require(node.tag in PROPERTY_NAMES|IGNORED,'unsupported-msbuild-property')
                if node.tag in IGNORED:continue
                value=(node.text or '').strip()
                if node.tag=='DefineConstants':
                    value=value.replace('$(DefineConstants)',properties.get('DefineConstants',''))
                require(not any(x in value for x in ('$(','%(', '@(')),'unsupported-msbuild-property-expansion')
                properties[node.tag]=value
            else:
                require(not list(node) and not set(node.attrib)-{'Include','Condition'},'unsupported-msbuild-item')
                if node.tag=='ProjectReference':
                    ref=path_under(posixpath.dirname(path),node.get('Include'))
                    references.append(ref)
                    line,column=positions[node]
                    reference_locations[ref]={'line':line,'column':column}
                elif node.tag=='FrameworkReference':
                    require(node.get('Include')=='Microsoft.AspNetCore.App','unsupported-framework-reference')
                    frameworks.append(node.get('Include'))
                else:
                    # Package references, Compile overrides, generators, analyzers,
                    # additional files, custom references are NOT silently dropped.
                    raise KnowledgeError('unsupported-msbuild-item')
    tfms=properties.get('TargetFrameworks',properties.get('TargetFramework','')).split(';')
    require(target in tfms and TARGET.fullmatch(target),'target-framework-not-supported')
    require(properties.get('EnableDefaultCompileItems','true').lower()=='true'
            and all(properties.get(k,'false').lower()=='false' for k in
                ('DisableImplicitFrameworkReferences','DisableImplicitNamespaceImports','DisableImplicitFrameworkDefines')),
            'unsupported-compile-items')
    nullable=properties.get('Nullable','disable').lower()
    implicit=properties.get('ImplicitUsings','disable').lower()
    allow_unsafe=properties.get('AllowUnsafeBlocks','false').lower()
    output=properties.get('OutputType','Library').lower()
    require(nullable in ('enable','disable','warnings','annotations') and implicit in ('enable','disable','true','false')
            and allow_unsafe in ('true','false') and output in ('library','exe','winexe'),'unsupported-compiler-option')
    assembly=properties.get('AssemblyName',PurePosixPath(path).stem)
    require(re.fullmatch(r'[\w.-]{1,200}',assembly) is not None,'unsupported-assembly-name')
    language=properties.get('LangVersion',str(int(TARGET.fullmatch(target)[1])+4)+'.0')
    require(re.fullmatch(r'\d{1,2}(?:\.\d)?|default|latest|latestmajor|preview',language,re.I) is not None,
            'unsupported-language-version')
    return dict(path=path,assembly=assembly,target=target,configuration=configuration,
                constants=constants(target,configuration,properties.get('DefineConstants','')),
                language=language,nullable=nullable,implicit_usings=implicit in ('enable','true'),
                allow_unsafe=allow_unsafe=='true',output=output,references=sorted(set(references)),
                framework_refs=sorted(set(frameworks)),reference_locations=reference_locations)


def prepare(root,snapshot,solution,configuration,target,*,evaluated=False,timeout=120):
    require(configuration in CONFIGS and isinstance(target,str) and TARGET.fullmatch(target) is not None,
            'unsupported-semantic-configuration')
    entries=snapshot['files'];policy=snapshot['policy']
    if evaluated:
        from . import semantic_evaluated
        semantic_evaluated.clean(root,snapshot['revision'])
    # Also read solution filters (.slnx is not a lexical source type). Only
    # regular objects within the selected verified tree may be read.
    tree=git.git_process(root,'ls-tree','-r','-z','-l',snapshot['revision'])
    require(tree.returncode==0,'primary-tree-unavailable')
    all_paths={};solutions={}
    for row in tree.stdout.decode('utf-8').split('\0'):
        if not row:continue
        meta,p=row.split('\t',1);mode,kind,oid,length=meta.split()
        all_paths[p]=mode
        if p.lower().endswith(('.sln','.slnx')) and mode in ('100644','100755') and kind=='blob':
            if p in entries or (p.endswith('.slnx') and not any(git._directory_exclusion(a.as_posix(),policy)
                    for a in PurePosixPath(p).parents if a!=PurePosixPath('.')) and not source_reader.exclusion(p,policy)):
                solutions[p]={'primary_blob':oid,'bytes':int(length)}
    if not solution:
        require(len(solutions)==1,'semantic-solution-required',{'solutions':sorted(solutions)[:20]})
        solution=next(iter(solutions))
    require(isinstance(solution,str) and solution in solutions,'semantic-solution-not-in-primary')
    raw=next(git.primary_blobs(root,{solution:solutions[solution]}))[1]
    require(len(raw)<=1024*1024,'semantic-solution-too-large')
    selected=solution_projects(solution,raw.decode('utf-8-sig'))
    require(0<len(selected)<=MAX_PROJECTS,'semantic-project-budget')
    gaps=[];models={};proofs={};byte_total=0;file_count=0
    def read_many(paths):
        nonlocal byte_total,file_count
        chosen={}
        for p in paths:
            entry=entries.get(p)
            require(entry and entry.get('primary_blob') and entry.get('hash') and entry['status']!='blocked',
                    'semantic-source-not-verified')
            chosen[p]=entry
        size=sum(e['bytes'] for e in chosen.values())
        require(file_count+len(chosen)<=MAX_FILES and byte_total+size<=MAX_SOURCE_BYTES,'semantic-source-budget')
        file_count+=len(chosen);byte_total+=size
        values={}
        for p,data in git.primary_blobs(root,chosen):
            entry=chosen[p]
            require('sha256:'+hashlib.sha256(data).hexdigest()==entry['hash'],'semantic-source-hash-mismatch')
            value,info=source_reader.read(root,p,entry,policy,raw=data)
            require(not info['partial'],'semantic-source-incomplete')
            proof={'path':p,'blob':entry['primary_blob'],'hash':entry['hash'],
                   'lines':max(1,len(re.split(r'\r\n|[\r\n\u0085\u2028\u2029]',value)))}
            proofs[p]=proof;values[p]={'path':p,'text':value}
        return values

    pending=list(selected);seen=set()
    while pending:
        path=pending.pop(0)
        if path in seen:continue
        seen.add(path)
        require(len(seen)<=MAX_PROJECTS,'semantic-project-budget')
        try:
            require(path.endswith('.csproj'),'unsupported-project-language')
            if evaluated:
                model,notes=semantic_evaluated.model(root,path,configuration,target,timeout,all_paths,read_many)
                pending.extend(ref for ref in model['references'] if ref not in seen)
                models[path]=model;gaps.extend(notes);continue
            # Do not simulate evaluated imports, custom SDKs or ambient
            # compiler settings. Generated and policy-excluded files are gaps.
            parent=PurePosixPath(path).parent
            for ancestor in (parent,*parent.parents):
                for name in ('Directory.Build.props','Directory.Build.targets','Directory.Packages.props','Directory.Build.rsp','MSBuild.rsp'):
                    require((ancestor/name).as_posix() not in all_paths,'unsupported-ambient-msbuild-input')
            require(not any(p!=path and p.endswith('.csproj') and PurePosixPath(p).parent!=parent
                            and parent in PurePosixPath(p).parents for p in all_paths),
                    'unsupported-nested-project')
            require(sum(PurePosixPath(p).parent==parent and p.endswith('.csproj') for p in all_paths)==1,
                    'unsupported-ambiguous-project-directory')
            doc=read_many([path])[path]
            model=project_model(path,doc['text'],configuration,target)
            pending.extend(ref for ref in model['references'] if ref not in seen)
            sources=[]
            for p,mode in all_paths.items():
                pp=PurePosixPath(p)
                if not p.endswith('.cs') or parent not in pp.parents:continue
                relative=pp.relative_to(parent)
                if any(part in ('bin','obj') or part.startswith('.') for part in relative.parts[:-1]):continue
                require(mode in ('100644','100755') and p in entries,'semantic-source-excluded')
                sources.append(p)
            model['files']=list(read_many(sorted(sources)).values())
            models[path]=model
        except (KnowledgeError,UnicodeError,OSError,ValueError,TypeError,KeyError) as exc:
            gaps.append({'project':path,'reason':getattr(exc,'code','semantic-source-encoding')})
    # Duplicate assembly identities would make cross-project symbol mapping
    # ambiguous. Refuse both and let their consumers report a missing reference.
    groups={}
    for p,m in models.items():groups.setdefault(m['assembly'].casefold(),[]).append(p)
    for paths in groups.values():
        if len(paths)>1:
            for p in paths:
                del models[p];gaps.append({'project':p,'reason':'ambiguous-assembly-name'})
    if evaluated:semantic_evaluated.clean(root,snapshot['revision'])
    return {'solution':solution,'configuration':configuration,'target':target,
            'projects':list(models.values()),'proofs':proofs,'gaps':gaps}
