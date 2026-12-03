import test from 'node:test'
import assert from 'node:assert/strict'
import {createRecoveryPolicy,recoveryLimits,greenObservation,compareRecoveryProgress,recoveryCycle,recoveryActivation,normalizeDiagnostic} from '../src/recovery-policy.ts'

const make=(tree,errors,kind='compile_failure')=>({status:'fail',run:{classifier:kind,fingerprint:{available:true,tree},failed:kind==='test_failure'?errors.length:0,passed:0,results:errors,failures:errors},failure:{classifier:kind,compileErrors:errors}})
const error=(code,message)=>({path:'App.cs',code,message})
const reserve=(p,kind='repair',signature='defect')=>p.reserve({taskId:'task',kind,stage:'GREEN',role:'coding',signature})
test('all recovery attempts are reserved before execution and share one task budget',()=>{
  const p=createRecoveryPolicy({maxTaskRecoveryAttempts:3,maxRepairAttemptsPerDefect:2})
  const a=reserve(p);p.settle(a,{inputTokens:4,outputTokens:3,settledAttempts:1},'failed')
  assert.throws(()=>p.settle(a,null,'failed'),/already settled/)
  reserve(p);assert.throws(()=>reserve(p),/defect budget/)
  reserve(p,'restart');assert.throws(()=>reserve(p,'diagnosis'),/attempt budget/)
  const s=p.snapshot()[0];assert.equal(s.attempts,3);assert.equal(s.tokens,7);assert.equal(s.restarts,1)
})
test('additional diagnosis, restart and transient budgets cannot bypass the total',()=>{
  const p=createRecoveryPolicy({maxTaskRecoveryAttempts:10,maxAgentRestarts:1,maxAdditionalDiagnoses:1,maxTransientRetries:1})
  for(const kind of ['restart','diagnosis-correction','transient']){
    p.settle(reserve(p,kind),null,'failed')
    assert.throws(()=>reserve(p,kind),/budget exhausted/)
  }
  assert.equal(p.snapshot()[0].unknownUsage,3)
})
test('time, tokens and cancellation stop later reservations; invalid settings fail early',()=>{
  let time=0;const controller=new AbortController()
  const p=createRecoveryPolicy({maxRecoveryWallTimeMs:1000,maxRecoveryTokens:512},{clock:()=>time,signal:controller.signal})
  p.settle(reserve(p),{inputTokens:400,outputTokens:112,settledAttempts:1},'pass')
  assert.throws(()=>reserve(p),/token budget/)
  const q=createRecoveryPolicy({maxRecoveryWallTimeMs:1000},{clock:()=>time,signal:controller.signal});reserve(q);time=1000
  assert.throws(()=>reserve(q),/time budget/)
  controller.abort();assert.throws(()=>reserve(q),/cancelled/)
  assert.throws(()=>recoveryLimits({maxAgentRestarts:-1}),/invalid/)
  assert.throws(()=>recoveryLimits({typo:1}),/invalid/)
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
