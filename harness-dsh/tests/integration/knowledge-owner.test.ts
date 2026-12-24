import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {installEngineeringObservers} from '../../src/core/orchestration/engineering-observers.ts'
import {knowledgeWriteOwner} from '../../src/core/orchestration/config.ts'

test('native Knowledge is the sole Discovery/Learning owner even with legacy Python configured',()=>{
  assert.equal(knowledgeWriteOwner('auto',true,'python'),'standalone')
  assert.equal(knowledgeWriteOwner('harness',true,'python'),'standalone')
  assert.equal(knowledgeWriteOwner('auto',false,'python'),'harness')
  assert.equal(knowledgeWriteOwner('standalone',false,'python'),'none')
  assert.equal(knowledgeWriteOwner('auto',false,undefined),'none')
})

function fixture(native){
  let middleware
  const run={signal:new AbortController().signal}, assignment={run}
  installEngineeringObservers({runtime:{aroundTool(fn){middleware=fn},onAssistantFrame(){},onToolResult(){},knowledgeNative:()=>native},
    assignment:()=>assignment,knowledgeReadTimeoutMs:10,log(){}})
  const execute=async fn=>{
    const exec={agent:{id:'agent'},name:'mcp__knowledge__knowledge_context',signal:new AbortController().signal}
    return middleware(exec,()=>fn(exec.signal))
  }
  return {run,execute}
}

test('native maintenance is not killed by the optional external MCP read deadline',async()=>{
  const f=fixture(true)
  const progress={isError:false,content:[{type:'text',text:'{"maintenance":{"reason":"update-in-progress","operation_id":"fixture"}}'}]}
  const [a,b]=await Promise.all([f.execute(async signal=>{await delay(40);signal.throwIfAborted();return progress}),
    f.execute(async signal=>{await delay(40);signal.throwIfAborted();return progress})])
  assert.deepEqual(a,progress);assert.deepEqual(b,progress)
  assert.equal(f.run.knowledgeUnavailable,undefined)
})

test('native transport failure has a bounded circuit; completed read resets it',async()=>{
  const f=fixture(true), failure={isError:true,error:{message:'spawn Python ENOENT'}}
  await f.execute(()=>Promise.resolve(failure))
  assert.equal(f.run.knowledgeUnavailable,undefined)
  await f.execute(()=>Promise.resolve({isError:false}))
  await f.execute(()=>Promise.resolve(failure))
  assert.equal(f.run.knowledgeUnavailable,undefined)
  await f.execute(()=>Promise.resolve(failure))
  assert.equal(f.run.knowledgeUnavailable,true)
  let called=false
  await f.execute(()=>{called=true;return Promise.resolve({isError:false})})
  assert.equal(called,false)
})

test('external MCP deadline remains enforced',async()=>{
  const f=fixture(false)
  const result=await f.execute(async signal=>{await delay(40);signal.throwIfAborted();return {isError:false}})
  assert.equal(result.isError,true);assert.equal(f.run.knowledgeUnavailable,true)
})
