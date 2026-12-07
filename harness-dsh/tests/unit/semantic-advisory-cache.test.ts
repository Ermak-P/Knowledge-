import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync,realpathSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {execFile,spawnSync} from 'node:child_process'
import {promisify} from 'node:util'
import {verifyObservedInputs} from '../../src/dotnet/compiler/observed-input-seal.ts'
import {tmpdir} from 'node:os'
import {openSemanticAdvisoryCache} from '../../qualification/experimental/semantic-advisory-cache.ts'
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

test('persisted diagnostics are readable in a fresh process and rehashed on every read',t=>{
  const f=setup(t),path=join(f.workspace,'A.cs'),artifact={diagnostics:['NUnit2009']}
  writeFileSync(path,'source')
  const provenance={...f.provenance,observedInputs:{...f.provenance.observedInputs,entries:[{id:'workspace:A.cs',sha256:createHash('sha256').update('source').digest('hex')}]}}
  const cache=openSemanticAdvisoryCache({workspace:f.workspace,directory:f.directory,verifyObserved:seal=>verifyObservedInputs(f.workspace,seal)})
  assert.equal(cache.put(f.inputs,provenance,artifact),true)
  const module=new URL('../../qualification/experimental/semantic-advisory-cache.ts',import.meta.url).href,sealModule=new URL('../../src/dotnet/compiler/observed-input-seal.ts',import.meta.url).href
  const script='import {openSemanticAdvisoryCache} from '+JSON.stringify(module)+'; import {verifyObservedInputs} from '+JSON.stringify(sealModule)+'; const c=JSON.parse(process.argv[1]); const cache=openSemanticAdvisoryCache({...c,verifyObserved:seal=>verifyObservedInputs(c.workspace,seal)}); console.log(JSON.stringify(cache.get(c.inputs,c.provenance)??null));'
  const read=()=>{const result=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',script,JSON.stringify({workspace:f.workspace,directory:f.directory,inputs:f.inputs,provenance})],{encoding:'utf8',timeout:10000,maxBuffer:65536,windowsHide:true});assert.ifError(result.error);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout)}
  assert.deepEqual(read(),{status:'advisory',acceptanceEligible:false,artifact})
  writeFileSync(path,'mutate');assert.equal(read(),null)
})

test('concurrent writers respect the entry limit and a stale writer lock preserves reads',async t=>{
  const f=setup(t),artifact={diagnostics:['NUnit2009']}
  assert.equal(f.open().put(f.inputs,f.provenance,artifact),true)
  const [original]=readdirSync(f.directory)
  const module=new URL('../../qualification/experimental/semantic-advisory-cache.ts',import.meta.url).href
  const script='import {openSemanticAdvisoryCache} from '+JSON.stringify(module)+'; const c=JSON.parse(process.argv[1]); const cache=openSemanticAdvisoryCache({...c,verifyObserved:()=>true,limit:2}); console.log(cache.put(c.inputs,c.provenance,c.artifact));'
  const spawn=promisify(execFile)
  const run=key=>spawn(process.execPath,['--input-type=module','-e',script,JSON.stringify({workspace:f.workspace,directory:f.directory,inputs:{...f.inputs,sources:key},provenance:f.provenance,artifact})],{timeout:15000,windowsHide:true})
  const results=await Promise.all([other,'c'.repeat(64),'d'.repeat(64),'e'.repeat(64)].map(run))
  assert.equal(results.filter(x=>x.stdout.trim()==='true').length,1)
  assert.equal(readdirSync(f.directory).length,2)
  rmSync(join(f.directory,readdirSync(f.directory).find(name=>name!==original)))
  writeFileSync(join(f.directory,'.writer.lock'),'interrupted')
  assert.equal(f.open().put({...f.inputs,toolchain:other},f.provenance,artifact),false)
  assert.deepEqual(f.open().get(f.inputs,f.provenance),{status:'advisory',acceptanceEligible:false,artifact})
})
