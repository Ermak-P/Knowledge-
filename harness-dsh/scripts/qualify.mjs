// Strict, repeatable local qualification. No package installation or live LLM.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
const root=fileURLToPath(new URL('../',import.meta.url))
const dir=mkdtempSync(join(tmpdir(),'dsh-qualification-'))
const evidence=join(dir,'evidence');mkdirSync(evidence)
const env={...process.env,DSH_DOTNET_ACCEPTANCE:'1',DSH_QUALIFICATION_EVIDENCE:evidence,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1'}
const report={version:1,platform:process.platform,arch:process.arch,node:process.version,started:new Date().toISOString(),suites:[],status:'incomplete'}
const save=()=>writeFileSync(join(dir,'qualification.json'),JSON.stringify(report,null,2))
const command=(name,exe,args,options={})=>{
  const started=performance.now()
  const result=spawnSync(exe,args,{cwd:root,env,encoding:'utf8',maxBuffer:64*1024*1024,windowsHide:true,shell:false,...options})
  const stdout=result.stdout??'',stderr=result.stderr??''
  writeFileSync(join(dir,name+'.stdout.log'),stdout)
  writeFileSync(join(dir,name+'.stderr.log'),stderr)
  const row={name,exitCode:result.status,signal:result.signal??null,error:result.error?String(result.error):null,elapsedMs:Math.round(performance.now()-started)}
  report.suites.push(row)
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
try{
  console.log('Qualification artifacts: '+dir)
  const [major,minor,patch]=process.versions.node.split('.').map(Number)
  if(!(major===24&&(minor>22||minor===22&&patch>=3)||major>26||major===26&&(minor>13||minor===13&&patch>=1)))throw Error('Unsupported Node version: use ^24.22.3 or >=26.13.1')
  report.commit=command('git-head','git',['rev-parse','HEAD']).stdout.trim()
  report.dirty=command('git-status','git',['status','--porcelain']).stdout.trim().length>0
  const sdk=command('sdk','dotnet',['--version']).stdout.trim()
  if(!/^10\./.test(sdk))throw Error('The checked-in qualification fixture requires .NET 10 SDK, selected '+sdk)
  report.sdk=sdk
  const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8'))
  const unitFiles=pkg.scripts.test.split(/\s+/).filter(x=>/^tests\/[\w./-]+\.test\.ts$/.test(x))
  if(!unitFiles.length)throw Error('No unit files selected from package.json')
  const linuxSkip=line=>process.platform!=='win32'&&/(?:NTFS seal rejects|directory batching preserves|Windows workspace-write check uses)/.test(line)
  suite('unit',unitFiles,linuxSkip)
  // Exercise the existing vendored libraries, not just the lifecycle doubles.
  suite('upstream-libraries',['tests/library.test.ts'],()=>false)
  const upstream=command('upstream-api-probe',process.execPath,['--experimental-strip-types','scripts/probe-upstream.mjs'])
  report.upstream=JSON.parse(upstream.stdout)
  if(report.upstream.schema.status!=='passed-public-export')throw Error('Native schema validator parity is unverified')
  suite('native',['tests/native.test.ts','tests/native-evidence.test.ts','tests/native-engineering.test.ts'],line=>!env.DSH_KNOWLEDGE_PYTHON&&/ - native Harness lifecycle with read-only Knowledge MCP # SKIP(?: |$)/.test(line))
  suite('sdk-acceptance',['tests/dotnet-acceptance.test.ts'],()=>false)
  // Separate offline official-SDK feasibility probe; never replace native gates.
  const evaluated=command('msbuild-evaluation','dotnet',['msbuild',join(root,'fixtures','dotnet','App','App.csproj'),'-getProperty:TargetFramework,OutputType,AssemblyName','-getItem:Compile','-nologo']).stdout
  const values=JSON.parse(evaluated)
  if(values.Properties?.TargetFramework!=='net10.0'||!values.Items?.Compile?.some(item=>String(item.Identity).endsWith('Calculator.cs')))throw Error('Unexpected evaluated SDK fixture properties/items')
  // Build probes in the retained temp directory, not in the checked-out tree.
  const sdkProbe=join(dir,'sdk-probe')
  cpSync(join(root,'qualification','SdkProbe'),sdkProbe,{recursive:true,filter:p=>!/(?:^|[\\/])(?:bin|obj)$/.test(p)})
  const probe=join(sdkProbe,'SdkProbe.csproj')
  command('sdk-probe-restore','dotnet',['restore',probe,'--configfile',join(sdkProbe,'NuGet.Config')])
  command('sdk-probe','dotnet',['run','--project',probe,'--no-restore','--configuration','Release','--disable-build-servers'])
  const upstream=command('upstream-probe',process.execPath,['--experimental-strip-types','scripts/probe-upstream.mjs'])
  report.upstream=JSON.parse(upstream.stdout)
  const msbuild=command('structured-msbuild-probe',process.execPath,['--experimental-strip-types','scripts/probe-msbuild.mjs'])
  report.msbuild=JSON.parse(msbuild.stdout)
  if(report.msbuild.status!=='passed-synthetic-sdk-parity')throw Error('Structured MSBuild probe did not establish fixture parity')
  if(env.DSH_QUALIFICATION_MATRIX_CONFIG){
    const comparison=command('translation-probe',process.execPath,['--experimental-strip-types','scripts/probe-vstest.mjs',env.DSH_QUALIFICATION_MATRIX_CONFIG])
    report.translation=JSON.parse(comparison.stdout)
  }else report.translation={status:'unverified',reason:'Offline fixture manifest not supplied'}
  report.architectureQualification='unverified: E1-E10 and installed Desktop still require separate evidence'
  save()
  command('msbuild-probe',process.execPath,['--experimental-strip-types','scripts/probe-msbuild.mjs'])
  report.gates={installedDesktop:'unverified',allAdapters:'unverified',nativeProcessReplacement:'unverified',enterpriseRoslyn:'unverified'}
  const finalCommit=command('git-final-head','git',['rev-parse','HEAD']).stdout.trim()
  report.dirty=report.dirty||command('git-final-status','git',['status','--porcelain']).stdout.trim().length>0||finalCommit!==report.commit
  report.status=report.dirty?'passed-dirty-checkout-not-qualified':process.platform==='win32'&&process.arch==='x64'?'qualified-native-windows-testkit':'qualified-native-testkit-other-platform'
  if(report.dirty)process.exitCode=1
  // Installed Desktop is a separate runtime; this label deliberately does not claim Desktop qualification.
}catch(error){
  report.status='failed';report.reason=String(error);console.error(report.reason);process.exitCode=1
}finally{
  report.finished=new Date().toISOString();save()
  console.log('Qualification status: '+report.status+'; report: '+join(dir,'qualification.json'))
}
