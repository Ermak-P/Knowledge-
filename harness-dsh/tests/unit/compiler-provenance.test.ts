import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,realpathSync,linkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {sealCompilerObservation} from '../../src/dotnet/compiler/compiler-provenance.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
function setup(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-provenance-'))),root=join(base,'workspace')
  mkdirSync(root);t.after(()=>rmSync(base,{recursive:true,force:true}))
  const source=join(root,'A.cs'),project=join(root,'App.csproj'),ref=join(base,'Reference.dll'),assets=join(root,'assets.json')
  for(const [p,data] of [[source,'source'],[project,'project'],[ref,'reference'],[assets,'assets']])writeFileSync(p,data)
  const file=path=>({path,sha256:sha(readFileSync(path)),bytes:readFileSync(path).length,metadataHash:sha('metadata')})
  const graph={status:'observed',replayEligible:false,identity:sha('graph'),entries:[{id:'workspace:App.csproj',sha256:sha('project')},{id:'workspace:A.cs',sha256:sha('source')}],nodes:[{project:'workspace:App.csproj'}]}
  const binlogSha256=sha('log'),raw={schemaVersion:1,status:'observed',replayEligible:false,binlogSha256,fileCount:2,bytes:15,compilerInvocations:[{project,finished:true,parameters:[{name:'Sources',count:1,values:[file(source)]},{name:'References',count:1,values:[file(ref)]},{name:'LangVersion',count:1,values:[{valueHash:sha('preview')}]}]}]}
  const seal=(r=raw,g=graph)=>sealCompilerObservation(root,r,{graph:g,binlogSha256,extraFiles:[assets]})
  return {base,root,source,project,ref,assets,raw,graph,seal}
}
test('compiler observation merges actual byte receipts and remains non-authoritative',t=>{
  const f=setup(t),p=f.seal()
  assert.equal(p.replayEligible,false);assert.equal(p.cacheEligible,false)
  assert.equal(p.compilerFiles,2);assert.equal(p.observedInputs.entries.length,4)
  assert.equal(f.seal().identity,p.identity)
  writeFileSync(f.ref,'different')
  assert.throws(()=>f.seal(),/changed/)
})
test('incomplete, conflicting, foreign and malformed observations are rejected',t=>{
  const f=setup(t)
  for(const edit of [r=>r.replayEligible=true,r=>r.fileCount++,r=>r.bytes++,r=>r.compilerInvocations[0].finished=false,r=>r.compilerInvocations[0].parameters.pop()&&r.compilerInvocations[0].parameters.pop(),r=>r.compilerInvocations[0].parameters[0].values[0]={valueHash:sha('fake')},r=>r.compilerInvocations[0].parameters[1].count=2]){
    const copy=structuredClone(f.raw);edit(copy);assert.throws(()=>f.seal(copy))
  }
  assert.throws(()=>f.seal(f.raw,{...f.graph,nodes:[]}),/absent/)
  assert.throws(()=>f.seal(f.raw,{...f.graph,entries:[{id:'workspace:A.cs',sha256:sha('conflict')}]}),/conflicting/)
  linkSync(f.ref,join(f.base,'alias.dll'));assert.throws(()=>f.seal(),/noncanonical/)
})

test('the host analyzer scope participates in the receipt but expires before prepared execution',t=>{
  const f=setup(t)
  const receipt=sealCompilerObservation(f.root,f.raw,{
    graph:f.graph,binlogSha256:f.raw.binlogSha256,extraFiles:[f.assets],transientFiles:[f.assets]
  })
  assert.equal(receipt.identity,f.seal().identity)
  assert.ok(!receipt.observedInputs.entries.some(entry=>entry.id==='workspace:assets.json'))
  assert.ok(receipt.observedInputs.entries.some(entry=>entry.id==='workspace:A.cs'))
})
