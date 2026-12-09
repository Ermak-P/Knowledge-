import { copyOfflineDotnetFixture } from '../fixtures/offline-dotnet.ts'
import { runQualificationProcess } from '../qualification/qualification-process.mjs'
import {createCheckEvidence,evidenceBase} from '../../src/core/evidence/check-evidence.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LocalBash from '@deepseek-ai/dsh-bash-local'
import LocalPowerShell from '@deepseek-ai/dsh-pwsh-local'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import * as xml from 'fast-xml-parser'
import * as stalegreen from 'stalegreen'
import { createTrxParser, createWorkspaceFingerprint, discoverProjects, runCheck } from '../../src/dotnet/index.ts'

const mountShell=async ctx=>{
  await ctx.plugin(LocalSubprocess)
  if(process.platform==='win32')await ctx.plugin(LocalPowerShell,process.env.DSH_ACCEPTANCE_PWSH_PATH?{pwshPath:process.env.DSH_ACCEPTANCE_PWSH_PATH}:undefined)
  else await ctx.plugin(LocalBash)
}

test('real DSH project discovery evaluates bounded single and multiple frameworks without restore', {timeout:120000}, async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'DSH discovery vérification ')))
  const ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(root,{recursive:true,force:true})}})
  copyOfflineDotnetFixture(root)
  execFileSync('git',['init','-q'],{cwd:root})
  // Verify the SDK's evaluated project properties and compile items on the same disposable fixture.
  const evaluated=runQualificationProcess('dotnet',['msbuild',join(root,'App','App.csproj'),'-getProperty:TargetFramework,OutputType,AssemblyName','-getItem:Compile','-nologo'],{cwd:root,env:process.env,encoding:'utf8',timeout:60000,maxBuffer:4*1024*1024,windowsHide:true})
  assert.ifError(evaluated.error);assert.equal(evaluated.status,0,evaluated.stderr)
  const values=JSON.parse(evaluated.stdout)
  assert.equal(values.Properties?.TargetFramework,'net10.0')
  assert.ok(values.Items?.Compile?.some(item=>String(item.Identity).endsWith('Calculator.cs')))
  await mountShell(ctx)
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000)
  const check=(target,signal=new AbortController().signal)=>runCheck(ctx,{session:{}},root,{kind:'project-facts',target},fresh,stalegreen.compareFingerprints,undefined,signal,30000)
  for(const target of ['ArithmeticTests/ArithmeticTests.csproj','BehaviorTests/BehaviorTests.csproj']){
    const result=await check(target)
    assert.equal(result.outcome,'pass',result.summary)
    assert.equal(result.facts.project,target)
    assert.deepEqual(result.facts.variants.map(v=>[v.framework,v.isTestProject,v.testFrameworks,v.references]),[['net10.0',true,['xunit'],['App/App.csproj']]])
  }
  const multi='App/Discovery.csproj'
  writeFileSync(join(root,multi),`<Project Sdk="Microsoft.NET.Sdk">
    <PropertyGroup><TargetFrameworks>net10.0;netstandard2.1</TargetFrameworks><PrivateProbe>fixture-secret-value</PrivateProbe></PropertyGroup>
    <ItemGroup Condition="'$(TargetFramework)' == 'net10.0'"><PackageReference Include="NUnit" Version="5.0.0" PrivateAssets="$(PrivateProbe)" /></ItemGroup>
    <Target Name="PreventDiscoveryBuild" BeforeTargets="Build;Restore"><Error Text="Discovery must only evaluate the project" /></Target>
  </Project>`)
  const result=await check(multi)
  assert.equal(result.outcome,'pass',result.summary)
  assert.deepEqual(result.facts.variants.map(v=>[v.framework,v.packages,v.testFrameworks]),[['net10.0',[{name:'NUnit',version:'5.0.0'}],['nunit']],['netstandard2.1',[],[]]])
  assert.doesNotMatch(JSON.stringify(result.facts),/fixture-secret-value|PrivateAssets/)
  for(const directory of ['obj','App/obj','ArithmeticTests/obj','BehaviorTests/obj']){
    assert.equal(existsSync(join(root,directory,'project.assets.json')),false,'unexpected restore: '+directory)
  }
  const execute=ctx.shell.execute
  try{
    ctx.shell.execute=async function(spec){
      const running=await execute.call(this,spec)
      writeFileSync(join(root,'App','Extra.cs'),'class Extra {}')
      return running
    }
    const changed=await check(multi)
    assert.equal(changed.workspaceChanged,true,changed.summary)
    assert.equal(changed.advisoryFallbackSafe,undefined)
    assert.match(changed.summary,/added untracked: App\/Extra\.cs/)

    const controller=new AbortController()
    ctx.shell.execute=async function(spec){
      const running=await execute.call(this,spec)
      controller.abort()
      return running
    }
    const cancelled=await check(multi,controller.signal)
    assert.equal(cancelled.outcome,'unverified')
    assert.equal(cancelled.advisoryFallbackSafe,undefined)
    assert.equal(cancelled.cleanupIncomplete,undefined,cancelled.summary)
  }finally{ctx.shell.execute=execute}
  writeFileSync(join(root,'App','Unavailable.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><Import Project="fixture-secret-value.targets" /></Project>')
  const unavailable=await check('App/Unavailable.csproj')
  assert.equal(unavailable.outcome,'unverified')
  assert.equal(unavailable.advisoryFallbackSafe,true,unavailable.summary)
  assert.doesNotMatch(JSON.stringify(unavailable),/fixture-secret-value/)
  writeFileSync(join(root,'global.json'),JSON.stringify({sdk:{version:'99.0.100',rollForward:'disable'}}))
  const sdk=await check(multi)
  assert.equal(sdk.outcome,'unverified')
  assert.equal(sdk.advisoryFallbackSafe,true,sdk.summary)
})

test('real DSH shell, SDK build/test, discovery and TRX with a Unicode workspace', {timeout:300000}, async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'DSH vérification ')))
  const ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(root,{recursive:true,force:true})}})
  copyOfflineDotnetFixture(root)
  execFileSync('git',['init','-q'],{cwd:root})
  const projects=['ArithmeticTests/ArithmeticTests.csproj','BehaviorTests/BehaviorTests.csproj']
  const discovered=discoverProjects(root)
  for(const target of projects)assert.ok(discovered.includes(target),'missing discovered test project: '+target)
  assert.ok(discovered.includes('App/App.csproj'),'missing discovered production project')
  await mountShell(ctx)
  const parser=createTrxParser(xml)
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000)
  const retained=createCheckEvidence(evidenceBase(root,process.env.DSH_QUALIFICATION_EVIDENCE))
  if(retained)t.diagnostic('TRX evidence: '+retained.directory)
  const check=(kind,target,options={})=>runCheck(ctx,{session:{}},root,{kind,target},fresh,stalegreen.compareFingerprints,options.parser??parser,options.signal??new AbortController().signal,options.timeout??120000,undefined,undefined,retained?.capture)
  const solution='Acceptance.sln'
  const arithmetic=projects[0]
  const production=join(root,'App','Calculator.cs')
  const testFile=join(root,'ArithmeticTests','SumTests.cs')
  const originalCode=readFileSync(production,'utf8')
  const originalTest=readFileSync(testFile,'utf8')
  function expect(result,outcome,exitCode){
    assert.equal(result.outcome,outcome,result.summary)
    if(exitCode!==undefined)assert.equal(result.exitCode,exitCode,result.summary)
  }

  expect(await check('build',solution),'pass',0)
  for(const target of projects){
    const green=await check('test',target)
    expect(green,'pass',0)
    assert.ok(green.passed>0)
    assert.equal(green.testProject.targets.length,1)
    assert.equal(green.testProject.targets[0].framework,'net10.0')
    assert.ok(green.results.every(row=>row.framework==='net10.0'))
  }
  // Real SDK evaluation must expose a linked source outside the test folder.
  const arithmeticProject=join(root,arithmetic),originalProject=readFileSync(arithmeticProject,'utf8')
  const shared=join(root,'Shared');mkdirSync(shared)
  try{
    writeFileSync(join(shared,'LinkedTests.cs'),'using Xunit; public class LinkedTests { [Fact] public void LinkedCase() { Assert.True(true); } }')
    writeFileSync(arithmeticProject,originalProject.replace('</Project>','<ItemGroup><Compile Include="../Shared/LinkedTests.cs" Link="LinkedTests.cs" /></ItemGroup></Project>'))
    const linked=await check('test',arithmetic)
    expect(linked,'pass',0)
    assert.ok(linked.testProject.inputs.includes('Shared/LinkedTests.cs'))
    assert.ok(linked.results.some(row=>row.method.endsWith('.LinkedCase')))
  }finally{writeFileSync(arithmeticProject,originalProject);rmSync(shared,{recursive:true,force:true})}
  writeFileSync(production,'this does not compile')
  const buildFailure=await check('build',solution)
  expect(buildFailure,'fail')
  assert.notEqual(buildFailure.exitCode,0)
  writeFileSync(production,originalCode)
  expect(await check('build',solution),'pass',0)

  writeFileSync(testFile,originalTest.replace('Equal(5','Equal(6'))
  expect(await check('build',solution),'pass',0)
  const testFailure=await check('test',arithmetic)
  expect(testFailure,'fail')
  assert.notEqual(testFailure.exitCode,0)
  assert.match(testFailure.failures[0].name,/AddsTwoNumbers/)
  writeFileSync(testFile,originalTest.replace('[Fact]','[Fact(Skip = "Acceptance fixture")]'))
  const skip=await check('test',arithmetic)
  expect(skip,'unverified')
  assert.equal(skip.skipped,1)
  writeFileSync(testFile,originalTest)
  expect(await check('test',arithmetic),'pass',0)
  // Two real test methods share a display name; one skipped case must block GREEN.
  const duplicates=join(root,'ArithmeticTests','DuplicateDisplayTests.cs')
  try{
    writeFileSync(duplicates,'using Xunit; public class DuplicateDisplayTests { [Fact(DisplayName="same case")] public void One() {} [Fact(DisplayName="same case", Skip="required qualification case")] public void Two() {} }')
    const mixed=await check('test',arithmetic)
    expect(mixed,'unverified')
    assert.ok(mixed.skipped>=1,mixed.summary)
  }finally{rmSync(duplicates,{force:true})}
  expect(await check('test',arithmetic),'pass',0)

  assert.throws(()=>parser('<TestRun><Broken></TestRun>'),/invalid or unsafe/)
  expect(await check('test',arithmetic,{parser:()=>parser('<TestRun><Broken></TestRun>')}),'unverified')
  const empty=await check('test','App/App.csproj')
  expect(empty,'unverified')
  assert.match(empty.summary,/no fresh TRX/)
  const timed=await check('test',arithmetic,{timeout:30})
  expect(timed,'unverified')
  assert.equal(timed.classifier,'timed_out',timed.summary)
  const markerDir=mkdtempSync(join(tmpdir(),'dsh-child-'))
  t.after(()=>{delete process.env.HARNESS_FIXTURE_SIGNAL_FILE;rmSync(markerDir,{recursive:true,force:true})})
  async function whileTestRuns(markerName,action){
    const marker=join(markerDir,markerName)
    process.env.HARNESS_FIXTURE_SIGNAL_FILE=marker
    const controller=new AbortController()
    const pending=check('test',projects[1],{signal:controller.signal})
    try{
      for(let attempt=0;attempt<300&&!existsSync(marker);attempt++)await setTimeout(50)
      assert.ok(existsSync(marker),'the live test host did not write its PID')
      await action(marker,controller)
      return {result:await pending,pid:Number(readFileSync(marker,'utf8'))}
    }finally{
      controller.abort()
      await pending
    }
  }
  const stale=await whileTestRuns('stale',marker=>{
    writeFileSync(production,originalCode+'\n// Edited while the test host ran.\n')
    writeFileSync(marker+'.release','')
  })
  expect(stale.result,'unverified')
  assert.match(stale.result.summary,/workspace changed/)
  writeFileSync(production,originalCode)

  let cancellationRequestedAt
  const {result,pid}=await whileTestRuns('cancel',(_marker,controller)=>{cancellationRequestedAt=performance.now();controller.abort()})
  expect(result,'unverified')
  assert.equal(result.classifier,'cancelled',result.summary)
  assert.equal(result.cleanupIncomplete,undefined,result.summary)
  assert.ok(performance.now()-cancellationRequestedAt<20000,'cancellation waited for the fixture to finish instead of terminating it')
  assert.ok(Number.isInteger(pid)&&pid>0)
  const processState=()=>{
    try{
      process.kill(pid,0)
      return process.platform==='linux'
        ?readFileSync('/proc/'+pid+'/stat','utf8').split(') ').at(-1).split(' ')[0]
        :'running'
    }catch(error){
      if(!['ESRCH','ENOENT'].includes(error.code))throw error
      return 'exited'
    }
  }
  // A Windows process-tree termination may complete asynchronously after the
  // shell result. Observe the actual PID for at most 3 seconds, never until
  // the fixture's own 30-second timeout. A surviving process still fails.
  const started=performance.now()
  let state=processState()
  try{
    while(state!=='exited'&&state!=='Z'&&performance.now()-started<3000){
      await setTimeout(50)
      state=processState()
    }
    t.diagnostic('cancellation PID '+pid+' state='+state+' observationMs='+Math.round(performance.now()-started))
    if(state==='Z')t.diagnostic('test host exited; PID 1 retained its zombie record')
    else assert.equal(state,'exited','test host remained live after cancellation')
  }finally{
    // Release only the disposable fixture on failure, after recording the
    // assertion. Never silently turn a surviving test host into a pass.
    if(state!=='exited'&&state!=='Z')writeFileSync(join(markerDir,'cancel.release'),'')
  }

})
