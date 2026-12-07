import assert from 'node:assert/strict'
import {test} from 'node:test'
import {refactorInspectionIssue,refactorWriteAuthorized,canCheck,rolePrompt} from '../../src/engineering.ts'
import {handoffStage,createHandoffJournal} from '../../src/core/ui/handoff-state.ts'
import {roleOutputLimits} from '../../src/core/recovery/agent-progress.ts'

test('dedicated Refactoring requires actual inspection, active permit and exact source ownership',()=>{
  const red={valid:true},state={red},paths=['App/A.cs','App/B.cs']
  const permit={state,red,paths}
  const a={role:'refactoring',mode:'refactor',state,run:{refactorPermit:permit},writablePaths:paths,observed:new Set(['App/A.cs'])}
  assert.match(refactorInspectionIssue(paths,a.observed),/App\/B\.cs/)
  assert.equal(refactorWriteAuthorized(a,'App/A.cs'),true)
  assert.equal(refactorWriteAuthorized(a,'App/B.cs'),false)
  assert.equal(refactorWriteAuthorized(a,'App/App.csproj'),false)
  assert.equal(refactorWriteAuthorized(a,'Tests/Test.cs'),false)
  assert.equal(refactorWriteAuthorized({...a,role:'coding'},'App/A.cs'),false)
  assert.equal(refactorWriteAuthorized({...a,run:{}},'App/A.cs'),false)
  assert.equal(refactorWriteAuthorized({...a,state:{red}},'App/A.cs'),false)
  assert.equal(canCheck(a),false)
  a.observed.add('App/B.cs')
  assert.equal(refactorInspectionIssue(paths,a.observed),null)
  assert.equal(refactorWriteAuthorized(a,'App/B.cs'),true)
  state.red={valid:true}
  assert.equal(refactorWriteAuthorized(a,'App/A.cs'),false)
})
test('refactoring has a separate prompt, budget and visible acceptance stage',()=>{
  assert.match(rolePrompt('refactoring','refactor'),/REFACTOR ONLY/)
  assert.match(rolePrompt('refactoring','refactor'),/no-op explanation/)
  assert.equal(roleOutputLimits.refactoring,16384)
  assert.equal(handoffStage('refactoring',{mode:'refactor'}),'refactor')
  assert.equal(handoffStage('refactoring',{mode:'refactor',repairEvidence:{}}),'refactor-repair')
  const j=createHandoffJournal();j.start({runId:'r',sessionId:'root',workspace:'repo'})
  j.enter('r',{agentId:'ref',role:'refactoring',taskId:'task-1',stage:'refactor'})
  j.leave('r','ref',{status:'validating'})
  assert.equal(j.settleReview('r','ref',{status:'pass',detail:'No changes needed'}),true)
  const step=j.snapshot().runs[0].steps[0]
  assert.equal(step.role,'refactoring');assert.equal(step.status,'pass')
})
