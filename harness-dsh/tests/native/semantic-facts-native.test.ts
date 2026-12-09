// Real Roslyn analyzer canaries using the compiler of the installed SDK.
// The helper is built in a private temp tree, never in the user's project.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,cpSync,writeFileSync,readFileSync,rmSync,realpathSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {Context} from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import LocalPowerShell from '@deepseek-ai/dsh-pwsh-local'
import LocalBash from '@deepseek-ai/dsh-bash-local'
import * as stalegreen from 'stalegreen'
import * as xml from 'fast-xml-parser'
import {runQualificationProcess} from '../../tests/qualification/qualification-process.mjs'
import {copyOfflineDotnetFixture} from '../fixtures/offline-dotnet.ts'
import {assertDefaultSemanticHooks,prepareSemanticFacts} from '../../src/dotnet/compiler/semantic-build.ts'
import {parseGraphRecords,sealEvaluatedGraph} from '../../src/dotnet/discovery/msbuild-graph.ts'
import {buildNativeTasks} from '../fixtures/native-tasks.ts'
import {createTrxParser,createWorkspaceFingerprint,runCheck} from '../../src/dotnet/index.ts'

test('actual SDK compiler binds string, collection and xUnit overloads', {timeout:300000},async t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-roslyn-facts-')))
  let cleanupConfirmed=true
  t.after(()=>{if(cleanupConfirmed)rmSync(base,{recursive:true,force:true});else t.diagnostic('Retained '+base+' because process cleanup is unconfirmed')})
  const env={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true',MSBUILDDISABLENODEREUSE:'1'}
  const run=(name,args,cwd=base)=>{
    if(!cleanupConfirmed)throw Error('previous process cleanup unconfirmed')
    const result=runQualificationProcess('dotnet',args,{cwd,env,encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024,windowsHide:true})
    if(result.cleanupUnverified)cleanupConfirmed=false
    assert.ifError(result.error)
    assert.equal(result.status,0,name+': '+result.stdout+'\n'+result.stderr)
    return result.stdout.trim()
  }
  const sdk=run('SDK',['--version'])
  assert.match(sdk,/^10\.\d+\.\d+$/,'select an installed stable .NET 10 SDK')
  writeFileSync(join(base,'global.json'),JSON.stringify({sdk:{version:sdk,rollForward:'disable',allowPrerelease:false}}))
  const tool=join(base,'analyzer'),root=join(base,'fixture'),empty=join(base,'empty-feed')
  mkdirSync(tool);mkdirSync(root);mkdirSync(empty)
  cpSync(fileURLToPath(new URL('../../tools/runtime/semantic-facts/',import.meta.url)),tool,{recursive:true,filter:p=>!/[\\/](bin|obj)$/.test(p)})
  const escape=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  const config=join(tool,'NuGet.Config')
  writeFileSync(config,'<configuration><packageSources><clear/><add key="empty" value="'+escape(empty)+'"/></packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders></configuration>')
  const project=join(tool,'SemanticFacts.csproj'),out=join(tool,'bin-out')
  run('restore analyzer',['restore',project,'--configfile',config,'--source',empty,'-p:NuGetAudit=false'],tool)
  run('build analyzer',['build',project,'--no-restore','--disable-build-servers','-o',out],tool)
  const analyzer=join(out,'Harness.SemanticFacts.dll')
  assert.ok(existsSync(analyzer))
  copyOfflineDotnetFixture(root)
  const rel='ArithmeticTests/BoundFacts.cs',source=join(root,rel)
  writeFileSync(source,'using System.Linq; using Xunit; namespace Qualification; public class BoundFacts { [Fact] public void Bound() { string text = "Invalid input"; string[] lines = {text}; Assert.True(text.Contains("Invalid")); Assert.True(Enumerable.Contains(lines,"Invalid")); Assert.Contains("Invalid",text); Assert.Contains("Invalid",lines); Assert.Equal(6,2+3); } }')
  const scratch=join(base,'facts');mkdirSync(scratch)
  const testProject=join(root,'ArithmeticTests','ArithmeticTests.csproj')
  const originalProject=readFileSync(testProject,'utf8')
  run('restore fixture',['restore',testProject,'--configfile',join(root,'NuGet.Config'),'--locked-mode','-p:NuGetAudit=false'],root)
  const prepared=prepareSemanticFacts(root,'ArithmeticTests/ArithmeticTests.csproj',scratch,{analyzer,paths:[rel]})
  run('compile fixture',['build',testProject,'--no-restore','--disable-build-servers','--no-incremental','-p:RunAnalyzers=true','-p:RunAnalyzersDuringBuild=true','-p:UseSharedCompilation=false','-p:CustomAfterMicrosoftCommonTargets='+prepared.hook],root)
  assert.equal(readFileSync(testProject,'utf8'),originalProject,'semantic observation must not edit project')
  const info={targets:[{framework:'net10.0'}]}
  const facts=prepared.read(info).frameworks[0],calls=facts.files[0].invocations.filter(c=>c.resolved)
  const contains=calls.filter(c=>c.target.includes('Contains'))
  assert.ok(contains.some(c=>c.declaredReceiver==='string'||c.declaredReceiver?.endsWith('System.String')),JSON.stringify(contains))
  assert.ok(contains.some(c=>c.declaredReceiver?.endsWith('System.Linq.Enumerable')),JSON.stringify(contains))
  const asserts=contains.filter(c=>c.declaredReceiver?.endsWith('Xunit.Assert'))
  assert.ok(asserts.some(c=>c.arguments.some(a=>a.parameterType==='string'||a.parameterType?.endsWith('System.String'))),JSON.stringify(asserts))
  assert.ok(asserts.some(c=>c.arguments.some(a=>a.parameterType?.includes('IEnumerable'))),JSON.stringify(asserts))
  assert.ok(calls.some(c=>c.target.includes('Equal')&&c.arguments.some(a=>a.constant==='6')))
  writeFileSync(source,readFileSync(source,'utf8')+'\n// changed after actual compilation')
  assert.throws(()=>prepared.read(info),/source changed/)
  // SDK graph evaluation after actual package restore, independent of source naming.
  const graphProbe=join(base,'GraphProbe.proj'),graphFile=join(base,'evaluated-graph.tsv')
  cpSync(fileURLToPath(new URL('../../tools/runtime/semantic-facts/GraphProbe.proj',import.meta.url)),graphProbe)
  let helper
  try{helper=buildNativeTasks(base)}catch(error){if(error.cleanupUnverified)cleanupConfirmed=false;throw error}
  helper.assertUnchanged()
  const graphArgs=['msbuild',graphProbe,'-nologo','-nodeReuse:false','-t:Observe','-p:HarnessEntry='+testProject,'-p:HarnessGraphOutput='+graphFile,'-p:HarnessNativeTaskAssembly='+helper.assembly]
  run('evaluate actual project graph',graphArgs,root)
  helper.assertUnchanged()
  const rawGraph=parseGraphRecords(readFileSync(graphFile,'utf8'))
  assert.doesNotThrow(()=>assertDefaultSemanticHooks(rawGraph))
  const graph=sealEvaluatedGraph(root,rawGraph)
  assert.ok(graph.nodes.some(n=>n.project==='workspace:App/App.csproj'))
  assert.ok(graph.entries.some(e=>e.id==='workspace:Directory.Build.props'))
  assert.ok(graph.entries.some(e=>e.id.startsWith('external:')&&e.roles.includes('import')))
  assert.equal(graph.replayEligible,false)
  const appProject=join(root,'App','App.csproj'),customHook=join(root,'fixture-hook.targets')
  const originalApp=readFileSync(appProject,'utf8')
  const setHook=(condition='')=>writeFileSync(appProject,originalApp.replace('</Project>',
    '<PropertyGroup><CustomAfterMicrosoftCommonTargets'+condition+'>'+escape(customHook)+'</CustomAfterMicrosoftCommonTargets></PropertyGroup></Project>'))
  writeFileSync(customHook,'<Project><PropertyGroup><DefineConstants>$(DefineConstants);FIXTURE_HOOK</DefineConstants></PropertyGroup></Project>')
  setHook()
  writeFileSync(join(root,'App','HookCanary.cs'),'#if !FIXTURE_HOOK\n#error Custom hook did not contribute its compiler definition\n#endif\n')
  run('build with existing transitive hook',['build',testProject,'--no-restore','--disable-build-servers','--no-incremental'],root)
  rmSync(graphFile)
  run('evaluate graph with existing custom hook',graphArgs,root)
  const customGraph=parseGraphRecords(readFileSync(graphFile,'utf8'))
  assert.throws(()=>assertDefaultSemanticHooks(customGraph),/SDK default CustomAfterMicrosoftCommonTargets in App\.csproj/)
  setHook(' Condition="\'$(IsGraphBuild)\' != \'true\'"')
  run('build with hook hidden during graph evaluation',['build',testProject,'--no-restore','--disable-build-servers','--no-incremental'],root)
  rmSync(graphFile)
  run('evaluate graph with a conditionally declared hook',graphArgs,root)
  const conditional=parseGraphRecords(readFileSync(graphFile,'utf8'))
  const conditionalApp=conditional.nodes.find(n=>n.project.endsWith('App.csproj'))
  assert.match(conditionalApp.properties.CustomAfterMicrosoftCommonTargets,/Custom\.After\.Microsoft\.Common\.targets$/)
  execFileSync('git',['init','-q'],{cwd:root})
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  await ctx.plugin(LocalSubprocess)
  await ctx.plugin(process.platform==='win32'?LocalPowerShell:LocalBash)
  const observed=await runCheck(ctx,{session:{}},root,{
    id:'existing-hook',kind:'build',target:'ArithmeticTests/ArithmeticTests.csproj',
    semanticAnalysis:true,evaluatedGraph:true,nativeTaskAssembly:helper.assembly,
    semanticFacts:{analyzer,paths:[rel]},
  },createWorkspaceFingerprint(root,stalegreen,60000),stalegreen.compareFingerprints,createTrxParser(xml),t.signal,120000,()=>{cleanupConfirmed=false})
  assert.equal(observed.outcome,'unverified')
  assert.match(observed.summary,/SDK default CustomAfterMicrosoftCommonTargets; declaration in App\.csproj/)
  assert.equal(observed.semanticCompilation,undefined)
  t.diagnostic(JSON.stringify({graphIdentity:graph.identity,projects:graph.nodes.length,inputs:graph.entries.length,bytes:graph.bytes}))
  t.diagnostic(JSON.stringify({sdk,compiler:facts.compilerVersion,invocations:calls.length,observed:true,scope:'native fixture only; no custom assertion rule'}))
})
