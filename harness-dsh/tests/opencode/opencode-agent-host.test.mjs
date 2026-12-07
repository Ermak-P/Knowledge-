import test from 'node:test'
import assert from 'node:assert/strict'
import {createOpenCodeAgentHost} from '../../src/adapters/opencode/agent-host.mjs'

function fixture({failRemove=false,delayed=false}={}){
  const tools=new Map(),hooks=new Map(),calls=[]
  const receipt={answer:4},schema={type:'object',properties:{answer:{type:'integer'}},required:['answer'],additionalProperties:false}
  let admit,started
  const entered=new Promise(r=>{started=r})
  const gate=new Promise(r=>{admit=r})
  const register=(key,fn)=>{hooks.set(key,fn);return {dispose:async()=>{hooks.delete(key);calls.push('dispose:'+key)}}}
  const ctx={
    tool:{transform:async fn=>{fn({get:k=>tools.get(k),add:t=>tools.set(t.name,t)});return {dispose:async()=>tools.clear()}},hook:async(k,fn)=>register(k,fn)},
    session:{
      get:async()=>({id:'parent'}),create:async()=>({id:'child',parentID:'parent'}),
      switchAgent:async()=>{},switchModel:async()=>{},hook:async(k,fn)=>register(k,fn),
      prompt:async()=>{calls.push('prompt');started();if(delayed)await gate;await hooks.get('execute.before')({sessionID:'child',tool:'structured_output'});await tools.get('structured_output').execute(receipt,{sessionID:'child'})},
      wait:async()=>{calls.push('wait')},interrupt:async()=>{calls.push('interrupt')},
      remove:async()=>{calls.push('remove');if(failRemove)throw Error('remove failed')},
      context:async()=>[{type:'user'},{type:'assistant',finish:'tool-calls',content:[{type:'tool',name:'structured_output',state:{status:'completed',input:receipt}}]},{type:'idle',outcome:'succeeded'}]
    }
  }
  const controller=new AbortController()
  return {host:createOpenCodeAgentHost(ctx),request:{childId:'logical-child',parentSessionID:'parent',label:'probe',prompt:'Return 4',outputSchema:schema,signal:controller.signal},controller,calls,tools,hooks,receipt,admit,entered}
}
test('owned session result, scoped hooks and cleanup',async()=>{
  const f=fixture(),a=await f.host.start(f.request)
  assert.equal(a.childId,'logical-child')
  assert.deepEqual(await a.result,{stopReason:'completed',structured:f.receipt})
  assert.throws(()=>f.hooks.get('execute.before')({sessionID:'other',tool:'structured_output'}))
  assert.throws(()=>f.hooks.get('execute.before')({tool:'bash'}))
  await a.dispose()
  assert.equal(f.hooks.size,0)
  assert.equal(f.tools.size,0)
  assert.ok(f.calls.includes('remove'))
})
test('abort racing admission interrupts again after admission settles',async()=>{
  const f=fixture({delayed:true}),a=await f.host.start(f.request)
  await f.entered
  f.controller.abort()
  f.admit()
  assert.equal((await a.result).stopReason,'cancelled')
  await a.dispose()
  assert.equal(f.calls.filter(x=>x==='interrupt').length,2)
  assert.ok(f.calls.lastIndexOf('interrupt')<f.calls.indexOf('remove'))
})
test('cleanup failure prevents new activation',async()=>{
  const f=fixture({failRemove:true}),a=await f.host.start(f.request)
  await a.result
  await assert.rejects(a.dispose(),/remove failed/)
  await assert.rejects(f.host.start(f.request),/cleanup unconfirmed/)
})
test('production tools are not exposed by experimental adapter',async()=>{
  const f=fixture()
  await assert.rejects(f.host.start({...f.request,allowedTools:['write']}),/not qualified/)
})
