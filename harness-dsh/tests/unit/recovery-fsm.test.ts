// This suite requires the genuine vendored xstate@5.33.4.
// Do not skip on missing dependency: qualification must fail visibly.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as xstate from 'xstate'
import {getShortestPaths,getSimplePaths} from 'xstate/graph'
import {createRecoveryMachine,createRecoveryCoordinator} from '../../src/core/recovery/recovery-coordinator.ts'
const failure={failureId:'f',taskId:'t'}
const decision=(role='coding')=>({decisionId:'d',failureId:'f',role})
const start={type:'FAILURE_DETECTED',failure}
const deterministic=()=>({type:'CLASSIFICATION_DETERMINISTIC',confidence:'high',decision:decision()})
const attempt={type:'ATTEMPT_STARTED',attemptId:'a',decisionId:'d',budgetReserved:true}
const applied={type:'ATTEMPT_APPLIED',attemptId:'a'}
const verified={type:'VERIFICATION_PASSED',attemptId:'a',verified:true}
function path(events){const c=createRecoveryCoordinator(xstate);for(const event of events)c.send(event);return c}
test('pure machine resumes an ordinary repair without marking the engineering task complete',()=>{
  const c=path([start,deterministic(),attempt,applied,verified])
  assert.equal(c.state,'completed')
  assert.throws(()=>c.send(start),/invalid recovery transition/)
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
  const prefix=[start,deterministic(),attempt,applied]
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
  const events=[start,deterministic(),{type:'CLASSIFICATION_AMBIGUOUS',confidence:'medium'},{type:'VERIFICATION_CLASSIFIED',decision:decision(),evidenceValidated:true},{type:'VERIFICATION_INSUFFICIENT',budgetReserved:true},attempt,applied,verified,{type:'ATTEMPT_FAILED',attemptId:'a'},{type:'VERIFICATION_FAILED',attemptId:'a'},{type:'CANCELLED'},{type:'BUDGET_EXHAUSTED'}]
  // Bound graph traversal to representative finite context values. Simple
  // paths are not a substitute for repeated-event and stale-receipt tests.
  const shortest=getShortestPaths(machine,{events})
  const phases=new Set(shortest.map(p=>p.state.value))
  for(const phase of ['idle','classifying','awaiting_verification','repairing','repair_in_progress','verifying','completed','blocked','cancelled'])assert.ok(phases.has(phase),phase)
  assert.ok(getSimplePaths(machine,{events}).length>=shortest.length)
})

test('independent test defect routes to Testing and requires the ordinary verified repair transition',()=>{
  const c=path([start,{type:'CLASSIFICATION_AMBIGUOUS',confidence:'unknown'}])
  assert.throws(()=>c.send({type:'VERIFICATION_CLASSIFIED',decision:decision('testing'),evidenceValidated:false}),/invalid recovery transition/)
  c.send({type:'VERIFICATION_CLASSIFIED',decision:decision('testing'),evidenceValidated:true})
  assert.equal(c.context.decision.role,'testing')
  c.send(attempt);c.send(applied)
  assert.throws(()=>c.send({...verified,verified:false}),/invalid recovery transition/)
  assert.equal(c.send(verified),'completed')
})

test('a new failure after verified unsuccessful repair stays in the same episode and rejects stale decisions',()=>{
  const c=path([start,deterministic(),attempt,applied,{type:'VERIFICATION_FAILED',attemptId:'a'}])
  assert.throws(()=>c.send(start),/invalid recovery transition/)
  assert.throws(()=>c.send({type:'FAILURE_DETECTED',failure:{failureId:'next',taskId:'other'}}),/invalid recovery transition/)
  c.send({type:'FAILURE_DETECTED',failure:{failureId:'next',taskId:'t'}})
  assert.throws(()=>c.send(deterministic()),/invalid recovery transition/)
  c.send({type:'CLASSIFICATION_AMBIGUOUS',confidence:'unknown'})
  c.send({type:'VERIFICATION_CLASSIFIED',decision:{decisionId:'next:testing',failureId:'next',role:'testing'},evidenceValidated:true})
  assert.throws(()=>c.send({...attempt,decisionId:'next:testing'}),/invalid recovery transition/)
  c.send({...attempt,attemptId:'b',decisionId:'next:testing'})
  c.send({...applied,attemptId:'b'})
  assert.equal(c.send({...verified,attemptId:'b'}),'completed')
})
