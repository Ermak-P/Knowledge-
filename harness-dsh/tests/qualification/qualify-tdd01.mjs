// TDD-01 qualification, deliberately not part of the production plugin.
// Runs real compiler/analyzers in isolated temp projects using only local feeds.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, realpathSync, readdirSync, statSync } from 'node:fs'
import { resolve, join, dirname, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const base=dirname(fileURLToPath(import.meta.url))
const sha=b=>createHash('sha256').update(b).digest('hex')
const xml=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]))
export function parseArgs(argv){
  const opts={feeds:[],manifest:resolve(base,'../../tests/qualification/tdd-01/cases.json'),timeout:120000}
  for(let i=0;i<argv.length;i++){
    const key=argv[i],v=argv[++i]
    if(!v||v.startsWith('--'))throw Error('missing value for '+key)
    if(key==='--feed')opts.feeds.push(v)
    else if(key==='--out')opts.out=v
    else if(key==='--manifest')opts.manifest=resolve(v)
    else if(key==='--packages')opts.packages=v
    else if(key==='--timeout-ms')opts.timeout=Number(v)
    else throw Error('unknown argument: '+key)
  }
  if(!Number.isSafeInteger(opts.timeout)||opts.timeout<1000||opts.timeout>600000)throw Error('invalid timeout')
  return opts
}
export function validateManifest(m){
  if(m?.schemaVersion!==1||!/^net\d+\.\d+$/.test(m.targetFramework)||!m.profiles||!Array.isArray(m.cases)||!m.cases.length)throw Error('invalid qualification manifest')
  const names=new Set()
  for(const p of Object.values(m.profiles)){
    if(!p.packages||!p.prefix||typeof p.license!=='string')throw Error('invalid profile')
    for(const [id,version] of Object.entries(p.packages))
      if(!/^[A-Za-z0-9_.-]+$/.test(id)||!/^\d+\.\d+\.\d+(?:[-.][A-Za-z0-9.-]+)?$/.test(version))throw Error('package versions must be exact: '+id)
    if(p.analyzer&&!Object.hasOwn(p.packages,p.analyzer))throw Error('missing analyzer package')
  }
  for(const c of m.cases){
    if(!/^[A-Z0-9-]+$/.test(c.id)||names.has(c.id)||!Object.hasOwn(m.profiles,c.profile)||!c.defect||(!c.bad&&!c.badDeclaration)||(!c.good&&!c.goodDeclaration)||c.rule!==null&&!/^[A-Za-z]+\d+$/.test(c.rule))throw Error('invalid or duplicate case: '+c.id)
    names.add(c.id)
  }
  return m
}
export function sourceFor(c,p,variant){
  const declaration=c[variant+'Declaration']??('public void Probe() { '+c[variant]+' }')
  return ['using System;','using System.IO;','using System.Linq;','using System.Globalization;','using System.Threading.Tasks;',p.using,c.extra??'',p.attribute,'public class ProbeFixture {',p.test,declaration,'}'].join('\n')+'\n'
}
export function projectFor(m,c,p){
  return '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>'+xml(m.targetFramework)+'</TargetFramework><OutputType>'+xml(c.outputType??'Library')+'</OutputType><Nullable>enable</Nullable><EnableDefaultCompileItems>true</EnableDefaultCompileItems><RunAnalyzers>true</RunAnalyzers><RunAnalyzersDuringBuild>true</RunAnalyzersDuringBuild><NuGetAudit>false</NuGetAudit><TreatWarningsAsErrors>false</TreatWarningsAsErrors><UseSharedCompilation>false</UseSharedCompilation><RestoreIgnoreFailedSources>false</RestoreIgnoreFailedSources><ImportDirectoryBuildProps>false</ImportDirectoryBuildProps><ImportDirectoryBuildTargets>false</ImportDirectoryBuildTargets><ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally><RestoreAdditionalProjectSources></RestoreAdditionalProjectSources><RestoreAdditionalProjectFallbackFolders></RestoreAdditionalProjectFallbackFolders></PropertyGroup><ItemGroup>'+Object.entries(p.packages).map(([id,version])=>'<PackageReference Include="'+xml(id)+'" Version="['+xml(version)+']" />').join('')+'</ItemGroup></Project>\n'
}
export function readSarif(doc){
  if(!doc||!Array.isArray(doc.runs)||!doc.runs.length)throw Error('missing SARIF runs')
  return doc.runs.flatMap(run=>{
    if(!Array.isArray(run.results))throw Error('missing SARIF results')
    return run.results.map(r=>{
      const location=r.locations?.[0]?.physicalLocation??r.locations?.[0]?.resultFile??{}
      return {id:String(r.ruleId??''),level:r.level??'warning',message:typeof r.message==='string'?r.message:r.message?.text??'',file:location.artifactLocation?.uri??location.uri??'',line:location.region?.startLine??null}
    })
  })
}
// Classify only observations from completed real builds. Unmapped analyzer
// findings are candidates for human review, never automatic coverage.
export function classifyPair(c,p,bad,good){
  if(!bad?.valid||!good?.valid)return {status:'unverified',reason:'missing/incomplete build or analyzer evidence'}
  const ids=x=>new Set(x.diagnostics.filter(d=>d.file.endsWith('Probe.cs')||c.profile==='compiler'&&d.id===c.rule&&!d.file).map(d=>d.id))
  const a=ids(bad),b=ids(good)
  if(good.exitCode!==0||good.diagnostics.some(d=>d.level==='error'))return {status:'unverified',reason:'correct control did not compile'}
  if(c.profile!=='compiler'&&(bad.exitCode!==0||bad.diagnostics.some(d=>d.level==='error'&&/^CS\d+$/.test(d.id))))return {status:'unverified',reason:'defective analyzer fixture did not compile independently'}
  if(c.control)return {status:'control-observed',badRules:[...a],goodRules:[...b]}
  if(c.rule){
    if(c.profile==='compiler'&&bad.exitCode===0)return {status:'unverified',reason:'expected compiler rejection but build succeeded'}
    if(a.has(c.rule)&&!b.has(c.rule))return {status:'rule-detected',rule:c.rule}
    return {status:'gap',reason:b.has(c.rule)?'rule also flagged correct control':'target rule did not detect defect',rule:c.rule}
  }
  const candidates=[...a].filter(id=>id.startsWith(p.prefix)&&!b.has(id))
  return candidates.length?{status:'candidate-review',candidates}:{status:'gap',reason:'no distinguishing diagnostic from this analyzer'}
}
function localDir(value){
  if(!value||/^(?:https?|ftp|file):/i.test(value)||/^(?:\\\\|\/\/)/.test(value))throw Error('only local directory paths are permitted: '+value)
  const path=realpathSync(resolve(value))
  if(!statSync(path).isDirectory()||/^(?:\\\\|\/\/)/.test(path))throw Error('not a local directory: '+value)
  return path
}
function main(){
  const opts=parseArgs(process.argv.slice(2)),manifestBytes=readFileSync(opts.manifest),m=validateManifest(JSON.parse(manifestBytes))
  const root=mkdtempSync(join(tmpdir(),'dsh-tdd01-')),out=opts.out?resolve(opts.out):join(root,'evidence')
  // Refuse overwriting an existing run or following a preexisting output alias.
  mkdirSync(out,{recursive:false})
  const empty=join(root,'empty-feed');mkdirSync(empty)
  const feeds=opts.feeds.map(localDir)
  const packages=opts.packages?localDir(opts.packages):undefined
  const nuget=join(root,'NuGet.Config')
  writeFileSync(nuget,'<configuration><packageSources><clear/>'+[...feeds,empty].map((p,i)=>'<add key="local'+i+'" value="'+xml(p)+'"/>').join('')+'</packageSources><disabledPackageSources><clear/></disabledPackageSources><fallbackPackageFolders><clear/></fallbackPackageFolders></configuration>')
  const env={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',DOTNET_SKIP_FIRST_TIME_EXPERIENCE:'1',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true',DOTNET_CLI_UI_LANGUAGE:'en-US',MSBUILDDISABLENODEREUSE:'1',...(packages?{NUGET_PACKAGES:packages}:{})}
  const run=(args,cwd,log)=>{
    const start=Date.now(),r=spawnSync('dotnet',args,{cwd,env,encoding:'utf8',windowsHide:true,shell:false,timeout:opts.timeout,maxBuffer:16*1024*1024})
    const meta={args,exitCode:r.status,signal:r.signal??null,error:r.error?String(r.error):null,elapsedMs:Date.now()-start}
    writeFileSync(join(out,log+'.log'),(r.stdout??'')+'\n'+(r.stderr??''))
    writeFileSync(join(out,log+'.json'),JSON.stringify(meta,null,2))
    return {...meta,stdout:r.stdout??'',stderr:r.stderr??''}
  }
  const info=run(['--info'],root,'dotnet-info')
  const report={schemaVersion:1,status:'unverified',manifestHash:sha(manifestBytes),targetFramework:m.targetFramework,platform:process.platform,arch:process.arch,node:process.version,createdAt:new Date().toISOString(),offlineConfiguration:{sources:feeds,packages:packages??'environment/default cache',networkIsolation:'not proven by local-source configuration alone'},sdk:{exitCode:info.exitCode,error:info.error,info:info.stdout},cases:[],profiles:m.profiles}
  writeFileSync(join(out,'cases.json'),manifestBytes)
  const finish=()=>{
    // Absence of a warning is not a measured gap if the matching analyzer
    // cannot first demonstrate its documented positive control.
    for(const [profile,p] of Object.entries(m.profiles)){
      const rows=report.cases.filter(x=>x.profile===profile)
      const canaries=rows.filter(x=>m.cases.find(c=>c.id===x.id)?.canary)
      const passed=canaries.find(x=>x.status==='rule-detected')
      const signature=x=>JSON.stringify((x?.analyzerPaths??[]).map(a=>[a.name,a.sha256]).sort())
      for(const row of rows){
        if(row.status==='unverified')continue
        if(!passed||p.analyzer&&['bad','good'].some(v=>signature(row.observations?.[v])!==signature(passed.observations?.bad))){
          row.observedStatus=row.status;row.status='unverified';row.reason='profile canary unavailable or resolved analyzer binaries differ'
        }
      }
    }
    report.counts=Object.fromEntries([...new Set(report.cases.map(x=>x.status))].map(k=>[k,report.cases.filter(x=>x.status===k).length]))
    report.status=report.cases.length===m.cases.length&&report.cases.every(x=>!['unverified'].includes(x.status))?'measured-needs-independent-review':'unverified'
    writeFileSync(join(out,'matrix.json'),JSON.stringify(report,null,2)+'\n')
    writeFileSync(join(out,'matrix.tsv'),['id\tprofile\tdefect\trule\tstatus\treason',...report.cases.map(x=>[x.id,x.profile,x.defect,x.rule??'',x.status,x.reason??''].map(v=>String(v).replace(/[\r\n\t]/g,' ')).join('\t'))].join('\n')+'\n')
    const artifacts=readdirSync(out).filter(x=>x!=='sha256.json').sort().map(path=>({path,sha256:sha(readFileSync(join(out,path)))}))
    writeFileSync(join(out,'sha256.json'),JSON.stringify(artifacts,null,2)+'\n')
    console.log(JSON.stringify({status:report.status,counts:report.counts,evidence:out},null,2))
    if(report.status==='unverified')process.exitCode=2
  }
  if(info.exitCode!==0||info.error){
    report.cases=m.cases.map(c=>({id:c.id,profile:c.profile,defect:c.defect,rule:c.rule,status:'unverified',reason:'dotnet SDK unavailable: '+(info.error??info.exitCode)}))
    finish();return
  }
  for(const c of m.cases){
    const p=m.profiles[c.profile],results={}
    for(const variant of ['bad','good']){
      const label=c.id+'-'+variant,dir=join(root,label);mkdirSync(dir)
      const project=join(dir,'Probe.csproj'),source=sourceFor(c,p,variant),csproj=projectFor(m,c,p)
      writeFileSync(project,csproj);writeFileSync(join(dir,'Probe.cs'),source)
      writeFileSync(join(out,label+'.cs'),source);writeFileSync(join(out,label+'.csproj'),csproj)
      // Force only the documented target rule on, leaving other diagnostics
      // visible at their defaults. Candidate probes never claim all rules ran.
      writeFileSync(join(dir,'.editorconfig'),'root = true\n[*.cs]\n'+(c.rule&&c.profile!=='compiler'?'dotnet_diagnostic.'+c.rule+'.severity = warning\n':''))
      const restore=run(['restore',project,'--configfile',nuget,'--disable-parallel','-p:NuGetAudit=false','-p:ImportDirectoryBuildProps=false','-p:ImportDirectoryBuildTargets=false','-p:ManagePackageVersionsCentrally=false',...[...feeds,empty].flatMap(p=>['--source',p])],dir,label+'-restore')
      if(restore.exitCode!==0||restore.error){results[variant]={valid:false,reason:'offline restore unavailable',restore};continue}
      try{
      const assetsPath=join(dir,'obj','project.assets.json'),assets=JSON.parse(readFileSync(assetsPath,'utf8'))
      const resolved=Object.keys(assets.libraries??{}).sort()
      const exact=Object.entries(p.packages).every(([id,v])=>resolved.some(x=>x.toLowerCase()===(id+'/'+v).toLowerCase()))
      writeFileSync(join(out,label+'-assets.json'),JSON.stringify({resolved,libraries:assets.libraries,packageFolders:assets.packageFolders},null,2))
      const packageEvidence=[]
      for(const [id,version] of Object.entries(p.packages)){
        const lib=Object.entries(assets.libraries??{}).find(([k])=>k.toLowerCase()===(id+'/'+version).toLowerCase())?.[1]
        if(!lib?.path)continue
        for(const folder of Object.keys(assets.packageFolders??{})){
          const dir=join(folder,lib.path)
          if(!existsSync(dir))continue
          const nuspec=join(dir,id.toLowerCase()+'.nuspec')
          const licenseFiles=(lib.files??[]).filter(f=>/^(?:[^/]+\/)*(?:licen[cs]e|copying)(?:\.[^/]+)?$/i.test(f))
          const evidence={id,version,nuspec:null,licenses:[]}
          if(existsSync(nuspec)){
            const bytes=readFileSync(nuspec)
            writeFileSync(join(out,label+'-'+id+'.nuspec'),bytes)
            evidence.nuspec=sha(bytes)
          }
          for(const file of licenseFiles){
            const source=join(dir,file)
            if(!existsSync(source))continue
            const bytes=readFileSync(source),name=label+'-'+id+'-license-'+evidence.licenses.length+'.txt'
            writeFileSync(join(out,name),bytes);evidence.licenses.push({file,name,sha256:sha(bytes)})
          }
          packageEvidence.push(evidence);break
        }
      }
      const analyzerPaths=[]
      if(p.analyzer){
        const name=p.analyzer+'/'+p.packages[p.analyzer]
        const lib=Object.entries(assets.libraries??{}).find(([k])=>k.toLowerCase()===name.toLowerCase())?.[1]
        for(const file of lib?.files??[]){
          if(!/^analyzers\/.*\.dll$/i.test(file)||/\/[^/]+\.resources\.dll$/i.test(file))continue
          for(const folder of Object.keys(assets.packageFolders??{})){
            const target=join(folder,lib.path,file)
            if(existsSync(target)){analyzerPaths.push({name:file,sha256:sha(readFileSync(target))});break}
          }
        }
      }
      const sarif=join(dir,'diagnostics.sarif')
      const build=run(['build',project,'--no-restore','--no-incremental','-p:ImportDirectoryBuildProps=false','-p:ImportDirectoryBuildTargets=false','-p:ManagePackageVersionsCentrally=false','-p:RunAnalyzers=true','-p:RunAnalyzersDuringBuild=true','-p:ErrorLog='+sarif+',version=2.1','-bl:'+join(out,label+'.binlog')],dir,label+'-build')
      let diagnostics=[],sarifError=null
      try{const bytes=readFileSync(sarif);writeFileSync(join(out,label+'.sarif'),bytes);diagnostics=readSarif(JSON.parse(bytes))}catch(e){sarifError=String(e)}
      const analyzerFailure=/\b(?:AD0001|AD0002|CS8032|CS8034|CS9057|CS8784|CS8785)\b/.test(build.stdout+'\n'+build.stderr)||diagnostics.some(d=>/^(AD0001|AD0002|CS8032|CS8034|CS9057|CS8784|CS8785)$/.test(d.id))
      const valid=exact&&!build.error&&Number.isInteger(build.exitCode)&&!sarifError&&!analyzerFailure&&(!p.analyzer||analyzerPaths.length>0)
      results[variant]={valid,exitCode:build.exitCode,diagnostics,analyzerPaths,packageEvidence,exactPackages:exact,resolved,sarifError,analyzerFailure,reason:valid?null:'missing, incompatible or incomplete analyzer/build evidence'}
      }catch(error){results[variant]={valid:false,reason:'qualification evidence unavailable: '+String(error)}}
    }
    report.cases.push({id:c.id,profile:c.profile,defect:c.defect,rule:c.rule,license:p.license,source:p.source,...classifyPair(c,p,results.bad,results.good),observations:results})
  }
  finish()
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main()
