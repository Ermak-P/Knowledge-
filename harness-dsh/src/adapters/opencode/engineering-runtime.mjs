import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createGuardedToolRegistry } from '../../contracts/tool-registry.mjs'
import { assertStructuredSchema } from '../../contracts/structured-result.mjs'
import { readOnlyToolNames,commandTool,planAuditToolAllowed } from '../../core/orchestration/role-policy.ts'
import { workspaceTools } from '../../core/workspace/workspace-tools.ts'
import { handoffJournal } from '../../core/ui/handoff-state.ts'
import { runCheck } from '../../dotnet/index.ts'
import { createLocalCheckShell } from './local-check-shell.mjs'
import { handoffProgress } from './handoff-view.mjs'
import { inspectOpenCodeResult } from './session-result.mjs'
import { projectSessionEvents,projectAssistantFrame,physicalName,logicalName } from './session-events.mjs'

const rootTools=['read','glob','grep','harness_run']
const stop=()=>{}
function cleanupError(error){const e=Error('OpenCode activation cleanup unconfirmed: '+String(error));e.cleanupUnconfirmed=true;return e}

// The sole platform-specific composition. The core registers all five Harness
// tools and supplies the same guard, middleware and settled-result observer.
export function createOpenCodeEngineeringRuntime(ctx,config,{makeWorkspaceTools=workspaceTools,check=runCheck,makeShell=createLocalCheckShell}={}){
  const root=realpathSync.native(config.workspace)
  if(realpathSync.native(ctx.location.directory)!==root)throw Error('OpenCode plugin must be loaded at the exact Harness repository root')
  const projectID=ctx.location.project.id
  if(config.trustedLocalExecution!==true)throw Error('OpenCode requires explicit trustedLocalExecution:true; native DSH sandbox is not available')
  if(config.readOnlyTools?.length)throw Error('OpenCode external MCP reads are not qualified; configure an empty readOnlyTools allowlist')
  const shell=makeShell(root),shellCtx={shell}
  const agents=new Map(),native=new Map(),registrations=[],disposing=[]
  let active=null,closed=false,guard,around,observe,authorizeWrite,created,sessionEvent,sessionDisposed,frame,disposePromise,eventTask,eventFailure
  const eventController=new AbortController()
  const owns=a=>!!a&&agents.get(a.id)===a&&!a.closed
  const visible=(a,n)=>owns(a)&&!a.fatal&&!a.signal.aborted&&!a.terminal&&!a.receipt&&a.allowed.has(n)&&(!active||!a.root||n==='harness_run')
  const registry=createGuardedToolRegistry({
    visible,guard:c=>guard(c),around:(c,next)=>around(c,next),observe:(c,r)=>observe(c,r),
    authorize:c=>{if(closed||eventFailure||!owns(c.agent)||c.agent.fatal||c.agent.signal.aborted)throw Error('unowned or stopped activation')}
  })
  for(const definition of makeWorkspaceTools(root,(a,args)=>authorizeWrite(a,args)))registry.register(definition)
  function matchLocation(info){
    if(info?.projectID!==projectID||typeof info.location?.directory!=='string')return false
    return realpathSync.native(info.location.directory)===root
  }
  async function subject(id,allowRoot=true){
    if(typeof id!=='string')throw Error('missing OpenCode session identity')
    const info=await ctx.session.get({sessionID:id})
    const existing=native.get(id)
    if(info?.id!==id)throw Error('session identity mismatch')
    if(existing){if(!owns(existing)||!matchLocation(info)||(existing.root?!!info.parentID:info.parentID!==existing.info.parentID))throw Error('owned session identity or location changed');return existing}
    if(!matchLocation(info))return null
    if(info.parentID||!allowRoot)throw Error('unowned child in Harness workspace')
    const a={id,nativeID:id,root:true,info,allowed:new Set(rootTools),events:[],controller:new AbortController(),signal:null}
    a.signal=a.controller.signal;agents.set(id,a);native.set(id,a);created({agent:a});return a
  }
  async function refresh(a){
    const messages=await ctx.session.context({sessionID:a.nativeID})
    const events=projectSessionEvents(messages,a.turnOrdinals??=new Map())
    const turn=events.findLast(e=>e.type==='turn/start')?.data?.turn
    if(a.root&&turn&&turn!==a.turn){if(a.controller.signal.aborted){a.controller=new AbortController();a.signal=a.controller.signal}a.turn=turn;sessionEvent({id:a.id},{type:'turn/start'})}
    a.events=events
    return messages
  }
  function restrict(a,names){a.allowed=new Set(names);return stop}
  function toolAllowed(a,name){return registry.available(a,logicalName(name))&&physicalName(logicalName(name))===name}
  function definitionFor(d){
    assertStructuredSchema(d.parameters)
    return {
      name:physicalName(d.name),description:d.description,input:d.parameters,options:{codemode:false},
      async execute(input,context){
        const a=await subject(context.sessionID)
        if(a?.root)await refresh(a)
        if(!a||!toolAllowed(a,physicalName(d.name)))throw Error('tool not available in this Harness session')
        if(!context.signal)throw Error('OpenCode tool cancellation signal unavailable')
        const signal=AbortSignal.any([context.signal,a.signal])
        const call={agent:a,name:d.name,arguments:input,callId:randomUUID(),signal}
        // Journal progress is informational only; it cannot change the run.
        let timer
        if(d.name==='harness_run'&&typeof context.progress==='function'){
          timer=setInterval(()=>{
            const run=handoffJournal.snapshot().runs?.find(r=>r.sessionId===a.id)
            if(run)Promise.resolve(context.progress({status:handoffProgress(run)})).catch(()=>{})
          },500)
          timer.unref?.()
        }
        try{
          const r=await registry.dispatch(call)
          if(r.isError)throw Error(r.error?.message??'Harness tool failed')
          signal.throwIfAborted()
          if(!a.root)a.receipts.push({name:physicalName(d.name),input:structuredClone(input)})
          if(d.name==='structured_output')a.receipt=structuredClone(input)
          return {content:r.value}
        }catch(error){
          if(error?.cleanupUnconfirmed){a.fatal=String(error);if(a.root)a.controller.abort(error);else if(active)void active.cancel().catch(()=>{})}
          throw error
        }finally{clearInterval(timer)}
      }
    }
  }
  function addTools(editor,definitions){
    for(const d of definitions){
      const name=physicalName(d.name)
      if(editor.get(name))throw Error('Harness tool name collision: '+name)
      editor.add(definitionFor(d))
    }
  }
  async function startAgent(request){
    if(eventFailure)throw Error('OpenCode event stream unavailable: '+eventFailure)
    if(closed||active||!owns(request.parent)||!request.parent.root||agents.has(request.childId))throw Error('OpenCode child admission denied')
    request.signal.throwIfAborted()
    const schema=structuredClone(request.outputSchema);assertStructuredSchema(schema)
    let child,agent,registration,unregister,admission,cancelPromise,disposeChildPromise
    const state={cancelled:false};active=state
    const cancel=()=>{
      state.cancelled=true
      if(!child)return Promise.resolve()
      return cancelPromise??=(async()=>{
        await ctx.session.interrupt({sessionID:child.id,resume:false})
        if(admission){await admission.catch(()=>{});await ctx.session.interrupt({sessionID:child.id,resume:false})}
        await ctx.session.wait({sessionID:child.id})
      })()
    }
    state.cancel=cancel
    const onAbort=()=>{void cancel().catch(()=>{})}
    const disposeChild=()=>disposeChildPromise??=(async()=>{
      try{
        if(state.unconfirmed)throw cleanupError('child identity unavailable')
        if(child){await cancel();if(agent)await registry.settle(agent);await ctx.session.remove({sessionID:child.id})}
        if(registration)await registration.dispose()
        unregister?.()
        if(agent){agent.closed=true;native.delete(agent.nativeID);agents.delete(agent.id)}
        request.signal.removeEventListener('abort',onAbort)
        if(agent?.fatal)throw cleanupError(agent.fatal)
        active=null
      }catch(e){throw cleanupError(e)}
    })()
    state.dispose=disposeChild
    request.signal.addEventListener('abort',onAbort,{once:true})
    try{
      const info=await ctx.session.get({sessionID:request.parent.nativeID})
      if(info?.id!==request.parent.nativeID||info.parentID||!matchLocation(info))throw Error('parent session identity changed')
      const candidate=await ctx.session.create({parentID:info.id,title:request.label})
      if(typeof candidate?.id!=='string'||candidate.id===info.id||native.has(candidate.id)){state.unconfirmed=true;throw cleanupError('invalid child session identity')}
      if(candidate.parentID!==info.id||!matchLocation(candidate)){state.unconfirmed=true;throw cleanupError('child creation did not prove ownership')}
      child=candidate
      agent={id:request.childId,nativeID:child.id,root:false,info:child,request,allowed:new Set(),events:[],receipts:[],signal:request.signal}
      agents.set(agent.id,agent);native.set(agent.nativeID,agent)
      const def={name:'structured_output',description:'Submit the exact schema result once and stop.',parameters:schema,execute:async()=> 'Structured result accepted. Stop.'}
      unregister=registry.register(def,{when:({agent:a})=>a===agent})
      created({agent})
      registration=await ctx.tool.transform(editor=>addTools(editor,[def]))
      const model=info.model
      const selected=config.opencodeAgents?.[request.role]??info.agent
      if(typeof selected==='string'&&selected)await ctx.session.switchAgent({sessionID:child.id,agent:selected})
      if(model?.providerID&&model.id)await ctx.session.switchModel({sessionID:child.id,model:{providerID:model.providerID,id:model.id,...(model.variant?{variant:model.variant}:{})}})
      request.signal.throwIfAborted()
      const result=(async()=>{
        try{
          admission=Promise.resolve().then(()=>{request.signal.throwIfAborted();if(state.cancelled)throw Error('cancelled');return ctx.session.prompt({sessionID:child.id,text:request.prompt})})
          await admission
          if(request.signal.aborted){await cancel();return {stopReason:'cancelled'}}
          await ctx.session.wait({sessionID:child.id})
          if(state.cancelled||request.signal.aborted)return {stopReason:'cancelled'}
          const messages=await refresh(agent)
          await registry.settle(agent)
          if(state.cancelled||request.signal.aborted)return {stopReason:'cancelled'}
          if(agent.fatal)throw cleanupError(agent.fatal)
          return inspectOpenCodeResult(messages,agent.receipt,[...agent.allowed].map(physicalName),agent.receipts)
        }catch(error){return {stopReason:request.signal.aborted?'cancelled':'error',detail:String(error)}}
      })()
      return {childId:agent.id,sessionID:child.id,result,dispose:disposeChild}
    }catch(error){
      if(state.unconfirmed)throw error
      try{await disposeChild()}catch(e){throw cleanupError(e)}
      throw error
    }
  }
  /** @type {import('../../contracts/engineering-runtime.ts').EngineeringRuntime & {install():Promise<unknown>,dispose():Promise<void>}} */
  const runtime={
    sessionId:a=>a?.id,sessionEvents:a=>a.events,agentEvents:a=>a?.events??[],
    owns,cwd:()=>root,isRoot:a=>a.root===true,getAgent:id=>agents.get(id),
    maskTerminal:a=>{a.terminal=true;return ()=>{a.terminal=false}},
    registerRootRouting:()=>stop,maskRootTools:a=>restrict(a,rootTools),
    restrictFrozenProposal:a=>restrict(a,['structured_output']),
    restrictPlanAudit:a=>restrict(a,registry.definitions().map(d=>d.name).filter(planAuditToolAllowed)),
    restrictReadOnly(a,trustedReads,allowCheck=false,allowWrite=false,focused=false,localOnly=false,allowPlan=false,allowTestingScope=false,allowedNames=null,allowRedDiagnostic=false){
      const names=readOnlyToolNames(registry.definitions(),trustedReads,allowCheck,allowWrite,localOnly,allowPlan,allowTestingScope,allowRedDiagnostic)
        .filter(n=>(!focused||['read','write','edit',commandTool].includes(n))&&(!allowedNames||allowedNames(n)))
      return restrict(a,[...names,'structured_output'])
    },
    onSessionEvent:fn=>{sessionEvent=fn},onAgentCreated:fn=>{created=fn},guardTool:fn=>{guard=fn},
    aroundTool:fn=>{around=fn},onAssistantFrame:fn=>{frame=fn},onToolResult:fn=>{observe=fn},
    registerTool:(d,o)=>registry.register(d,o),setWriteAuthorizer:fn=>{authorizeWrite=fn},
    onSessionDisposed:fn=>{sessionDisposed=fn},onDispose:fn=>disposing.push(fn),
    runCheck:(a,...args)=>check(shellCtx,a,...args),
    preflight:async(a,workspace,signal)=>{
      signal.throwIfAborted()
      if(!owns(a)||realpathSync.native(workspace)!==root)throw Error('invalid check workspace')
      if(process.platform!=='win32'||process.arch!=='x64')throw Error('OpenCode trusted .NET transport requires Windows x64')
      return {status:'skipped',directories:[],mode:'trusted-local',reason:'Explicitly enabled; DSH OS sandbox not provided'}
    },
    startAgent,reasoningEffort:async()=>undefined,canConcludeTurn:()=>false,concludeRoot:()=> 'native-unavailable',
    async install(){
      if(!guard||!around||!observe||!created||!authorizeWrite)throw Error('common engineering core must be mounted first')
      try{
        registrations.push(await ctx.tool.transform(editor=>addTools(editor,registry.definitions().filter(d=>d.name!=='structured_output'))))
        registrations.push(await ctx.session.hook('context',async event=>{
          const a=await subject(event.sessionID)
          if(!a){for(const k of Object.keys(event.tools??{}))if(k.startsWith('harness_')||k==='structured_output')delete event.tools[k];return}
          if(a.root)await refresh(a)
          for(const k of Object.keys(event.tools??{}))if(!toolAllowed(a,k))delete event.tools[k]
          event.system.push({type:'text',text:a.root?'For software changes call harness_run with {} first. Report its exact result and stop. For read-only questions use harness_read, harness_glob, harness_grep. No direct writes.':'Use harness_read, harness_glob, harness_grep, harness_write and harness_edit instead of native filesystem tools when allowed. Only the assigned role and scope are authorized. End with structured_output.'})
          if(a.request?.maxTokens!==undefined)event.options.maxTokens=a.request.maxTokens
        }))
        registrations.push(await ctx.tool.hook('execute.before',async event=>{
          const a=await subject(event.sessionID)
          if(!a){if(event.tool.startsWith('harness_')||event.tool==='structured_output')throw Error('foreign Harness tool call');return}
          if(a.root)await refresh(a)
          if(!toolAllowed(a,event.tool))throw Error('tool denied by Harness role scope: '+event.tool)
        }))
        // Direct native permission requests are not an escape from the tool
        // gate. Never escalate an existing deny. Host-owned process checks do
        // not use the model's native shell tools.
        registrations.push(await ctx.permission.hook('evaluate',async event=>{
          const a=await subject(event.sessionID)
          if(a&&!toolAllowed(a,event.action)){event.effect='deny';event.message='Use the assigned Harness tools'}
        }))
        if(typeof ctx.event?.subscribe!=='function')throw Error('OpenCode event stream capability missing')
        eventTask=(async()=>{
          try{
            for await(const event of ctx.event.subscribe({signal:eventController.signal,types:['session.deleted','session.execution.interrupted','session.step.started','session.step.ended','session.step.failed','session.text.delta','session.reasoning.delta','session.tool.input.delta','session.tool.input.ended']})){
              const data=event.data??{},id=data.sessionID??event.durable?.sessionID
              const a=native.get(id)
              if(!a)continue
              if(event.type==='session.deleted'){
                if(a.root){a.controller.abort(Error('parent session deleted'));sessionDisposed({id:a.id});a.closed=true;native.delete(id);agents.delete(a.id)}
                continue
              }
              if(event.type==='session.execution.interrupted'&&a.root){a.controller.abort(Error('parent session interrupted'));continue}
              if(a.root)continue
              const f=projectAssistantFrame(event)
              if(f)frame({agent:a,frame:f})
            }
            if(!eventController.signal.aborted)throw Error('event stream ended')
          }catch(e){
            if(!eventController.signal.aborted){
              eventFailure=String(e)
              for(const a of agents.values())if(a.root)a.controller.abort(Error(eventFailure))
            }
          }
        })()
      }catch(e){await runtime.dispose();throw e}
      return ()=>runtime.dispose()
    },
    dispose:()=>disposePromise??=(async()=>{
      closed=true
      eventController.abort()
      for(const a of agents.values())if(a.root)a.controller.abort(Error('Harness plugin unloaded'))
      for(const fn of disposing)fn()
      if(active)await active.dispose()
      await Promise.all([...agents.values()].map(a=>registry.settle(a)))
      await eventTask
      for(const registration of registrations.reverse())await registration.dispose()
      for(const a of agents.values())sessionDisposed?.({id:a.id})
      agents.clear();native.clear()
    })()
  }
  return runtime
}
