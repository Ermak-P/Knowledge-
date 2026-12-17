import test from 'node:test'
import assert from 'node:assert/strict'
import {createRecoveryPolicy,recoveryLimits,greenObservation,compareRecoveryProgress,recoveryCycle,recoveryActivation,normalizeDiagnostic,recoveryRoute} from '../../src/core/recovery/recovery-policy.ts'
import {createActivationRecovery} from '../../src/core/orchestration/activation-recovery.ts'

const make=(tree,errors,kind='compile_failure')=>({status:'fail',run:{classifier:kind,fingerprint:{available:true,tree},failed:kind==='test_failure'?errors.length:0,passed:0,results:errors,failures:errors},failure:{classifier:kind,compileErrors:errors}})
const error=(code,message)=>({path:'App.cs',code,message})
const reserve=(p,kind='repair',signature='defect')=>p.reserve({taskId:'task',kind,stage:'GREEN',role:'coding',signature})
test('execution attempts share one task budget; read-only diagnosis has a separate allowance',()=>{
  const p=createRecoveryPolicy({maxTaskRecoveryAttempts:3,maxRepairAttemptsPerDefect:2})
  const a=reserve(p);p.settle(a,{inputTokens:4,outputTokens:3,settledAttempts:1},'failed')
  assert.throws(()=>p.settle(a,null,'failed'),/already settled/)
  reserve(p);assert.throws(()=>reserve(p),/defect budget/)
  reserve(p,'restart');assert.throws(()=>reserve(p,'repair','other defect'),/attempt budget/)
  p.settle(reserve(p,'diagnosis'),'no-model','completed')
  const s=p.snapshot()[0];assert.equal(s.attempts,4);assert.equal(s.executionAttempts,3);assert.equal(s.tokens,7);assert.equal(s.restarts,1)
})
test('additional diagnosis, restart and transient budgets cannot bypass the total',()=>{
  const p=createRecoveryPolicy({maxTaskRecoveryAttempts:10,maxAgentRestarts:1,maxAdditionalDiagnoses:1,maxTransientRetries:1})
  for(const kind of ['restart','diagnosis-correction','transient']){
    p.settle(reserve(p,kind),null,'failed')
    assert.throws(()=>reserve(p,kind),/budget exhausted/)
  }
  assert.equal(p.snapshot()[0].unknownUsage,3)
})
test('restart allowance is per role while total recovery attempts stay shared',()=>{
  const p=createRecoveryPolicy({maxTaskRecoveryAttempts:3,maxAgentRestarts:1})
  const restart=(role,stage)=>p.reserve({taskId:'task',kind:'restart',role,stage,signature:'interruption'})
  p.settle(restart('planning','planning'),'no-model','pass')
  assert.throws(()=>restart('planning','other'),/restart budget exhausted/)
  p.settle(restart('coding','scaffold'),'no-model','pass')
  assert.throws(()=>restart('coding','implementation'),/restart budget exhausted/)
  p.settle(restart('verification','test-coverage'),'no-model','pass')
  assert.throws(()=>restart('testing','RED'),/attempt budget exhausted/)
  assert.equal(p.snapshot()[0].restarts,3)
})
test('scaffold recovery has its own restart and requires a settled owned transaction',async()=>{
  for(const conflict of [false,true]){
    const signal=new AbortController().signal,recovery=createRecoveryPolicy({maxAgentRestarts:1})
    const state={task:{id:'task'}}
    const run={id:'retry-scaffold',signal,recovery,checks:new Set(),book:{drain:async()=>{}},failedCodingChecks:new Set(),scaffoldTransactions:new Map()}
    let checked=0,calls=0
    run.scaffoldTransactions.set(state,{assertRestorable(){checked++;if(conflict)throw Error('task-local rollback conflict')}})
    const spawn=createActivationRecovery({run,recoveryConfig:recovery.limits,lock:{assertOwned(){}},log(){},host:{async spawnOnce(role,state,extra){
      if(!extra.agentRecovery)throw Object.assign(Error('interrupted'),{agentStop:'agent-no-progress'})
      if(role==='coding'){calls++;assert.equal(checked,1)}
      return {structured:{verdict:'pass',detail:'done'}}
    }}})
    await spawn('planning',null,{},null,signal)
    if(conflict)await assert.rejects(spawn('coding',state,{mode:'scaffold'},null,signal),/rollback conflict/)
    else assert.equal((await spawn('coding',state,{mode:'scaffold'},null,signal)).structured.verdict,'pass')
    assert.equal(calls,conflict?0:1)
    assert.equal(checked,1)
  }
})
test('moving the same proven defect across role or stage does not restore its repair budget',()=>{
  const p=createRecoveryPolicy({maxRepairAttemptsPerDefect:1})
  reserve(p)
  assert.throws(()=>p.reserve({taskId:'task',kind:'repair',role:'testing',stage:'RED',signature:'defect'}),/defect budget/)
})
test('native operations inherit the remaining wall time and preserve user cancellation',()=>{
  let time=0
  const p=createRecoveryPolicy({maxRecoveryWallTimeMs:1000},{clock:()=>time})
  const user=new AbortController()
  assert.equal(p.operationSignal('task',user.signal),user.signal)
  reserve(p)
  time=900
  assert.equal(p.boundedMs('task',300000),100)
  const check=p.operationSignal('task',user.signal)
  user.abort(new Error('user cancelled'))
  assert.equal(check.reason,user.signal.reason)
  time=1000
  assert.throws(()=>p.boundedMs('task',300000),/time budget exhausted/)
})
test('a resumed user turn rebinds cancellation and events without restoring the budget',()=>{
  const earlier=new AbortController(),later=new AbortController(),events=[]
  let time=0
  const p=createRecoveryPolicy({maxAgentRestarts:1,maxRecoveryWallTimeMs:1000},{signal:earlier.signal,clock:()=>time})
  const restart=reserve(p,'restart')
  time=100;p.settle(restart,null,'failed')
  p.verified('task');earlier.abort();time=10000
  assert.equal(p.snapshot()[0].elapsedMs,100)
  p.bindRuntime({signal:later.signal,onEvent:event=>events.push(event)})
  assert.throws(()=>reserve(p,'restart'),/restart budget exhausted/)
  const ticket=reserve(p,'repair')
  assert.equal(p.boundedMs('task',300000),900)
  assert.equal(events[0].id,ticket.id)
})
test('time, tokens and cancellation stop later reservations; invalid settings fail early',()=>{
  let time=0;const controller=new AbortController()
  const p=createRecoveryPolicy({maxRecoveryWallTimeMs:1000,maxRecoveryTokens:512},{clock:()=>time,signal:controller.signal})
  p.settle(reserve(p),{inputTokens:100,cacheWriteTokens:10,cacheReadTokens:70000,logicalInputTokens:70110,outputTokens:20,settledAttempts:1},'pass')
  assert.equal(p.snapshot()[0].tokens,130)
  assert.equal(p.snapshot()[0].cacheReadTokens,70000)
  p.settle(reserve(p),{inputTokens:270,cacheWriteTokens:10,outputTokens:102,settledAttempts:1},'pass')
  assert.equal(p.snapshot()[0].tokens,512)
  assert.throws(()=>reserve(p),/token budget/)
  const q=createRecoveryPolicy({maxRecoveryWallTimeMs:1000},{clock:()=>time,signal:controller.signal});reserve(q);time=1000
  assert.throws(()=>reserve(q),/time budget/)
  controller.abort();assert.throws(()=>reserve(q),/cancelled/)
  assert.throws(()=>recoveryLimits({maxAgentRestarts:-1}),/invalid/)
  assert.throws(()=>recoveryLimits({typo:1}),/invalid/)
})
test('settled planning restart does not charge ordinary Testing, Coding or final review time',()=>{
  let time=0
  const p=createRecoveryPolicy({maxRecoveryWallTimeMs:1000},{clock:()=>time})
  const ticket=p.reserve({taskId:'@root',kind:'restart',stage:'planning',role:'planning',signature:'interruption'})
  time=100;p.settle(ticket,'no-model','completed')
  time=10000;assert.equal(p.snapshot()[0].elapsedMs,100)
  assert.equal(p.boundedMs('@root',300000),300000)
  const next=p.reserve({taskId:'@root',kind:'restart',stage:'reviewing',role:'reviewing',signature:'interruption'})
  assert.equal(p.boundedMs('@root',300000),900)
  time+=100;p.settle(next,'no-model','completed')
  assert.equal(p.snapshot()[0].elapsedMs,200)
})
test('a repeated stalled review is not restarted again without new observations',async()=>{
  const signal=new AbortController().signal,recovery=createRecoveryPolicy()
  const run={id:'retry-review',signal,recovery,checks:new Set(),book:{drain:async()=>{}}}
  const snapshot={available:true,tree:'unchanged'},observations=[{key:'read:App.cs',name:'read',args:{file_path:'App.cs'},value:'actual source'}]
  let calls=0
  const spawn=createActivationRecovery({run,recoveryConfig:recovery.limits,lock:{assertOwned(){}},log(){},host:{async spawnOnce(role,state,extra,schema,childSignal,onUsage,previous){
    calls++
    if(calls===2){
      assert.deepEqual(previous,{snapshot,observations})
      assert.match(extra.agentRecovery.instruction,/retained observations/)
    }
    throw Object.assign(Error('repetitive reasoning; use the observed evidence to take the next concrete action'),{agentStop:'agent-no-progress',readOnlySnapshot:snapshot,reviewReads:observations})
  }}})
  await assert.rejects(spawn('verification',null,{mode:'test-coverage'},null,signal),/repetitive reasoning/)
  assert.equal(calls,2)
  assert.equal(recovery.snapshot()[0].restarts,1)
})
test('progress depends on observed diagnostic sets, not changing fingerprints',()=>{
  const a=error('CS1234','first'),b=error('CS9999','second')
  const x=greenObservation(make('1',[a,b])),y=greenObservation(make('2',[a])),z=greenObservation(make('3',[a]))
  assert.equal(compareRecoveryProgress(x,y),'progress')
  assert.equal(compareRecoveryProgress(y,z),'no-progress')
  assert.equal(compareRecoveryProgress(y,greenObservation(make('4',[a,b]))),'regression')
  assert.equal(compareRecoveryProgress(y,y),'unchanged')
  assert.equal(compareRecoveryProgress(y,greenObservation(make('2',[b]))),'inconsistent')
  assert.notEqual(x.signature,greenObservation(make('1',[error('CS1234','different'),b])).signature)
  assert.equal(normalizeDiagnostic('App.cs(20,4) failed 42 [App.csproj]'),'App.cs(#,#) failed 42')
})
test('a lost test inventory or incomplete diagnostic cannot establish progress',()=>{
  const a={name:'T',message:'expected 2 got 3'},b={name:'U',message:'expected 4 got 5'}
  const x=greenObservation(make('1',[a,b],'test_failure')),y=greenObservation(make('2',[a],'test_failure'))
  assert.equal(compareRecoveryProgress(x,y),'unknown')
  assert.equal(greenObservation(make('3',[{...a,diagnosticTruncated:true}],'test_failure')),null)
})
test('cycle and unchanged input detection stop without a new writable activation',()=>{
  const p=createRecoveryPolicy(),a=error('CS1','A'),b=error('CS2','B')
  for(const [i,row] of [a,b,a,b].entries())assert.equal(p.observeGreen('task',make(String(i),[row])).stop,i===3)
  assert.equal(p.observeGreen('other',make('x',[a])).stop,false)
  assert.equal(p.observeGreen('other',make('x',[a])).stop,true)
  assert.equal(recoveryCycle([{signature:'a'},{signature:'b',progress:'progress'},{signature:'a'},{signature:'b'}]),false)
})
test('only explicit repairs and diagnoses consume recovery attempts',()=>{
  assert.equal(recoveryActivation('coding',{mode:'implementation'},{}),null)
  assert.equal(recoveryActivation('testing',{mode:'RED'},{}),null)
  assert.equal(recoveryActivation('verification',{mode:'test-coverage'},{}),null)
  assert.equal(recoveryActivation('verification',{mode:'green-diagnosis'},{}).kind,'diagnosis')
  assert.equal(recoveryActivation('verification',{mode:'green-diagnosis',reviewCorrection:'bad'},{}).kind,'diagnosis-correction')
  assert.equal(recoveryActivation('coding',{mode:'repair'},{attempts:2}).kind,'repair')
})

test('a failed test becoming skipped is not verified progress',()=>{
  const a={name:'T',outcome:'Failed',message:'expected 2 got 3'},b={name:'U',outcome:'Failed',message:'expected 4 got 5'}
  const first=make('1',[a,b],'test_failure'),second=make('2',[a],'test_failure')
  second.run.results=[a,{...b,outcome:'Skipped'}];second.run.skipped=1
  assert.equal(compareRecoveryProgress(greenObservation(first,'cmd'),greenObservation(second,'cmd')),'unknown')
  second.run.results=[a,{...b,outcome:'Passed'}];second.run.skipped=0;second.run.passed=1
  assert.equal(compareRecoveryProgress(greenObservation(first,'cmd'),greenObservation(second,'cmd')),'progress')
  assert.equal(compareRecoveryProgress(greenObservation(first,'cmd'),greenObservation(second,'another')),'unknown')
})
test('alternating diagnostics from different commands cannot establish a recovery cycle',()=>{
  const event=(signature,commandHash)=>({signature,commandHash,progress:'unknown'})
  assert.equal(recoveryCycle([event('A','one'),event('B','two'),event('A','one'),event('B','two')]),false)
  assert.equal(recoveryCycle([event('A','one'),event('B','one'),event('A','one'),event('B','one')]),true)
})
test('verified recovery stops the elapsed clock and starts a new cycle window without replenishing budgets',()=>{
  let time=0
  const p=createRecoveryPolicy({maxTaskRecoveryAttempts:2,maxRecoveryWallTimeMs:1000},{clock:()=>time})
  const a=error('CS1','A'),b=error('CS2','B')
  p.observeGreen('task',make('1',[a]));reserve(p)
  time=300;p.observeGreen('task',make('2',[b]));p.verified('task')
  time=10000
  assert.equal(p.snapshot()[0].elapsedMs,300)
  reserve(p);assert.equal(p.observeGreen('task',make('3',[a])).stop,false)
  assert.equal(p.observeGreen('task',make('4',[b])).stop,false)
  assert.throws(()=>reserve(p),/attempt budget/)
})


test('planning and RED repairs are charged to distinct observed defect categories',()=>{
  const p=code=>recoveryActivation('planning',{correction:{diagnostic:{code}}},{}).signature
  assert.notEqual(p('PLAN_CROSS_ASSEMBLY_API'),p('PLAN_TEST_PROJECT_LAYOUT'))
  const q=kind=>recoveryActivation('testing',{mode:'RED-repair',qualityIssues:[{kind}]},{}).signature
  assert.notEqual(q('wrong-console-input-protocol'),q('uncontrolled-culture'))
  assert.equal(q('uncontrolled-culture'),q('uncontrolled-culture'))
})

test('Recovery owns the conservative repeated GREEN guard when observations cannot prove progress',()=>{
  const p=createRecoveryPolicy(),g={status:'fail',reason:'same failure',failure:{classifier:'test_failure',signature:'same'}}
  const first=p.recordGreenFailure('task',g,null,undefined)
  assert.equal(first.stop,false)
  assert.equal(first.failure.repeats,1)
  assert.equal(p.shouldStopUnprovenGreen(first.failure),false)
  const second=p.recordGreenFailure('task',g,null,first.failure)
  assert.equal(second.failure.recoveryProgress,'unknown')
  assert.equal(second.failure.repeats,2)
  assert.equal(p.shouldStopUnprovenGreen(second.failure),true)
  const changed=p.recordGreenFailure('task',{...g,failure:{...g.failure,signature:'different'}},null,second.failure)
  assert.equal(changed.failure.repeats,1)
  assert.equal(p.shouldStopUnprovenGreen(changed.failure),false)
})

test('settled standalone fingerprint retry does not exhaust later GREEN diagnosis time',()=>{
  let time=0
  const p=createRecoveryPolicy({maxRecoveryWallTimeMs:1000},{clock:()=>time})
  const retry=reserve(p,'transient','fingerprint timeout')
  time=40;p.settle(retry,'no-model','completed')
  time=10000
  assert.equal(p.snapshot()[0].elapsedMs,40)
  p.beginGreenDiagnosis('task','review')
  const diagnosis=p.reserve({taskId:'task',kind:'diagnosis',role:'verification',stage:'green-diagnosis',signature:'green'})
  time+=50;p.settle(diagnosis,'no-model','completed');p.classifyGreenRepair('task','testing')
  time+=10000;assert.equal(p.boundedMs('task',300000),300000)
  const repair=p.reserve({taskId:'task',kind:'repair',role:'testing',stage:'RED-repair',signature:'coverage'})
  time+=10;p.settle(repair,'no-model','completed')
  p.finishGreenAttempt('task',true);p.verified('task')
  assert.equal(p.snapshot()[0].elapsedMs,100)
  assert.equal(p.snapshot()[0].attempts,3)
  assert.equal(p.snapshot()[0].recoveryPhase,'completed')
})


test('output-limit recovery targets pending scope registration and retains verified discovery',async()=>{
  const signal=new AbortController().signal,recovery=createRecoveryPolicy({maxAgentRestarts:1})
  const run={id:'retry-testing-output-limit',signal,recovery,checks:new Set(),book:{drain:async()=>{}}}
  const state={task:{id:'task'},architecturePending:{testRoots:['Tests']}}
  const snapshot={available:true,tree:'unchanged'},observations=[{key:'read:App.cs',name:'read',args:{file_path:'App.cs'},value:'actual source'}]
  let calls=0
  const spawn=createActivationRecovery({run,recoveryConfig:recovery.limits,lock:{assertOwned(){}},log(){},host:{async spawnOnce(role,state,extra,schema,childSignal,onUsage,previous){
    calls++
    if(calls===1)throw Object.assign(Error('output-token budget exhausted'),{agentStop:'max-tokens',readOnlySnapshot:snapshot,reviewReads:observations})
    assert.deepEqual(previous,{snapshot,observations})
    assert.equal(extra.agentRecovery.reason,'max-tokens')
    assert.match(extra.agentRecovery.objective,/next required tool action/)
    assert.match(extra.agentRecovery.instruction,/harness_register_testing_scope before drafting tests/)
    return {structured:{verdict:'pass',detail:'fixture handoff'}}
  }}})
  assert.equal((await spawn('testing',state,{mode:'RED'},null,signal)).structured.verdict,'pass')
  assert.equal(calls,2)
  assert.equal(recovery.snapshot()[0].restarts,1)
})

test('recovery owner is fixed by the existing corrective phase and cannot be changed by a caller',()=>{
  const p=createRecoveryPolicy()
  for(const [stage,role] of [['planning','planning'],['scaffold','coding'],['RED-repair','testing'],['green-diagnosis','verification'],['semantic-correction','verification'],['repair','coding'],['refactor','refactoring']]){
    const wrong=role==='coding'?'testing':'coding'
    assert.throws(()=>p.reserve({taskId:'task',kind:'repair',role:wrong,stage,signature:'defect'}),/responsible stage/)
    const ticket=p.reserve({taskId:stage,kind:'repair',role,stage,signature:'defect'})
    p.settle(ticket,'no-model','pass')
  }
  assert.throws(()=>recoveryActivation('coding',{mode:'RED-repair'},{}),/responsible stage/)
})
test('complete repeated GREEN evidence permits one changed owner without replenishing recovery budget',()=>{
  const p=createRecoveryPolicy()
  const row={name:'T',message:'wrong oracle',method:'Tests.T',source:'tests.dll',outcome:'Failed'}
  const g=tree=>({...make(tree,[row],'test_failure'),reason:'wrong oracle',failure:{classifier:'test_failure',signature:'same'}})
  const first=p.recordGreenFailure('task',g('a'),'cmd')
  p.beginGreenDiagnosis('task','review')
  assert.equal(p.resolveGreenRepair('task','production-defect'),'coding')
  p.settle(p.reserve({taskId:'task',kind:'repair',role:'coding',stage:'repair',signature:'same'}),'no-model','pass')
  const second=p.recordGreenFailure('task',g('b'),'cmd',{...first.failure,independentDiagnosis:{classification:'production-defect'}})
  assert.equal(second.stop,false)
  assert.equal(second.failure.reassessment.previousClassification,'production-defect')
  p.beginGreenDiagnosis('task','review')
  assert.equal(p.resolveGreenRepair('task','test-defect',{previousClassification:'production-defect'}),'testing')
  p.settle(p.reserve({taskId:'task',kind:'repair',role:'testing',stage:'RED-repair',signature:'same'}),'no-model','pass')
  const third=p.recordGreenFailure('task',g('c'),'cmd',{...second.failure,independentDiagnosis:{classification:'test-defect'}})
  assert.equal(third.stop,true)
  assert.equal(p.snapshot()[0].attempts,2)
  assert.equal(p.snapshot()[0].recoveryPhase,'blocked')
})
test('reassessment cannot authorize a repeated repair by the same owner',()=>{
  const p=createRecoveryPolicy()
  p.beginGreenDiagnosis('task','review')
  const diagnosis=p.reserve({taskId:'task',kind:'diagnosis',role:'verification',stage:'green-diagnosis',signature:'green'})
  p.settle(diagnosis,'no-model','completed')
  assert.throws(()=>p.resolveGreenRepair('task','production-defect',{previousClassification:'production-defect'}),/different responsible stage/)
  assert.equal(p.snapshot()[0].recoveryPhase,'blocked')
})

test('interrupted TDD Coding hands settled changes to Host qualification before any restart',async()=>{
  for(const variant of ['changed','partial','unchanged','frozen','unsettled','cleanup','cancelled','no-transaction','untrusted-stop']){
    const abort=new AbortController(),signal=abort.signal,recovery=createRecoveryPolicy({maxAgentRestarts:1})
    const state={task:{id:'task'},red:{valid:true}},record={red:state.red,transaction:{assertRestorable(){if(variant==='unsettled')throw Error('unsettled owned mutation')}}}
    let digest='before',calls=0,drained=false,locked=false
    const run={id:'interrupted-coding',signal,recovery,checks:new Set(),book:{tasks:new Map([['task',state]]),drain:async()=>{drained=true}},failedCodingChecks:new Set(),codingTransactions:new Map(variant==='no-transaction'?[]:[[state,record]]),assertShared(){assert.ok(drained&&locked)}}
    const host={reconcileCodingWorkspace:async()=>false,async spawnOnce(){
      calls++
      if(calls>1)return {structured:{verdict:'pass',detail:'ordinary restart'}}
      if(variant!=='unchanged')digest='after'
      if(variant==='partial')run.failedCodingChecks.add(state)
      if(variant==='cleanup')run.teardownFailed=true
      if(variant==='cancelled')abort.abort()
      throw Object.assign(Error('interrupted'),{agentStop:variant==='untrusted-stop'?'invalid-structured-output':'max-tokens'})
    }}
    const spawn=createActivationRecovery({run,host,recoveryConfig:recovery.limits,lock:{assertOwned(){locked=true}},tdd:{codingInputDigest:()=>digest,checkTdd:()=>variant!=='frozen'},log(){}})
    if(['frozen','unsettled','cleanup','cancelled'].includes(variant)){
      await assert.rejects(spawn('coding',state,{mode:'implementation'},null,signal),/frozen TDD|unsettled|interrupted/)
      assert.equal(calls,1)
    }else{
      const result=await spawn('coding',state,{mode:'implementation'},null,signal)
      const candidate=['changed','partial'].includes(variant)
      assert.equal(result.interruptedCoding===true,candidate,variant)
      assert.equal(result.structured.verdict,candidate?'rework':'pass')
      assert.equal(calls,candidate?1:2)
      if(candidate){assert.ok(drained&&locked);assert.equal(recovery.snapshot().length,0)}
    }
  }
})
test('completed interrupted implementation can be qualified with zero agent restart allowance',async()=>{
  const signal=new AbortController().signal,recovery=createRecoveryPolicy({maxAgentRestarts:0}),state={task:{id:'task'},red:{valid:true}}
  let digest='before',calls=0
  const run={id:'no-restarts',signal,recovery,checks:new Set(),book:{tasks:new Map([['task',state]]),drain:async()=>{}},failedCodingChecks:new Set(),codingTransactions:new Map([[state,{red:state.red,transaction:{assertRestorable(){}}}]]),assertShared(){}}
  const spawn=createActivationRecovery({run,recoveryConfig:recovery.limits,lock:{assertOwned(){}},log(){},tdd:{codingInputDigest:()=>digest,checkTdd:()=>true},host:{reconcileCodingWorkspace:async()=>false,async spawnOnce(){calls++;digest='after';throw Object.assign(Error('output limit'),{agentStop:'max-tokens'})}}})
  assert.equal((await spawn('coding',state,{mode:'implementation'},null,signal)).interruptedCoding,true)
  assert.equal(calls,1)
})

test('trusted cross-task RED stops interrupted Testing without consuming another agent restart',async()=>{
  for(const unsafe of [false,true]){
    const signal=new AbortController().signal,recovery=createRecoveryPolicy({maxAgentRestarts:0}),state={task:{id:'task'},registrationBaseline:{comparable:false,planConflict:{reason:'Existing RED crosses task boundary'}}}
    const run={id:'replan-testing',signal,recovery,teardownFailed:unsafe,checks:new Set(),book:{drain:async()=>{}}}
    let calls=0
    const spawn=createActivationRecovery({run,recoveryConfig:recovery.limits,lock:{assertOwned(){}},log(){},host:{async spawnOnce(){calls++;throw Error('Testing interrupted after trusted baseline')}}})
    if(unsafe)await assert.rejects(spawn('testing',state,{mode:'RED'},null,signal),/Testing interrupted/)
    else assert.match((await spawn('testing',state,{mode:'RED'},null,signal)).structured.detail,/Existing RED crosses task boundary/)
    assert.equal(calls,1)
  }
})

test('recovery routing is deterministic and never overrides unsafe or unavailable evidence',()=>{
  for(const [kind,action,role] of [['production-defect','repair','coding'],['test-defect','repair','testing'],['plan-conflict','replan','planning'],['passing-suite','qualify','verification'],['optional-refactor-failed','rollback','host'],['interrupted-coding','qualify','host'],['coverage-defect','repair','testing'],['existing-regression','qualify','host']]){
    assert.deepEqual([recoveryRoute(kind,{verified:true}).action,recoveryRoute(kind,{verified:true}).role],[action,role])
    for(const flags of [{},{verified:true,safe:false},{verified:true,available:false}])assert.equal(recoveryRoute(kind,flags).action,'terminate')
  }
})
test('same responsible role is allowed once with materially different independently bound source evidence',()=>{
  const p=createRecoveryPolicy()
  p.beginGreenDiagnosis('task','review')
  const prior={detail:'repair initial branch',anchors:[{path:'App.cs',line:1,excerpt:'old implementation'}]}
  const diagnosis={detail:'repair distinct branch',anchors:[{path:'App.cs',line:2,excerpt:'different responsible branch'}]}
  assert.equal(p.resolveGreenRepair('task','production-defect',{previousClassification:'production-defect',previousDiagnosis:prior,diagnosis}),'coding')
  const q=createRecoveryPolicy();q.beginGreenDiagnosis('task','review')
  assert.throws(()=>q.resolveGreenRepair('task','production-defect',{previousClassification:'production-defect',previousDiagnosis:prior,diagnosis:{detail:'different words',anchors:[{...prior.anchors[0],line:9}]}}),/repair strategy/)
})
test('accepted defect does not exhaust later independent repair allowance; overall cap persists',()=>{
  const p=createRecoveryPolicy({maxRepairAttemptsPerDefect:1,maxTaskRecoveryAttempts:2})
  p.settle(reserve(p),'no-model','pass')
  p.verified('task')
  p.settle(reserve(p),'no-model','pass')
  p.verified('task')
  assert.throws(()=>reserve(p),/attempt budget/)
})
