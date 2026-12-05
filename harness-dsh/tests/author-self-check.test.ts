import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createPlanSelfCheck,testingSelfCheckIssue,codingSelfCheckIssue,maxPlanChecks,testingHandoff,createAuthorOutputGuard} from '../src/author-self-check.ts'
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


test('Testing cannot claim pass while an explicit behavioral requirement lacks an executed witness',()=>{
 const source='public void Saves() { result.Should().Be(5); }'
 const explicit={...task,requirements:[{id:'R1',quote:'Save result.',description:'Save result',kind:'behavior'},{id:'R2',quote:'Report errors.',description:'Report errors',kind:'behavior'}],criteria:[task.criteria[0],{...task.criteria[1],covers:['R1','R2']}]}
 const o={...options(),task:explicit,readSource:()=>source}
 assert.match(testingSelfCheckIssue(o),/coverage self-review/)
 const coverage={verdict:'pass',detail:'checked',tests:[{id:'T1',verdict:'pass',positive:'correct result 5',negative:'incorrect result 4 fails',anchors:[{path:'Tests/StoreTests.cs',line:1,excerpt:source}]}],criteria:[{id:'req:R1',status:'covered',testIds:['T1'],detail:'checks result'}]}
 assert.match(testingSelfCheckIssue({...o,output:{...output,coverage}}),/omitted/)
 const full={...coverage,criteria:[...coverage.criteria,{id:'req:R2',status:'gap',testIds:[],detail:'no error test'}],verdict:'rework'}
 assert.match(testingSelfCheckIssue({...o,output:{...output,coverage:full}}),/uncovered/)
 const wrongAnchor={...coverage,tests:[{...coverage.tests[0],anchors:[{path:'Tests/StoreTests.cs',line:1,excerpt:'nonexistent method'}]}],criteria:[...coverage.criteria,{id:'req:R2',status:'covered',testIds:['T1'],detail:'claimed witness'}]}
 assert.match(testingSelfCheckIssue({...o,output:{...output,coverage:wrongAnchor}}),/does not match/)
})


test('oversized narrative is rejected within Planning self-check rather than silently truncated',async()=>{
 const gate=createPlanSelfCheck()
 const result=await gate.validate({tasks:[{id:'a',context:'x'.repeat(2001)}]},async()=>{throw Error('should reject before repository checks')})
 assert.equal(result.valid,false)
 assert.equal(result.diagnostics[0].code,'PLAN_CONTEXT_TOO_LONG')
 assert.match(gate.issue({tasks:[{id:'a',context:'x'.repeat(2001)}]}),/first obtain/)
 assert.equal((await gate.validate(plan,valid)).valid,true)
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
test('Compact author coverage is tied to actual executed test IDs and all requirements',()=>{
  const explicit={...task,requirements:[{id:'R1',quote:'Save result.',description:'Save result',kind:'behavior'},{id:'R2',quote:'Report errors.',description:'Report errors',kind:'behavior'}],criteria:[task.criteria[0],{...task.criteria[1],covers:['R1','R2']}]}
  const o={...options(),task:explicit}
  const witness={testIds:['T1'],positive:'Correct result is observed',negative:'An incorrect result fails the equality assertion'}
  const compactCoverage={checkedTestIds:['T1'],criteria:[{id:'req:R1',...witness},{id:'req:R2',...witness}]}
  const check=coverage=>testingSelfCheckIssue({...o,output:{...output,compactCoverage:coverage}})
  // The author maps observed identities; the independent semantic gate still
  // must reject an incorrect assertion about what the test actually covers.
  assert.equal(check(compactCoverage),null)
  assert.match(check({...compactCoverage,checkedTestIds:['T2']}),/omitted, duplicated or invented/)
  assert.match(check({...compactCoverage,criteria:compactCoverage.criteria.slice(0,1)}),/omitted, duplicated or invented/)
  assert.match(check({...compactCoverage,criteria:[compactCoverage.criteria[0],{...compactCoverage.criteria[1],testIds:[]}]}),/invalid behavioral witness/)
  assert.match(check({...compactCoverage,criteria:[compactCoverage.criteria[0],{...compactCoverage.criteria[1],negative:''}]}),/invalid behavioral witness/)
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
