import {observedRepairPaths} from '../../src/core/testing/repair-scope.ts'
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {compactReviewSchema,compactFinalReviewSchema,compactReviewKind,compactReviewIssue,compactReviewHandoff} from '../../src/core/testing/compact-review.ts'
import {acceptCompactPlanReview,planReviewProtocolIssue,planAuditScope,replanArchitectureIssue} from '../../src/core/planning/requirement-trace.ts'
import {PlanScopeError} from '../../src/core/planning/planning-boundary.ts'
import {createHandoffJournal,handoffStage} from '../../src/core/ui/handoff-state.ts'
import {buildActivationPrompt} from '../../src/core/orchestration/activation-prompt.ts'
import {buildRedEvidence} from '../../src/core/evidence/red-evidence.ts'
import {redRowKey} from '../../src/reprolab/red-verifier.ts'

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
test('long review details survive handoff and plan validation without truncation',()=>{
  const plan=[{id:'one'}]
  for(const length of [2001,3902,4001,10000]){
    const detail='x'.repeat(length-4)+' end'
    for(const verdict of ['rework','blocked']){
      const adapted=compactReviewHandoff('plan',{plan},{verdict,detail},[])
      assert.equal(adapted.issue,undefined)
      assert.equal(adapted.structured.findings[0].detail,detail)
      assert.equal(planReviewProtocolIssue(plan,adapted.structured),null)
      assert.throws(()=>acceptCompactPlanReview(plan,adapted.structured),error=>{
        assert.equal(error instanceof PlanScopeError,verdict==='rework')
        assert.ok(error.message.endsWith(detail))
        return true
      })
    }
    const output={verdict:'rework',detail,issues:[{taskId:'one',detail}]}
    assert.deepEqual(compactReviewHandoff('final',{plan},output,[]).structured,output)
  }
  assert.ok(compactReviewIssue('plan',{plan},{verdict:'rework',detail:'   '},[]))
  assert.ok(planReviewProtocolIssue(plan,{verdict:'rework',findings:[{detail:'   '}]}))
  assert.ok(planReviewProtocolIssue(plan,{verdict:'rework',findings:[{taskId:'missing',detail:'real defect'}]}))
  assert.ok(planReviewProtocolIssue(plan,{verdict:'rework',findings:[{detail:'duplicate'},{detail:'duplicate'}]}))
})
test('coverage prompt retains all failed and passing identities without duplicate inventories',()=>{
  const failed=[{name:'Tests.A(1)',method:'Tests.A',source:'tests.dll',message:'System.NotImplementedException: stub'},{name:'Tests.A(2)',method:'Tests.A',source:'tests.dll',message:'System.NotImplementedException: stub'}]
  const passed={name:'Tests.B',method:'Tests.B',source:'tests.dll'}
  const {evidence,raw}=buildRedEvidence(failed)
  const executedCaseInventory=[...failed,passed].map(redRowKey)
  const extra={mode:'test-coverage',actualRedFailures:evidence,auditInventory:{tests:[{method:'Tests.A',cases:2}],criteria:[{id:'req:1'}],caseCount:2},executedCases:[...failed,passed].map(r=>r.name),executedCaseInventory}
  const args={role:'verification',extra,run:{},root:'.',request:'test behavior',a:{role:'verification',mode:'test-coverage',redDiagnostics:raw},reusable:[],compactDiscovery:{observations:[],omittedCount:0}}
  const payload=JSON.parse(buildActivationPrompt(args).split('\n').at(-1))
  assert.equal(payload.actualRedFailures.groups.length,1)
  assert.deepEqual(payload.actualRedFailures.groups.flatMap(g=>g.tests.map(r=>r.name)),failed.map(r=>r.name))
  assert.deepEqual(payload.passingCaseInventory,[redRowKey(passed)])
  assert.deepEqual(payload.auditInventory.criteria,extra.auditInventory.criteria)
  assert.equal(payload.executedCaseInventory,undefined)
  assert.equal(payload.auditInventory.tests,undefined)
  assert.deepEqual(extra.executedCaseInventory,executedCaseInventory)
  assert.equal(extra.auditInventory.tests.length,1)
  // An incomplete or ambiguous inventory must not be compacted.
  const incomplete={...extra,executedCaseInventory:[redRowKey(passed)]}
  const fallback=JSON.parse(buildActivationPrompt({...args,extra:incomplete}).split('\n').at(-1))
  assert.deepEqual(fallback.executedCaseInventory,incomplete.executedCaseInventory)
  assert.equal(fallback.passingCaseInventory,undefined)
  assert.deepEqual(fallback.auditInventory.tests,extra.auditInventory.tests)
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

test('final regression can name an observed production dependency from another task, never an unplanned or test path',()=>{
  const task={id:'consumer',tdd:true,codingFiles:['Consumer.cs'],testFiles:['ConsumerTests.cs']},dependency={id:'dependency',tdd:true,codingFiles:['Dependency.cs'],testFiles:['DependencyTests.cs']}
  const extra={plan:[dependency,task]},output={verdict:'rework',detail:'dependent behavior missing',issues:[{taskId:task.id,detail:'new case exercises dependency',regressionTestPath:'ConsumerTests.cs',productionPaths:['Dependency.cs']}]}
  assert.equal(compactReviewIssue('final',extra,output,['ConsumerTests.cs','Dependency.cs']),null)
  assert.match(compactReviewIssue('final',extra,output,['ConsumerTests.cs']),/observed assigned production/)
  for(const path of ['Unplanned.cs','ConsumerTests.cs','App.csproj'])assert.match(compactReviewIssue('final',extra,{...output,issues:[{...output.issues[0],productionPaths:[path]}]},['ConsumerTests.cs',path]),/observed assigned production/)
  const s={task,red:{valid:true}},other={task:dependency,red:{valid:true,testProject:{inputs:['ConsumerTests.cs']}}},review={producer:{agentId:'review',sessionId:'review'},observedPaths:['ConsumerTests.cs']}
  assert.deepEqual(observedRepairPaths(s,[s,other],review,['ConsumerTests.cs']),[])
  assert.deepEqual(observedRepairPaths(s,[s,other],review,['ConsumerTests.cs'],false,true),['ConsumerTests.cs'])
  other.task={...dependency,testFiles:['ConsumerTests.cs']}
  assert.deepEqual(observedRepairPaths(s,[s,other],review,['ConsumerTests.cs'],false,true),[])
})

test('optional refactor requires pass and exact observed production scope of a TDD task',()=>{
  const task={id:'one',tdd:true,codingFiles:['App.cs'],testFiles:['Tests.cs']}
  const extra={plan:[task],changes:{paths:['App.cs','Tests.cs']}}
  const output={verdict:'pass',detail:'All requirements met',issues:[],refactor:{taskId:'one',detail:'Remove duplicated branch',productionPaths:['App.cs']}}
  assert.equal(compactReviewIssue('final',extra,output,['App.cs','Tests.cs']),null)
  assert.deepEqual(compactReviewHandoff('final',extra,output,['App.cs','Tests.cs']).structured,output)
  for(const refactor of [{...output.refactor,productionPaths:['Tests.cs']},{...output.refactor,productionPaths:['Other.cs']},{...output.refactor,taskId:'unknown'},{...output.refactor,detail:''}])
    assert.match(compactReviewIssue('final',extra,{...output,refactor},['App.cs','Tests.cs','Other.cs']),/Optional refactor/)
  assert.match(compactReviewIssue('final',extra,{...output,verdict:'rework'},['App.cs','Tests.cs']),/Optional refactor/)
  assert.match(compactReviewIssue('final',extra,output,['Tests.cs']),/Optional refactor/)
})

test('shared existing suite requires source evidence before approval but legitimate overlapping increments remain legal',()=>{
  const tests=['Tests/OperationsTests.cs','Tests/ParserTests.cs','Tests/EvaluatorTests.cs','Tests/ConsoleTests.cs']
  const hints=()=>[{project:'Tests/Tests.csproj',sources:tests}]
  const plan=[
    {id:'task-1',tdd:true,codingFiles:['App/Operations.cs','App/Parser.cs','App/Evaluator.cs','App/Program.cs']},
    {id:'task-2',tdd:true,codingFiles:['App/Parser.cs']},
    {id:'task-3',tdd:true,codingFiles:['App/Evaluator.cs']},
    {id:'task-4',tdd:true,codingFiles:['App/Program.cs']}]
  const extra=planAuditScope(plan,hints,()=>true)
  assert.equal(extra.sharedDeliveryScopes.length,3)
  assert.deepEqual(new Set(extra.requiredPlanReads),new Set([...tests,'App/Parser.cs','App/Evaluator.cs','App/Program.cs']))
  const pass={verdict:'pass',detail:'approved'}
  assert.match(compactReviewIssue('plan',extra,pass,['App/Parser.cs']),/Tests\/ParserTests.cs/)
  assert.throws(()=>acceptCompactPlanReview(plan,{verdict:'pass',findings:[]},extra.requiredPlanReads,['App/Parser.cs']),/Plan review evidence unavailable/)
  const approved=compactReviewHandoff('plan',extra,pass,extra.requiredPlanReads)
  assert.deepEqual(acceptCompactPlanReview(plan,approved.structured,extra.requiredPlanReads,extra.requiredPlanReads),plan)
  // A legitimate initial new scaffold does not require reading nonexistent files.
  assert.deepEqual(planAuditScope(plan,hints,()=>false),{})
  assert.deepEqual(planAuditScope(plan,()=>[],()=>true),{})
  // A coherent merged recovery increment has no competing later owner.
  assert.deepEqual(planAuditScope([plan[0]],hints,()=>true),{})
  assert.deepEqual(planAuditScope(plan,t=>[{project:t.id+'/Tests.csproj',sources:tests}],()=>true),{})
  assert.deepEqual(planAuditScope([plan[0],{...plan[1],codingFiles:['App/Parser.cs','App/NewParser.cs']}],hints,()=>true),{})
})

test('automatic replan preserves the accepted prefix, authority and requirement expectations',()=>{
  const req=(description)=>({quote:'request',kind:'behavior',description})
  const task=(id,path,description)=>({id,objective:description,codingFiles:[path],testRoots:['Tests'],sharedFiles:[],requirements:[req(description)]})
  const prefix=task('task-1','Accepted.cs','accepted'),a=task('task-2','Operations.cs','operations'),b=task('task-3','Parser.cs','parse')
  const old=[prefix,a,b],conflict={path:'Parser.cs',testTarget:'Tests/Checks.csproj'}
  const merged={...a,codingFiles:['Operations.cs','Parser.cs'],requirements:[req('operations\nparse')]}
  const next=[prefix,merged]
  assert.equal(replanArchitectureIssue(old,next,1,conflict),null)
  assert.match(replanArchitectureIssue(old,[{...prefix,objective:'changed'},merged],1,conflict),/immutable/)
  for(const field of ['codingFiles','testRoots','sharedFiles'])assert.match(replanArchitectureIssue(old,[prefix,{...merged,[field]:[...merged[field],'New']}],1,conflict),/exact unfinished/)
  assert.match(replanArchitectureIssue(old,[prefix,{...merged,requirements:a.requirements}],1,conflict),/omitted/)
  assert.match(replanArchitectureIssue(old,old,1,conflict),/change the diagnosed/)
  assert.match(replanArchitectureIssue(old,[prefix],1,conflict),/nonempty/)
})

test('already-satisfied review must inspect both source sides before any positive handoff',()=>{
  const task={id:'a',tdd:true,codingFiles:['App/A.cs'],testFiles:['Tests/A.cs']}
  const extra={task,mode:'already-satisfied',executedCaseInventory:['actual case']}
  const pass={verdict:'pass',detail:'All requirements and meaningful coverage verified'}
  assert.equal(compactReviewKind('verification','already-satisfied'),'coverage')
  assert.match(compactReviewIssue('coverage',extra,pass,['Tests/A.cs']),/App\/A.cs/)
  assert.equal(compactReviewIssue('coverage',extra,pass,['Tests/A.cs','App/A.cs']),null)
})

test('already-satisfied test seal has the same assigned and evaluated input protection as genuine RED',async()=>{
  const {frozenTestPath,frozenRegistrationInput,frozenTestEvidence}=await import('../../src/core/orchestration/role-policy.ts')
  const s={task:{testFiles:['Tests/Own.cs'],sharedFiles:['App.sln']},red:null,satisfied:{kind:'already-satisfied',testProject:{inputs:['Tests/External.cs']}}}
  assert.equal(frozenTestEvidence(s),s.satisfied)
  assert.equal(frozenTestPath([s],'Tests/Own.cs'),true)
  assert.equal(frozenTestPath([s],'Tests/External.cs'),true)
  assert.equal(frozenTestPath([s],'App.sln'),true)
  assert.equal(frozenRegistrationInput([s],'Tests/External.cs'),true)
  assert.equal(frozenTestPath([s],'App/Value.cs'),false)
  assert.equal(s.red,null)
})

test('pre-freeze coverage can prove a shared-file architecture defect without granting writes',()=>{
  const task={id:'a',tdd:true,codingFiles:['App/Shared.cs'],testFiles:['Tests/A.cs']}
  const later={id:'b',codingFiles:['App/Shared.cs'],requirements:[{quote:'request',kind:'behavior',description:'second behavior'}]}
  const extra={task,mode:'test-coverage',replanCandidates:[later]},conflict={path:'App/Shared.cs',testPath:'Tests/A.cs',laterTaskId:'b',detail:'Current test requires the deferred contract'}
  const blocked={verdict:'blocked',detail:'incompatible increment',planConflict:conflict}
  assert.equal(compactReviewIssue('coverage',extra,blocked,['App/Shared.cs','Tests/A.cs']),null)
  assert.match(compactReviewIssue('coverage',extra,blocked,['Tests/A.cs']),/observed/)
  assert.match(compactReviewIssue('coverage',extra,{...blocked,verdict:'pass'},['App/Shared.cs','Tests/A.cs']),/Plan conflict/)
  assert.match(compactReviewIssue('coverage',{...extra,replanCandidates:[]},blocked,['App/Shared.cs','Tests/A.cs']),/Plan conflict/)
  assert.match(compactReviewIssue('coverage',extra,{...blocked,planConflict:{...conflict,path:'Unplanned.cs'}},['Unplanned.cs','Tests/A.cs']),/Plan conflict/)
})
