import {existsSync,lstatSync,realpathSync,mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join,relative} from 'node:path'
import {executeWindowsJob,windowsJobSupervisor,shellPathArgument as quote,WindowsJobCleanupError} from '../../dotnet/process/windows-job.ts'
import type {EngineeringRuntime} from '../../contracts/engineering-runtime.ts'
import {mountEngineeringCore} from '../../core/orchestration/mount-engineering.ts'
import {createDshAgentHost} from './agent-host.ts'
import {runCheck,createTrxParser} from '../../dotnet/index.ts'
import {probeNativeSandbox} from '../../core/workspace/sandbox-preflight.ts'
import {readOnlyToolNames,commandTool,redDiagnosticTool,planAuditToolAllowed} from '../../core/orchestration/role-policy.ts'
export * from '../../core/orchestration/mount-engineering.ts'
export const name='harness-dsh-engineering'
export const inject=['agents','subagents','tools','shell','llm']
export function restrictReadOnlyTools(ctx,agent,trustedReads,allowCheck=false,allowWrite=false,focused=false,localOnly=false,allowPlan=false,allowTestingScope=false,allowedNames=null,allowRedDiagnostic=false){
  const before=ctx.tools.getAll(agent)
  // The root PTC registry replaces all direct tools, including the Host's
  // structured_output. A role cannot safely run with that composition.
  if(before.some(t=>t.name==='run_code')&&!before.some(t=>t.name==='structured_output'))throw Error('Managed Harness roles require the native tool registry, not the PTC root')
  const allow=readOnlyToolNames(before,trustedReads,allowCheck,allowWrite,localOnly,allowPlan,allowTestingScope,allowRedDiagnostic).filter(n=>(!focused||['read','write','edit',commandTool,redDiagnosticTool].includes(n))&&(!allowedNames||allowedNames(n)))
  const scope=agent.ctx.tools
  try{scope.restrict({allow})}catch(error){
    const unknown=/tools\.restrict\(\) names unknown inherited tool/
    if(!unknown.test(String(error)))throw error
    // Locally registered tools are exempt from the inherited mask. Only on
    // this fallback identify them using reversible public restrictions.
    const inherited=allow.filter(name=>{
      // 0.3 permits denying unknown names; only allow validates inheritance.
      try{const undo=scope.restrict({allow:[name]});undo();return true}
      catch(e){if(unknown.test(String(e)))return false;throw e}
    })
    scope.restrict({allow:inherited})
  }
  const after=new Set(ctx.tools.getAll(agent).map(t=>t.name))
  const expected=new Set([...allow,...before.filter(t=>t.name==='structured_output').map(t=>t.name)])
  for(const name of expected)if(!after.has(name))throw Error('read-only tool visibility lost required tool: '+name)
  for(const name of after)if(!expected.has(name))throw Error('role preset exposes a scope-local tool that cannot be masked: '+name)
}
// Plan audit is read-only. Use the
// same visibility/guard allowlist; never expose shell, writes or MCP.
export function restrictPlanAuditTools(ctx,agent){
  restrictReadOnlyTools(ctx,agent,new Set(),false,false,false,true,false,false,planAuditToolAllowed)
  const names=ctx.tools.getAll(agent).map(t=>t.name)
  if(!names.includes('structured_output')||names.some(n=>!planAuditToolAllowed(n)))throw Error('plan audit exposes unexpected tools or lacks structured_output')
}
// Only tools denied to ALL managed roles are hidden at root: inherited masks
// must not remove write/edit needed by Coding and Testing. Local-tool mask
// failures must not interfere with the other tool or with the execution guard.
export function registerRootRoutingSection(agent){
  // Native DSH system-prompt section, scoped to the root's own session.
  // The execution guard remains authoritative even in a minimal composition.
  // Never add root instructions to delegated prompts.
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
      if(!ctx.tools.getAll(agent).some(d=>d.name===name))continue
      const undo=agent.ctx.tools.restrict({deny:[name]})
      if(!ctx.tools.getAll(agent).some(d=>d.name===name)){if(typeof undo==='function')undos.push(undo)}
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
  let info
  try{info=await ctx.llm.resolveModelInfo(route.provider,route.model,signal)}
  catch(error){signal?.throwIfAborted();if(mode==='recovery')return {};throw error}
  const supported=info.reasoning?.efforts??[]
  if(mode==='recovery'){
    // The provider's advertised efforts are authoritative. Never increase an
    // explicit effort or invent support; leave the route alone if unavailable.
    const order=['off','minimal','low','medium','high','xhigh']
    const current=order.indexOf(route.reasoningEffort)
    const candidates=route.reasoningEffort&&current<0?['off']:order.slice(0,current<0?3:Math.min(3,current+1))
    const effort=candidates.find(id=>supported.some(e=>e.id===id))
    return effort?{agentOptions:{reasoningEffort:effort}}:{}
  }
  return supported.some(e=>e.id==='off')?{agentOptions:{reasoningEffort:'off'}}:{}
}

function sessionId(agent){return String(agent?.session?.id??'')}

// Trusted fixed invocation, not an agent tool. Reuse the native shell policy
// and on Windows the same process-tree supervisor as SDK checks.
export async function nativeKnowledgeDiscovery(ctx,agent,root,python,signal,timeoutMs,options:{when:'before'|'after',payload?:unknown}={when:'before'}){
  signal.throwIfAborted()
  const base=join(root,'.knowledge')
  if(!existsSync(join(base,'store.sqlite3')))return {ok:true,state:'SKIPPED',reason:'knowledge-store-absent'}
  const policy=ctx.shell.sandboxMode===undefined?undefined:(ctx.get?ctx.get('sandboxPolicy'):ctx.sandboxPolicy)?.resolve({session:agent.session})
  if(ctx.shell.sandboxMode!==undefined&&!policy)throw Error('native sandbox policy missing for Knowledge Discovery')
  const when=options.when??'before'
  if(!['before','after'].includes(when))throw Error('invalid Knowledge stage')
  if(when==='after'&&options.payload===undefined)throw Error('Knowledge learning input missing')
  let args=' -I -B -X utf8 -m knowledge.core.cli '+(when==='before'?'scan':'memory-learn')+' --root '+quote(root)+(when==='before'?' --automatic --max-files 100':'')
  const windows=process.platform==='win32'
  let command,controlDir,retain=false
  try{
    if(windows||options.payload!==undefined){
      const tmp=join(base,'tmp')
      for(const path of [base,tmp]){
        if(path===tmp)try{mkdirSync(tmp)}catch(error){if(error.code!=='EEXIST')throw error}
        const stat=lstatSync(path)
        if(!stat.isDirectory()||stat.isSymbolicLink()||relative(path,realpathSync.native(path))!=='')throw Error('unsafe Knowledge scratch directory')
      }
      controlDir=mkdtempSync(join(tmp,'knowledge-job-'))
      if(options.payload!==undefined){
        const body=JSON.stringify(options.payload)
        if(Buffer.byteLength(body,'utf8')>65536)throw Error('Knowledge input exceeds bound')
        const input=join(controlDir,'input.json')
        writeFileSync(input,body,{encoding:'utf8',flag:'wx',mode:0o600})
        args+=' --input '+quote(input)
      }
    }
    command=quote(python)+args
    if(windows){
      const helper=windowsJobSupervisor()
      command='[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & '+quote(helper)+' '+quote(controlDir)+' $PID '+quote(python)+args+'; exit $LASTEXITCODE'
    }
    const request={command,workdir:root,timeoutMs,signal,stdoutMaxBytes:64*1024,...(policy?{sandboxPolicy:policy}:{})}
    const result=windows?await executeWindowsJob(ctx.shell,request,controlDir):await (await ctx.shell.execute(ctx.shell.resolve(request))).result()
    signal.throwIfAborted()
    if(result.timedOut)throw Error('Knowledge Discovery timeout ('+timeoutMs+' ms)')
    if(result.aborted||result.signal||result.jobFailure||result.sandbox?.denied||result.sandbox?.runnerFailed||result.stdout?.truncated)throw Error('Knowledge Discovery did not confirm normal completion')
    let value
    try{value=JSON.parse(String(result.stdout?.text??'').replace(/^\uFEFF/,'').trim())}catch{}
    if(result.exitCode!==0||value?.ok!==true||!['SKIPPED','COMPLETED','COMPLETED_WITH_GAPS'].includes(value.state))throw Error('Knowledge Discovery failed: '+String(value?.error??result.stderr?.text??'invalid result').slice(0,1200))
    return value
  }catch(error){retain=error instanceof WindowsJobCleanupError;throw error}
  finally{if(controlDir&&!retain)rmSync(controlDir,{recursive:true,force:true})}
}

// DSH is the only layer aware of Cordis services, native tool renderers and
// native activation identity. No TDD rules or run orchestration are duplicated.
export function createDshEngineeringRuntime(ctx):EngineeringRuntime{
  const agentHost=createDshAgentHost(ctx)
  return {
    sessionId,
    sessionEvents:agent=>agent.session.snapshotEvents(),
    agentEvents:agent=>agent?.session?.ownEvents?.()??agent?.session?.snapshotEvents?.()??[],
    // DSH's own occupancy projection includes cache and signed surface
    // changes (including compaction); never sum input usage across requests.
    agentContext:agent=>{
      if(!agent?.session)return undefined
      const pressure=ctx.get?.('sessionProjections')?.getProjections(agent.session,['contextPressure'])?.values?.contextPressure
      const contextWindow=pressure?.contextWindow
      // Before the first provider sample use DSH's native measurement once
      // per attempt boundary, not a separate tokenizer or a per-delta replay.
      const tokens=pressure?.projectedTokens??ctx.get?.('tokenMeter')?.measure(agent.session)?.totalTokens
      return {tokens,contextWindow}
    },
    agentStats:agent=>{
      if(!agent?.session)return undefined
      const stats=ctx.get?.('sessionProjections')?.getProjections(agent.session,['sessionStats'])?.values?.sessionStats
      if(!stats)return undefined
      return Object.fromEntries(['turns','steps','llmMs','toolMs','ttftMs','ttftSteps','decodeMs','decodeTokens'].filter(k=>Number.isFinite(stats[k])&&stats[k]>=0).map(k=>[k,stats[k]]))
    },
    owns:agent=>!!agent&&ctx.agents.get(agent.id)===agent,
    cwd:agent=>agent?.session&&(ctx.get?.('workingDirectory')?.get(agent.session)??agent.session.header?.cwd),
    isRoot:agent=>ctx.subagents.rootOf(agent)===agent,
    getAgent:id=>ctx.agents.get(id),
    maskTerminal:agent=>agent.ctx?.tools?.restrict({allow:[]}),
    registerRootRouting:registerRootRoutingSection,
    maskRootTools:agent=>maskRootAgentTools(ctx,agent),
    restrictPlanAudit:agent=>restrictPlanAuditTools(ctx,agent),
    restrictReadOnly:(agent,...args)=>restrictReadOnlyTools(ctx,agent,...args),
    onSessionEvent:fn=>ctx.on('session/event',fn),
    onAgentCreated:fn=>ctx.on('agent/created',fn),
    guardTool:fn=>ctx.effect(()=>ctx.tools.guard(fn)),
    aroundTool:fn=>ctx.on('tools/execute',fn),
    knowledgeNative:agent=>[...(ctx.tools.getAll?.()??[]),...(ctx.tools.getAll?.(agent)??[])].some(tool=>tool.name==='mcp__knowledge__knowledge_context'&&tool.description?.startsWith('[knowledge-native-v1]')),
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
    knowledgeDiscovery:(...args)=>nativeKnowledgeDiscovery(ctx,...args),
    confirmWorkspaceChange:async(call,reason,signal)=>{
      const approval=ctx.get?.('approval')??ctx.approval
      if(typeof approval?.request!=='function')return 'unavailable'
      return await approval.request({agent:call.agent,toolName:call.name,callId:call.callId,reason,signal})
    },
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
  const [v,e,s,xml,{assertSupportedJsonSchema:schemaValidator}]=await Promise.all([import('@bpc-oss/dsh-verification'),import('@bpc-oss/dsh-evidence'),import('stalegreen'),import('fast-xml-parser'),import('@deepseek-ai/dsh-tools')])
  if(typeof schemaValidator!=='function')throw Error('DSH 0.3 native schema validator unavailable')
  // Native spill-policy leaves explicit accepted values alone. Resume and SDK read
  // the durable Host JSON, so keep this one result intact. Never override a
  // downstream block, replacement, error or cancellation.
  ctx.on('tools/post-execute',async(exec,result,next)=>{
    const decision=await next()
    if(exec.name==='harness_run'&&exec.definition?.execute&&decision.kind==='accept'&&!result.isError&&typeof result.value==='string'&&!Object.hasOwn(decision,'value')&&!Object.hasOwn(decision,'content'))return {...decision,value:result.value}
    return decision
  })
  mountEngineering(ctx,config,{v,e,s,schemaValidator},createTrxParser(xml))
}
