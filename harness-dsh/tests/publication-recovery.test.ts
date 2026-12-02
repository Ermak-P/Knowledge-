import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,realpathSync,readdirSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {inspectPublicationJournal} from '../src/publication-recovery.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
function setup(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-recovery-'))),workspace=join(base,'workspace'),proofId=sha('proof'),journal=join(base,proofId)
  mkdirSync(workspace);mkdirSync(journal);t.after(()=>rmSync(base,{recursive:true,force:true}))
  const target=join(workspace,'Test.cs'),intent={version:1,proofId,path:'Test.cs',expectedHash:sha('original'),candidateHash:sha('candidate'),expectedWorkspace:'tree',outside:'outside'}
  writeFileSync(target,'original');writeFileSync(join(journal,'original.cs'),'original');writeFileSync(join(journal,'replacement.cs'),'candidate');writeFileSync(join(journal,'intent.json'),JSON.stringify(intent))
  const inspect=()=>inspectPublicationJournal({workspace,journal})
  const replace=()=>{writeFileSync(join(journal,'previous.cs'),'original');renameSync(join(journal,'replacement.cs'),target)}
  return {workspace,journal,target,intent,inspect,replace}
}
test('interruption before and after replacement never authorizes automatic recovery',t=>{
  const f=setup(t)
  assert.equal(f.inspect().classification,'not-replaced');f.replace()
  assert.equal(f.inspect().classification,'replaced-unverified')
  writeFileSync(join(f.journal,'receipt.json'),JSON.stringify({...f.intent,workspaceFingerprint:'new-tree',receiptsInvalidated:true}))
  assert.equal(f.inspect().classification,'recorded-completion')
  assert.equal(f.inspect().automaticRecoveryAllowed,false)
  writeFileSync(f.target,'user concurrent edit')
  const files=readdirSync(f.journal).map(n=>[n,sha(readFileSync(join(f.journal,n)))])
  assert.equal(f.inspect().classification,'live-conflict')
  assert.equal(readFileSync(f.target,'utf8'),'user concurrent edit')
  assert.deepEqual(readdirSync(f.journal).map(n=>[n,sha(readFileSync(join(f.journal,n)))]),files)
})
test('corrupt journal, missing intent and path traversal remain blocked',t=>{
  const f=setup(t)
  writeFileSync(join(f.journal,'original.cs'),'tampered')
  assert.equal(f.inspect().classification,'journal-integrity-conflict')
  writeFileSync(join(f.journal,'intent.json'),JSON.stringify({...f.intent,path:'../Outside.cs'}))
  assert.equal(f.inspect().classification,'invalid-or-inaccessible-journal')
  rmSync(join(f.journal,'intent.json'))
  assert.equal(f.inspect().classification,'incomplete-intent')
})
