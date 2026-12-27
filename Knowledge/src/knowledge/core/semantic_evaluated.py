"""Explicit, trusted-checkout MSBuild evaluation; never used by a read tool.

Evaluation may run MSBuild property functions from repository imports. The
operator must opt in; no targets, restore, generators or binaries are executed
by Knowledge. Source membership comes from MSBuild, but source bytes always
come from the selected committed Git tree. Assets are local restore evidence,
not proof that a build/test ran.
"""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tempfile
from . import discovery_source as git, semantic_inputs as legacy
from .project import safe_path
from .util import KnowledgeError, require

PROPERTIES=('TargetFramework','TargetFrameworks','AssemblyName','OutputType','DefineConstants','LangVersion','Nullable','ImplicitUsings',
            'AllowUnsafeBlocks','ProjectAssetsFile','RuntimeIdentifier','MSBuildProjectFullPath','MSBuildAllProjects')
ITEMS=('Compile','ProjectReference','PackageReference','PackageVersion','FrameworkReference','Using','Analyzer','AdditionalFiles','Reference')
MAX_ASSEMBLIES=512
MAX_ASSEMBLY_BYTES=512*1024*1024


def clean(root,revision):
    require(git.git(root,'rev-parse','HEAD',required=True)==revision,'evaluated-checkout-must-match-selected-commit')
    status=git.git_process(root,'status','--porcelain=v1','--untracked-files=normal','--','.',':(exclude).knowledge',':(exclude).knowledge-control.lock')
    require(status.returncode==0 and not status.stdout.strip(),'evaluated-checkout-must-be-clean')


def eval_project(root,path,configuration,target,timeout):
    executable=shutil.which('dotnet');require(executable,'dotnet-sdk-unavailable')
    exe=Path(executable).resolve(strict=True)
    require(not exe.is_relative_to(root),'semantic-dotnet-must-be-trusted')
    source=safe_path(root/path)
    args=[str(exe),'msbuild',str(source),'-nologo','-verbosity:quiet',f'-property:Configuration={configuration}',
          *([f'-property:TargetFramework={target}'] if target is not None else []),'-getProperty:'+','.join(PROPERTIES),
          *(['-getItem:'+','.join(ITEMS)] if target is not None else [])]
    # Explicit evaluation in the existing checkout selects its real global.json,
    # imported properties, central package versions and SDK. No -target/-restore.
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        try: end=subprocess.run(args,cwd=root,stdout=output,stderr=errors,timeout=timeout,check=False)
        except subprocess.TimeoutExpired as e:raise KnowledgeError('semantic-msbuild-timeout') from e
        require(end.returncode==0,'semantic-msbuild-evaluation-failed')
        output.seek(0);raw=output.read(16*1024*1024+1)
    require(len(raw)<=16*1024*1024,'semantic-msbuild-evaluation-budget')
    try: data=json.loads(raw.decode('utf-8-sig'))
    except (UnicodeError,ValueError) as e:raise KnowledgeError('invalid-msbuild-evaluation-output') from e
    require(isinstance(data,dict) and isinstance(data.get('Properties'),dict),'invalid-msbuild-evaluation-output')
    if target is None:data.setdefault('Items',{})
    require(isinstance(data.get('Items'),dict),'invalid-msbuild-evaluation-output')
    return data


def repo_path(root,raw):
    require(isinstance(raw,str) and raw,'invalid-msbuild-path')
    p=Path(raw);p=p if p.is_absolute() else root/p
    safe_path(p);p=safe_path(p.resolve(strict=True))
    require(p.is_relative_to(root),'external-compile-input-not-supported')
    return p.relative_to(root).as_posix()


def item_path(root,project,item):
    return repo_path(root,item.get('FullPath') or str(root/PurePosixPath(project).parent/item['Identity']))


def package_assets(root,project,props,items,target):
    central={x['Identity'].casefold():x.get('Version','') for x in items.get('PackageVersion',[])}
    requested={x['Identity'].casefold():x.get('VersionOverride') or x.get('Version') or central.get(x['Identity'].casefold(),'') for x in items.get('PackageReference',[])}
    if not requested:return [],None
    raw=props.get('ProjectAssetsFile');require(isinstance(raw,str) and raw,'nuget-assets-required')
    assets=safe_path(Path(raw) if Path(raw).is_absolute() else root/PurePosixPath(project).parent/raw)
    require(assets.is_relative_to(root) and assets.is_file() and assets.stat().st_size<=32*1024*1024,'nuget-assets-required')
    data=assets.read_bytes();doc=json.loads(data)
    require(Path(doc.get('project',{}).get('restore',{}).get('projectPath','')).resolve()==(root/project).resolve(),'nuget-assets-project-mismatch')
    target_doc=doc.get('targets',{}).get(target)
    framework=doc.get('project',{}).get('frameworks',{}).get(target,{})
    require(isinstance(target_doc,dict) and framework,'nuget-assets-framework-mismatch')
    direct={k.casefold():v for k,v in framework.get('dependencies',{}).items()}
    # MSBuild and NuGet spell simple exact versions differently. Compare the
    # evaluated direct requirement where available; ranges must match verbatim.
    for key,version in requested.items():
        require(key in direct,'nuget-assets-dependency-mismatch')
        restored=direct[key].get('version','')
        if version:
            require(restored==version or restored==f'[{version}, )' or restored==f'[{version},)' or restored==f'[{version}]',
                    'nuget-assets-dependency-version-mismatch')
    require(set(requested)==set(direct),'nuget-assets-dependency-mismatch')
    folders=[Path(p) for p in doc.get('packageFolders',{}) if Path(p).is_absolute()]
    result=[];total=0
    for name,value in sorted(target_doc.items()):
        if value.get('type')!='package':continue
        library=doc.get('libraries',{}).get(name,{})
        relative=library.get('path');require(isinstance(relative,str) and '..' not in PurePosixPath(relative).parts and not PurePosixPath(relative).is_absolute(),'invalid-nuget-assets-path')
        for entry in sorted(value.get('compile',{})):
            if entry.endswith('/_._'):continue
            require(entry.lower().endswith('.dll') and '..' not in PurePosixPath(entry).parts and not PurePosixPath(entry).is_absolute() and '\\' not in entry and '\\' not in relative,'invalid-nuget-compile-asset')
            possible=[safe_path(folder/relative/entry) for folder in folders if (folder/relative/entry).is_file()]
            require(possible,'nuget-compile-asset-missing')
            path=possible[0];size=path.stat().st_size;total+=size
            require(len(result)<MAX_ASSEMBLIES and total<=MAX_ASSEMBLY_BYTES,'nuget-compile-asset-budget')
            with path.open('rb') as f:hashed=hashlib.file_digest(f,'sha256').hexdigest()
            result.append({'path':str(path),'sha256':hashed,'package':name,'asset':entry})
    return result,hashlib.sha256(data).hexdigest()


def model(root,path,configuration,target,timeout,all_paths,read_many):
    # Evaluate the OUTER project without overriding its TargetFramework. A
    # second scoped evaluation is only valid for an independently declared TFM.
    outer=eval_project(root,path,configuration,None,timeout)['Properties']
    require(repo_path(root,outer['MSBuildProjectFullPath'])==path,'semantic-msbuild-scope-mismatch')
    declared=outer.get('TargetFrameworks') or outer.get('TargetFramework') or ''
    frameworks={x.strip() for x in declared.split(';') if x.strip()}
    require(target in frameworks,'semantic-target-not-declared')
    raw=eval_project(root,path,configuration,target,timeout);props=raw['Properties'];items=raw['Items']
    require(props.get('TargetFramework')==target and repo_path(root,props['MSBuildProjectFullPath'])==path,'semantic-msbuild-scope-mismatch')
    require(not props.get('RuntimeIdentifier'),'semantic-runtime-specific-input-unsupported')
    # Source generators, custom references and additional files are not run.
    # SDK-provided analyzers are not needed for symbol binding; package or
    # project analyzers may generate code, therefore mark visible coverage gaps.
    require(not items.get('Reference'),'semantic-custom-reference-unsupported')
    sources=sorted({item_path(root,path,x) for x in items.get('Compile',[])})
    require(all(p in all_paths and p.endswith('.cs') for p in sources),'semantic-uncommitted-or-generated-source')
    refs=sorted({item_path(root,path,x) for x in items.get('ProjectReference',[])})
    require(all(p.endswith('.csproj') and p in all_paths for p in refs),'semantic-project-reference-unavailable')
    frameworks=sorted({x['Identity'] for x in items.get('FrameworkReference',[]) if x['Identity']!='Microsoft.NETCore.App'})
    require(set(frameworks)<={'Microsoft.AspNetCore.App'},'unsupported-framework-reference')
    doc=read_many([path])[path]['text']
    locations={}
    # Imported/conditional project references have an evaluated binding but
    # their exact declaration may be in an imported file. Bind project-level
    # evidence rather than invent a line; imported evidence is explicitly noted.
    for ref in refs:
        locations[ref]={'line':1,'column':1}
        for i,line in enumerate(doc.splitlines(),1):
            if 'ProjectReference' in line and PurePosixPath(ref).name in line:
                locations[ref]={'line':i,'column':1};break
    package_refs,assets_hash=package_assets(root,path,props,items,target)
    require(len(package_refs)<=MAX_ASSEMBLIES,'nuget-compile-asset-budget')
    # MSBuild returns evaluated global Using items, including aliases/static.
    usings=[]
    for item in items.get('Using',[]):
        name=item['Identity'];alias=item.get('Alias','');static=item.get('Static','').lower()=='true'
        require(re.fullmatch(r'[A-Za-z_][\w.]*(?:<[\w., ]+>)?',name) is not None and (not alias or re.fullmatch(r'[A-Za-z_]\w*',alias)),'unsupported-evaluated-using')
        usings.append(('global using '+(alias+' = ' if alias else 'static ' if static else '')+name+';'))
    assembly=props.get('AssemblyName','');require(re.fullmatch(r'[\w.-]{1,200}',assembly) is not None,'unsupported-assembly-name')
    language=props.get('LangVersion') or 'default';require(re.fullmatch(r'\d{1,2}(?:\.\d)?|default|latest|latestmajor|preview',language,re.I),'unsupported-language-version')
    constants=sorted({x for x in re.split(r'[;,\s]+',props.get('DefineConstants','')) if x})
    require(all(re.fullmatch(r'[A-Za-z_]\w*',x) for x in constants),'unsupported-define-constants')
    nullable=(props.get('Nullable') or 'disable').lower();output=(props.get('OutputType') or 'Library').lower()
    require(nullable in ('enable','disable','warnings','annotations') and output in ('library','exe','winexe'),'unsupported-compiler-option')
    # Account for generated inputs without claiming full solution coverage.
    gaps=[]
    if items.get('AdditionalFiles') or items.get('Analyzer'):
        gaps.append({'project':path,'reason':'evaluated-analyzers-or-additional-files-not-executed'})
    # Assets may include analyzers/build targets even if evaluation does not
    # surface them before ResolvePackageAssets. Flag all package projects as
    # build/generator-unqualified, not compilation failures.
    if package_refs:gaps.append({'project':path,'reason':'nuget-restored-reference-assemblies-only'})
    return dict(path=path,assembly=assembly,target=target,configuration=configuration,constants=constants,
                language=language,nullable=nullable,implicit_usings=False,allow_unsafe=props.get('AllowUnsafeBlocks','').lower()=='true',
                output=output,references=refs,framework_refs=frameworks,reference_locations=locations,
                reference_files=package_refs,global_usings=usings,assets_hash=assets_hash,files=list(read_many(sources).values())),gaps
