import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,utimesSync,statSync,linkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {observedInputInventory,verifyObservedInputs} from '../../src/dotnet/compiler/observed-input-seal.ts'
const sha=v=>createHash('sha256').update(v).digest('hex')
function setup(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-observed-input-'))),root=join(base,'workspace'),ext=join(base,'sdk.targets')
  t.after(()=>rmSync(base,{recursive:true,force:true}));mkdirSync(root)
  writeFileSync(join(root,'App.cs'),'source');writeFileSync(ext,'import')
  const entries=[{id:'workspace:App.cs',sha256:sha('source')},{id:'external:'+ext,sha256:sha('import')}]
  return {base,root,ext,entries,seal:observedInputInventory(entries)}
}
test('observed compilation input changes invalidate prepared reuse even with unchanged length/mtime',t=>{
  const x=setup(t);assert.equal(verifyObservedInputs(x.root,x.seal),true)
  const old=statSync(x.ext);writeFileSync(x.ext,'mutate');utimesSync(x.ext,old.atime,old.mtime)
  assert.throws(()=>verifyObservedInputs(x.root,x.seal),/input changed/)
})
test('observed input inventory rejects conflicts, aliases and non-canonical scope',t=>{
  const x=setup(t)
  assert.throws(()=>observedInputInventory(x.entries,[{...x.entries[0],sha256:sha('other')}]),/conflicting/)
  assert.throws(()=>verifyObservedInputs(x.root,{...x.seal,entries:[...x.entries,x.entries[0]]}),/duplicate/)
  assert.throws(()=>verifyObservedInputs(x.root,observedInputInventory([{id:'workspace:../sdk.targets',sha256:sha('import')}])) ,/path/)
  assert.throws(()=>verifyObservedInputs(x.root,observedInputInventory([{id:'external:'+join(x.root,'App.cs'),sha256:sha('source')}])) ,/scope/)
  assert.throws(()=>verifyObservedInputs(x.root,{...x.seal,replayEligible:true}),/invalid/)
  assert.throws(()=>verifyObservedInputs(x.root,x.seal,{maxBytes:1}),/byte budget/)
  linkSync(x.ext,join(x.base,'linked.targets'));assert.throws(()=>verifyObservedInputs(x.root,x.seal),/regular file/)
})
