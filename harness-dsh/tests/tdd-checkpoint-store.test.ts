import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {openTddStore} from '../src/tdd-checkpoint-store.ts'
import {mintDefectProof} from '../src/systematic-tdd-policy.ts'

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
  return {reserve}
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
