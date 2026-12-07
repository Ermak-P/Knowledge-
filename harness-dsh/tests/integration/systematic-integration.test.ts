import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,realpathSync,existsSync,copyFileSync,renameSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {prepareSemanticFacts,semanticBuildArgument,validateAnalyzerPath} from '../../src/dotnet/compiler/semantic-build.ts'
import {parseGraphRecords,sealEvaluatedGraph,graphSummary,validateNativeTaskAssembly} from '../../src/dotnet/discovery/msbuild-graph.ts'
import {publishSingleTestFile} from '../../src/core/testing/test-publication.ts'
const sha=data=>createHash('sha256').update(data).digest('hex')
function dirs(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'systematic-integration-')))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const paths=Object.fromEntries(['workspace','staging','tool','scratch','journal'].map(n=>[n,join(base,n)]))
  for(const p of Object.values(paths))mkdirSync(p)
  return paths
}
test('semantic hook preserves project source and requires exact framework/source facts',t=>{
  const f=dirs(t),project=join(f.workspace,'Tests.csproj'),source=join(f.workspace,'Test.cs'),analyzer=join(f.tool,'Harness.SemanticFacts.dll')
  writeFileSync(project,'<Project Sdk="Microsoft.NET.Sdk" />')
  writeFileSync(source,'class Test {}')
  writeFileSync(analyzer,'fixture analyzer bytes')
  const probe=prepareSemanticFacts(f.workspace,'Tests.csproj',f.scratch,{analyzer,paths:['Test.cs']})
  assert.match(readFileSync(probe.hook,'utf8'),/BeforeTargets="CoreCompile"/)
  assert.match(semanticBuildArgument(p=>JSON.stringify(p),probe.hook),/CustomAfterMicrosoftCommonTargets/)
  assert.equal(readFileSync(project,'utf8'),'<Project Sdk="Microsoft.NET.Sdk" />')
  const spec=readFileSync(join(f.scratch,'harness-semantic-scope.json'),'utf8'),output=join(f.scratch,'facts-net10.0.sarif')
  const document={runs:[{tool:{driver:{name:'C# compiler'}},results:[
    {ruleId:'DSHF0002',message:{text:JSON.stringify({version:1,complete:true,scopeHash:sha(spec),assembly:'Tests',compilerVersion:'5.9.0.0',observedFiles:[source]})}},
    {ruleId:'DSHF0001',message:{text:JSON.stringify({version:1,complete:true,file:source,sourceHash:sha('class Test {}'),facts:[]})}}
  ]}]}
  const info={targets:[{framework:'net10.0'}]}
  assert.throws(()=>probe.read(info),/inventory/)
  writeFileSync(output,JSON.stringify(document))
  assert.equal(probe.read(info).frameworks[0].files[0].path,'Test.cs')
  assert.throws(()=>probe.read({targets:[{framework:'net9.0'}]}),/inventory/)
  writeFileSync(source,'class Test { int X; }')
  assert.throws(()=>probe.read(info),/source changed/)
  writeFileSync(join(f.workspace,'Harness.SemanticFacts.dll'),'not trusted')
  assert.throws(()=>validateAnalyzerPath(f.workspace,join(f.workspace,'Harness.SemanticFacts.dll')),/outside workspace/)
})
const record=(kind,...fields)=>[kind,...fields.map(s=>Buffer.from(s).toString('base64'))].join('\t')
test('MSBuild graph inventory seals real imported and linked files, checks transitive nodes',t=>{
  const f=dirs(t),a=join(f.workspace,'Tests.csproj'),b=join(f.workspace,'App.csproj'),linked=join(f.workspace,'Linked.cs'),imported=join(f.tool,'custom.targets')
  for(const p of [a,b,linked,imported])writeFileSync(p,p.endsWith('.cs')?'class Linked {}':'<Project/>')
  const lines=[record('header','1',a),record('node',a,'net10.0'),record('property','DefineConstants','DEBUG'),record('import',imported),record('item','ProjectReference','App.csproj',b),record('reference',b),record('end',a),record('node',b,'net10.0'),record('item','Compile','Linked.cs',linked),record('metadata','Link','Other/Linked.cs'),record('end',b),record('done','2')]
  const graph=parseGraphRecords(lines.join('\n')),sealed=sealEvaluatedGraph(f.workspace,graph)
  assert.equal(sealed.nodes.length,2);assert.equal(graphSummary(sealed).replayEligible,false)
  assert.ok(sealed.entries.some(e=>e.id==='workspace:Linked.cs'))
  assert.ok(sealed.entries.some(e=>e.id.startsWith('external:')&&e.roles.includes('import')))
  assert.throws(()=>parseGraphRecords(lines.slice(0,-1).join('\n')),/completion/)
  assert.throws(()=>sealEvaluatedGraph(f.workspace,{...graph,nodes:[graph.nodes[0]]}),/omits/)
  writeFileSync(imported,'<Project>changed</Project>')
  assert.notEqual(sealEvaluatedGraph(f.workspace,graph).identity,sealed.identity)
})
function publication(t){
  const f=dirs(t),path='Test.cs',target=join(f.workspace,path),candidate=join(f.staging,path),other=join(f.workspace,'App.cs')
  writeFileSync(target,'wrong assertion');writeFileSync(candidate,'correct assertion');writeFileSync(other,'correct app')
  const fresh=(ignore=[])=>({available:true,tree:sha(JSON.stringify(readdirSync(f.workspace).sort().filter(p=>!ignore.includes('./'+p)).map(p=>[p,sha(readFileSync(join(f.workspace,p)))])))})
  const calls=[]
  const options={workspace:f.workspace,staging:f.staging,path,authorizedPaths:[path],expectedHash:sha('wrong assertion'),candidateHash:sha('correct assertion'),expectedWorkspace:fresh().tree,journalParent:f.journal,proofId:sha('proof'),assertOwned(){},fresh,compare:(a,b)=>a.tree===b.tree?'same':'different',
    async invalidate(){calls.push('invalidate');return true},
    async replace({target,replacement,backup}){calls.push('replace');copyFileSync(target,backup);renameSync(replacement,target);return {verified:true}},
    async verifyPublished(){calls.push('verify');return readFileSync(target,'utf8')==='correct assertion'}}
  return {f,options,calls,target,candidate,other,dir:join(f.journal,options.proofId)}
}
test('publication host writes durable intent, preserves original, invalidates before native replacement',async t=>{
  const p=publication(t),result=await publishSingleTestFile(p.options)
  assert.equal(result.committed,true)
  assert.deepEqual(p.calls,['invalidate','replace','verify'])
  assert.equal(readFileSync(join(p.dir,'previous.cs'),'utf8'),'wrong assertion')
  assert.equal(readFileSync(join(p.dir,'original.cs'),'utf8'),'wrong assertion')
  assert.equal(readFileSync(p.target,'utf8'),'correct assertion')
  assert.ok(existsSync(join(p.dir,'intent.json'))&&existsSync(join(p.dir,'receipt.json')))
  await assert.rejects(()=>publishSingleTestFile(p.options),/changed/)
})
test('publication rejects stale candidate and preserves evidence on uncertain native completion',async t=>{
  const p=publication(t)
  writeFileSync(p.candidate,'tampered')
  await assert.rejects(()=>publishSingleTestFile(p.options),/candidate changed/)
  assert.deepEqual(p.calls,[])
  writeFileSync(p.candidate,'correct assertion')
  await assert.rejects(()=>publishSingleTestFile({...p.options,replace:async args=>{await p.options.replace(args);throw Error('interrupted native result')}}),/interrupted/)
  assert.ok(existsSync(join(p.dir,'intent.json')))
  assert.ok(!existsSync(join(p.dir,'receipt.json')))
  assert.equal(readFileSync(join(p.dir,'previous.cs'),'utf8'),'wrong assertion')
})
test('publication cannot replace two files or accept changed non-test inputs',async t=>{
  const p=publication(t)
  await assert.rejects(()=>publishSingleTestFile({...p.options,authorizedPaths:['Test.cs','App.cs']}),/contract invalid/)
  await assert.rejects(()=>publishSingleTestFile({...p.options,replace:async args=>{const v=await p.options.replace(args);writeFileSync(p.other,'user edit');return v}}),/non-test workspace changed/)
  assert.equal(readFileSync(p.other,'utf8'),'user edit')
  assert.ok(!existsSync(join(p.dir,'receipt.json')))
})


// Graph execution must use a trusted external SDK-matched helper, never a
// workspace-selected DLL or an extra property hidden in a path.
test('SDK-native graph task requires an external literal DLL and rejects MSBuild property injection',async t=>{
  const f=dirs(t),assembly=join(f.tool,'Harness.NativeTasks.dll'),entry=join(f.workspace,'Tests.csproj'),output=join(f.scratch,'evaluated-graph.tsv')
  writeFileSync(assembly,'test-only assembly bytes')
  assert.equal(validateNativeTaskAssembly(f.workspace,assembly),assembly)
  writeFileSync(join(f.workspace,'Harness.NativeTasks.dll'),'workspace bytes')
  assert.throws(()=>validateNativeTaskAssembly(f.workspace,join(f.workspace,'Harness.NativeTasks.dll')),/trusted external/)
  assert.throws(()=>validateNativeTaskAssembly(f.workspace,assembly+';x=y'),/absolute literal/)
  const {msbuildGraphArgs}=await import('../../src/dotnet/process/windows-job.ts')
  const args=msbuildGraphArgs(p=>JSON.stringify(p),entry,output,assembly)
  assert.match(args,/-p:HarnessNativeTaskAssembly=/)
  assert.throws(()=>msbuildGraphArgs(p=>p,entry,output),/invalid host graph/)
  assert.throws(()=>msbuildGraphArgs(p=>p,entry.replace('.csproj',';x=y.csproj'),output,assembly),/invalid host graph/)
  assert.throws(()=>msbuildGraphArgs(p=>p,entry,join(f.scratch,'x;flag=y','evaluated-graph.tsv'),assembly),/invalid host graph/)
})
