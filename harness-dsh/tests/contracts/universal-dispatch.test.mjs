import test from 'node:test'
import assert from 'node:assert/strict'
import {createGuardedToolRegistry} from '../../src/contracts/tool-registry.mjs'
import {inspectOpenCodeResult} from '../../src/adapters/opencode/session-result.mjs'
import {projectSessionEvents,physicalName,logicalName} from '../../src/adapters/opencode/session-events.mjs'

const schema={type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}
const agent={id:'a'}
const call=(name='write',args={value:'x'},signal=new AbortController().signal)=>({agent,name,arguments:args,callId:'c',signal})
test('universal dispatcher orders authorization, guard, middleware and settled observation',async()=>{
  const order=[]
  const registry=createGuardedToolRegistry({authorize:()=>order.push('authorize'),guard:()=>{order.push('guard')},around:async(c,next)=>{order.push('before');const r=await next();order.push('after');return r},observe:(c,r)=>order.push('observe:'+r.isError)})
  registry.register({name:'write',parameters:schema,execute:async()=>{order.push('execute');return 'ok'}})
  const result=await registry.dispatch(call())
  assert.equal(result.value,'ok');assert.deepEqual(order,['authorize','guard','before','execute','after','observe:false'])
})
test('denied, malformed, hidden or cancelled calls cannot execute',async()=>{
  let executed=0;const observed=[]
  const registry=createGuardedToolRegistry({guard:c=>c.arguments.value==='deny'?'forbidden':undefined,observe:(c,r)=>observed.push(r.isError)})
  registry.register({name:'write',parameters:schema,execute:async()=>{executed++;return 'ok'}})
  registry.register({name:'hidden',parameters:schema,execute:async()=>{executed++;return 'ok'}},{when:()=>false})
  const controller=new AbortController();controller.abort()
  for(const c of [call('write',{value:'deny'}),call('write',{wrong:'x'}),call('hidden'),call('write',{value:'x'},controller.signal)])assert.equal((await registry.dispatch(c)).isError,true)
  assert.equal(executed,0);assert.deepEqual(observed,[true,true,true,true])
})
test('parallel calls denied, settlement awaits actual tool completion',async()=>{
  let finish;const gate=new Promise(r=>finish=r)
  const registry=createGuardedToolRegistry()
  registry.register({name:'write',parameters:schema,execute:async()=>{await gate;return 'ok'}})
  const pending=registry.dispatch(call())
  await assert.rejects(registry.dispatch(call()),/Concurrent/)
  let settled=false;const wait=registry.settle(agent).then(()=>{settled=true})
  await Promise.resolve();assert.equal(settled,false)
  finish();await pending;await wait;assert.equal(settled,true)
})
test('observer failure poisons settlement rather than granting success',async()=>{
  const registry=createGuardedToolRegistry({observe:()=>{throw Error('journal failure')}})
  registry.register({name:'write',parameters:schema,execute:async()=> 'ok'})
  await assert.rejects(registry.dispatch(call()),e=>e.cleanupUnconfirmed===true)
})
const receipt={value:'done'}
const messages=[{type:'user',id:'u',text:'task'},{type:'assistant',content:[{type:'tool',id:'t',name:'harness_read',state:{status:'completed',input:{file_path:'a'},content:'text'}},{type:'tool',id:'s',name:'structured_output',state:{status:'completed',input:receipt,content:'ok'}}]},{type:'idle',outcome:'succeeded'}]
test('successful persisted calls must match guarded execution receipts',()=>{
  const calls=[{name:'harness_read',input:{file_path:'a'}},{name:'structured_output',input:receipt}]
  assert.equal(inspectOpenCodeResult(messages,receipt,['harness_read','structured_output'],calls).stopReason,'completed')
  assert.equal(inspectOpenCodeResult(messages,receipt,['harness_read','structured_output'],calls.slice(1)).stopReason,'error')
  assert.equal(inspectOpenCodeResult(messages,receipt,['structured_output'],calls).stopReason,'error')
})
test('transcript preserves stable user-turn sequence across compaction',()=>{
  const ordinals=new Map()
  const users=[{type:'user',id:'u1',text:'first'},{type:'user',id:'u2',text:'next'}]
  const before=projectSessionEvents(users,ordinals)
  const after=projectSessionEvents([{type:'compaction'},users[1]],ordinals)
  assert.equal(after.find(e=>e.type==='user/message').seq,before.filter(e=>e.type==='user/message')[1].seq)
  assert.equal(after.filter(e=>e.type==='user/message').length,1)
  assert.equal(logicalName(physicalName('write')),'write')
})

test('coverage profiles preserve critical suite membership and safety thresholds',async()=>{
  const {coverageCommand,profiles}=await import('../../tests/runner/run-coverage.mjs')
  const {testArguments,validateInventory}=await import('../../tests/runner/run-tests.mjs')
  assert.ok(validateInventory().files>0)
  for(const [name,profile] of Object.entries(profiles)){
    const {args}=coverageCommand(name,'node','c8.js')
    assert.deepEqual(args.slice(-testArguments(profile.suite).length),testArguments(profile.suite))
  }
  const critical=coverageCommand('critical','node').args
  for(const flag of ['--test-coverage-lines=100','--test-coverage-functions=100','--test-coverage-branches=100'])assert.ok(critical.includes(flag))
  const perFile=coverageCommand('critical:per-file','node','c8.js').args
  assert.ok(perFile.includes('--per-file'));assert.ok(perFile.includes('--check-coverage'))
  assert.throws(()=>coverageCommand('missing'),/Unknown coverage profile/)
})
test('all offline vendor archives match both integrity inventories',async()=>{
  const {auditVendor}=await import('../../tools/release/audit-vendor.mjs')
  const report=auditVendor()
  assert.ok(report.archives>0&&report.sharedArchives>0)
  assert.ok(report.lockEntries>=report.archives&&report.archives>=report.sharedArchives)
})
