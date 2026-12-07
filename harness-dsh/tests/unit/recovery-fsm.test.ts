// This suite requires the genuine vendored xstate@5.33.4.
// Do not skip on missing dependency: qualification must fail visibly.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as xstate from 'xstate'
import {getShortestPaths,getSimplePaths} from 'xstate/graph'
import {createRecoveryMachine,createRecoveryCoordinator} from '../../src/core/recovery/recovery-coordinator.ts'
const failure={failureId:'f',taskId:'t'}
const decision=(requiresPublication=false)=>({decisionId:'d',failureId:'f',role:requiresPublication?'testing':'coding',requiresPublication,requiresDefectProof:requiresPublication})
const start={type:'FAILURE_DETECTED',failure}
const deterministic=(pub=false)=>({type:'CLASSIFICATION_DETERMINISTIC',confidence:'high',decision:decision(pub)})
const attempt={type:'ATTEMPT_STARTED',attemptId:'a',decisionId:'d',budgetReserved:true}
const applied={type:'ATTEMPT_APPLIED',attemptId:'a'}
const verified={type:'VERIFICATION_PASSED',attemptId:'a',verified:true}
const digest='a'.repeat(64)
const frozen={...verified,candidateHash:digest,red:true,negative:true,green:true,independentReview:true}
const publication={type:'PUBLICATION_CONFIRMED',attemptId:'a',candidateHash:digest,receiptConfirmed:true,receiptsInvalidated:true}
const green={type:'LIVE_GREEN_CONFIRMED',attemptId:'a',candidateHash:digest,verified:true,workspaceFingerprint:'tree'}
const accepted={type:'CONTRACT_ACCEPTED',attemptId:'a',candidateHash:digest,workspaceFingerprint:'tree',contractAccepted:true}
function path(events){const c=createRecoveryCoordinator(xstate);for(const event of events)c.send(event);return c}
test('pure machine resumes an ordinary repair without marking the engineering task complete',()=>{
  const c=path([start,deterministic(),attempt,applied,verified])
  assert.equal(c.state,'completed')
  assert.throws(()=>c.send(start),/invalid recovery transition/)
})
test('frozen repair requires independent staged evidence, publication, live GREEN and accepted contract',()=>{
  const c=path([start,deterministic(true),attempt,applied])
  for(const bad of [verified,{...frozen,negative:false},{...frozen,attemptId:'other'}])assert.throws(()=>c.send(bad),/invalid recovery transition/)
  assert.equal(c.send(frozen),'publishing')
  assert.throws(()=>c.send({...publication,receiptConfirmed:false}),/invalid recovery transition/)
  assert.equal(c.send(publication),'live_green')
  assert.throws(()=>c.send(accepted),/invalid recovery transition/)
  assert.equal(c.send(green),'accepting_contract')
  assert.throws(()=>c.send({...accepted,workspaceFingerprint:'stale'}),/invalid recovery transition/)
  assert.equal(c.send(accepted),'completed')
})
test('medium and low confidence require independent diagnosis, with exactly one additional diagnostic cycle',()=>{
  for(const confidence of ['medium','low','unknown']){
    const c=path([start,{type:'CLASSIFICATION_AMBIGUOUS',confidence}])
    assert.throws(()=>c.send({type:'VERIFICATION_CLASSIFIED',decision:decision(),evidenceValidated:false}),/invalid recovery transition/)
    assert.equal(c.send({type:'VERIFICATION_INSUFFICIENT',budgetReserved:true}),'awaiting_verification')
    assert.equal(c.send({type:'VERIFICATION_INSUFFICIENT',budgetReserved:true}),'blocked')
  }
})
test('global terminal events stop every nonterminal phase, and duplicate/unreserved attempts are rejected',()=>{
  const prefix=[start,deterministic(true),attempt,applied,frozen,publication,green]
  for(let n=0;n<=prefix.length;n++)for(const type of ['CANCELLED','CONCURRENT_MODIFICATION','INFRASTRUCTURE_FAILURE','BUDGET_EXHAUSTED','CYCLE_DETECTED']){
    const c=path(prefix.slice(0,n));assert.equal(c.send({type}),type==='CANCELLED'?'cancelled':'blocked')
  }
  const c=path([start,deterministic()])
  assert.throws(()=>c.send({...attempt,budgetReserved:false}),/invalid recovery transition/)
  c.send(attempt);assert.throws(()=>c.send(attempt),/invalid recovery transition/)
  c.send({type:'ATTEMPT_FAILED',attemptId:'a'});assert.equal(c.state,'repairing')
  assert.throws(()=>c.send(attempt),/invalid recovery transition/)
  c.send({...attempt,attemptId:'b'})
  assert.throws(()=>c.send(applied),/invalid recovery transition/)
})
test('the coordinator owns its failure and decision identities',()=>{
  const submittedFailure={...failure},submittedDecision=decision()
  const c=path([{...start,failure:submittedFailure},{...deterministic(),decision:submittedDecision}])
  submittedFailure.failureId='mutated'
  submittedDecision.decisionId='mutated'
  assert.equal(c.context.failure.failureId,'f')
  assert.equal(c.send(attempt),'repair_in_progress')
})
test('graph utilities explore finite representative events; explicit tests cover guards and loops',()=>{
  const machine=createRecoveryMachine(xstate)
  const events=[start,deterministic(),deterministic(true),{type:'CLASSIFICATION_AMBIGUOUS',confidence:'medium'},{type:'VERIFICATION_CLASSIFIED',decision:decision(),evidenceValidated:true},{type:'VERIFICATION_INSUFFICIENT',budgetReserved:true},attempt,applied,verified,frozen,publication,green,accepted,{type:'ATTEMPT_FAILED',attemptId:'a'},{type:'VERIFICATION_FAILED',attemptId:'a'},{type:'PUBLICATION_INDETERMINATE'},{type:'LIVE_GREEN_FAILED'},{type:'CONTRACT_REJECTED'},{type:'CANCELLED'},{type:'BUDGET_EXHAUSTED'}]
  // Bound graph traversal to representative finite context values. Simple
  // paths are not a substitute for repeated-event and stale-receipt tests.
  const shortest=getShortestPaths(machine,{events})
  const phases=new Set(shortest.map(p=>p.state.value))
  for(const phase of ['idle','classifying','awaiting_verification','repairing','repair_in_progress','verifying','publishing','live_green','accepting_contract','completed','blocked','cancelled'])assert.ok(phases.has(phase),phase)
  assert.ok(getSimplePaths(machine,{events}).length>=shortest.length)
})
