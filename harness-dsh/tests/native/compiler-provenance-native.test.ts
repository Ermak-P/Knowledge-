import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,realpathSync,cpSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {Context} from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import LocalBash from '@deepseek-ai/dsh-bash-local'
import LocalPowerShell from '@deepseek-ai/dsh-pwsh-local'
import * as stalegreen from 'stalegreen'
import * as xmlParser from 'fast-xml-parser'
import {buildNativeTasks} from '../fixtures/native-tasks.ts'
import {copyOfflineDotnetFixture} from '../fixtures/offline-dotnet.ts'
import {runQualificationProcess} from '../../tests/qualification/qualification-process.mjs'
import {parseGraphRecords,sealEvaluatedGraph} from '../../src/dotnet/discovery/msbuild-graph.ts'
import {compilerDependencyDrift,sealCompilerObservation} from '../../src/dotnet/compiler/compiler-provenance.ts'
import {verifyObservedInputs} from '../../src/dotnet/compiler/observed-input-seal.ts'
import {createTrxParser,createWorkspaceFingerprint,runCheck} from '../../src/dotnet/index.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
test('actual SDK binlog binds Csc inputs, source generator, NuGet and linked external source', {timeout:300000},async t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-compiler-input-Δ '))),root=join(base,'workspace')
  mkdirSync(root)
  let cleanup=true
  t.after(()=>{if(cleanup)rmSync(base,{recursive:true,force:true});else t.diagnostic('cleanup unconfirmed: retained '+base)})
  let helper
  try{helper=buildNativeTasks(base)}catch(e){if(e.cleanupUnverified)cleanup=false;throw e}
  copyOfflineDotnetFixture(root)
  writeFileSync(join(base,'global.json'),JSON.stringify({sdk:{version:helper.sdk,rollForward:'disable',allowPrerelease:false}}))
  const external=join(base,'SharedSource.cs'),extra=join(base,'generator-input.txt'),props=join(base,'External.props')
  writeFileSync(external,'namespace AcceptanceFixture; public static class SharedSource { public const int Value = 5; }')
  writeFileSync(extra,'generator data')
  writeFileSync(props,'<Project><PropertyGroup><DefineConstants>$(DefineConstants);HARNESS_EXTERNAL</DefineConstants></PropertyGroup></Project>')
  const app=join(root,'App','App.csproj'),target=join(root,'ArithmeticTests','ArithmeticTests.csproj')
  const core=join(root,'Core')
  mkdirSync(core)
  cpSync(app,join(core,'Core.csproj'))
  writeFileSync(join(core,'CoreValue.cs'),'namespace AcceptanceFixture; public static class CoreValue { public static int Offset => 2; }')
  const esc=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  writeFileSync(app,readFileSync(app,'utf8').replace('</Project>','<Import Project="'+esc(props)+'"/><ItemGroup><ProjectReference Include="../Core/Core.csproj"/><Compile Include="'+esc(external)+'" Link="SharedSource.cs"/><AdditionalFiles Include="'+esc(extra)+'"/></ItemGroup></Project>'))
  writeFileSync(join(root,'App','GeneratedContext.cs'),'using System.Text.Json.Serialization;\nnamespace AcceptanceFixture;\n[JsonSerializable(typeof(int))] internal partial class GeneratedContext : JsonSerializerContext {}\npublic static class GeneratedProbe { public static int Value() => GeneratedContext.Default.Int32 is null ? -1 : SharedSource.Value + CoreValue.Offset; }\n')
  writeFileSync(join(root,'ArithmeticTests','GeneratedTests.cs'),'using Xunit; using AcceptanceFixture; public class GeneratedTests { [Fact] public void SourceGenerationWorked() => Assert.Equal(7, GeneratedProbe.Value()); }')
  const env={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true',MSBUILDDISABLENODEREUSE:'1'}
  const run=(name,args)=>{
    if(!cleanup)throw Error('previous cleanup unconfirmed')
    const result=runQualificationProcess('dotnet',args,{cwd:root,env,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024,windowsHide:true})
    if(result.cleanupUnverified)cleanup=false
    assert.ifError(result.error);assert.equal(result.status,0,name+': '+result.stdout+'\n'+result.stderr)
  }
  const restore=['restore',target,'--configfile',join(root,'NuGet.Config'),'-p:NuGetAudit=false']
  run('prepare the updated fixture lock files offline',[...restore,'-p:RestoreLockedMode=false'])
  run('offline locked restore',[...restore,'--locked-mode'])
  const binlog=join(base,'compile.binlog')
  run('actual compiler build',['build',target,'--no-restore','--disable-build-servers','--no-incremental','-p:UseSharedCompilation=false','-p:EmitCompilerGeneratedFiles=true','-bl:'+binlog+';ProjectImports=None'])
  const graphProbe=join(base,'GraphProbe.proj'),graphOutput=join(base,'evaluated-graph.tsv'),compilerProbe=join(base,'CompilerProbe.proj'),compilerOutput=join(base,'compiler-inputs.json')
  cpSync(fileURLToPath(new URL('../../tools/runtime/semantic-facts/GraphProbe.proj',import.meta.url)),graphProbe)
  cpSync(fileURLToPath(new URL('../../tools/runtime/native-tasks/CompilerProbe.proj',import.meta.url)),compilerProbe)
  helper.assertUnchanged()
  const separateStart=performance.now()
  run('evaluate graph',['msbuild',graphProbe,'-nologo','-nodeReuse:false','-t:Observe','-p:HarnessEntry='+target,'-p:HarnessGraphOutput='+graphOutput,'-p:HarnessNativeTaskAssembly='+helper.assembly])
  run('replay binlog',['msbuild',compilerProbe,'-nologo','-nodeReuse:false','-t:ObserveCompiler','-p:HarnessBinlog='+binlog,'-p:HarnessCompilerOutput='+compilerOutput,'-p:HarnessNativeTaskAssembly='+helper.assembly])
  const separateMs=performance.now()-separateStart
  const outGraph=join(base,'combined-graph.tsv'),outCompiler=join(base,'combined-compiler.json')
  const combinedStart=performance.now()
  run('evaluate graph and replay binlog',['msbuild',graphProbe,'-nologo','-nodeReuse:false','-t:ObserveGraphAndCompiler','-p:HarnessEntry='+target,'-p:HarnessGraphOutput='+outGraph,'-p:HarnessNativeTaskAssembly='+helper.assembly,'-p:HarnessBinlog='+binlog,'-p:HarnessCompilerOutput='+outCompiler])
  const combinedMs=performance.now()-combinedStart
  helper.assertUnchanged()
  const graph=sealEvaluatedGraph(root,parseGraphRecords(readFileSync(graphOutput,'utf8'))),raw=JSON.parse(readFileSync(compilerOutput,'utf8'))
  assert.deepEqual(JSON.parse(readFileSync(outCompiler,'utf8')),raw)
  assert.equal(sealEvaluatedGraph(root,parseGraphRecords(readFileSync(outGraph,'utf8'))).identity,graph.identity)
  const assets=['App','Core','ArithmeticTests'].map(p=>join(root,p,'obj','project.assets.json'))
  const generated=readdirSync(join(root,'App','obj'),{recursive:true}).filter(p=>/generated[\\/].+\.cs$/i.test(p)).map(p=>join(root,'App','obj',p))
  assert.ok(generated.length>0,'actual generator output missing')
  assert.ok(generated.some(p=>readFileSync(p,'utf8').includes('GeneratedContext')))
  const provenance=sealCompilerObservation(root,raw,{graph,binlogSha256:sha(readFileSync(binlog)),extraFiles:[...assets,...generated,helper.assembly]})
  const invocation=provenance.compilerInvocations.find(i=>i.project==='workspace:App/App.csproj')
  assert.ok(invocation,'App Csc event missing')
  const files=name=>invocation.parameters.find(p=>p.name===name)?.values??[]
  assert.ok(files('Sources').some(f=>f.id==='external:'+external))
  assert.ok(files('AdditionalFiles').some(f=>f.id==='external:'+extra))
  assert.ok(files('Analyzers').some(f=>/System\.Text\.Json\.SourceGeneration\.dll$/i.test(f.id)))
  assert.ok(provenance.compilerInvocations.some(i=>i.parameters.some(p=>p.name==='References'&&p.values.some(f=>/xunit\.assert\.dll$/i.test(f.id??'')))))
  assert.ok(provenance.compilerInvocations.some(i=>i.project==='workspace:Core/Core.csproj'))
  assert.ok(graph.nodes.some(n=>n.project==='workspace:App/App.csproj'&&n.references.includes('workspace:Core/Core.csproj')))
  assert.ok(provenance.observedInputs.entries.some(e=>e.id==='external:'+props))
  assert.equal(provenance.replayEligible,false);assert.equal(provenance.cacheEligible,false)
  run('generated code actual test',['test',target,'--no-build','--no-restore','--disable-build-servers'])

  // Exercise the same host runner and prepared-compilation contract as RED.
  execFileSync('git',['init','-q'],{cwd:root})
  execFileSync('git',['add','-A'],{cwd:root})
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  await ctx.plugin(LocalSubprocess)
  await ctx.plugin(process.platform==='win32'?LocalPowerShell:LocalBash)
  const criterion={id:'observed',target:'ArithmeticTests/ArithmeticTests.csproj'}
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000)
  const check=extra=>runCheck(ctx,{session:{}},root,{...criterion,...extra},fresh,stalegreen.compareFingerprints,createTrxParser(xmlParser),t.signal,120000,()=>{cleanup=false})
  const preparedStart=performance.now()
  const observedBuild={kind:'build',semanticAnalysis:true,evaluatedGraph:true,compilerProvenance:true,nativeTaskAssembly:helper.assembly}
  const prepared=await check(observedBuild)
  const preparedMs=performance.now()-preparedStart
  assert.equal(prepared.outcome,'pass',prepared.summary)
  const observed=prepared.semanticCompilation
  assert.equal(observed.compilerProvenance.compilerInvocations,3)
  assert.equal(observed.compilerProvenance.replayEligible,false)
  assert.equal(observed.compilerProvenance.cacheEligible,false)
  assert.ok(observed.observedInputs.entries.some(e=>e.id==='workspace:ArithmeticTests/obj/project.assets.json'))
  assert.ok(observed.observedInputs.entries.some(e=>e.id==='workspace:ArithmeticTests/packages.lock.json'))
  assert.ok(observed.observedInputs.entries.some(e=>e.id.startsWith('external:')&&e.id.endsWith('Microsoft.CodeAnalysis.CSharp.dll')))
  assert.ok(observed.observedInputs.entries.some(e=>e.id==='external:'+join(base,'global.json')))
  const reusedStart=performance.now()
  const verified=await check({kind:'test',preparedCompilation:prepared})
  const reusedMs=performance.now()-reusedStart
  assert.equal(verified.classifier,'test_pass',verified.summary)
  assert.ok(verified.results.some(r=>r.method.endsWith('.SourceGenerationWorked')))
  // Observe immediately after successful compilation, before deliberately changing any input.
  writeFileSync(props,'<Project/>')
  assert.throws(()=>verifyObservedInputs(root,provenance.observedInputs),/changed/)
  const stale=await check({kind:'test',preparedCompilation:prepared})
  assert.equal(stale.outcome,'unverified')
  assert.match(stale.summary,/observed compilation inputs changed/)
  writeFileSync(props,'<Project><PropertyGroup><DefineConstants>$(DefineConstants);HARNESS_EXTERNAL</DefineConstants></PropertyGroup></Project>')
  const appSource=join(root,'App','GeneratedContext.cs')
  writeFileSync(appSource,readFileSync(appSource,'utf8')+'\n// permitted production edit')
  const green=await check(observedBuild)
  assert.equal(green.outcome,'pass',green.summary)
  assert.equal(compilerDependencyDrift(observed,green.semanticCompilation,['App/GeneratedContext.cs']),null)

  // Actual compiler inputs change even though the External.props bytes are
  // restored before both comparisons. A separate new file joins compilation.
  const lateSource=join(base,'NewExternal.cs')
  writeFileSync(lateSource,'namespace AcceptanceFixture; public class LateDependency {}')
  writeFileSync(app,readFileSync(app,'utf8').replace('</Project>','<ItemGroup><Compile Include="'+esc(lateSource)+'"/></ItemGroup></Project>'))
  const introduced=await check(observedBuild)
  assert.equal(introduced.outcome,'pass',introduced.summary)
  assert.ok(introduced.semanticCompilation.observedInputs.entries.some(e=>e.id==='external:'+lateSource))
  assert.match(compilerDependencyDrift(observed,introduced.semanticCompilation,['App/GeneratedContext.cs']),/dependency introduced: external:.*NewExternal\.cs/)
  t.diagnostic(JSON.stringify({sdk:helper.sdk,compilerInvocations:provenance.compilerInvocations.length,compilerFiles:provenance.compilerFiles,observedFiles:provenance.observedInputs.entries.length,generatedFiles:generated.length,closureQualified:false,sourceGenerator:'System.Text.Json',externalDriftRejected:true,separateMs,combinedMs,preparedMs,reusedMs}))
})
