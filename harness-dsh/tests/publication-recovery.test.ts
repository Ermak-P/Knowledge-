import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,realpathSync,readdirSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {inspectPublicationJournal} from '../src/publication-recovery.ts'
import {publishSingleTestFile} from '../src/test-publication.ts'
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

function publication(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-publication-')))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const workspace=join(base,'workspace'),staging=join(base,'stage'),journalParent=join(base,'journal')
  for(const dir of [workspace,staging,journalParent])mkdirSync(dir)
  const path='Test.cs',target=join(workspace,path),neighbor=join(workspace,'Other.cs')
  const proofId=sha('proof'),journal=join(journalParent,proofId),calls=[]
  writeFileSync(target,'original');writeFileSync(neighbor,'neighbor');writeFileSync(join(staging,path),'candidate')
  const fresh=(ignored=[])=>({available:true,tree:sha(Buffer.concat(ignored.includes('./'+path)?[readFileSync(neighbor)]:[readFileSync(target),readFileSync(neighbor)]))})
  const args={workspace,staging,path,authorizedPaths:[path],expectedHash:sha('original'),candidateHash:sha('candidate'),
    expectedWorkspace:fresh().tree,journalParent,proofId,fresh,compare:(a,b)=>a.tree===b.tree?'same':'different',
    assertOwned:()=>{},
    async invalidate(){calls.push('invalidate');return true},
    async replace({target,replacement,backup}){calls.push('replace');writeFileSync(backup,readFileSync(target));renameSync(replacement,target);return {verified:true}},
    async verifyPublished(snapshot){calls.push('verify');return snapshot.tree===fresh().tree&&readFileSync(target,'utf8')==='candidate'}}
  return {args,calls,journal,target,neighbor,inspect:()=>inspectPublicationJournal({workspace,journal})}
}

test('publication journals intent and original bytes before replacement and records fresh verification',async t=>{
  const f=publication(t)
  const replace=f.args.replace
  f.args.replace=async args=>{
    assert.equal(readFileSync(join(f.journal,'original.cs'),'utf8'),'original')
    assert.equal(f.inspect().classification,'not-replaced')
    return replace(args)
  }
  assert.deepEqual(await publishSingleTestFile(f.args),{committed:true,candidateHash:f.args.candidateHash,receiptsInvalidated:true,journal:f.journal})
  assert.deepEqual(f.calls,['invalidate','replace','verify'])
  assert.equal(f.inspect().classification,'recorded-completion')
})

test('publication rejects wrong scope or candidate hash without starting a transaction',async t=>{
  const f=publication(t)
  await assert.rejects(publishSingleTestFile({...f.args,authorizedPaths:['Other.cs']}),/contract invalid/)
  await assert.rejects(publishSingleTestFile({...f.args,candidateHash:sha('wrong')}),/candidate changed/)
  assert.equal(existsSync(f.journal),false)
  assert.deepEqual(f.calls,[])
})

test('publication detects concurrent input changes after evidence invalidation and preserves user bytes',async t=>{
  const f=publication(t)
  f.args.invalidate=async()=>{writeFileSync(f.target,'user edit');return true}
  await assert.rejects(publishSingleTestFile(f.args),/changed before native replacement/)
  assert.equal(f.inspect().classification,'live-conflict')
  assert.equal(readFileSync(f.target,'utf8'),'user edit')
  assert.deepEqual(f.calls,[])
})

test('failed fresh verification leaves a recoverable journal with no completion receipt',async t=>{
  const f=publication(t)
  await assert.rejects(publishSingleTestFile({...f.args,verifyPublished:async()=>false}),/did not pass live verification/)
  assert.deepEqual(f.calls,['invalidate','replace'])
  assert.equal(f.inspect().classification,'replaced-unverified')
  assert.equal(existsSync(join(f.journal,'receipt.json')),false)
})
