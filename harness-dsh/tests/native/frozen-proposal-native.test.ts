import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Context} from '@deepseek-ai/cordis'
import {mountAgentLoopTestDependencies,mountAgentLoopTestHarness} from '@deepseek-ai/dsh-agent-loop-testkit'
import {LlmAdapter} from '@deepseek-ai/dsh-llm'
import {createScope} from '@deepseek-ai/dsh-scope'
import {defineTool} from '@deepseek-ai/dsh-tools'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as openai from '@deepseek-ai/dsh-llm-pi-ai'
import {restrictFrozenProposalTools,rolePrompt} from '../../src/engineering.ts'
import {frozenProposalMode,frozenProposalSchema} from '../../src/core/testing/repair-proposal.ts'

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

const scope={path:'Tests/SubtractionTests.cs',criterionIds:['subtract'],testIdentities:['SubtractionTests.Difference']}
const frozenSource='[Test] public void Difference() => Assert.That(Subtract(5, 3), Is.EqualTo(8));'
const correction={...scope,verdict:'pass',detail:'5 minus 3 is 2',replacement:frozenSource.replace('EqualTo(8)','EqualTo(2)'),expectedRed:'The original stub fails the corrected test',expectedGreen:'Subtraction returns 2'}
class ScriptedProposal extends LlmAdapter{
  async resolveModel(provider,id){return {provider,id,name:id}}
  async *stream(options){
    assert.deepEqual(options.tools.map(tool=>tool.name),['structured_output'])
    yield {type:'block-start',index:0,blockType:'tool-call'}
    yield {type:'block-end',index:0,block:{type:'tool-call',id:'repair-response',name:'structured_output',arguments:JSON.stringify(correction)}}
    yield {type:'finish',reason:{kind:'tool-calls'}}
  }
}

const localModel=process.env.DSH_LOCAL_PROPOSAL_MODEL
for(const provider of ['deterministic','local-model'])test('native DSH Testing child generates a scoped proposal with '+provider,{timeout:90000,skip:provider==='local-model'&&!localModel},async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-native-proposal-')),ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(root,{recursive:true,force:true})}})
  await mountAgentLoopTestDependencies(ctx,{workingDirectory:true})
  const harness=await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(persistence,{root:join(root,'sessions')})
  await ctx.plugin(Subagents)
  await ctx.plugin(spawn,{providerName:'spawn'})
  const model=provider==='deterministic'?'script':localModel
  if(provider==='deterministic')ctx.llm.registerAdapter([provider],new ScriptedProposal())
  else {
    const name='DSH_LOCAL_PROPOSAL_FIXTURE_KEY',old=process.env[name]
    process.env[name]='local-fixture'
    t.after(()=>{if(old===undefined)delete process.env[name];else process.env[name]=old})
    await ctx.plugin(openai,{providers:{[provider]:{
      api:'openai-completions',baseURL:'http://127.0.0.1:11434/v1',apiKeyEnv:name,timeoutMs:45000,
      models:[{id:model,contextWindow:8192,maxTokens:1024,compat:{chatTemplateKwargs:{enable_thinking:false}}}]
    }}})
  }
  const parent=await harness.create('proposal-parent',{provider,model},{cwd:root})
  const childId=randomUUID(),seen=[],outcomes=[]
  ctx.on('agent/created',({agent})=>{if(agent.id===childId)restrictFrozenProposalTools(ctx,agent)})
  ctx.on('subagent/start',info=>{if(info.id===childId)seen.push(info)})
  ctx.on('tools/result',(exec,result)=>{if(exec.agent?.id===childId)outcomes.push([exec.name,result.isError])})
  const input={scope,requirements:[{id:'subtract',desc:'Subtract(a, b) returns a - b'}],frozenSource,
    testContract:{expectedFailures:scope.testIdentities},
    diagnosis:{classification:'test-defect',detail:'Independent verification confirmed that the required value is 2 for (5, 3). Correct only the expected literal from 8 to 2.'},
    actualRedFailures:{failed:1,category:'NotImplementedException'},
    actualGreenFailures:{failed:1,failures:[{identity:scope.testIdentities[0],expected:8,actual:2}]}}
  const activation=await ctx.subagents.startActivation({
    provider:'spawn',childId,parent,cwd:root,label:'Testing frozen subtraction contract',delivery:'caller',maxDepth:1,signal:t.signal,
    prompt:[{type:'text',text:rolePrompt('testing',frozenProposalMode)+'\n'+JSON.stringify(input)}],
    outputSchema:frozenProposalSchema
  })
  try{
    const result=await activation.result
    assert.equal(seen.length,1)
    assert.equal(result.stopReason,'completed')
    t.diagnostic(JSON.stringify({provider,model,childId,tools:outcomes,verdict:result.structured.verdict,detail:result.structured.detail,candidateHash:createHash('sha256').update(result.structured.replacement).digest('hex'),scope:'source proposal only',security:'security-unqualified'}))
    assert.ok(outcomes.length<=(provider==='deterministic'?1:3))
    assert.ok(outcomes.every(([name])=>name==='structured_output'))
    assert.deepEqual(outcomes.filter(([,error])=>!error),[['structured_output',false]])
    assert.equal(result.structured.verdict,'pass')
    for(const key of Object.keys(scope))assert.deepEqual(result.structured[key],scope[key])
    assert.equal(result.structured.replacement.trim(),correction.replacement)
  }finally{
    await activation.dispose()
  }
  assert.equal(ctx.agents.get(childId),undefined)
})
