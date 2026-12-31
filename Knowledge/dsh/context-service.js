import { randomUUID } from 'node:crypto';
import { invoke, invokeMaintenance } from './backend.js';
import { startProjectFlight, retryBusy } from './update-flight.js';
import { createContextMailbox, MAX_DEFERRED_CONTEXTS } from './context-mailbox.js';

const noop = () => {};

// Owns stale-context maintenance flights and per-agent deferred delivery.
// Host lifecycle and project writer serialization are supplied by the plugin.
export function createContextService(ctx, { options, lifetime, active, status, rootOf,
  localRoot, signalFor, serialized, stage, run }) {
  const updates = new Map(), remoteChecks = new Map(), remoteFlights = new Map();
  const pendingReads = createContextMailbox();

  async function prepareRead(agent, root, signal, combine=false) {
    const owner = rootOf(agent);
    const session = active.get(owner?.session)?.root === root ? owner.session : agent.session;
    let state = active.get(session);
    if (state?.root !== root) {
      // Standalone/tool-only calls and children in another workspace must
      // never borrow the root turn's project or context.
      const report = status.get(session)?.root===root?status.get(session).report:{};
      status.set(session, {root,report});
      state = { root, report, agent };
    }
    const operationSignal = signalFor(session, signal);
    // The rules query and preparation remain read-only. A stale context
    // result alone may trigger the configured maintenance path below.
    operationSignal.throwIfAborted();
    if (!state.task || active.get(session) !== state || localRoot(agent) !== root) return;
    const task = state.task;
    if(combine && !state.contextJob && !state.context) {
      const start=performance.now();
      state.report.Context={state:'RUNNING',startedAt:start,bundled:true};
      return {task,fail(){
        if(active.get(session)===state)state.report.Context={state:'FAILED',reason:'bundled-read-failed',elapsedMs:Math.round(performance.now()-start),bundled:true};
      },accept(value){
        if(active.get(session)!==state || state.task!==task || localRoot(agent)!==root)return;
        if(value.rules_state==='COMPLETED' && Array.isArray(value.rules))state.context={rules:value.rules,...(value.rules_diagnostics?{rules_diagnostics:value.rules_diagnostics}:{})};
        state.report.Context={state:value.rules_state,elapsedMs:Math.round(performance.now()-start),bundled:true};
      }};
    }
    if(state.context)return;
    state.contextJob ??= stage(state, 'Context', operationSignal, async () => {
      const result = await run(state, 'session-rules', { task }, operationSignal);
      if (result.state === 'COMPLETED' && state.task === task && localRoot(state.agent) === root &&
          active.get(session) === state)
        state.context = { rules: result.rules,...(result.rules_diagnostics?{rules_diagnostics:result.rules_diagnostics}:{}) };
      return result;
    });
    await state.contextJob;
  }
  function projectFlight(map,key,state,phase,run){
    const existing=map.get(key);
    if(existing){
      if(existing.report)state.report[phase]=existing.report;
      return existing;
    }
    const flight=startProjectFlight(map,key,lifetime.signal,signal=>{
      const running=stage(state,phase,signal,()=>run(signal));
      flight.report=state.report[phase];
      if(flight.report)flight.report.operation_id=flight.id;
      return running;
    });
    flight.root=state.root;flight.phase=phase;
    return flight;
  }

  function checkPrimary(agent,root) {
    if(!options.autoUpdateOnStale||!options.remoteCheckIntervalMs)return;
    const cached=remoteChecks.get(root);
    if(cached && performance.now()<cached.until)return cached.result;
    const owner=rootOf(agent);
    const session=active.get(owner?.session)?.root===root?owner.session:agent.session;
    const state=active.get(session)?.root===root?active.get(session):{root,agent,report:status.get(session)?.root===root?status.get(session).report:{}};
    if(active.get(session)!==state)status.set(session,{root,report:state.report});
    // Project-scoped maintenance must outlive the initiating query/turn.
    const flight=projectFlight(remoteFlights,root,state,'Remote Check',workerSignal=>
      retryBusy(workerSignal,()=>serialized(root,workerSignal,async()=>{
        const value=await invoke(ctx.subprocess,
          {...options,timeoutMs:Math.min(options.updateTimeoutMs,30000)},root,'primary-check',
          {interval_ms:options.remoteCheckIntervalMs},workerSignal);
        const report=value??{state:'COMPLETED_WITH_GAPS',reason:'remote-check-failed',remote_check:'UNAVAILABLE'};
        cacheRemote(root,report);
        return report;
      })));
    // A failure before the backend returned is also throttled.
    void flight.promise.then(result=>{
      if(!result&&!lifetime.signal.aborted)cacheRemote(root,{remote_check:'UNAVAILABLE',reason:'remote-check-failed'});
    }).catch(noop);
    return {remote_check:'PENDING',operation_id:flight.id,promise:flight.promise};
  }

  function cacheRemote(root,report){
    const age=report.checked_at ? Date.now()-Date.parse(report.checked_at) : NaN;
    const duration=report.remote_check && Number.isFinite(age) && age>=0 ? Math.max(0,options.remoteCheckIntervalMs-age) : Math.min(options.remoteCheckIntervalMs,60000);
    remoteChecks.delete(root);
    remoteChecks.set(root,{until:performance.now()+duration,result:report});
    while(remoteChecks.size>64)remoteChecks.delete(remoteChecks.keys().next().value);
  }

  function directive(raw) {
    const value=JSON.parse(raw).maintenance;
    if (['refresh','import'].includes(value?.action) && typeof value.revision==='string' &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value.revision))
      return value.action==='refresh' ? (typeof value.ref==='string' && /^[0-9a-f]{64}$/.test(value.ref)
        ? {action:value.action,revision:value.revision,ref:value.ref} : undefined) :
        typeof value.scan==='string' && /^[0-9a-f]{64}$/.test(value.scan)
          ? {action:value.action,revision:value.revision,scan:value.scan} : undefined;
  }

  // The foreground returns a bounded receipt; only the project-scoped flight
  // owns maintenance. Neither a full mailbox nor a completed turn can make a
  // caller wait for it. Deferred reads are optional and stay query/agent-local.
  function refreshContext(agent, root, result, read, signal, isCurrent, maxBytes, remote) {
    const requested=directive(result);
    if(!requested&&!remote?.promise)return result;
    signal.throwIfAborted();
    if(!isCurrent())throw Error('Knowledge: project changed before maintenance');
    const owner=rootOf(agent);
    const session=active.get(owner?.session)?.root===root ? owner.session : agent.session;
    const state=active.get(session)?.root===root ? active.get(session) : {root,agent,report:status.get(session)?.root===root?status.get(session).report:{}};
    if(active.get(session)!==state)status.set(session,{root,report:state.report});
    const ownsTurn=active.get(session)===state,task=state.task;
    const sameTurn=()=>ownsTurn&&active.get(session)===state&&state.task===task&&isCurrent();
    const readBounded=(workerSignal,limit)=>read(AbortSignal.any([workerSignal,AbortSignal.timeout(Math.min(options.contextTimeoutMs,options.readTimeoutMs))]),limit);

    function ensureUpdate(target){
      const key=JSON.stringify([root,target.revision]);
      const existing=updates.get(key);
      if(existing){state.autoUpdateAttempted=true;if(existing.report)state.report['Auto Update']=existing.report;return existing;}
      // Do not follow a moving primary or repeatedly attempt a failed write
      // inside one turn; a new query/turn can observe the actual new scope.
      if(state.autoUpdateAttempted)return;
      state.autoUpdateAttempted=true;
      return projectFlight(updates,key,state,'Auto Update',async workerSignal=>{
        let retryCount=0;
        const result=await retryBusy(workerSignal,()=>serialized(root,workerSignal,async()=>{
          const current=directive(await readBounded(workerSignal));
          if(!current)return {state:'SKIPPED',reason:'already-current'};
          const exact=current.action===target.action&&current.revision===target.revision&&
            current.ref===target.ref&&current.scan===target.scan;
          // A transient publication lock can fail after our refresh captured
          // the scan. Resume using the original revision/ref proof, never
          // promote a different scan/revision or authorize a new branch.
          const resumableRefresh=target.action==='refresh'&&current.action==='import'&&current.revision===target.revision;
          if(!exact&&!resumableRefresh)return {state:'SKIPPED',reason:'source-changed'};
          return invokeMaintenance(ctx.subprocess,options,root,'auto-update',workerSignal,target);
        }),n=>{retryCount=n;});
        return {...result,retry_count:retryCount};
      });
    }
    function annotate(raw,reason,operationId,requestId){
      const value=JSON.parse(raw);
      value.maintenance={action:'none',reason,...(operationId?{operation_id:operationId}:{}),...(requestId?{request_id:requestId}:{})};
      value.partial=true;
      value.diagnostics??={};
      value.diagnostics.next_action='Continue with available verified facts or source code if permitted; honor Knowledge-only scope. Do not poll or retry maintenance in this turn.';
      value.message=reason==='update-in-progress'?'Knowledge is updating in the background. Continue now; completed context may arrive at a later step.':
        'Automatic Knowledge publication did not finish in this query. Continue without polling.';
      const annotated=JSON.stringify(value);
      if(Buffer.byteLength(annotated,'utf8')<=maxBytes)return annotated;
      delete value.message;delete value.diagnostics.next_action;
      const compact=JSON.stringify(value);
      if(Buffer.byteLength(compact,'utf8')<=maxBytes)return compact;
      // Preserve the receipt within even the minimum accepted byte budget.
      return JSON.stringify({ok:true,result:'primary-publication-pending',claims:[],partial:true,maintenance:value.maintenance});
    }
    let flight,work;
    if(requested){
      flight=ensureUpdate(requested);
      if(!flight)return annotate(result,'already-attempted');
      work=flight.promise;
    }else{
      // A remote-only advance can happen after the foreground read. Recheck
      // and schedule its exact new directive without waiting on the agent.
      const oldRevision=JSON.parse(result).diagnostics?.verification_scope?.revision;
      flight={id:remote.operation_id};
      work=remote.promise.then(async checked=>{
        if(checked?.remote_check!=='VERIFIED'||checked.revision===oldRevision)return {skipDelivery:true};
        const raw=await retryBusy(lifetime.signal,()=>readBounded(lifetime.signal,Math.min(maxBytes,12000)));
        const target=directive(raw);
        if(!target)return {raw};
        const next=ensureUpdate(target);
        return next?next.promise:{state:'SKIPPED',reason:'already-attempted'};
      });
    }
    work.catch(noop);
    const inbox=state.agentContexts?.get(agent);
    const requestId=randomUUID();
    const job={id:flight.id,requestId,root,controller:new AbortController(),agent};
    const admitted=sameTurn() && (inbox?.completed?.length??0)+pendingReads.forAgent(agent.session,agent).length<MAX_DEFERRED_CONTEXTS &&
      pendingReads.add(agent.session,job);
    if(admitted){
      const heldSignal=signalFor(agent.session,job.controller.signal);
      const deliver=raw=>{
        if(pendingReads.has(agent.session,job)&&sameTurn()&&!heldSignal.aborted)
          rememberContext(agent,root,raw,false,requestId,flight.id);
      };
      job.promise=work.then(async update=>{
        if(!sameTurn()||heldSignal.aborted||update?.skipDelivery)return;
        const raw=update?.raw??await readBounded(heldSignal,Math.min(maxBytes,12000));
        if(!sameTurn()||heldSignal.aborted)return;
        deliver(directive(raw)?annotate(raw,update?.reason??'maintenance-failed',flight.id,requestId):raw);
      }).catch(()=>{
        deliver(JSON.stringify({ok:true,result:'primary-publication-unresolved',claims:[],partial:true,
          maintenance:{action:'none',reason:'maintenance-failed',operation_id:flight.id},
          message:'Background Knowledge update or verification failed. Continue without polling.'}));
      }).finally(()=>pendingReads.remove(agent.session,job));
    }
    if(requested)return annotate(result,'update-in-progress',flight.id,admitted?requestId:undefined);
    return result;
  }
  function rememberContext(agent, root, result, delivered=false,requestId,operationId) {
    const state = active.get(rootOf(agent)?.session);
    if (!state || state.root !== root || localRoot(agent) !== root) return;
    try {
      const context=JSON.parse(result);
      if(!context.ok || context.maintenance?.reason==='update-in-progress' || Buffer.byteLength(result,'utf8')>12000)return;
      state.agentContexts??=new WeakMap();
      let inbox=state.agentContexts.get(agent);
      if(!inbox){inbox={completed:[]};state.agentContexts.set(agent,inbox);}
      // A regular tool answer is already committed in its own message. Store
      // a reference only for that agent; a deferred answer stays complete.
      if(delivered)inbox.reference=context;
      else if(inbox.completed.length<MAX_DEFERRED_CONTEXTS)
        inbox.completed.push({request_id:requestId,operation_id:operationId,context});
    } catch {}
  }
  return {
    prepareRead, checkPrimary, refreshContext, rememberContext,
    abort(session) { pendingReads.abort(session); },
    maintenanceStatus(root) { return [...remoteFlights.values(),...updates.values()].filter(f=>f.root===root).map(f=>({
      operation_id:f.id,phase:f.phase,state:f.report?.state??'QUEUED',
      ...(f.report?.startedAt!==undefined?{elapsedMs:Math.round(performance.now()-f.report.startedAt)}:{})
    })); },
    invalidateRoot(root) { remoteChecks.delete(root); }
  };
}
