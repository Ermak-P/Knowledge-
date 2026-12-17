import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createAuthorValidation} from '../../src/core/orchestration/author-validation.ts'
import {createPlanSelfCheck,testingSelfCheckIssue,codingSelfCheckIssue,maxPlanChecks,testingHandoff,createAuthorOutputGuard,completedWithoutRed} from '../../src/core/orchestration/author-self-check.ts'
const plan={tasks:[{id:'a',objective:'one'}]}
const valid=async()=>({valid:true,diagnostics:[]})
test('Planning receipt binds exact candidate, not object key order',async()=>{
 const gate=createPlanSelfCheck()
 assert.match(gate.issue(plan),/first obtain/)
 await gate.validate(plan,valid)
 assert.equal(gate.issue({tasks:[{objective:'one',id:'a'}]}),null)
 assert.match(gate.issue({tasks:[{id:'a',objective:'two'}]}),/differs/)
 await gate.validate(plan,async()=>({valid:false,diagnostics:[{code:'PLAN_TEST'}]}))
 assert.match(gate.issue(plan),/first obtain/)
})
test('initial plus ten corrections; no invalid acceptance',async()=>{
 const gate=createPlanSelfCheck()
 for(let i=0;i<10;i++)assert.equal((await gate.validate({tasks:[{id:String(i)}]},async()=>({valid:false,diagnostics:[{code:'PLAN_TEST'}]}))).exhausted,false)
 assert.equal((await gate.validate(plan,valid)).valid,true)
 assert.equal(gate.stats().checks,maxPlanChecks)
 assert.equal(gate.issue(plan),null)
 const failed=createPlanSelfCheck()
 for(let i=0;i<11;i++){
   const result=await failed.validate({tasks:[{id:'a',objective:'invalid-'+i}]},async()=>({valid:false,diagnostics:[{code:'PLAN_TEST'}]}))
   assert.equal(result.exhausted,i===10)
 }
 assert.match(failed.issue(plan),/first obtain/)
 assert.equal((await failed.validate(plan,valid)).exhausted,true)
})
const task={id:'a',tdd:true,codingFiles:['App/Store.cs'],testFiles:['Tests/StoreTests.cs'],criteria:[{id:'build',kind:'build'},{id:'test',kind:'test'}]}
const fingerprint={available:true,tree:'current'}
const build={outcome:'pass',fingerprint}
const failed={name:'Checks.StoreTests.Saves',method:'Checks.StoreTests.Saves',outcome:'Failed',message:'System.NotImplementedException: not ready',stackTrace:'   at App.Store.Save() in C:/repo/App/Store.cs:line 5\n   at Checks.StoreTests.Saves() in C:/repo/Tests/StoreTests.cs:line 8'}
const red={outcome:'fail',classifier:'test_failure',fingerprint,results:[failed],failures:[failed]}
const output={verdict:'pass',expectedFailures:[{name:failed.name}]}
const options=(receipts=new Map([['build',build],['test',red]]))=>({task,mode:'RED',output,receipts,compare:(a,b)=>a.tree===b.tree?'same':'changed',fresh:()=>fingerprint})
test('Testing requires both assigned checks on current inputs',()=>{
 const receipts=new Map(),o=options(receipts)
 assert.match(testingSelfCheckIssue(o),/Run harness_run_check for build/)
 receipts.set('build',build)
 assert.match(testingSelfCheckIssue(o),/Run harness_run_check for test/)
 receipts.set('test',red)
 assert.equal(testingSelfCheckIssue(o),null)
 receipts.clear()
 assert.match(testingSelfCheckIssue(o),/Run harness_run_check/)
})
test('Testing rejects bad compile, green instead of RED, wrong exception or identity and stale evidence',()=>{
 const o=options()
 assert.match(testingSelfCheckIssue({...o,receipts:new Map([['build',{...build,outcome:'fail'}],['test',red]])}),/Build must pass/)
 for(const classifier of ['compile_failure','test_pass','infra_failure'])assert.match(testingSelfCheckIssue({...o,receipts:new Map([['build',build],['test',{...red,classifier}]])}),/RED requires/)
 assert.match(testingSelfCheckIssue({...o,receipts:new Map([['build',build],['test',{...red,failures:[{...failed,message:'System.ArgumentException: invalid'}]}]])}),/Invalid RED causes/)
 assert.match(testingSelfCheckIssue({...o,output:{...output,expectedFailures:[{name:'different'}]}}),/mismatch/)
 assert.match(testingSelfCheckIssue({...o,fresh:()=>({available:true,tree:'different'})}),/Stale check/)
 assert.match(testingSelfCheckIssue({...o,quality:()=>[{kind:'bad oracle'}]}),/quality findings/)
 assert.equal(testingSelfCheckIssue({...o,output:{verdict:'blocked'}}),null)
})
test('baseline compile repair does not claim RED; non-TDD tests require GREEN',()=>{
 const o=options(),green={classifier:'test_pass',outcome:'pass',fingerprint,results:[{...failed,outcome:'Passed'}],failures:[]}
 const receipts=new Map([['build',build],['test',green]])
 assert.equal(testingSelfCheckIssue({...o,baselineCompileRepair:true,receipts,output:{verdict:'pass',expectedFailures:[]}}),null)
 assert.equal(testingSelfCheckIssue({...o,task:{...task,tdd:false},receipts,output:{verdict:'pass',expectedFailures:[]}}),null)
 assert.match(testingSelfCheckIssue({...o,task:{...task,tdd:false}}),/must execute and pass/)
})

test('concurrent or unfinished validation never authorizes output',async()=>{
  const gate=createPlanSelfCheck()
  await gate.validate(plan,valid)
  let finish
  const pending=gate.validate(plan,()=>new Promise(resolve=>{finish=resolve}))
  assert.match(gate.issue(plan),/still running/)
  assert.equal((await gate.validate(plan,valid)).valid,false)
  assert.equal(gate.stats().checks,2)
  finish({valid:true,diagnostics:[]})
  assert.equal((await pending).valid,true)
  assert.equal(gate.issue(plan),null)
})
test('real FluentAssertions diagnostic is valid RED, a test-owned stub is not',()=>{
 const o=options()
 const assertion={...failed,message:'Expected result to be 5, but found 0.',stackTrace:'   at FluentAssertions.Execution.AssertionScope.FailWith(String message)\n   at Checks.StoreTests.Saves() in C:/repo/Tests/StoreTests.cs:line 8'}
 const receipts=new Map([['build',build],['test',{...red,results:[assertion],failures:[assertion]}]])
 assert.equal(testingSelfCheckIssue({...o,receipts}),null)
 const wrong={...failed,stackTrace:'   at Checks.StoreTests.Saves() in C:/repo/Tests/StoreTests.cs:line 8'}
 assert.match(testingSelfCheckIssue({...o,receipts:new Map([['build',build],['test',{...red,results:[wrong],failures:[wrong]}]])}),/not-implemented-outside-production/)
})


test('Testing handoff is receipt-based; independent Verification owns semantic coverage',()=>{
 const explicit={...task,requirements:[{id:'R1',quote:'Save result.',description:'Save result',kind:'behavior'},{id:'R2',quote:'Report errors.',description:'Report errors',kind:'behavior'}],criteria:[task.criteria[0],{...task.criteria[1],covers:['R1','R2']}]}
 const o={...options(),task:explicit,output:{verdict:'pass',detail:'Tests prepared and verified.'}}
 const derived=testingHandoff(o)
 assert.equal(testingSelfCheckIssue({...o,output:derived.structured}),null)
 assert.match(testingSelfCheckIssue({...o,output:derived.structured,quality:()=>[{kind:'broad-exception'}]}),/quality findings/)
})

test('Planning self-check delegates context validation to the architecture validator',async()=>{
 const gate=createPlanSelfCheck()
 const draft={tasks:[{id:'a',context:'x'.repeat(2001)}]}
 let calls=0
 const result=await gate.validate(draft,async raw=>{calls++;assert.equal(raw,draft);return {valid:true,diagnostics:[]}})
 assert.equal(result.valid,true)
 assert.equal(calls,1)
 assert.equal(gate.issue(draft),null)
 const tooLarge={tasks:[{id:'a',context:'x'.repeat(8001)}]}
 const rejected=await gate.validate(tooLarge,async()=>({valid:false,diagnostics:[{code:'PLAN_CONTEXT'}]}))
 assert.equal(rejected.valid,false)
 assert.equal(rejected.diagnostics[0].code,'PLAN_CONTEXT')
 assert.match(gate.issue(tooLarge),/first obtain/)
})

test('saved plan confirmation contains only current receipt ID; no regenerated JSON accepted',async()=>{
  const gate=createPlanSelfCheck()
  const draft={tasks:[{objective:'one'}]}
  const validated={id:'task-1',objective:'one',criteria:[]}
  assert.match(gate.confirmationIssue({planId:'p1'}),/First submit/)
  const first=await gate.validate(draft,async()=>({valid:true,diagnostics:[],plan:[validated]}))
  assert.equal(first.planId,'p1')
  assert.equal(gate.confirmationIssue({planId:first.planId}),null)
  assert.match(gate.confirmationIssue(draft),/Return only/)
  assert.match(gate.confirmationIssue({planId:first.planId,tasks:[]}),/Return only/)
  const copy=gate.confirmed({planId:first.planId})
  copy.structured.tasks[0].objective='tampered'
  assert.equal(gate.confirmed({planId:first.planId}).structured.tasks[0].objective,'one')
  await gate.validate(draft,async()=>({valid:false,diagnostics:[{code:'bad'}]}))
  assert.match(gate.confirmationIssue({planId:first.planId}),/First submit/)
  const last=await gate.validate({tasks:[{objective:'corrected'}]},async()=>({valid:true,diagnostics:[],plan:[validated]}))
  assert.equal(last.planId,'p3')
  assert.match(gate.confirmationIssue({planId:first.planId}),/p3/)
  assert.equal(gate.confirmed({planId:last.planId}).structured.tasks[0].id,'task-1')
})
test('clarification is saved and confirmed without repeating questions',async()=>{
  const gate=createPlanSelfCheck()
  const draft={tasks:[],questions:['Which interface?']}
  const result=await gate.validate(draft,async()=>({valid:true,diagnostics:[],clarification:true}))
  assert.deepEqual(gate.confirmed({planId:result.planId}).structured,draft)
})

test('identical rejected architectures do not consume distinct correction attempts or retain a valid receipt',async()=>{
 const gate=createPlanSelfCheck(),reject=async()=>({valid:false,diagnostics:[{code:'PLAN_PATH'}]})
 await gate.validate(plan,reject)
 const good=await gate.validate({tasks:[{id:'a',objective:'changed'}]},valid)
 assert.equal(good.valid,true)
 for(let i=0;i<3;i++){
   const result=await gate.validate(plan,()=>{throw Error('duplicate must not be revalidated')})
   assert.equal(result.duplicate,true);assert.equal(result.exhausted,i===2)
   assert.equal(gate.stats().checks,2)
   assert.match(gate.confirmationIssue({planId:good.planId}),/First submit/)
 }
})

test('Coding cannot claim GREEN before its own current successful build and test receipts',()=>{
  const o=options(),green={classifier:'test_pass',outcome:'pass',fingerprint,results:[{...failed,outcome:'Passed'}],failures:[]}
  const receipts=new Map(),input={...o,receipts}
  assert.match(codingSelfCheckIssue(input),/Run harness_run_check for build/)
  receipts.set('build',build)
  assert.match(codingSelfCheckIssue(input),/Run harness_run_check for test/)
  receipts.set('test',red)
  assert.match(codingSelfCheckIssue(input),/must execute and pass/)
  receipts.set('test',green)
  assert.equal(codingSelfCheckIssue(input),null)
  assert.match(codingSelfCheckIssue({...input,fresh:()=>({available:true,tree:'changed'})}),/Stale check/)
  receipts.clear()
  assert.match(codingSelfCheckIssue(input),/Run harness_run_check/)
})
test('trusted Testing handoff derives exact NUnit case names; model cannot select failures',()=>{
  const rows=[1,2,3].map(i=>({...failed,name:'Checks.StoreTests.Saves('+i+')'}))
  const receipts=new Map([['build',build],['test',{...red,results:rows,failures:rows}]])
  const args={...options(receipts),output:{verdict:'pass',detail:'verified',expectedFailures:[{name:'invented',caseCount:1}]}}
  const handoff=testingHandoff(args)
  assert.deepEqual(handoff.structured.expectedFailures,rows.map(row=>({name:row.name})))
  assert.equal(testingSelfCheckIssue({...args,output:handoff.structured}),null)
  assert.match(testingHandoff({...args,receipts:new Map([['build',build]])}).reason,/Run harness_run_check/)
  for(const changed of [
    {...red,results:rows,failures:rows.slice(1)},
    {...red,results:[...rows,rows[0]],failures:rows},
    {...red,results:[...rows,{...failed,name:'Skipped',outcome:'NotExecuted'}],failures:rows}
  ])assert.ok(testingHandoff({...args,receipts:new Map([['build',build],['test',changed]])}).reason)
})
test('author output rejection budget bounds identical and changing reports',()=>{
  const guard=createAuthorOutputGuard()
  assert.equal(guard.reject('same',0).exhausted,false)
  assert.equal(guard.reject('same',0).exhausted,false)
  assert.equal(guard.reject('same',0).exhausted,true)
  const changing=createAuthorOutputGuard()
  for(let i=0;i<4;i++)assert.equal(changing.reject('issue '+i,i).exhausted,false)
  assert.equal(changing.reject('issue 5',5).exhausted,true)
})

test('Testing guard compares receipts without fingerprint but final handoff verifies actual current workspace',()=>{
  let scans=0
  const args={...options(),fresh:()=>{scans++;return {available:true,tree:'different'}}}
  assert.equal(testingSelfCheckIssue({...args,deferCurrentWorkspaceCheck:true}),null)
  assert.equal(scans,0)
  assert.match(testingSelfCheckIssue(args),/Stale check/)
  assert.equal(scans,1)
})

test('completed all-green Testing cannot claim RED or trigger manufactured failures',()=>{
  const green={classifier:'test_pass',outcome:'pass',fingerprint,results:[{...failed,outcome:'Passed'}],failures:[],passed:1,failed:0,skipped:0}
  const args=options(new Map([['build',build],['test',green]]))
  const result=completedWithoutRed(args)
  assert.equal(result.structured.verdict,'blocked')
  assert.equal(result.noRedCandidate,true)
  assert.equal(completedWithoutRed({...args,output:{verdict:'blocked',detail:'all passed'}}).noRedCandidate,true)
  assert.match(result.structured.detail,/1 passed, 0 failed/)
  assert.deepEqual(result.structured.expectedFailures,[])
  assert.equal(completedWithoutRed({...args,fresh:()=>({available:true,tree:'stale'})}),null)
  assert.equal(completedWithoutRed({...args,baselineCompileRepair:true}),null)
  assert.equal(completedWithoutRed({...args,task:{...task,tdd:false}}),null)
  assert.equal(completedWithoutRed({...args,receipts:new Map([['build',build],['test',{...green,skipped:1}]])}),null)
  assert.equal(completedWithoutRed(options()),null)
  const {output,...interrupted}=args
  assert.equal(completedWithoutRed(interrupted),null)
  const stopped=completedWithoutRed({...interrupted,interrupted:true})
  assert.equal(stopped.structured.verdict,'blocked')
  assert.match(stopped.structured.detail,/coverage was not accepted/)
  assert.equal(completedWithoutRed({...interrupted,interrupted:true,fresh:()=>({available:true,tree:'stale'})}),null)
})

test('the author output boundary turns completed passing tests into a blocked handoff, not a rejected response',()=>{
  const green={classifier:'test_pass',outcome:'pass',fingerprint,results:[{...failed,outcome:'Passed'}],failures:[],passed:1,failed:0,skipped:0}
  const assignment={role:'testing',mode:'RED',state:{task,registrationBaseline:{}},authorChecks:new Map([['build',build],['test',green]]),run:{authorTestQuality:()=>[],readAuthorSource:()=>''}}
  const {authorTestingResult}=createAuthorValidation({s:{compareFingerprints:(a,b)=>a.tree===b.tree?'same':'different'},fresh:()=>fingerprint})
  for(const defer of [true,false]){
    const result=authorTestingResult(assignment,{verdict:'pass',detail:'Complete'},defer)
    assert.equal(result.reason,undefined)
    assert.equal(result.structured.verdict,'blocked')
    assert.match(result.structured.detail,/1 passed, 0 failed/)
  }
})
