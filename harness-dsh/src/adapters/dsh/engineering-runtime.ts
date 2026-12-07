import type {EngineeringRuntime} from '../../contracts/engineering-runtime.ts'
import {mountEngineeringCore} from '../../core/orchestration/mount-engineering.ts'
import {createDshAgentHost} from './agent-host.ts'
import {runCheck,createTrxParser} from '../../dotnet/index.ts'
import {probeNativeSandbox} from '../../core/workspace/sandbox-preflight.ts'
import {readOnlyToolNames,commandTool,planTool,testingScopeTool,redDiagnosticTool,planAuditToolAllowed,discoveryTools} from '../../core/orchestration/role-policy.ts'
import {proposalToolAllowed} from '../../core/testing/repair-proposal.ts'
export * from '../../core/orchestration/mount-engineering.ts'
export const name='harness-dsh-engineering'
export const inject=['agents','subagents','tools','shell','llm']
// Use the actual child view, not the global catalogue. Preset contributions
// are inherited by the child, while structured_output is registered locally.
// DSH scope-local tools are not masked by inherited restrictions. Fail
// closed unless the sole visible tool is the local structured output.
export function restrictFrozenProposalTools(ctx,agent){
  agent.ctx.tools.restrict({allow:[]})
  const names=ctx.tools.definitions(agent).map(t=>t.name)
  if(names.length!==1||!proposalToolAllowed(names[0]))throw Error('frozen proposal agent exposes unexpected tools')
}
export function restrictReadOnlyTools(ctx,agent,trustedReads,allowCheck=false,allowWrite=false,focused=false,localOnly=false,allowPlan=false,allowTestingScope=false,allowedNames=null,allowRedDiagnostic=false){
  const before=ctx.tools.definitions(agent)
  const allow=readOnlyToolNames(before,trustedReads,allowCheck,allowWrite,localOnly,allowPlan,allowTestingScope,allowRedDiagnostic).filter(n=>(!focused||['read','write','edit',commandTool].includes(n))&&(!allowedNames||allowedNames(n)))
  const scope=agent.ctx.tools
  try{scope.restrict({allow})}catch(error){
    if(!String(error).includes('tools.restrict() names unknown global tool'))throw error
    // Locally registered tools are exempt from the inherited mask. Only on
    // this compatibility path identify them using reversible public restrictions.
    const inherited=allow.filter(name=>{
      try{const undo=scope.restrict({deny:[name]});undo();return true}
      catch(e){if(String(e).includes('tools.restrict() names unknown global tool'))return false;throw e}
    })
    scope.restrict({allow:inherited})
  }
  const after=new Set(ctx.tools.definitions(agent).map(t=>t.name))
  for(const name of [...allow,...before.filter(t=>t.name==='structured_output').map(t=>t.name)]){
    if(!after.has(name))throw Error('read-only tool visibility lost required tool: '+name)
  }
  for(const name of [...(allowWrite?[]:['write','edit']),...(allowCheck?[]:[commandTool]),...(allowPlan?[]:[planTool]),...(allowTestingScope?[]:[testingScopeTool]),...(allowRedDiagnostic?[]:[redDiagnosticTool]),'apply_patch','bash','pwsh','shell'])if(after.has(name))throw Error('role preset exposes a scope-local tool that cannot be masked: '+name)
  if(localOnly&&[...after].some(name=>name.startsWith('mcp__')||trustedReads.has(name)||discoveryTools.has(name)))throw Error('planning correction exposes a scope-local external discovery tool')
}
// Plan audit is read-only, not a frozen replacement proposal. Use the
// same visibility/guard allowlist; never expose shell, writes or MCP.
export function restrictPlanAuditTools(ctx,agent){
  restrictReadOnlyTools(ctx,agent,new Set(),false,false,false,true,false,false,planAuditToolAllowed)
  const names=ctx.tools.definitions(agent).map(t=>t.name)
  if(!names.includes('structured_output')||names.some(n=>!planAuditToolAllowed(n)))throw Error('plan audit exposes unexpected tools or lacks structured_output')
}
// Only tools denied to ALL managed roles are hidden at root: inherited masks
// must not remove write/edit needed by Coding and Testing. Local-tool mask
// failures must not interfere with the other tool or with the execution guard.
export function registerRootRoutingSection(agent){
  // Native DSH system-prompt section, scoped to the root's own session.
  // Older deployments need not expose the service; the execution guard is
  // still authoritative. Never add root instructions to delegated prompts.
  const sid=sessionId(agent)
  if(!sid||typeof agent.ctx?.systemPrompt?.section!=='function')return undefined
  const undo=agent.ctx.systemPrompt.section({name:'harness-dsh:root-routing',order:10210,interpolate:false,
    text:context=>String(context.session?.id??'')===sid?'For direct software changes in this workspace, your FIRST tool call must be harness_run with an empty object. Planning will inspect the repository. Do not read, glob, grep, run shell commands or delegate before harness_run. Report its exact Host result and stop; never attempt a fix after a terminal result. Approval and clarification require the exact Host continuation command. Read-only questions may use normal reads.':''})
  return typeof undo==='function'?undo:()=>{}
}
export function concludeRootIfSupported(exec,status,enabled=true){
  if(!enabled||!['completed','blocked'].includes(status))return 'disabled-or-nonterminal'
  if(typeof exec.concludeTurn!=='function')return 'native-unavailable'
  try{exec.concludeTurn();return 'native-requested'}catch{return 'native-request-failed'}
}
export function maskRootAgentTools(ctx,agent){
  const undos=[]
  for(const name of ['list_agents','todo_write','bash','pwsh','shell','run_code','apply_patch']){
    try{
      if(!ctx.tools.definitions(agent).some(d=>d.name===name))continue
      const undo=agent.ctx.tools.restrict({deny:[name]})
      if(!ctx.tools.definitions(agent).some(d=>d.name===name)){if(typeof undo==='function')undos.push(undo)}
      else if(typeof undo==='function')undo()
    }catch{}
  }
  return undos.length?()=>{for(const undo of undos.reverse())try{undo()}catch{}}:undefined
}
// Resolve the exact live parent route, matching DSH child-agent inheritance.
// An absent off capability is not a provider error and must not block work.
// Metadata resolution is not an LLM generation or a trial child activation.
export async function childReasoningOptions(ctx,parent,mode,signal){
  if(mode==='inherit')return {}
  const route=parent.session.requestHeader?.()?.config??parent.options
  if(!route?.provider||!route?.model||typeof ctx.llm?.resolveModelInfo!=='function')return {}
  const info=await ctx.llm.resolveModelInfo(route.provider,route.model,signal)
  return info.reasoning?.efforts?.some(e=>e.id==='off')?{agentOptions:{reasoningEffort:'off'}}:{}
}

function sessionId(agent){return String(agent?.session?.id??'')}

// DSH is the only layer aware of Cordis services, native tool renderers and
// native activation identity. No TDD rules or run orchestration are duplicated.
export function createDshEngineeringRuntime(ctx):EngineeringRuntime{
  const agentHost=createDshAgentHost(ctx)
  return {
    sessionId,
    sessionEvents:agent=>agent.session.snapshotEvents(),
    agentEvents:agent=>agent?.session?.ownEvents?.()??agent?.session?.snapshotEvents?.()??[],
    owns:agent=>!!agent&&ctx.agents.get(agent.id)===agent,
    cwd:agent=>agent?.session&&(ctx.get?.('workingDirectory')?.get(agent.session)??agent.session.header?.cwd),
    isRoot:agent=>ctx.subagents.rootOf(agent)===agent,
    getAgent:id=>ctx.agents.get(id),
    maskTerminal:agent=>agent.ctx?.tools?.restrict({allow:[]}),
    registerRootRouting:registerRootRoutingSection,
    maskRootTools:agent=>maskRootAgentTools(ctx,agent),
    restrictFrozenProposal:agent=>restrictFrozenProposalTools(ctx,agent),
    restrictPlanAudit:agent=>restrictPlanAuditTools(ctx,agent),
    restrictReadOnly:(agent,...args)=>restrictReadOnlyTools(ctx,agent,...args),
    onSessionEvent:fn=>ctx.on('session/event',fn),
    onAgentCreated:fn=>ctx.on('agent/created',fn),
    guardTool:fn=>ctx.effect(()=>ctx.tools.guard(fn)),
    aroundTool:fn=>ctx.on('tools/execute',fn),
    onAssistantFrame:fn=>ctx.on('agent/assistant-stream',fn),
    onToolResult:fn=>ctx.on('tools/result',fn),
    registerTool:(definition,options)=>ctx.effect(()=>ctx.tools.register({
      name:definition.name,description:definition.description,parameters:definition.parameters,
      output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:definition.render?definition.render(JSON.parse(value)):value}]},
      execute:definition.execute
    },options)),
    setWriteAuthorizer:()=>{}, // native guard and sandbox already own mutation admission
    onSessionDisposed:fn=>ctx.on('session/disposed',fn),
    onDispose:fn=>ctx.effect(()=>fn),
    runCheck:(...args)=>runCheck(ctx,...args),
    preflight:(...args)=>probeNativeSandbox(ctx,...args),
    startAgent:request=>agentHost.start(request),
    reasoningEffort:async(...args)=>(await childReasoningOptions(ctx,...args)).agentOptions?.reasoningEffort,
    canConcludeTurn:exec=>typeof exec.concludeTurn==='function',
    concludeRoot:concludeRootIfSupported
  }
}
export function mountEngineering(ctx,config,libs,xml){
  return mountEngineeringCore(createDshEngineeringRuntime(ctx),config,libs,xml)
}
export async function apply(ctx,config){
  const [v,e,s,xml]=await Promise.all([import('@bpc-oss/dsh-verification'),import('@bpc-oss/dsh-evidence'),import('stalegreen'),import('fast-xml-parser')])
  // Prefer the runtime's actual wire-schema validator when exported. Do
  // not import an additional package or weaken the local fallback on older hosts.
  let schemaValidator
  try{
    const tools=await import('@deepseek-ai/dsh-tools')
    if(typeof tools.assertSupportedJsonSchema==='function')schemaValidator=tools.assertSupportedJsonSchema
  }catch(error){console.warn('[harness-dsh] native schema validator unavailable: '+String(error).slice(0,300))}
  console.log('[harness-dsh] schema preflight: '+(schemaValidator?'native DSH':'local compatibility fallback'))
  mountEngineering(ctx,config,{v,e,s,schemaValidator},createTrxParser(xml))
}
