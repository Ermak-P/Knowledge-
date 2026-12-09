import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,realpathSync,rmSync,linkSync,symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {inspectPrivateGrantTree} from '../../tests/qualification/isolation/grant-tree-preflight.ts'
function fixture(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'grant-tree-'))),workspace=join(base,'live'),staging=join(base,'staging')
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  mkdirSync(workspace);mkdirSync(staging)
  const original=join(workspace,'original.txt');writeFileSync(original,'original')
  return {workspace,staging,original}
}
test('ordinary private copies are observed without granting authority',t=>{
  const f=fixture(t);mkdirSync(join(f.staging,'nested'));writeFileSync(join(f.staging,'nested','copy.txt'),'original')
  assert.deepEqual(inspectPrivateGrantTree(f),{status:'observed-private-tree',files:1,directories:2,authorizationEligible:false})
  assert.throws(()=>inspectPrivateGrantTree({...f,maxEntries:2}),/budget/)
  assert.throws(()=>inspectPrivateGrantTree({...f,staging:f.workspace}),/overlaps/)
})
test('pre-existing hard links are rejected before any grant',t=>{
  const f=fixture(t);linkSync(f.original,join(f.staging,'alias.txt'))
  assert.throws(()=>inspectPrivateGrantTree(f),/linked/)
  assert.equal(readFileSync(f.original,'utf8'),'original')
})
test('junctions and redirected grant roots are rejected',t=>{
  const f=fixture(t),alias=join(f.staging,'alias')
  symlinkSync(f.workspace,alias,process.platform==='win32'?'junction':'dir')
  assert.throws(()=>inspectPrivateGrantTree(f),/redirected/)
  assert.throws(()=>inspectPrivateGrantTree({...f,staging:alias}),/redirected/)
})
