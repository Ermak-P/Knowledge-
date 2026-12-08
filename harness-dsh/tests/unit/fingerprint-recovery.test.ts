import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createFingerprintRecovery,budgetError,contentTimeout,fingerprintTimeout} from '../../src/core/recovery/fingerprint-recovery.ts'
import {createRecoveryPolicy} from '../../src/core/recovery/recovery-policy.ts'
const timedOut={available:false,tree:null,reason:'ETIMEDOUT',retryableTimeout:true}
const good={available:true,tree:'new-snapshot'}
test('one full recovery promotes budget without reusing any snapshot',()=>{
  const calls=[]
  const r=createFingerprintRecovery((ignore,budget)=>{calls.push([ignore,budget]);return calls.length===1?timedOut:{...good,tree:'tree-'+calls.length}},()=>{},5000,30000)
  assert.equal(r.fresh(['./Tests']).tree,'tree-2')
  assert.equal(r.fresh().tree,'tree-3')
  assert.deepEqual(calls,[[['./Tests'],5000],[['./Tests'],30000],[[],30000]])
  assert.deepEqual(r.state(),{primaryBudgetMs:5000,recoveryBudgetMs:30000,effectiveBudgetMs:30000,retries:1,recovered:true})
})
test('second timeout stays unavailable and never loops',()=>{
  let calls=0
  const r=createFingerprintRecovery(()=>{calls++;return timedOut},()=>{},5000,30000)
  assert.equal(r.fresh().available,false)
  assert.equal(r.fresh().available,false)
  assert.equal(calls,3)
  assert.equal(r.state().retries,1);assert.equal(r.state().effectiveBudgetMs,5000)
})
test('no recovery for access, malformed response, changed workspace or disabled retry',()=>{
  for(const reason of ['EACCES','Git-ignored .NET input: timeout.cs','workspace changed during fingerprint','invalid native workspace seal response']){
    let calls=0
    const r=createFingerprintRecovery(()=>{calls++;return {available:false,tree:null,reason}},()=>{},5000,30000)
    assert.equal(r.fresh().reason,reason);assert.equal(calls,1)
  }
  let calls=0
  const r=createFingerprintRecovery(()=>{calls++;return timedOut},()=>{},5000,0)
  assert.equal(r.fresh().available,false);assert.equal(calls,1)
})
test('lock loss or cancellation prevents acceptance and retry',()=>{
  for(const reason of ['lock ownership lost','fingerprint cancelled']){
    let ready=true,calls=0
    const r=createFingerprintRecovery(()=>{calls++;ready=false;return timedOut},()=>{if(!ready)throw Error(reason)},5000,30000)
    assert.match(r.fresh().reason,new RegExp(reason));assert.equal(calls,1);assert.equal(r.state().retries,0)
  }
  let calls=0
  const r=createFingerprintRecovery(()=>{calls++;return good},()=>{if(calls)throw Error('cancelled')},5000,30000)
  assert.equal(r.fresh().available,false)
})
test('timeout classification uses typed errors or exact upstream budget reasons',()=>{
  assert.equal(fingerprintTimeout(budgetError()),true)
  assert.equal(fingerprintTimeout({code:'ETIMEDOUT'}),true)
  assert.equal(fingerprintTimeout(Error('timeout.cs')),false)
  for(const reason of ['budget','budget-exhausted','timeout','timed out'])assert.equal(contentTimeout(reason),true)
  for(const reason of ['Git-ignored .NET input: timeout.cs','EACCES timeout.cs','workspace changed during fingerprint'])assert.equal(contentTimeout(reason),false)
})
test('a transient workspace scan must reserve shared budget before repeating',()=>{
  const policy=createRecoveryPolicy({maxTransientRetries:0})
  let calls=0
  const recovery=createFingerprintRecovery(()=>{calls++;return timedOut},()=>{},5000,30000,
    id=>policy.reserve({taskId:id,kind:'transient',role:'host',stage:'fingerprint',signature:'scan timeout'}))
  assert.match(recovery.fresh([],'task').reason,/transient retry budget exhausted/)
  assert.equal(calls,1)
  assert.equal(recovery.state().retries,0)
})
