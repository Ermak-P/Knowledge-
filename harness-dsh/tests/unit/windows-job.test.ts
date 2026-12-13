import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { executeWindowsJob, windowsDotnetCommand, WindowsJobCleanupError, msbuildEvaluationArgs, shellPathArgument } from '../../src/dotnet/process/windows-job.ts'

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'dsh-job-protocol-'));t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const marker=(name,value='')=>writeFileSync(join(dir,name),value)
  const has=name=>existsSync(join(dir,name))
  const controller=new AbortController(),policy={trusted:true}
  const request={command:'trusted',workdir:dir,timeoutMs:5000,signal:controller.signal,sandboxPolicy:policy}
  const result={exitCode:0,signal:null,timedOut:false,aborted:false,stdout:{text:'ok'},stderr:{text:''}}
  const shell=run=>({resolve:spec=>{assert.equal(spec.onExpiry,'none');assert.equal(spec.sandboxPolicy,policy);assert.notEqual(spec.signal,controller.signal);return spec},async execute(spec){return {result:()=>run(spec)}}})
  return {dir,marker,has,controller,request,result,shell}
}
async function until(fn){for(let i=0;i<100&&!fn();i++)await delay(5);assert.ok(fn(),'condition not reached')}

test('Windows native command uses the DSH PowerShell boundary and preserves frozen arguments',()=>{
  const quote=p=>'"'+p+'"'
  const command=windowsDotnetCommand(quote,'C:/Plugin space/job.exe','C:/temp/job','test','C:/Repo name/A.Tests.csproj','C:/temp/trx')
  assert.match(command,/Get-Command dotnet -CommandType Application/)
  assert.match(command,/& "C:\/Plugin space\/job.exe" "C:\\temp\\job" \$PID \$dshDotnet test "C:\/Repo name\/A.Tests.csproj" --disable-build-servers --logger trx --results-directory "C:\/temp\/trx" -- \("RunConfiguration\.DotNetHostPath="\+\$dshDotnet\); \$dshJobExit=\$LASTEXITCODE; if \(\$dshJobExit -eq 125\)/)
  assert.ok(command.includes('[IO.FileMode]::CreateNew'))
  assert.ok(command.includes('[IO.File]::Delete($dshArmProbe)'))
  assert.ok(command.indexOf('arm-probe')>command.indexOf('if ($dshJobExit -eq 125)'))
  assert.ok(command.endsWith('exit $dshJobExit'))
  assert.throws(()=>windowsDotnetCommand(quote,'h','d','run','p','r'))
  const scratch=join(tmpdir(),'DSH compiler scratch')
  const binlog=join(scratch,'compile.binlog'),project=join(scratch,'Test.csproj'),assembly=join(scratch,'Harness.NativeTasks.dll')
  const build=windowsDotnetCommand(quote,'h',scratch,'build',project,scratch,undefined,true,false,undefined,undefined,undefined,binlog)
  assert.ok(build.includes(quote('-bl:'+binlog+';ProjectImports=None')))
  const replay=windowsDotnetCommand(quote,'h',scratch,'msbuild',join(scratch,'GraphProbe.proj'),join(scratch,'evaluated-graph.tsv'),undefined,false,false,undefined,project,assembly,binlog)
  assert.ok(replay.includes(quote('-t:ObserveGraphAndCompiler')))
  assert.ok(replay.includes(quote('-p:HarnessBinlog='+binlog)))
  assert.ok(replay.includes(quote('-p:HarnessCompilerOutput='+join(scratch,'compiler-inputs.json'))))
  assert.throws(()=>windowsDotnetCommand(quote,'h',scratch,'build',project,scratch,undefined,true,false,undefined,undefined,undefined,join(scratch,'semi;colon','compile.binlog')),/invalid host binary log path/)
})

test('normal completion requires a native completion marker and preserves exit code',async t=>{
  const f=fixture(t)
  const actual=await executeWindowsJob(f.shell(async()=>{f.marker('armed','A');f.marker('done','D');return {...f.result,exitCode:7}}),f.request,f.dir,100)
  assert.equal(actual.exitCode,7);assert.equal(actual.aborted,false);assert.equal(actual.jobFailure,undefined);assert.equal(f.has('cancel'),false)
})

test('cancel waits for job acknowledgement, without prematurely aborting native shell',async t=>{
  const f=fixture(t);let acknowledged=false
  const pending=executeWindowsJob(f.shell(async spec=>{
    f.marker('armed','A');await until(()=>f.has('cancel'));assert.equal(spec.signal.aborted,false)
    await delay(20);acknowledged=true;f.marker('done','C');return {...f.result,exitCode:124}
  }),f.request,f.dir,150)
  await until(()=>f.has('armed'));f.controller.abort()
  const actual=await pending;assert.equal(acknowledged,true);assert.equal(actual.aborted,true);assert.equal(actual.timedOut,false)
})

test('timeout cancels an active job and preserves first cause even on later user abort',async t=>{
  const f=fixture(t);f.request.timeoutMs=15
  const actual=await executeWindowsJob(f.shell(async spec=>{
    f.marker('armed','A');await until(()=>f.has('cancel'));f.controller.abort();assert.equal(spec.signal.aborted,false)
    f.marker('done','C');return {...f.result,exitCode:124}
  }),f.request,f.dir,150)
  assert.equal(actual.timedOut,true);assert.equal(actual.aborted,false)
})

test('a shell exit while an armed supervisor is live cannot become success',async t=>{
  const f=fixture(t)
  await assert.rejects(()=>executeWindowsJob(f.shell(async()=>{f.marker('armed','A');return f.result}),f.request,f.dir,40),WindowsJobCleanupError)
  assert.equal(f.has('cancel'),true)
})

test('early shell exit waits for a late drain but cannot turn it into a pass',async t=>{
  const f=fixture(t);let drained=false
  const actual=await executeWindowsJob(f.shell(async()=>{f.marker('armed','A');void (async()=>{await until(()=>f.has('cancel'));await delay(10);drained=true;f.marker('done','C')})();return f.result}),f.request,f.dir,150)
  assert.equal(drained,true);assert.equal(actual.jobFailure,true)
})

test('failure before arm is fail-closed and fences any delayed launch',async t=>{
  const f=fixture(t)
  await assert.rejects(()=>executeWindowsJob(f.shell(async()=>{throw Error('sandbox denied')}),f.request,f.dir,40),/did not arm/)
  assert.equal(f.has('cancel'),true)
})

test('explicit supervisor infrastructure failure cannot be a passing check',async t=>{
  const f=fixture(t)
  const actual=await executeWindowsJob(f.shell(async()=>{f.marker('armed','A');f.marker('done','E');return f.result}),f.request,f.dir,40)
  assert.equal(actual.jobFailure,true)
})

test('a failed native control-directory probe exposes its diagnostic and never passes',async t=>{
  const f=fixture(t)
  await assert.rejects(()=>executeWindowsJob(f.shell(async()=>({...f.result,exitCode:125,stderr:{text:'DSH job control directory probe failed: Access is denied'}})),f.request,f.dir,40),/exitCode: 125; DSH job control directory probe failed: Access is denied/)
  assert.equal(f.has('cancel'),true)
  assert.equal(f.has('armed'),false)
})


test('Windows VSTest host override is a single argument using the already resolved dotnet application; builds are unchanged',()=>{
  const quote=p=>'"'+p+'"'
  const args=['C:/Plugin space/job.exe','C:/temp/job']
  const testCommand=windowsDotnetCommand(quote,...args,'test','C:/Repo name/A.Tests.csproj','C:/temp/trx')
  const buildCommand=windowsDotnetCommand(quote,...args,'build','C:/Repo name/A.csproj','C:/temp/trx')
  assert.equal(testCommand.split('RunConfiguration.DotNetHostPath=').length,2)
  assert.match(testCommand,/-- \("RunConfiguration\.DotNetHostPath="\+\$dshDotnet\);/)
  assert.equal(testCommand.split('Get-Command dotnet').length,2)
  assert.match(buildCommand,/\$PID \$dshDotnet build "C:\/Repo name\/A.csproj" --disable-build-servers;/)
  assert.doesNotMatch(buildCommand,/DotNetHostPath|--logger|--results-directory/)
})

test('MSBuild project discovery uses fixed evaluation-only args and no build target',()=>{
 const quote=s=>'"'+s+'"'
 const args=msbuildEvaluationArgs(quote,'net10.0',true)
 assert.match(args,/-getProperty:TargetFramework,TargetFrameworks/);assert.match(args,/-getItem:ProjectReference,PackageReference/);assert.doesNotMatch(args,/-t:|restore|Compile,EmbeddedResource/)
 const command=windowsDotnetCommand(quote,'C:/Plugin/job.exe','C:/temp/job','msbuild','C:/Repo/App.csproj','C:/temp',undefined,false,false,undefined,undefined,undefined,undefined,true)
 assert.match(command,/-getItem:ProjectReference,PackageReference/)
 assert.throws(()=>msbuildEvaluationArgs(quote,'net10.0;evil',true))
})

 test('selected project restore uses supervised fixed command without test or build targets',()=>{
 const quote=p=>'"'+p+'"'
 const command=windowsDotnetCommand(quote,'C:/Plugin/job.exe','C:/temp/job','restore','C:/Repo name/A.Tests.csproj','C:/temp')
 assert.match(command,/\$dshDotnet restore "C:\/Repo name\/A\.Tests\.csproj" --disable-build-servers/)
 assert.doesNotMatch(command,/--logger trx|--no-build|-getProperty:/)
})

test('shared shell argument quotes ordinary paths and rejects actual shell metacharacters',()=>{
  assert.equal(shellPathArgument('C:\\Program Files\\python.exe'),'"C:/Program Files/python.exe"')
  assert.equal(shellPathArgument('/tmp/Repo space/Test.csproj'),'"/tmp/Repo space/Test.csproj"')
  for(const path of ['x$y','x&y','x;y','x"y','x\ny','x\0y'])assert.throws(()=>shellPathArgument(path),/unsafe shell argument/)
})
