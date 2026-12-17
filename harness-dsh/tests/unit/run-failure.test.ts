import assert from 'node:assert/strict'
import {test} from 'node:test'
import {failureClass,blockedResult} from '../../src/core/recovery/run-failure.ts'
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
  assert.equal(failureClass('Access is denied'),'access-denied-unclassified')
})

test('invalid planned build or test target is not reported as a fingerprint timeout',()=>{
  for(const reason of ['Error: build target must exist or be created in the current or earlier task: Calculator.Tests/Calculator.Tests.csproj','Error: test target is not a discovered or planned *Tests.csproj: MissingTests.csproj','Error: task calc criterion c3 reviews protected file App.sln outside its writable scope']){
    const r=blockedResult('run','planning',reason,true)
    assert.equal(r.failureClass,'invalid-plan-scope')
    assert.equal(r.reason,reason)
    assert.match(r.recommendedAction,/not a timeout/)
  }
})

test('missing TRX and C# compiler errors remain distinct',()=>{
  assert.equal(failureClass('invalid RED: Error: no fresh TRX results; a.cs(1,1): error CS0182: invalid'),'csharp-compilation-failed')
  assert.equal(failureClass('invalid RED: Error: no fresh TRX results'),'test-results-unavailable')
})

test('project layout and role scope are classified as correctable plan defects',()=>{for(const reason of ['invalid new test project layout: overlapping projects','Coding scope contains tests: App.csproj','Testing scope contains production file: Program.cs','C# changes require a build criterion'])assert.equal(failureClass(reason),'invalid-plan-scope')})


test('SDK warnings alone are not classified as NuGet restore errors',()=>{
  const prefix='invalid RED: RED requires actual failing tests; infra_failure: exitCode=1; '
  assert.equal(failureClass(prefix+'warning NU1900: Error occurred while getting package vulnerability data'),'test-execution-unverified')
  assert.equal(failureClass(prefix+'error NU1301: Unable to load the service index'),'nuget-restore-failed')
  assert.equal(failureClass(prefix+'error CS0182: invalid attribute'),'csharp-compilation-failed')
  assert.equal(failureClass(prefix+'error NETSDK1045: Unsupported target framework'),'dotnet-build-failed')
})


test('Windows testhost monitoring and process-start denials are not filesystem failures',()=>{
  const stack='Win32Exception (5): Access is denied\n at System.Diagnostics.Process.GetOrOpenProcessHandle()\n at ProcessHelper.SetExitCallback(Int32 pid)'
  assert.equal(failureClass(stack),'process-monitoring-failed')
  assert.match(blockedResult('run','tdd-baseline',stack).recommendedAction,/do not infer filesystem ACL/)
  assert.equal(failureClass('process-monitoring-failed: truncated output'),'process-monitoring-failed')
  assert.equal(failureClass('Win32Exception (5): Access is denied\n at System.Diagnostics.Process.StartCore()'),'process-start-failed')
  assert.equal(failureClass('Access is denied'),'access-denied-unclassified')
  assert.equal(failureClass('Access to the path TestResults is denied'),'filesystem-access-failed')
})

test('RED diagnostic classifications preserve actual mismatch type and do not infer missing tests',()=>{
  const messages='Error: invalid RED: RED message mismatch; expected=21; failed=19; missing=0; passed-expected=2; message-mismatch=19; unexpected=0'
  assert.equal(failureClass(messages),'red-message-mismatch')
  assert.equal(blockedResult('run','red-verification',messages).reason,messages)
  assert.match(blockedResult('run','red-verification',messages).recommendedAction,/Quote the exact RED diagnostic/)
  assert.equal(failureClass('Error: invalid RED: RED test outcome mismatch; missing=0; passed-expected=2'),'red-test-outcome-mismatch')
  assert.equal(failureClass('Error: RED test quality failed: broad-exception'),'red-test-quality-failed')
  assert.equal(failureClass('Error: invalid RED: RED requires actual failing tests; test_pass'),'red-not-demonstrated')
  assert.equal(failureClass('Error: RED repair removed previously executed tests'),'red-test-inventory-changed')
})

test('GREEN failure diagnostics cannot be mistaken for infrastructure errors in assertion text',()=>{
  const assertion='GREEN test_failure; failed=1; Test: expected a message containing Access is denied'
  assert.equal(failureClass(assertion),'green-test-failure')
  assert.equal(failureClass('Error: repeated GREEN failure after repair: '+assertion),'green-repeated-failure')
  assert.equal(failureClass('Error: Coding made no changes; unchanged failing inputs; '+assertion),'coding-no-progress')
  assert.equal(failureClass('Error: repair limit reached for task; last trusted failure: '+assertion),'green-repair-limit')
  assert.match(blockedResult('run','green-verification',assertion).recommendedAction,/Do not invent a root cause/)
})

test('semantic verdict contract diagnosis reports unexpected IDs without suggesting SDK reruns',()=>{
  const reason='Error: semantic verdict contract: missing=[]; unexpected=["build-calc","test-calc"]; duplicate=[]; expected=["review-api"]'
  assert.equal(failureClass(reason),'invalid-semantic-verdict-contract')
  const blocked=blockedResult('run','verification',reason)
  assert.equal(blocked.reason,reason)
  assert.match(blocked.recommendedAction,/bounded read-only correction/)
})

test('agent generation stops are not context overflow or SDK failures',()=>{
  assert.equal(failureClass('Error: testing failed: max-tokens'),'agent-output-limit')
  assert.equal(failureClass('Error: testing failed: agent-no-progress: continuous text/reasoning budget exceeded'),'agent-no-progress')
  const result=blockedResult('run','testing','Error: testing failed: max-tokens')
  assert.equal(result.status,'blocked');assert.match(result.recommendedAction,/bounded agent recovery was exhausted/)
})

test('invalid entry point and no-op scaffold repairs terminate with precise final-response-only diagnostics',()=>{
  const plan=blockedResult('run','planning','Error: invalid C# console entry-point contract for calculator')
  assert.equal(plan.failureClass,'invalid-console-entry-point-contract')
  assert.match(plan.recommendedAction,/End this turn/)
  const stalled=blockedResult('run','scaffold','Error: scaffold compilation repair made no changes; compilation not repeated; CS5001')
  assert.equal(stalled.failureClass,'scaffold-repair-no-progress')
  assert.match(stalled.recommendedAction,/no repeated compilation/)
  const compile=blockedResult('run','scaffold-build','CSC : error CS5001: missing entry point')
  assert.equal(compile.failureClass,'csharp-compilation-failed')
  assert.match(compile.recommendedAction,/Do not inspect files or invoke any further tools/)
})

test('DSH schema incompatibility and missing planned criterion targets are reported as distinct host defects',()=>{
  const native='JsonSchemaError: unsupported JSON schema: schema.properties.expectedFailures.items.properties.caseCount.minimum is not a supported keyword'
  assert.equal(failureClass(native),'unsupported-dsh-output-schema')
  assert.equal(failureClass('Error: unsupported DSH output schema: testingSchema.properties.expectedFailures.items.properties.caseCount.maximum is not a supported keyword'),'unsupported-dsh-output-schema')
  assert.match(blockedResult('run','testing',native).recommendedAction,/Harness\/DSH compatibility defect/)
  const missing='Error: criterion target does not exist or belong to the current or earlier task: Calculator/Calculator.cs (task calculator-app, criterion api-review)'
  assert.equal(failureClass(missing),'invalid-plan-scope')
})

test('RED input drift is classified separately from a generic engineering failure',()=>{
  assert.equal(failureClass('Error: invalid RED: inputs changed during RED: test inputs: content changed: Tests/A.cs'),'concurrent-workspace-change')
  assert.equal(failureClass('Error: invalid RED: inputs changed during RED: production/outside-test scope: fingerprint unavailable: budget exhausted'),'fingerprint-unavailable')
})

test('structured GREEN rejection and test defects preserve trusted failure routing before diagnostic keywords',()=>{
  for(const [reason,classification] of [
    ['GREEN diagnosis evidence rejected: changed the observed diagnostic','green-diagnosis-evidence-rejected'],
    ['GREEN test-defect: controlled test repair unavailable','green-test-defect'],
    ['GREEN contract-defect: contradictory requirement','green-contract-defect'],
    ['GREEN insufficient-evidence: mixed causes','green-insufficient-evidence']
  ]){
    const r=blockedResult('r','green-diagnosis',reason+'; actual assertion contains Access is denied and error CS1234')
    assert.equal(r.failureClass,classification)
    assert.match(r.recommendedAction,/lastFailure first/)
    assert.match(r.recommendedAction,/Do not modify frozen tests/)
  }
})

test('testing repair preserves trusted check classification',()=>{
  assert.equal(failureClass('Error: Testing check infra_failure: no fresh TRX results; error CS0579:'),'test-execution-unverified')
  assert.equal(failureClass('Error: Testing check compile_failure: error CS0122:'),'csharp-compilation-failed')
  assert.equal(failureClass('Error: PLAN_TEST_FILE_OWNERSHIP at tasks.testFiles: duplicate'),'invalid-plan-scope')
  assert.equal(failureClass('Error: PLAN_COMPILE_INPUT_OVERLAP at App.csproj: Tests.cs'),'invalid-plan-scope')
})


test('review protocol defects are distinct from plan architecture defects',()=>{
 assert.equal(failureClass('Plan review protocol failed: only verdict and findings'),'plan-review-protocol-failed')
 assert.equal(failureClass('Plan review blocked: insufficient evidence'),'plan-review-blocked')
 assert.equal(failureClass('PLAN_REQUIREMENTS_COVERAGE at tasks: missing parsing seam'),'invalid-plan-scope')
})

test('cross-task recovery and already-passing RED have distinct actionable failure classes',()=>{
  assert.equal(failureClass('TDD baseline unavailable: Existing RED crosses task boundary: Parse'), 'invalid-plan-scope')
  assert.equal(failureClass('Testing did not prepare RED: RED requires actual failing tests; test_pass: 82 passed, 0 failed'), 'red-not-demonstrated')
})
