import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,realpathSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openSemanticAdvisoryCache} from '../src/semantic-advisory-cache.ts'
const hash='a'.repeat(64),other='b'.repeat(64)
function setup(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-advisory-'))),workspace=join(base,'workspace'),directory=join(base,'cache')
  mkdirSync(workspace);t.after(()=>rmSync(base,{recursive:true,force:true}))
  let fresh=true
  const open=()=>openSemanticAdvisoryCache({workspace,directory,verifyObserved:()=>fresh,limit:2})
  const inputs=Object.fromEntries(['sources','references','framework','compilerOptions','msbuildInputs','analyzerConfig','analyzerBinaries','roslynBinaries','toolchain'].map(k=>[k,hash]))
  const provenance={schemaVersion:1,status:'observed',replayEligible:false,cacheEligible:false,identity:hash,observedInputs:{version:1,status:'observed',replayEligible:false,entries:[{id:'workspace:A.cs',sha256:hash}]}}
  return {workspace,directory,inputs,provenance,open,drift:()=>fresh=false}
}
test('diagnostic artifact survives reopen but never supplies acceptance authority',t=>{
  const f=setup(t),artifact={diagnostics:['NUnit2009']}
  assert.equal(f.open().put(f.inputs,f.provenance,artifact),true)
  assert.deepEqual(f.open().get(f.inputs,f.provenance),{status:'advisory',acceptanceEligible:false,artifact})
  for(const key of Object.keys(f.inputs))assert.equal(f.open().get({...f.inputs,[key]:other},f.provenance),undefined)
  assert.equal(f.open().get(f.inputs,{...f.provenance,cacheEligible:true}),undefined)
  assert.equal(f.open().get(f.inputs,{...f.provenance,identity:other}),undefined)
  f.drift();assert.equal(f.open().get(f.inputs,f.provenance),undefined)
})
test('corruption, partial files, workspace placement and capacity fail closed',t=>{
  const f=setup(t),artifact={diagnostics:[]}
  assert.equal(f.open().put(f.inputs,f.provenance,artifact),true)
  assert.equal(f.open().put({...f.inputs,framework:other},f.provenance,artifact),true)
  assert.equal(f.open().put({...f.inputs,toolchain:other},f.provenance,artifact),false)
  for(const name of readdirSync(f.directory))writeFileSync(join(f.directory,name),'{"partial":')
  assert.equal(f.open().get(f.inputs,f.provenance),undefined)
  assert.equal(f.open().put(f.inputs,f.provenance,artifact),false)
  assert.throws(()=>openSemanticAdvisoryCache({workspace:f.workspace,directory:join(f.workspace,'cache'),verifyObserved:()=>true}),/external/)
})
