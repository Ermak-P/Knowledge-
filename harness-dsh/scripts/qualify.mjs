// Strict, repeatable local qualification. No package installation or live LLM.
import { runQualificationProcess } from './qualification-process.mjs'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
const root=fileURLToPath(new URL('../',import.meta.url))
const dir=mkdtempSync(join(tmpdir(),'dsh-qualification-'))
const evidence=join(dir,'evidence');mkdirSync(evidence)
const env={...process.env,DSH_DOTNET_ACCEPTANCE:'1',DSH_QUALIFICATION_EVIDENCE:evidence,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1'}
const deadline=performance.now()+90*60*1000
const testkitOnly=process.argv.includes('--testkit-only')
const report={version:2,scope:testkitOnly?'testkit':'architecture',stages:[],platform:process.platform,arch:process.arch,node:process.version,started:new Date().toISOString(),suites:[],status:'incomplete'}
const save=()=>writeFileSync(join(dir,'qualification.json'),JSON.stringify(report,null,2))
const command=(name,exe,args,options={})=>{
  const started=performance.now()
  if(report.cleanupUnverified)throw Error('previous command timed out; process-tree cleanup unverified; stop executing further commands')
  const remaining=Math.floor(deadline-started)
  if(remaining<=0)throw Error('qualification overall time budget exhausted')
  const timeout=Math.min(remaining,options.timeout??20*60*1000)
  const result=runQualificationProcess(exe,args,{cwd:root,env,encoding:'utf8',maxBuffer:64*1024*1024,windowsHide:true,shell:false,...options,timeout,killSignal:'SIGKILL'})
  const stdout=result.stdout??'',stderr=result.stderr??''
  writeFileSync(join(dir,name+'.stdout.log'),stdout)
  writeFileSync(join(dir,name+'.stderr.log'),stderr)
  const row={name,exitCode:result.status,signal:result.signal??null,error:result.error?String(result.error):null,elapsedMs:Math.round(performance.now()-started),...(result.controlDirectory?{controlDirectory:result.controlDirectory}:{})}
  report.suites.push(row)
  if(result.cleanupUnverified||result.error?.code==='ETIMEDOUT'||result.error?.code==='ENOBUFS'||result.status===124){row.cleanupUnverified=true;report.cleanupUnverified=true}
  if(result.status!==0||result.error){row.status='failed';save();throw Error(name+' failed: '+(row.error??'exit '+result.status))}
  return {stdout,row}
}
const suite=(name,files,allowedSkip)=>{
  const {stdout,row}=command(name,process.execPath,['--experimental-strip-types','--test','--test-concurrency=1','--test-reporter=tap',...files])
  const count=key=>Number([...stdout.matchAll(new RegExp('^# '+key+' (\\d+)\\s*$','gm'))].at(-1)?.[1]??NaN)
  const skips=stdout.split(/\r?\n/).filter(line=>/^ok \d+ - .* # SKIP(?: |$)/.test(line))
  Object.assign(row,{tests:count('tests'),passed:count('pass'),failed:count('fail'),cancelled:count('cancelled'),skipped:count('skipped'),todo:count('todo'),skipLines:skips})
  if(!Number.isInteger(row.tests)||row.tests<=0||row.failed!==0||row.cancelled!==0||row.todo!==0||!Number.isInteger(row.skipped)||row.tests!==row.passed+row.skipped||skips.length!==row.skipped||skips.some(line=>!allowedSkip(line))){
    row.status='failed';save();throw Error(name+' did not execute every required test; inspect TAP log')
  }
  row.status='passed';save()
  console.log(name+': '+row.passed+' passed, '+row.skipped+' explicitly allowed skips, '+row.elapsedMs+' ms')
}
// Independent failures are collected. A timeout is different: never start
// another process while settlement of the timed-out process tree is unknown.
const stage=(name,fn,requires=[])=>{
  const missing=requires.filter(n=>!report.stages.some(s=>s.name===n&&s.status==='passed'))
  const row={name,status:'blocked'}
  report.stages.push(row)
  if(missing.length||report.cleanupUnverified){row.reason=report.cleanupUnverified?'prior process cleanup unverified':'prerequisites: '+missing.join(', ');save();return}
  try{fn();row.status='passed'}catch(error){row.status='failed';row.reason=String(error);console.error(name+': '+row.reason)}
  save()
}
try{
  console.log('Qualification artifacts: '+dir)
  stage('node',()=>{
    const [major,minor,patch]=process.versions.node.split('.').map(Number)
    if(!(major===24&&(minor>22||minor===22&&patch>=3)||major>26||major===26&&(minor>13||minor===13&&patch>=1)))throw Error('Unsupported Node version: use ^24.22.3 or >=26.13.1')
  })
  stage('git-baseline',()=>{
    report.commit=command('git-head','git',['rev-parse','HEAD']).stdout.trim()
    report.dirty=command('git-status','git',['status','--porcelain']).stdout.trim().length>0
    if(report.dirty)throw Error('qualification requires a clean checkout')
  })
  stage('sdk',()=>{
    const sdk=command('sdk','dotnet',['--version']).stdout.trim()
    if(!/^10\./.test(sdk))throw Error('The checked-in qualification fixture requires .NET 10 SDK, selected '+sdk)
    report.sdk=sdk
  })
  const linuxSkip=line=>process.platform!=='win32'&&/(?:NTFS seal rejects|directory batching preserves|Windows workspace-write check uses)/.test(line)
  stage('unit',()=>{
    const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
    const unitFiles=pkg.scripts.test.split(/\s+/).filter(x=>/^tests\/[\w./-]+\.test\.ts$/.test(x))
    if(!unitFiles.length)throw Error('No unit files selected from package.json')
    suite('unit',unitFiles,linuxSkip)
  },['node'])
  stage('upstream-libraries',()=>suite('upstream-libraries',['tests/library.test.ts'],()=>false),['node'])
  stage('upstream-api',()=>{
    const upstream=command('upstream-api-probe',process.execPath,['--experimental-strip-types','scripts/probe-upstream.mjs'])
    report.upstream=JSON.parse(upstream.stdout)
    if(report.upstream.schema.status!=='passed-public-export')throw Error('Native schema validator parity is unverified')
  },['node'])
  stage('native',()=>suite('native',['tests/native.test.ts','tests/native-evidence.test.ts','tests/native-engineering.test.ts'],line=>!env.DSH_KNOWLEDGE_PYTHON&&/ - native Harness lifecycle with read-only Knowledge MCP # SKIP(?: |$)/.test(line)),['node','sdk'])
  stage('sdk-acceptance',()=>suite('sdk-acceptance',['tests/dotnet-acceptance.test.ts'],()=>false),['node','sdk'])
  stage('msbuild-evaluation',()=>{
    const evaluated=command('msbuild-evaluation','dotnet',['msbuild',join(root,'fixtures','dotnet','App','App.csproj'),'-getProperty:TargetFramework,OutputType,AssemblyName','-getItem:Compile','-nologo']).stdout
    const values=JSON.parse(evaluated)
    if(values.Properties?.TargetFramework!=='net10.0'||!values.Items?.Compile?.some(item=>String(item.Identity).endsWith('Calculator.cs')))throw Error('Unexpected evaluated SDK fixture properties/items')
  },['sdk'])
  stage('sdk-probe',()=>{
    const sdkProbe=join(dir,'sdk-probe')
    cpSync(join(root,'qualification','SdkProbe'),sdkProbe,{recursive:true,filter:p=>!/(?:^|[\\/])(?:bin|obj)$/.test(p)})
    const probe=join(sdkProbe,'SdkProbe.csproj')
    command('sdk-probe-restore','dotnet',['restore',probe,'--configfile',join(sdkProbe,'NuGet.Config')])
    command('sdk-probe','dotnet',['run','--project',probe,'--no-restore','--configuration','Release','--disable-build-servers'])
  },['sdk'])
  stage('structured-msbuild-probe',()=>{
    const msbuild=command('structured-msbuild-probe',process.execPath,['--experimental-strip-types','scripts/probe-msbuild.mjs'])
    report.msbuild=JSON.parse(msbuild.stdout)
    if(report.msbuild.status!=='passed-synthetic-sdk-parity')throw Error('Structured MSBuild probe did not establish fixture parity')
  },['node','sdk'])
  if(env.DSH_QUALIFICATION_MATRIX_CONFIG)stage('translation-probe',()=>{
    const comparison=command('translation-probe',process.execPath,['--experimental-strip-types','scripts/probe-vstest.mjs',env.DSH_QUALIFICATION_MATRIX_CONFIG])
    report.translation=JSON.parse(comparison.stdout)
  },['node','sdk'])
  else report.translation={status:'unverified',reason:'Offline fixture manifest not supplied'}
  stage('git-final',()=>{
    const finalCommit=command('git-final-head','git',['rev-parse','HEAD']).stdout.trim()
    report.dirty=report.dirty||command('git-final-status','git',['status','--porcelain']).stdout.trim().length>0||finalCommit!==report.commit
    if(report.dirty)throw Error('checkout changed during qualification')
  },['git-baseline'])
  report.gates={installedDesktop:'unverified',allAdapters:'unverified',nativeProcessReplacement:'unverified',enterpriseRoslyn:'unverified'}
  report.architectureQualification='unverified: E1-E10 and installed Desktop still require separate evidence'
  const passed=report.stages.every(s=>s.status==='passed')
  report.testkitStatus=passed?(process.platform==='win32'&&process.arch==='x64'?'passed-native-windows-testkit':'passed-native-testkit-other-platform'):'failed-or-blocked'
  report.status=!passed?'failed-or-blocked':testkitOnly?report.testkitStatus:'testkit-passed-architecture-unverified'
  process.exitCode=!passed?1:testkitOnly?0:2
}catch(error){
  report.status='failed';report.reason=String(error);console.error(report.reason);process.exitCode=1
}finally{
  report.finished=new Date().toISOString();save()
  console.log('Qualification status: '+report.status+'; report: '+join(dir,'qualification.json'))
}
