import { randomUUID } from 'node:crypto';
import { invoke, invokeMaintenance } from './backend.js';
import { subscribeUpdate } from './update-flight.js';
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
      const report = {};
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
  async function checkPrimary(agent,root,signal,isCurrent) {
    if(!options.autoUpdateOnStale||!options.remoteCheckIntervalMs)return;
    const cached=remoteChecks.get(root);
    if(cached && performance.now()<cached.until)return cached.result;
    const owner=rootOf(agent);
    const session=active.get(owner?.session)?.root===root?owner.session:agent.session;
    const state=active.get(session)?.root===root?active.get(session):{root,agent,report:{}};
    if(active.get(session)!==state)status.set(session,{root,report:state.report});
    const operationSignal=signalFor(agent.session,signal);
    const result=await subscribeUpdate(remoteFlights,root,operationSignal,lifetime.signal,workerSignal=>
      serialized(root,workerSignal,async()=>{
        const value=await stage(state,'Remote Check',workerSignal,()=>invoke(ctx.subprocess,
          {...options,timeoutMs:Math.min(options.updateTimeoutMs,30000)},root,'primary-check',
          {interval_ms:options.remoteCheckIntervalMs},workerSignal));
        const report=value??{state:'COMPLETED_WITH_GAPS',reason:state.report['Remote Check']?.reason??'remote-check-failed',remote_check:'UNAVAILABLE'};
        // Backend also persists the successful/failed clock. Host throttle avoids
        // launching Python for each query inside the interval.
        const age=value?.checked_at ? Date.now()-Date.parse(value.checked_at) : NaN;
        const duration=value?.remote_check && Number.isFinite(age) && age>=0 ? Math.max(0,options.remoteCheckIntervalMs-age) : Math.min(options.remoteCheckIntervalMs,60000);
        remoteChecks.delete(root);
        remoteChecks.set(root,{until:performance.now()+duration,result:report});
        while(remoteChecks.size>64)remoteChecks.delete(remoteChecks.keys().next().value);
        return report;
      }));
    operationSignal.throwIfAborted();
    if(!isCurrent())throw Error('Knowledge: project changed during remote check');
    return result;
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

  async function refreshContext(agent, root, result, read, signal, isCurrent, maxBytes) {
    const requested=directive(result);
    if (!requested) return result;
    const owner=rootOf(agent);
    const session=active.get(owner?.session)?.root===root ? owner.session : agent.session;
    const state=active.get(session)?.root===root ? active.get(session) : {root,agent,report:{}};
    if(active.get(session)!==state)status.set(session,{root,report:state.report});
    const operationSignal=signalFor(agent.session,signal);
    const ownsTurn=active.get(session)===state,task=state.task;
    const sameTurn=()=>!ownsTurn||(active.get(session)===state && state.task===task);
    const check=()=>{
      operationSignal.throwIfAborted();
      if(!isCurrent()||!sameTurn())throw Error('Knowledge: project or task changed during automatic update; retry');
    };
    const unresolved=(raw,reason)=>{
      const value=JSON.parse(raw);
      value.maintenance={action:'none',reason,revision:value.maintenance?.revision};
      value.diagnostics??={};
      value.diagnostics.auto_update={state:'UNRESOLVED',reason};
      value.diagnostics.next_action='Continue using available verified context or code if permitted; respect Knowledge-only requests. Do not repeat maintenance in this turn.';
      value.message='Automatic Knowledge publication did not finish. Do not repeat maintenance in this turn.';
      const annotated=JSON.stringify(value);
      if(Buffer.byteLength(annotated,'utf8')<=maxBytes)return annotated;
      // Preserve the earlier bounded facts if a verbose annotation won't fit.
      const compact=JSON.parse(raw);compact.maintenance=value.maintenance;
      const bounded=JSON.stringify(compact);
      if(Buffer.byteLength(bounded,'utf8')<=maxBytes)return bounded;
      if(compact.claims?.length)return raw;
      const minimal=JSON.stringify({ok:true,result:value.result,claims:[],partial:true,maintenance:value.maintenance});
      return Buffer.byteLength(minimal,'utf8')<=maxBytes ? minimal : raw;
    };
    check();
    const key=JSON.stringify([root,requested.revision,requested.ref ?? requested.scan]);
    if(state.autoUpdateAttempted && !updates.has(key)){
      const current=await read(operationSignal);check();
      return directive(current)?unresolved(current,'already-attempted'):current;
    }
    state.autoUpdateAttempted=true;
    const start=workerSignal=>
      serialized(root,workerSignal,async()=>{
        workerSignal.throwIfAborted();
        // Recheck under the writer lock. If another writer advanced the
        // revision, this call does not approve a second unexpected snapshot.
        const current=directive(await read(workerSignal));
        if(!current || current.action!==requested.action || current.revision!==requested.revision ||
            current.ref!==requested.ref || current.scan!==requested.scan)
          return {state:'SKIPPED',reason:current?'source-changed':'already-current'};
        return stage(state,'Auto Update',workerSignal,()=>
          invokeMaintenance(ctx.subprocess,options,root,'auto-update',workerSignal,current));
      });
    const waiter=new AbortController();
    const work=subscribeUpdate(updates,key,AbortSignal.any([operationSignal,waiter.signal]),lifetime.signal,start);
    const operationId=updates.get(key).id;
    let timer;
    const waiting=Symbol('waiting');
    const updated=await Promise.race([work,new Promise(resolve=>{timer=setTimeout(()=>resolve(waiting),options.updateWaitMs);})])
      .finally(()=>clearTimeout(timer));
    const retry=async(update,readSignal,limit)=>{
      readSignal.throwIfAborted();
      if(!isCurrent()||!sameTurn())throw Error('Knowledge: project or task changed during automatic update; retry');
      const raw=await read(readSignal,limit);
      readSignal.throwIfAborted();
      if(!isCurrent()||!sameTurn())throw Error('Knowledge: project or task changed during automatic update; retry');
      return directive(raw)?unresolved(raw,update?.reason ?? update?.state.toLowerCase() ?? 'maintenance-failed'):raw;
    };
    check();
    if(updated!==waiting)return retry(updated,operationSignal);
    // No detached progress promise without a live root turn and remaining
    // per-agent delivery budget. Keep the caller waiting rather than dropping
    // a completed query or exposing another agent's answer.
    const inbox=state.agentContexts?.get(agent);
    if(!ownsTurn || pendingReads.count(agent.session)>=MAX_DEFERRED_CONTEXTS ||
       (inbox?.completed?.length??0)+pendingReads.forAgent(agent.session,agent).length>=MAX_DEFERRED_CONTEXTS)
      return retry(await work,operationSignal);
    const controller=new AbortController();
    const heldSignal=signalFor(agent.session,controller.signal);
    const background=updates.get(key)?.id===operationId
      ? subscribeUpdate(updates,key,heldSignal,lifetime.signal,start):work;
    if(background!==work)waiter.abort();
    const job={id:operationId,requestId:randomUUID(),root,controller,agent};
    if(!pendingReads.add(agent.session,job))return retry(await background,heldSignal);
    job.promise=background.then(value=>retry(value,heldSignal,Math.min(maxBytes,12000))).then(raw=>{
      if(pendingReads.has(agent.session,job) && isCurrent() && sameTurn() && !heldSignal.aborted)
        rememberContext(agent,root,raw,false,job.requestId,operationId);
      return raw;
    }).catch(()=>{
      if(pendingReads.has(agent.session,job) && isCurrent() && sameTurn() && !heldSignal.aborted)
        rememberContext(agent,root,JSON.stringify({ok:true,result:'primary-publication-unresolved',claims:[],partial:true,
          maintenance:{action:'none',reason:'maintenance-failed',operation_id:operationId},
          message:'Automatic Knowledge update or its verification failed. Do not poll or retry in this turn.'}),false,job.requestId,operationId);
    }).finally(()=>pendingReads.remove(agent.session,job));
    work.catch(noop);
    const report=state.report['Auto Update'];
    if(report)report.operation_id=operationId;
    const value=JSON.parse(result);
    value.maintenance={action:'none',reason:'update-in-progress',operation_id:operationId,request_id:job.requestId};
    value.partial=true;
    value.message='Knowledge update is running. Its result will be delivered before the next step; do not poll.';
    const annotated=JSON.stringify(value);
    return Buffer.byteLength(annotated,'utf8')<=maxBytes?annotated:JSON.stringify({
      ok:true,result:'primary-publication-in-progress',claims:[],partial:true,maintenance:value.maintenance
    });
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
  async function awaitPending(payload) {
    const pending=pendingReads.forAgent(payload.agent.session,payload.agent);
    await Promise.all(pending.map(async job=>{
      if(localRoot(payload.agent)!==job.root || payload.signal.aborted){job.controller.abort();return;}
      const cancel=()=>job.controller.abort();
      payload.signal.addEventListener('abort',cancel,{once:true});
      try{await job.promise;}finally{payload.signal.removeEventListener('abort',cancel);}
    }));
  }

  return {
    prepareRead, checkPrimary, refreshContext, rememberContext, awaitPending,
    abort(session) { pendingReads.abort(session); },
    invalidateRoot(root) { remoteChecks.delete(root); }
  };
}
