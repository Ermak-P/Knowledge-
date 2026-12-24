import {createHash} from 'node:crypto'
import {realpathSync,lstatSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {safePath} from '../../dotnet/discovery/workspace-paths.ts'
import {commandTool,planTool,testingScopeTool} from './role-policy.ts'
import {knowledgeTool,knowledgeTimeout,knowledgeFailure,resultForCapture} from './host-protocol.ts'
import {handoffJournal} from '../ui/handoff-state.ts'
import {planningReadKey,rememberPlanningRead} from '../planning/planning-boundary.ts'
import {toolFailureObservation} from '../recovery/agent-progress.ts'
import {createCheckReceipt} from '../../contracts/execution-contract.ts'

// Observe native tool settlement and bind only host-generated check receipts.
// A tool's rendered value cannot create evidence by itself.
export function installEngineeringObservers({runtime,assignment,knowledgeReadTimeoutMs,log,rejectReviewOutput,rejectTestingOutput,readShared,root,cwdOf,sessionId}){
  // Bound only the optional Knowledge read path. DSH fuses the original
  // caller cancellation and waits for delegated execution to settle.
  runtime.aroundTool(async(exec,next)=>{
    const a=assignment(exec.agent)
    if(!a)return next()
    const original=exec.signal
    const signal=AbortSignal.any([original,a.attemptSignal,a.run.signal].filter(Boolean))
    signal.throwIfAborted()
    if(!knowledgeTool(exec.name)){
      exec.signal=signal
      try{return await next()}finally{exec.signal=original}
    }
    if(a.run.knowledgeUnavailable)return knowledgeFailure()
    // The native plugin owns separate read and update deadlines and a bounded
    // shared update flight. An outer 8s timeout would cancel a valid import.
    const native=runtime.knowledgeNative?.(exec.agent)===true
    if(native){
      exec.signal=signal
      const failure=()=>{
        a.run.knowledgeNativeFailures=(a.run.knowledgeNativeFailures??0)+1
        if(a.run.knowledgeNativeFailures>=2){
          a.run.knowledgeUnavailable=true
          log(a.run,{taskId:a.state?.task.id??null,phase:'knowledge-circuit-open',detail:'Two native Knowledge transport failures; use local discovery for this run if permitted'})
        }
      }
      try{
        const result=await next()
        if(!signal.aborted && result?.isError){
          if(knowledgeTimeout(result)||/ENOENT|backend-failed|process range|spawn/i.test(String(result.error?.message??result.content?.[0]?.text??'')))failure()
        }else if(!result?.isError)a.run.knowledgeNativeFailures=0
        return result
      }catch(error){if(!signal.aborted)failure();throw error}
      finally{exec.signal=original}
    }
    if(a.run.knowledgeReadActive)return knowledgeFailure()
    a.run.knowledgeReadActive=true
    const deadline=AbortSignal.timeout(knowledgeReadTimeoutMs)
    const open=()=>{
      if(!a.run.knowledgeUnavailable){a.run.knowledgeUnavailable=true;log(a.run,{taskId:a.state?.task.id??null,phase:'knowledge-circuit-open',detail:'Knowledge MCP read timed out; use local discovery for the remainder of this run if permitted'})}
    }
    exec.signal=AbortSignal.any([signal,deadline])
    try{
      const result=await next()
      if(!signal.aborted&&(deadline.aborted||knowledgeTimeout(result))){open();return knowledgeFailure(true)}
      return result
    }catch(error){
      if(!signal.aborted&&(deadline.aborted||/timeout|timed out/i.test(String(error)))){open();return knowledgeFailure(true)}
      throw error
    }finally{exec.signal=original;a.run.knowledgeReadActive=false}
  })
  // DSH's final immutable outcome, not the model's summary or an intermediate result.
  runtime.onAssistantFrame(({agent,frame})=>{
    const a=assignment(agent)
    if(!a||a.run.signal.aborted)return
    // Projection reads are best-effort presentation only, on attempt
    // boundaries. Live deltas extend that request, never previous requests.
    let context
    if(frame?.type==='start'||frame?.type==='end')try{context=runtime.agentContext?.(agent)}catch{}
    handoffJournal.stream(a.run.id,agent.id,frame,context)
    a.monitor.frame(frame)
  })
  runtime.onToolResult((exec,result)=>{
    const a=assignment(exec.agent)
    if(!a)return
    a.toolResults++
    if(a.workspaceQueries&&!['harness_validate_plan','structured_output'].includes(exec.name))a.workspaceQueries.push({name:exec.name,args:{...exec.arguments}})
    if(result.isError)handoffJournal.diagnostic(a.run.id,{kind:'tool-error',agentId:exec.agent.id,sessionId:sessionId(exec.agent),callId:String(exec.callId),taskId:a.state?.task.id,tool:exec.name,code:result.error?.info?.code,detail:result.error?.message??result.content?.find(x=>x.type==='text')?.text??'Tool returned an error'})
    // Native schema rejection can occur before the Harness self-check guard.
    if(a.reviewOutputGuard&&exec.name==='structured_output'&&result.isError&&!a.authorFailure){
      const issue=String(result.error?.info?.code??result.error?.message??result.content?.find(x=>x.type==='text')?.text??'invalid structured output').slice(0,1000)
      rejectReviewOutput(a,exec,issue)
    }
    if(a.authorOutputGuard&&exec.name==='structured_output'&&result.isError&&!a.authorFailure){
      const issue=String(result.error?.info?.code??result.error?.message??result.content?.find(x=>x.type==='text')?.text??'invalid structured output').slice(0,1000)
      rejectTestingOutput(a,exec,issue)
    }
    if(['write','edit'].includes(exec.name)){
      const transaction=a.mode==='scaffold'?a.run.scaffoldTransactions.get(a.state):a.role==='refactoring'?a.run.refactorPermit?.transaction:a.role==='coding'?a.run.codingTransactions?.get(a.state)?.transaction:undefined
      transaction?.settle(exec.token??exec.callId,!result.isError)
    }
    if(a.sharedPending&&a.sharedPending.key!=null&&a.sharedPending.key===(exec.token??exec.callId)){
      const pending=a.sharedPending;a.sharedPending=null
      try{
        const actual=readShared(pending.path)
        if(!result.isError&&pending.expected.some(bytes=>bytes.equals(actual)))a.run.sharedSeals.set(pending.path,actual)
        else if(!actual.equals(pending.before))throw Error('shared solution mutation differs from the exact authorized addition: '+pending.path)
      }catch(error){a.authorFailure=String(error);a.stopFocusedRepair('shared solution mutation unverified')}
    }
    let semanticRejected=false,semanticIdentity
    if(!result.isError&&[planTool,testingScopeTool].includes(exec.name))try{
      const v=typeof result.value==='string'?JSON.parse(result.value):result.value
      if(v?.valid===false){semanticRejected=true;semanticIdentity=createHash('sha256').update(JSON.stringify((v.diagnostics??[]).map(d=>[d.code,d.path,d.reason]))).digest('hex')}
    }catch{}
    let identity=semanticIdentity
    if(result.isError||!['write','edit'].includes(exec.name))try{
      const discovery=['read','glob','grep'].includes(exec.name)
      // Equal search results are not equal observations when the query differs.
      // Preserve read deduplication by source and content, irrespective of pagination.
      const args=discovery&&!result.isError?planningReadKey(exec.name,exec.name==='read'?{file_path:exec.arguments?.file_path}:exec.arguments??{}):JSON.stringify(knowledgeTool(exec.name)&&a.run.knowledgeUnavailable?{}:exec.arguments??{})
      const value=JSON.stringify(discovery&&!result.isError?(result.content??result.value??null):[result.value,result.error,result.content])
      if(args.length<=65536&&value.length<=262144)identity=createHash('sha256').update(args).update('\0').update(value).digest('hex')
    }catch{}
    a.monitor.tool(exec.name,!result.isError&&!semanticRejected,identity,exec.arguments,result.isError?toolFailureObservation(result):null)
    if(!result.isError&&['write','edit'].includes(exec.name)){a.discovery.clear();a.deniedDiscovery.clear()} // mutations may invalidate prior reads
    if(['read','glob','grep','lsp'].includes(exec.name)){
      a.discoveryResults++
      a.discoveryChars+=typeof result.value==='string'?result.value.length:exec.name==='lsp'?(result.content??[]).reduce((n,b)=>n+(b.type==='text'?b.text.length:0),0):0
      if(!result.isError){
        let args=exec.arguments??{}
        if(exec.name==='read'||exec.name==='lsp')try{args={...args,file_path:safePath(root,resolve(cwdOf(exec.agent),args.file_path),exec.name==='lsp'?'hash':'command')}}catch{}
        a.discovery.add(planningReadKey(exec.name,args))
        // LSP is navigation, never substitute symbol information for source evidence.
        if(exec.name!=='lsp'){
          if(a.role==='planning')rememberPlanningRead(a.planningReads,exec.name,exec.arguments??{},result)
          else if(['verification','reviewing'].includes(a.role)||a.role==='testing'&&a.state?.architecturePending)rememberPlanningRead(a.planningReads,exec.name,args,result)
        }
      }
    }
    if(exec.name==='read'&&!result.isError){
      try{
        const path=safePath(root,resolve(realpathSync.native(cwdOf(exec.agent)),exec.arguments.file_path));a.observed.add(path)
        // Fallback only for the exact small, successful, whole-file read
        // selected by Planning. Never perform additional discovery, guess an
        // excerpt or retain a partial read as a complete one.
        if(a.role==='planning'&&result.isError===false&&exec.arguments.offset===undefined&&exec.arguments.limit===undefined&&!a.planningReads.some(r=>r.key===planningReadKey('read',exec.arguments))&&/\.(csproj|props|targets|slnx|cs|json|config)$/i.test(path)){
          const file=resolve(root,path),st=lstatSync(file)
          if(st.isFile()&&st.nlink===1&&realpathSync.native(file)===file&&st.size<=10000){
            const bytes=readFileSync(file)
            const content=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
            if(bytes.length===st.size&&!content.includes('\0'))rememberPlanningRead(a.planningReads,'read',exec.arguments,content)
          }
        }
      }catch{}
    }
    if(exec.name!==commandTool||!a.state)return
    const key=exec.token??exec.callId
    const receipt=a.receipts.get(key)
    a.receipts.delete(key)
    if(!receipt)return // denied/budget-exhausted calls never ran a check
    const value=!result.isError&&receipt.rendered===result.value?receipt.value:undefined
    const criterion=receipt.criterion
    if(a.authorChecks&&criterion&&receipt.authorRevision===a.authorRevision){if(value)a.authorChecks.set(criterion.id,value);else a.authorChecks.delete(criterion.id)}
    const cached=criterion&&a.role==='coding'&&['build','test'].includes(criterion.kind)?createCheckReceipt(criterion,value):undefined
    if(cached){
      let cache=a.run.checkReceipts.get(a.state)
      if(!cache){cache=new Map();a.run.checkReceipts.set(a.state,cache)}
      cache.set(criterion.id,cached)
    }else if(criterion)a.run.checkReceipts.get(a.state)?.delete(criterion.id)
    // For TDD the full receipt is validated by host GREEN before it is
    // eligible as acceptance evidence, never bind a raw tool test pass.
    if(a.state.red&&criterion?.kind==='test')return
    void a.run.book.capture({taskId:a.state.task.id,role:a.role,agentId:String(exec.agent.id),sessionId:sessionId(exec.agent)},{callId:String(exec.callId),name:exec.name,arguments:exec.arguments,isError:result.isError,value:value?resultForCapture(value):undefined}).catch(error=>{a.state.captureOverflow=true;console.warn('[harness-dsh] capture error',String(error))})
  })
}
