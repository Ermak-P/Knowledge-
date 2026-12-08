import test from 'node:test'
import assert from 'node:assert/strict'
import {assertStructuredValue} from '../../src/contracts/structured-result.mjs'
import {inspectOpenCodeResult} from '../../src/adapters/opencode/session-result.mjs'

const schema={"type":"object","properties":{"verdict":{"type":"string","enum":["pass","blocked"]},"detail":{"type":"string"}},"required":["verdict","detail"],"additionalProperties":false}
const good={"verdict":"pass","detail":"ok"}
const msg=[{"type":"user"},{"type":"assistant","finish":"tool-calls","content":[{"type":"tool","name":"structured_output","state":{"status":"completed","input":{"verdict":"pass","detail":"ok"}}}]},{"type":"assistant","finish":"stop","content":[{"type":"text","text":"done"}]},{"type":"idle","outcome":"succeeded"}]
test('structured result validates exact keys, required and enum',()=>{
  assert.doesNotThrow(()=>assertStructuredValue(schema,good))
  for(const bad of [{verdict:'no',detail:'x'},{verdict:'pass'},{verdict:'pass',detail:5},{verdict:'pass',detail:'ok',other:1}])assert.throws(()=>assertStructuredValue(schema,bad))
})
test('successful idle requires a matching persisted receipt',()=>{
  assert.deepEqual(inspectOpenCodeResult(msg,good),{stopReason:'completed',structured:good})
  for(const receipt of [null,{verdict:'pass',detail:'forged'}])assert.equal(inspectOpenCodeResult(msg,receipt).stopReason,'error')
})
test('provider error and false succeeded are rejected',()=>{
  assert.equal(inspectOpenCodeResult([...msg.slice(0,-1),{type:'assistant',error:{message:'provider failure'},content:[]},msg.at(-1)],good).stopReason,'error')
  assert.equal(inspectOpenCodeResult([...msg.slice(0,-1),{type:'idle',outcome:'failed'}],good).stopReason,'error')
})
test('tool activity after a submitted result is rejected',()=>{
  assert.equal(inspectOpenCodeResult([...msg.slice(0,-1),{type:'assistant',content:[{type:'tool',name:'bash',state:{status:'completed'}}]},msg.at(-1)],good).stopReason,'error')
})
test('unsupported nested schemas are rejected even when not visited',()=>{
  assert.throws(()=>assertStructuredValue({type:'object',properties:{unused:{pattern:'x'}}},{}))
  assert.throws(()=>assertStructuredValue({oneOf:[{type:'string'},{pattern:'x'}]},'ok'))
})
test('unexpected tool before receipt is rejected',()=>{
  assert.equal(inspectOpenCodeResult([msg[0],{type:'assistant',content:[{type:'tool',name:'bash',state:{status:'completed'}}]},...msg.slice(1)],good).stopReason,'error')
})
