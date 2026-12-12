// Explicit local live qualification; not part of npm test. No custom JSON-RPC transport.
import {readFileSync,realpathSync} from 'node:fs'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'

const [workspace,home,patch,assignment,provider,model,dshBin]=process.argv.slice(2)
if(!workspace||!home||!patch||!assignment||!provider||!model)throw Error('Usage: node tests/qualification/qualify-sdk.mjs <disposable-workspace> <isolated-dsh-home> <sdk-patch> <assignment.md> <local-provider> <model> [dsh-cli-module]')
const {DeepSeekHarness}=await import('@deepseek-ai/dsh-sdk-client')
const {default:pkg}=await import('@deepseek-ai/dsh-sdk-client/package.json',{with:{type:'json'}})
assert.equal(pkg.version,'0.3.0-alpha.1','qualify the pinned DSH SDK')
const harness=new DeepSeekHarness({profile:'sdk-preset',cwd:realpathSync(workspace),dshHome:resolve(home),patches:[resolve(patch)],provider,model,env:{...process.env,DSH_TELEMETRY_MODE:'DISABLED'},...(dshBin?{dshBin:resolve(dshBin)}:{})})
try{
  const run=await harness.run(readFileSync(assignment,'utf8'))
  const calls=run.events.filter(e=>e.type==='tool/call'&&e.data?.name==='harness_run')
  assert.equal(calls.length,1,'expected exactly one authoritative Harness invocation')
  const call=calls[0]
  const event=run.events.find(e=>e.type==='tool/result'&&e.seq>call.seq&&e.data?.turn===call.data.turn&&e.data?.message?.toolCallId===call.data.callId&&e.data.message.source?.kind==='tool'&&e.data.message.source.callId===call.data.callId)
  assert.ok(event,'no corresponding native Host tool result')
  const result=JSON.parse(event.data.message.content.filter(b=>b.type==='text').map(b=>b.text).join('\n'))
  assert.equal(result.status,'completed',String(result.reason??'Harness did not complete'))
  assert.notEqual(run.finishReason,'error','SDK activity failed')
  console.log(JSON.stringify({status:'completed',sessionId:run.sessionId,runId:result.runId,finishReason:run.finishReason},null,2))
}finally{await harness.close()}
