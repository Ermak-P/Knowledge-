import assert from 'node:assert/strict'
import {test} from 'node:test'
import {compactReviewSchema,compactFinalReviewSchema,compactReviewKind,compactReviewIssue,compactReviewHandoff} from '../../src/core/testing/compact-review.ts'
import {createHandoffJournal,handoffStage} from '../../src/core/ui/handoff-state.ts'

test('normal review handoffs do not copy runner inventories or criterion IDs',()=>{
  assert.deepEqual(compactReviewSchema.required,['verdict','detail'])
  assert.deepEqual(compactFinalReviewSchema.required,['verdict','detail'])
  const task={id:'one',codingFiles:['App.cs'],testFiles:['Tests.cs'],criteria:[{id:'review',kind:'review',target:'App.cs'}]}
  const output={verdict:'pass',detail:'Independently verified all required behavior.'}
  assert.equal(compactReviewKind('verification','test-coverage'),'coverage')
  assert.equal(compactReviewKind('verification','green-diagnosis'),null)
  assert.equal(compactReviewIssue('coverage',{task},output,['App.cs','Tests.cs']),null)
  assert.match(compactReviewIssue('coverage',{task},output,['App.cs']),/Tests.cs/)
  assert.equal(compactReviewHandoff('coverage',{task},output,['App.cs','Tests.cs']).structured,output)
  assert.deepEqual(compactReviewHandoff('plan',{},output,[]).structured,{verdict:'pass',findings:[]})
  assert.deepEqual(compactReviewHandoff('semantic',{task},output,['App.cs']).structured.criteria,[{id:'review',verdict:'pass',detail:output.detail,paths:['App.cs']}])
  assert.match(compactReviewIssue('semantic',{task},output,[]),/App.cs/)
  assert.deepEqual(compactReviewHandoff('final',{plan:[task],changes:{paths:['App.cs']}},output,['App.cs']).structured.issues,[])
  assert.deepEqual(compactReviewHandoff('final',{plan:[task]},{verdict:'rework',detail:'Incorrect behavior'},[]).structured.issues,[{taskId:'one',detail:'Incorrect behavior'}])
  const regression={verdict:'rework',detail:'uncovered behavior',issues:[{taskId:'one',detail:'missing combined case',regressionTestPath:'Tests.cs'}]}
  const extra={plan:[{...task,tdd:true}]}
  assert.deepEqual(compactReviewHandoff('final',extra,regression,['Tests.cs']).structured,regression)
  assert.match(compactReviewIssue('final',extra,regression,[]),/observed assigned/)
  assert.match(compactReviewIssue('final',{plan:[task]},regression,['Tests.cs']),/observed assigned/)
  assert.match(compactReviewIssue('final',{plan:[task,{id:'two'}]},{verdict:'rework',detail:'Incorrect behavior'},[]),/multi-task/)
})
test('same task cycle has distinct stage attempts; rejected response is not green',()=>{
  const j=createHandoffJournal()
  j.start({runId:'run',sessionId:'main',workspace:'repo'})
  const stage=handoffStage('verification',{mode:'test-coverage'})
  j.enter('run',{agentId:'a',role:'verification',taskId:'one',attempt:1,stage})
  j.leave('run','a',{status:'validating',detail:'model pass'})
  assert.equal(j.snapshot().runs[0].steps[0].status,'validating')
  assert.equal(j.settleReview('run','a',{status:'rejected',detail:'missing source'}),true)
  j.enter('run',{agentId:'b',role:'verification',taskId:'one',attempt:1,stage:handoffStage('verification',{mode:'test-coverage',reviewCorrection:'missing source'})})
  j.leave('run','b',{status:'validating'})
  let steps=j.snapshot().runs[0].steps
  assert.deepEqual(steps.map(s=>[s.attempt,s.stageAttempt,s.status]),[[1,1,'rejected'],[1,2,'validating']])
  assert.equal(steps[1].stage,'coverage-review-correction')
  assert.equal(steps[1].retry,true)
  j.finish('run','blocked','stale evidence')
  steps=j.snapshot().runs[0].steps
  assert.equal(steps[1].status,'rejected')
  assert.equal(steps[1].detail,'stale evidence')
})
test('host acceptance turns pending review green exactly once',()=>{
  const j=createHandoffJournal()
  j.start({runId:'run',sessionId:'main',workspace:'repo'})
  j.enter('run',{agentId:'a',role:'verification',stage:'coverage-review',attempt:1})
  j.leave('run','a',{status:'validating'})
  assert.equal(j.settleReview('run','a',{status:'pass',detail:'accepted'}),true)
  assert.equal(j.settleReview('run','a',{status:'rejected',detail:'late'}),false)
  assert.equal(j.snapshot().runs[0].steps[0].status,'pass')
})
