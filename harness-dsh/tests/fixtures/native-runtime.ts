import assert from 'node:assert/strict'
import { join } from 'node:path'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as fsTools from '@deepseek-ai/dsh-tool-fs'
import LocalBash from '@deepseek-ai/dsh-bash-local'
import LocalPowerShell from '@deepseek-ai/dsh-pwsh-local'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'

export const pass={verdict:'pass',detail:'checked'}
export const output=(args)=>['structured_output',args]
// Script the public protocol directly. Planning and Testing own distinct inputs.
export const planningSteps=(tasks,scopes=[])=>[['harness_validate_plan',{tasks},scopes],output({planId:'p1'})]
export const scopeSelection=(testFiles,testTarget,buildTargets,testFramework)=>({verdict:'pass',detail:'Selected concrete fixture inputs',testFiles,testTarget,buildTargets,...(testFramework?{testFramework}:{})})

export class Script extends LlmAdapter {
  requests=0
  constructor(steps,supportsReasoning=true){super();this.steps=steps;this.supportsReasoning=supportsReasoning}
  async resolveModel(provider,id){return {provider,id,name:id,...(this.supportsReasoning?{reasoning:{efforts:[{id:'off',name:'Off'},{id:'low',name:'Low'}]}}:{})}}
  async *stream(options){
    this.requests++
    this.inspectRequest?.(options)
    if(!this.supportsReasoning)assert.equal(options.reasoningEffort,undefined,'undeclared effort must not be sent to local routes')
    const scopeTool='harness_register_testing_scope'
    const scopeCalls=new Set(options.messages.filter(message=>message.role==='assistant').flatMap(message=>message.content.filter(block=>block.type==='tool-call'&&block.name===scopeTool).map(block=>block.id)))
    const registering=scopeCalls.size===0&&this.preparationQueue?.length>0&&options.tools?.some(tool=>tool.name===scopeTool)
    const step=registering?[scopeTool,this.preparationQueue.shift()]:this.steps.shift()
    if(step?.[0]==='harness_validate_plan'&&step[2])this.preparationQueue=[...step[2]]
    if(!step)throw Error('Unexpected generation after scripted turn')
    const [name,args]=step
    if(typeof name==='function'){await name(options);return}
    if(name){
      if(name==='mcp__knowledge__knowledge_get_claim')assert.ok(!options.tools.some(tool=>tool.name===name),'unapproved MCP tool must be hidden')
      else assert.ok(options.tools.some(tool=>tool.name===name),'missing advertised tool '+name)
      yield {type:'block-start',index:0,blockType:'tool-call'}
      yield {type:'block-end',index:0,block:{type:'tool-call',id:'call-'+this.requests,name,arguments:JSON.stringify(args)}}
      yield {type:'finish',reason:{kind:'tool-calls'}}
    }else{
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'block-end',index:0,block:{type:'text',text:'done'}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
}

export async function mountRuntime(ctx,tmp){
  await mountAgentLoopTestDependencies(ctx,{workingDirectory:true})
  const harness=await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(LocalSubprocess)
  if(process.platform==='win32')await ctx.plugin(LocalPowerShell,process.env.DSH_ACCEPTANCE_PWSH_PATH?{pwshPath:process.env.DSH_ACCEPTANCE_PWSH_PATH}:undefined)
  else await ctx.plugin(LocalBash)
  await ctx.plugin(persistence,{root:join(tmp,'sessions')})
  await ctx.plugin(Subagents)
  await ctx.plugin(spawn,{providerName:'spawn'})
  await ctx.plugin(fsTools)
  return harness
}
