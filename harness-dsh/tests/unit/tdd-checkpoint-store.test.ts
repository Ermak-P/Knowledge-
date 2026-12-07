import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,readdirSync,renameSync,linkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {openTddStore} from '../../src/core/testing/tdd-checkpoint-store.ts'
import {canonical,mintDefectProof} from '../../src/core/testing/systematic-tdd-policy.ts'
import {publishSingleTestFile} from '../../src/core/testing/test-publication.ts'

const hash=s=>createHash('sha256').update(s).digest('hex')
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'dsh-checkpoint-test-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const workspace=join(root,'workspace'),stagingParent=join(root,'staging'),directory=join(root,'store')
  mkdirSync(workspace);mkdirSync(stagingParent);mkdirSync(join(workspace,'Src'));mkdirSync(join(workspace,'Tests'))
  writeFileSync(join(workspace,'Src','Parser.cs'),'dirty scaffold')
  writeFileSync(join(workspace,'Directory.Build.props'),'dirty MSBuild input')
  writeFileSync(join(workspace,'Tests','ParserTests.cs'),'frozen')
  const store=()=>openTddStore(directory,()=>{})
  let tree='original'
  const capture=()=>store().capture({workspace,runId:'r',taskId:'t',closure:{qualified:true,identity:hash('closure')},paths:['Src/Parser.cs','Directory.Build.props','Src/Deleted.cs','Tests/ParserTests.cs'],externalInputs:[{id:'sdk',sha256:hash('sdk')}],commandHash:hash('command'),fresh:()=>({available:true,tree})})
  return {workspace,stagingParent,directory,store,capture,edit:()=>tree='changed'}
}
test('persistent checkpoint restores dirty files and explicit deletions without modifying the workspace',t=>{
  const f=fixture(t),cp=f.capture()
  writeFileSync(join(f.workspace,'Src','Parser.cs'),'current implementation')
  writeFileSync(join(f.workspace,'Src','Deleted.cs'),'new user file')
  const replay=f.store().materialize({checkpointHash:cp.checkpointHash,workspace:f.workspace,stagingParent:f.stagingParent,verifyExternal:()=>true})
  assert.equal(readFileSync(join(replay.staging,'Src','Parser.cs'),'utf8'),'dirty scaffold')
  assert.equal(readFileSync(join(replay.staging,'Directory.Build.props'),'utf8'),'dirty MSBuild input')
  assert.equal(existsSync(join(replay.staging,'Src','Deleted.cs')),false)
  assert.equal(readFileSync(join(f.workspace,'Src','Parser.cs'),'utf8'),'current implementation')
  assert.equal(readFileSync(join(f.workspace,'Src','Deleted.cs'),'utf8'),'new user file')
  assert.throws(()=>f.store().materialize({checkpointHash:cp.checkpointHash,workspace:f.workspace,stagingParent:f.stagingParent,verifyExternal:()=>false}),/external inputs/)
  assert.throws(()=>f.store().materialize({checkpointHash:cp.checkpointHash,workspace:f.workspace,stagingParent:f.workspace,verifyExternal:()=>true}),/overlaps/)
})
test('modified checkpoint blob fails replay and never alters workspace',t=>{
  const f=fixture(t),cp=f.capture()
  const blob=cp.manifest.entries.find(e=>e.kind==='file')
  writeFileSync(join(f.directory,'blobs',blob.sha256),'corrupted')
  assert.throws(()=>f.store().materialize({checkpointHash:cp.checkpointHash,workspace:f.workspace,stagingParent:f.stagingParent,verifyExternal:()=>true}),/corrupted/)
  assert.equal(readFileSync(join(f.workspace,'Src','Parser.cs'),'utf8'),'dirty scaffold')
})
function proofFixture(f,frozen='frozen'){
  const cp=f.capture(),live={runId:'r',taskId:'t',testContractId:'contract',checkpointId:cp.checkpointId,checkpointHash:cp.checkpointHash,frozenTestHash:hash(frozen),commandHash:hash('command'),workspaceFingerprint:'current',verifierIdentity:'v',testingIdentity:'t',codingIdentity:'c',independentVerifier:true,criterionIds:['criterion'],failedIdentities:['identity'],testPaths:['Tests/ParserTests.cs'],productionPaths:['Src/Parser.cs'],evidenceArtifacts:[{id:'trx',sha256:hash('trx')}]}
  const mint=id=>mintDefectProof(live,{evidenceType:'requirement-contradiction',criterionIds:live.criterionIds,testIdentities:live.failedIdentities,authorizedPaths:live.testPaths,justification:'reviewed requirement'},{proofId:id,now:100,ttlMs:1000},hash)
  const reserve=(id,sig,journalPhases=false)=>f.store().reserve({proof:mint(id),live,now:200,defectSignature:hash(sig),journalPhases})
  return {reserve,live}
}
test('proof consumption and repair budgets survive reopening the journal',t=>{
  const f=fixture(t),p=proofFixture(f)
  p.reserve('first','a').finish('rejected')
  assert.throws(()=>p.reserve('first','b'),/already consumed/)
  assert.throws(()=>p.reserve('new','a'),/same test defect/)
  p.reserve('second','b').finish('cancelled')
  assert.throws(()=>p.reserve('third','c'),/limit/)
  assert.equal(f.store().inspect('r','t').length,2)
})
test('a proof with a different frozen test hash cannot reserve a journaled repair',t=>{
  const f=fixture(t),p=proofFixture(f,'wrong')
  assert.throws(()=>p.reserve('wrong','a',true),/frozen checkpoint/)
  assert.deepEqual(f.store().inspect('r','t'),[])
})
test('startup identifies the last durable phase and rejects candidate changes after binding',t=>{
  const f=fixture(t),p=proofFixture(f),reservation=p.reserve('trace','a',true)
  const key=hash('candidate'),record=(phase,evidenceHash=hash(phase),candidateHash=key)=>reservation.record(phase,{candidateHash,evidenceHash})
  assert.throws(()=>record('candidate'),/out of order/)
  record('stage',hash('stage'),null)
  record('candidate')
  assert.throws(()=>record('semantic',hash('compilation'),hash('other candidate')),/candidate/)
  record('semantic')
  assert.throws(()=>reservation.finish('published'),/incomplete/)
  const [pending]=f.store().pendingRepairs()
  assert.equal(pending.lastPhase,'semantic')
  assert.equal(pending.candidateHash,key)
  assert.equal(f.store().inspect('r','t')[0].lastPhase,'semantic')
  assert.throws(()=>p.reserve('second','b'),/unfinished/)
  reservation.finish('rejected')
  assert.deepEqual(f.store().pendingRepairs(),[])
  assert.throws(()=>record('red'),/terminal/)
  writeFileSync(join(pending.directory,'phase-03.json'),'{}')
  assert.throws(()=>f.store().pendingRepairs(),/requires recovery/)
})
test('interrupted journal blocks another repair rather than assuming rollback',t=>{
  const f=fixture(t),p=proofFixture(f)
  p.reserve('first','a')
  assert.throws(()=>p.reserve('second','b'),/unfinished/)
  assert.equal(f.store().inspect('r','t')[0].terminal,null)
})

test('observed repository checkpoint cannot be promoted to replay by a caller',t=>{
  const f=fixture(t),s=f.store()
  const cp=s.capture({workspace:f.workspace,runId:'observed',taskId:'t',closure:{qualified:false,identity:hash('inventory')},observedOnly:true,paths:['Src/Parser.cs'],externalInputs:[],commandHash:hash('command'),fresh:()=>({available:true,tree:'original'})})
  assert.equal(cp.manifest.replayEligible,false)
  assert.throws(()=>s.materialize({checkpointHash:cp.checkpointHash,workspace:f.workspace,stagingParent:f.stagingParent,verifyExternal:()=>true}),/complete build closure not qualified/)
})
test('unsettled reservation is visible across journal reopening and new run IDs',t=>{
  const f=fixture(t),p=proofFixture(f)
  assert.deepEqual(f.store().pendingRepairs(),[])
  assert.deepEqual(f.store().inspect('unknown','missing'),[])
  assert.deepEqual(readdirSync(join(f.directory,'repairs')),[])
  const reservation=p.reserve('first','a')
  const [pending]=f.store().pendingRepairs()
  assert.equal(pending.taskId,'t')
  assert.equal(pending.proofId,'first')
  assert.ok(existsSync(join(pending.directory,'reservation.json')))
  reservation.finish('prepared')
  assert.deepEqual(f.store().pendingRepairs(),[])
  assert.equal(f.store().inspect('r','t')[0].terminal.status,'prepared')
  assert.throws(()=>p.reserve('first','b'),/already consumed/)
})
test('startup blocks orphan and missing publication journals across new run IDs',t=>{
  const f=fixture(t),p=proofFixture(f)
  const orphan=join(f.store().publicationDirectory(),hash('orphan'))
  mkdirSync(orphan)
  const [unrecorded]=f.store().pendingRepairs(f.workspace)
  assert.equal(unrecorded.directory,orphan)
  assert.match(unrecorded.reason,/without matching terminal reservation: incomplete-intent/)
  p.reserve('published','signature').finish('published')
  const pending=f.store().pendingRepairs(f.workspace)
  assert.equal(pending.length,2)
  assert.ok(pending.some(entry=>entry.reason==='published reservation missing its publication journal'))
})

async function interruptedPublication(t,{receipt=false}={}){
  const f=fixture(t),p=proofFixture(f),proofId='interrupted',path='Tests/ParserTests.cs',candidateHash=hash('candidate')
  const target=join(f.workspace,path),staging=join(f.stagingParent,'candidate'),journalParent=f.store().publicationDirectory()
  const journal=join(journalParent,hash(proofId)),reservation=p.reserve(proofId,'defect',true)
  mkdirSync(join(staging,'Tests'),{recursive:true});writeFileSync(join(staging,path),'candidate')
  reservation.record('stage',{candidateHash:null,evidenceHash:p.live.checkpointHash})
  for(const phase of ['candidate','semantic','red','negative','green','review'])reservation.record(phase,{candidateHash,evidenceHash:hash(phase)})
  const fresh=(ignored=[])=>({available:true,tree:ignored.length?hash(readFileSync(join(f.workspace,'Src/Parser.cs'))):readFileSync(target,'utf8')==='frozen'?'current':'published'})
  const compare=(a,b)=>a.tree===b.tree?'same':'different'
  const publishing=publishSingleTestFile({workspace:f.workspace,staging,path,authorizedPaths:[path],expectedHash:hash('frozen'),candidateHash,expectedWorkspace:'current',journalParent,proofId:hash(proofId),fresh,compare,assertOwned:()=>{},
    bindIntent:intentHash=>reservation.record('publication',{candidateHash,evidenceHash:hash(canonical(['publish','current',hash('review'),intentHash]))}),
    replace:async({target,replacement,backup})=>{writeFileSync(backup,readFileSync(target));renameSync(replacement,target);return {verified:true}},
    invalidate:async()=>true,verifyPublished:async()=>receipt})
  if(receipt)await publishing
  else await assert.rejects(publishing,/did not pass live verification/)
  const args={workspace:f.workspace,runId:'r',taskId:'t',proofId,fresh,compare,authorize:async()=>true,invalidate:async()=>true,verifyPublished:async()=>true}
  return {f,args,journal,target,reservation,candidateHash}
}

test('startup settlement binds the original proof, phases and publication intent, and records completion once',async t=>{
  for(const [receipt,settledPhase] of [[false,false],[true,false],[true,true]]){
    const x=await interruptedPublication(t,{receipt}),s=x.f.store()
    assert.match(s.pendingRepairs(x.f.workspace)[0].reason,/awaiting independent publication confirmation/)
    if(settledPhase)x.reservation.record('settled',{candidateHash:x.candidateHash,evidenceHash:hash(canonical([x.candidateHash,true,'published']))})
    let verification=0
    const args={...x.args,authorize:async evidence=>{
      assert.equal(evidence.proof.proofId,x.args.proofId)
      assert.equal(evidence.phases.at(-1).phase,settledPhase?'settled':'publication')
      assert.notEqual(evidence.checkpoint.replayEligible,false)
      return true
    },verifyPublished:async()=>{verification++;return true}}
    assert.equal((await s.settleReplacedPublication(args)).status,'settled')
    assert.equal((await x.f.store().settleReplacedPublication(args)).status,'already-settled')
    assert.equal(verification,1)
    assert.deepEqual(s.pendingRepairs(x.f.workspace),[])
    assert.equal(s.inspect('r','t')[0].terminal.status,'published')
  }
})

test('startup settlement leaves changed inputs, foreign authorization or cancelling verification pending',async t=>{
  const x=await interruptedPublication(t,{receipt:true}),s=x.f.store()
  await assert.rejects(s.settleReplacedPublication({...x.args,runId:'foreign'}),/original transaction/)
  await assert.rejects(s.settleReplacedPublication({...x.args,authorize:async()=>false}),/authority rejected/)
  const controller=new AbortController()
  await assert.rejects(s.settleReplacedPublication({...x.args,signal:controller.signal,verifyPublished:async()=>{controller.abort();return true}}),/cancelled/)
  const intentPath=join(x.journal,'intent.json'),intent=JSON.parse(readFileSync(intentPath,'utf8'))
  writeFileSync(intentPath,JSON.stringify({...intent,outside:hash('foreign')}))
  await assert.rejects(s.settleReplacedPublication({...x.args,fresh:(ignore=[])=>ignore.length?{available:true,tree:hash('foreign')}:x.args.fresh()}),/intent.*phase/)
  assert.equal(s.inspect('r','t')[0].terminal,null)
  assert.equal(readFileSync(x.target,'utf8'),'candidate')
})

test('a publication journal cannot settle against a second workspace or a hardlinked test',async t=>{
  const x=await interruptedPublication(t),s=x.f.store()
  const other=join(x.f.stagingParent,'other-workspace')
  mkdirSync(join(other,'Tests'),{recursive:true})
  writeFileSync(join(other,'Tests','ParserTests.cs'),'candidate')
  await assert.rejects(s.settleReplacedPublication({...x.args,workspace:other}),/invalid-or-inaccessible-journal/)
  linkSync(x.target,join(other,'Linked.cs'))
  await assert.rejects(s.settleReplacedPublication(x.args),/invalid-or-inaccessible-journal/)
  assert.equal(s.inspect('r','t')[0].terminal,null)
  assert.equal(readFileSync(x.target,'utf8'),'candidate')
})
