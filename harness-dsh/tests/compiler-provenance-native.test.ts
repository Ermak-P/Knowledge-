import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,realpathSync,cpSync,readdirSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {buildNativeTasks} from './fixtures/native-tasks.ts'
import {copyOfflineDotnetFixture} from './fixtures/offline-dotnet.ts'
import {runQualificationProcess} from '../scripts/qualification-process.mjs'
import {parseGraphRecords,sealEvaluatedGraph} from '../src/msbuild-graph.ts'
import {sealCompilerObservation} from '../src/compiler-provenance.ts'
import {verifyObservedInputs} from '../src/observed-input-seal.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
test('actual SDK binlog binds Csc inputs, source generator, NuGet and linked external source', {timeout:300000},t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-compiler-input-'))),root=join(base,'workspace')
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
  const esc=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  writeFileSync(app,readFileSync(app,'utf8').replace('</Project>','<Import Project="'+esc(props)+'"/><ItemGroup><Compile Include="'+esc(external)+'" Link="SharedSource.cs"/><AdditionalFiles Include="'+esc(extra)+'"/></ItemGroup></Project>'))
  writeFileSync(join(root,'App','GeneratedContext.cs'),'using System.Text.Json.Serialization;\nnamespace AcceptanceFixture;\n[JsonSerializable(typeof(int))] internal partial class GeneratedContext : JsonSerializerContext {}\npublic static class GeneratedProbe { public static int Value() => GeneratedContext.Default.Int32 is null ? -1 : SharedSource.Value; }\n')
  writeFileSync(join(root,'ArithmeticTests','GeneratedTests.cs'),'using Xunit; using AcceptanceFixture; public class GeneratedTests { [Fact] public void SourceGenerationWorked() => Assert.Equal(5, GeneratedProbe.Value()); }')
  const env={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true',MSBUILDDISABLENODEREUSE:'1'}
  const run=(name,args)=>{
    if(!cleanup)throw Error('previous cleanup unconfirmed')
    const result=runQualificationProcess('dotnet',args,{cwd:root,env,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024,windowsHide:true})
    if(result.cleanupUnverified)cleanup=false
    assert.ifError(result.error);assert.equal(result.status,0,name+': '+result.stdout+'\n'+result.stderr)
  }
  run('offline restore',['restore',target,'--configfile',join(root,'NuGet.Config'),'--locked-mode','-p:NuGetAudit=false'])
  const binlog=join(base,'compile.binlog')
  run('actual compiler build',['build',target,'--no-restore','--disable-build-servers','--no-incremental','-p:UseSharedCompilation=false','-p:EmitCompilerGeneratedFiles=true','-bl:'+binlog+';ProjectImports=None'])
  const graphProbe=join(base,'GraphProbe.proj'),graphOutput=join(base,'evaluated-graph.tsv'),compilerProbe=join(base,'CompilerProbe.proj'),compilerOutput=join(base,'compiler-inputs.json')
  cpSync(fileURLToPath(new URL('../tools/semantic-facts/GraphProbe.proj',import.meta.url)),graphProbe)
  cpSync(fileURLToPath(new URL('../tools/native-tasks/CompilerProbe.proj',import.meta.url)),compilerProbe)
  helper.assertUnchanged()
  run('evaluate graph',['msbuild',graphProbe,'-nologo','-nodeReuse:false','-t:Observe','-p:HarnessEntry='+target,'-p:HarnessGraphOutput='+graphOutput,'-p:HarnessNativeTaskAssembly='+helper.assembly])
  run('replay binlog',['msbuild',compilerProbe,'-nologo','-nodeReuse:false','-t:ObserveCompiler','-p:HarnessBinlog='+binlog,'-p:HarnessCompilerOutput='+compilerOutput,'-p:HarnessNativeTaskAssembly='+helper.assembly])
  helper.assertUnchanged()
  const graph=sealEvaluatedGraph(root,parseGraphRecords(readFileSync(graphOutput,'utf8'))),raw=JSON.parse(readFileSync(compilerOutput,'utf8'))
  const assets=['App','ArithmeticTests'].map(p=>join(root,p,'obj','project.assets.json'))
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
  assert.ok(provenance.observedInputs.entries.some(e=>e.id==='external:'+props))
  assert.equal(provenance.replayEligible,false);assert.equal(provenance.cacheEligible,false)
  run('generated code actual test',['test',target,'--no-build','--no-restore','--disable-build-servers'])
  // Observe immediately after successful compilation, before deliberately changing any input.
  writeFileSync(props,'<Project/>')
  assert.throws(()=>verifyObservedInputs(root,provenance.observedInputs),/changed/)
  t.diagnostic(JSON.stringify({sdk:helper.sdk,compilerInvocations:provenance.compilerInvocations.length,compilerFiles:provenance.compilerFiles,observedFiles:provenance.observedInputs.entries.length,generatedFiles:generated.length,closureQualified:false,sourceGenerator:'System.Text.Json',externalDriftRejected:true}))
})
