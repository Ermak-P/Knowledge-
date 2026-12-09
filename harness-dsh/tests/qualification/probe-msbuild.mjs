// Qualification only: use a disposable synthetic project, never a user's source.
import assert from 'node:assert/strict'
import { runQualificationProcess } from './qualification-process.mjs'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { compilerDiagnostics } from '../../src/dotnet/index.ts'
const base=mkdtempSync(join(tmpdir(),'dsh-msbuild-probe-'))
const work=join(base,'work'),probe=join(base,'probe'),output=join(base,'probe-bin')
mkdirSync(work);mkdirSync(probe)
const source=fileURLToPath(new URL('../../tests/qualification/MsbuildProbe/',import.meta.url))
cpSync(source,probe,{recursive:true,filter:p=>!/[\\/](bin|obj)$/.test(p)})
const config=join(probe,'NuGet.Config'),project=join(work,'Fixture.csproj')
const environment={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1'}
const deadline=performance.now()+20*60*1000
const report={status:'unverified',directory:base,commands:[]}
function command(name,args,expected=0){
  const start=performance.now(),remaining=Math.floor(deadline-start)
  if(remaining<=0)throw Error('MSBuild probe time budget exhausted')
  const r=runQualificationProcess('dotnet',args,{cwd:base,env:environment,encoding:'utf8',maxBuffer:8*1024*1024,windowsHide:true,timeout:Math.min(remaining,5*60*1000),killSignal:'SIGKILL'})
  if(r.cleanupUnverified||r.error?.code==='ETIMEDOUT'||r.error?.code==='ENOBUFS')report.cleanupUnverified=true
  const stdout=r.stdout??'',stderr=r.stderr??''
  writeFileSync(join(base,name+'.stdout.log'),stdout);writeFileSync(join(base,name+'.stderr.log'),stderr)
  report.commands.push({name,exitCode:r.status,elapsedMs:Math.round(performance.now()-start)})
  if(r.error||!Number.isInteger(r.status)||(expected===0?r.status!==0:r.status===0))throw Error(name+' unexpected outcome: '+String(r.error??r.status))
  return {stdout,stderr}
}
try{
  if(/[,;]/.test(base))throw Error('MSBuild logger arguments cannot safely encode this temporary path')
  const probeProject=join(probe,'MsbuildProbe.csproj')
  command('restore-probe',['restore',probeProject,'--configfile',config])
  command('build-probe',['build',probeProject,'--no-restore','-o',output,'--disable-build-servers'])
  const dll=join(output,'MsbuildProbe.dll')
  writeFileSync(project,'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><NuGetAudit>false</NuGetAudit><EnableDefaultCompileItems>false</EnableDefaultCompileItems></PropertyGroup><ItemGroup><Compile Include="Program.cs"/><Compile Include="Optional.cs" Condition="&apos;$(ProbeOptional)&apos; == &apos;true&apos;"/></ItemGroup><Target Name="DoNotEvaluateTargets" BeforeTargets="Build" Condition="&apos;$(ProbeEvaluationOnly)&apos; == &apos;true&apos;"><Error Text="A target executed during evaluation"/></Target></Project>')
  writeFileSync(join(work,'Program.cs'),'public static class Program { public static int Main(string[] args, System.IO.TextReader input) => 0; }')
  writeFileSync(join(work,'Optional.cs'),'public sealed class Optional {}')
  const evaluation=(value)=>JSON.parse(command('evaluate-'+value,['msbuild',project,'-getProperty:TargetFramework,AssemblyName,OutputType','-getItem:Compile','-p:ProbeEvaluationOnly=true','-p:ProbeOptional='+value,'-nologo']).stdout)
  const off=evaluation('false'),on=evaluation('true')
  assert.equal(off.Properties.TargetFramework,'net10.0')
  assert.equal(off.Properties.OutputType,'Exe')
  assert.equal(off.Items.Compile.some(x=>x.Identity==='Optional.cs'),false)
  assert.equal(on.Items.Compile.some(x=>x.Identity==='Optional.cs'),true)
  command('restore-fixture',['restore',project,'--configfile',config])
  const compact=join(base,'diagnostics.json'),binary=join(base,'build.binlog')
  const build=command('failed-build',['build',project,'--no-restore','--disable-build-servers','-logger:QualificationLogger,'+dll+';'+compact,'-bl:'+binary+';ProjectImports=None'],1)
  const live=JSON.parse(readFileSync(compact,'utf8'))
  const replay=JSON.parse(command('replay',['exec',dll,binary]).stdout)
  for(const item of [live,replay]){
    assert.equal(item.finished,true)
    assert.equal(item.succeeded,false)
    assert.equal(item.overflow,false)
    assert.ok(item.diagnostics.some(x=>x.Code==='CS5001'&&x.Severity==='error'))
    assert.ok(item.diagnostics.some(x=>x.Code==='CS0028'&&x.Line>0&&x.File.endsWith('Program.cs')))
  }
  const keys=d=>d.diagnostics.filter(x=>['CS0028','CS5001'].includes(x.Code)).map(x=>JSON.stringify([x.Severity,x.Code,x.File,x.Project,x.Line,x.Column,x.EndLine,x.EndColumn,x.Message])).sort()
  assert.deepEqual(keys(live),keys(replay))
  const text=compilerDiagnostics(build.stdout+'\n'+build.stderr,p=>p.replaceAll('\\','/'))
  report.status='passed-synthetic-sdk-parity'
  report.msbuild=live.msbuild;report.compactBytes=statSync(compact).size;report.binlogBytes=statSync(binary).size
  report.textCorrelation=text;report.structured=live.diagnostics.filter(x=>['CS0028','CS5001'].includes(x.Code))
  report.limitation='Synthetic .NET 10 SDK fixture, both loggers on one failed build. No production logger adoption or enterprise/sandbox parity asserted.'
}catch(error){report.status='failed';report.reason=String(error);process.exitCode=report.cleanupUnverified?124:1}
finally{writeFileSync(join(base,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2))}
