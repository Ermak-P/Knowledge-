import assert from 'node:assert/strict'
import {test} from 'node:test'
import {failureClass,blockedResult} from '../src/run-failure.ts'
test('failure classes distinguish timeout, changes and access failures',()=>{
  for(const [reason,expected] of [['workspace fingerprint budget exhausted','fingerprint-timeout'],['workspace changed during fingerprint','concurrent-workspace-change'],['workspace changed','workspace-changed'],['unsupported Git index state: a','unsupported-workspace-state'],['EACCES','filesystem-access-failed'],['Command failed: git ls-files','git-command-failed'],['freshness unavailable','fingerprint-unavailable'],['Harness workspace already locked','workspace-lock'],['review rejected','engineering-stage-failed'],['invalid plan path: ../App.cs','invalid-plan-path'],['fingerprint unavailable: Git-ignored .NET input: timeout.cs','unsupported-workspace-state'],['fingerprint unavailable: EACCES timeout.cs','filesystem-access-failed']])assert.equal(failureClass(reason),expected)
})
test('blocked result is bounded and never claims completion',()=>{
  const r=blockedResult('run','planning','x'.repeat(100000))
  assert.equal(r.status,'blocked');assert.equal(r.reason.length,2000);assert.equal(r.retrySafe,false);assert.equal(r.runId,'run');assert.equal(r.failedStage,'planning')
  const retry=blockedResult('run','planning','fingerprint budget exhausted',true)
  assert.equal(retry.retrySafe,true);assert.equal(retry.retryRequiresNewUserTurn,true);assert.match(retry.recommendedAction,/Do not call harness_run again in this turn/)
})

test('Windows workspace arm-probe denial is an access failure, not an engineering failure',()=>{
  const reason="Error: TDD baseline unavailable: Error: Windows .NET job did not arm; exitCode: 125; DSH job control directory probe failed: C:\\Git\\IPM\\TestResults\\job\\arm-probe; Access to the path 'C:\\Git\\IPM\\TestResults\\job\\arm-probe' is denied."
  const result=blockedResult('run','tdd-baseline',reason)
  assert.equal(result.failureClass,'filesystem-access-failed')
  assert.equal(result.reason,reason)
  assert.equal(result.retrySafe,false)
  assert.match(result.recommendedAction,/separate diagnostic session/)
  assert.match(result.recommendedAction,/shell token/)
  assert.equal(failureClass('System.UnauthorizedAccessException: denied'),'filesystem-access-failed')
  assert.equal(failureClass('Access is denied'),'filesystem-access-failed')
})
