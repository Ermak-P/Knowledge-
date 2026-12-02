import assert from 'node:assert/strict'
import {test} from 'node:test'
import {Context} from '@deepseek-ai/cordis'
import {mountAgentLoopTestDependencies} from '@deepseek-ai/dsh-agent-loop-testkit'
import {createScope} from '@deepseek-ai/dsh-scope'
import {defineTool} from '@deepseek-ai/dsh-tools'
import {restrictFrozenProposalTools} from '../src/engineering.ts'

test('native DSH frozen proposal has only local structured output and leaves other scopes unchanged',async t=>{
  const ctx=new Context();t.after(()=>ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  let scopedCtx
  await ctx.plugin({inject:['tools'],apply(c){scopedCtx=c}})
  const preset={},agent={}
  const parentScope=createScope(scopedCtx,preset),childScope=createScope(scopedCtx,agent,{parent:preset})
  agent.ctx=childScope.ctx
  const tool=name=>defineTool({name,description:'fixture '+name,parameters:{},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(){return 'ok'}})
  ctx.tools.register(tool('mcp__knowledge__knowledge_context'))
  for(const name of ['read','grep','glob','write','edit','pwsh','harness_run_check'])parentScope.ctx.tools.register(tool(name))
  childScope.ctx.tools.register(tool('structured_output'))
  restrictFrozenProposalTools(ctx,agent)
  assert.deepEqual(ctx.tools.definitions(agent).map(t=>t.name),['structured_output'])
  assert.ok(ctx.tools.definitions(preset).some(t=>t.name==='write'))
  const unsafe={},unsafeScope=createScope(scopedCtx,unsafe,{parent:preset});unsafe.ctx=unsafeScope.ctx
  unsafeScope.ctx.tools.register(tool('structured_output'))
  unsafeScope.ctx.tools.register(tool('write'))
  assert.throws(()=>restrictFrozenProposalTools(ctx,unsafe),/unexpected tools/)
  await unsafeScope.dispose();await childScope.dispose();await parentScope.dispose()
})
