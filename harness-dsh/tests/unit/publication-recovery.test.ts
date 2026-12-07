import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,realpathSync,readdirSync,renameSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {inspectPublicationJournal} from '../../src/core/testing/publication-recovery.ts'
import {publishSingleTestFile,confirmReplacedPublication} from '../../src/core/testing/test-publication.ts'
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
  assert.deepEqual(await publishSingleTestFile(f.args),{committed:true,candidateHash:f.args.candidateHash,receiptsInvalidated:true,journal:f.journal,workspaceFingerprint:f.args.fresh().tree})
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


function recoveryArgs(f,overrides={}){
  return {workspace:f.args.workspace,journal:f.journal,expected:{proofId:f.args.proofId,path:f.args.path,expectedHash:f.args.expectedHash,candidateHash:f.args.candidateHash,expectedWorkspace:f.args.expectedWorkspace},
    assertOwned:f.args.assertOwned,fresh:f.args.fresh,compare:f.args.compare,invalidate:f.args.invalidate,verifyPublished:f.args.verifyPublished,authorize:async()=>true,...overrides}
}
test('already replaced candidate can be confirmed after a fresh check; no second replacement',async t=>{
  const f=publication(t)
  await assert.rejects(publishSingleTestFile({...f.args,verifyPublished:async()=>false}),/did not pass/)
  assert.equal(f.inspect().classification,'replaced-unverified')
  const before=readFileSync(f.target,'utf8')
  const result=await confirmReplacedPublication(recoveryArgs(f))
  assert.equal(result.status,'confirmed')
  assert.equal(f.inspect().classification,'recorded-completion')
  assert.equal(readFileSync(f.target,'utf8'),before)
  assert.deepEqual(f.calls,['invalidate','replace','invalidate','verify'])
  // Existing receipt is immutable; a further confirmation still requires a
  // fresh live check and must not attempt to create or overwrite it.
  const receipt=readFileSync(join(f.journal,'receipt.json'),'utf8')
  assert.equal((await confirmReplacedPublication(recoveryArgs(f))).status,'confirmed')
  assert.equal(readFileSync(join(f.journal,'receipt.json'),'utf8'),receipt)
  assert.equal(f.calls.filter(x=>x==='replace').length,1)
})
test('recovery will not republish a not-replaced journal or overwrite a user edit',async t=>{
  const f=publication(t)
  await assert.rejects(publishSingleTestFile({...f.args,replace:async()=>{throw Error('interrupted before replacement')}}),/interrupted/)
  assert.equal(f.inspect().classification,'not-replaced')
  await assert.rejects(confirmReplacedPublication(recoveryArgs(f)),/not-replaced/)
  assert.equal(readFileSync(f.target,'utf8'),'original')
  assert.equal(existsSync(join(f.journal,'receipt.json')),false)
  const g=publication(t)
  await assert.rejects(publishSingleTestFile({...g.args,verifyPublished:async()=>false}),/did not pass/)
  writeFileSync(g.target,'later user edit')
  await assert.rejects(confirmReplacedPublication(recoveryArgs(g)),/live-conflict/)
  assert.equal(readFileSync(g.target,'utf8'),'later user edit')
})
test('confirmation rejects foreign authority, neighbor edits, failed GREEN and stale input',async t=>{
  const f=publication(t)
  await assert.rejects(publishSingleTestFile({...f.args,verifyPublished:async()=>false}),/did not pass/)
  await assert.rejects(confirmReplacedPublication(recoveryArgs(f,{authorize:async()=>false})),/authority rejected/)
  await assert.rejects(confirmReplacedPublication(recoveryArgs(f,{verifyPublished:async()=>false})),/GREEN failed/)
  await assert.rejects(confirmReplacedPublication(recoveryArgs(f,{verifyPublished:async()=>{writeFileSync(f.neighbor,'later edit');return true}})),/inputs changed/)
  assert.equal(existsSync(join(f.journal,'receipt.json')),false)
  await assert.rejects(confirmReplacedPublication(recoveryArgs(f)),/non-test workspace changed/)
  assert.equal(readFileSync(f.neighbor,'utf8'),'later edit')
})
