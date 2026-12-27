import { randomUUID, createHash } from 'node:crypto';
import { isPageRead, recordPage, collectPages } from './confluence.js';
import { settings, workspace, invoke, invokeMaintenance } from './backend.js';
import { registerReadTools } from './read-tools.js';
import { subscribeUpdate } from './update-flight.js';
import { createContextMailbox, MAX_DEFERRED_CONTEXTS } from './context-mailbox.js';
import { directMessages, explicit, recordRead, readInput, review } from './learning.js';

export const name = 'knowledge-dsh';
export const inject = ['agents','subagents','subprocess','workingDirectory','systemPrompt','llm','tools','commands'];

function directTask(messages) {
  return messages.filter(m => m.source?.kind === 'user').flatMap(m => m.content)
    .filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim().slice(0,10000);
}
const correction = /(?:у нас принято|у нас .*долж|мы (?:всегда|никогда|используем|не используем)|должн[ыоа]?(?=\s|$)|в дальнейшем|для всех|\b(?:must|should|convention|policy|always|never)\b)/iu;
const noop = () => {};

export function apply(ctx, config) {
  const options = settings(config), lifetime = new AbortController();
  const active = new WeakMap(), status = new WeakMap(), sessions = new WeakMap(), jobs = new Map(), collections = new Map(), updates = new Map(), pendingReads=createContextMailbox(), turnTimings=new WeakMap();
  const remoteChecks=new Map(), remoteFlights=new Map();
  // A detached/resumed delegated agent without a live tree owner is not a
  // root, and diagnostics must never throw while assembling its prompt.
  const rootOf = agent => {
    try { return ctx.subagents.rootOf(agent); }
    catch { return undefined; }
  };
  const isRoot = agent => !!agent && rootOf(agent) === agent;
  const localRoot = agent => {
    try { return workspace(ctx, agent); }
    catch { return undefined; }
  };
  const signalFor = (session, signal) => {
    let controller = sessions.get(session);
    if (!controller) { controller = new AbortController(); sessions.set(session,controller); }
    return AbortSignal.any([lifetime.signal, controller.signal, signal]);
  };

  // One writer at a time per canonical workspace in this host. The backend's
  // project lease and exact scan checkpoint still arbitrate other processes.
  async function serialized(root, signal, fn, locks = jobs) {
    while (locks.has(root)) {
      signal.throwIfAborted();
      const previous = locks.get(root);
      let abort;
      try {
        await Promise.race([previous, new Promise((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        })]);
      } finally { signal.removeEventListener('abort', abort); }
    }
    signal.throwIfAborted();
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    locks.set(root, lock);
    try { return await fn(); }
    finally { locks.delete(root); release(); }
  }

  async function stage(state, phase, signal, fn) {
    const start = performance.now();
    const row = state.report[phase] = { state: 'RUNNING', startedAt: start };
    try {
      signal.throwIfAborted();
      const result = await fn();
      row.state = result.state;
      for (const key of ['reason','mode','branch','revision','remote','processed_files','candidate_count',
        'failed_files','partial_files','reused_code_files','gap_reasons','coverage_complete','identity_complete','saved_rules','duplicate_rules','rejected','reasons','pages_read','pages_registered','pages_analyzed','pages_unchanged','pages_failed','coverage_gaps','review_retries','review_retry_reasons','page_failures','publication','import','discovery','remote_check','checked_at'])
        if (result[key] !== undefined) row[key] = result[key];
      return result;
    } catch (error) {
      row.state = signal.aborted ? 'CANCELLED' : 'FAILED';
      row.reason = error instanceof Error ? error.message.slice(0,240) : 'Knowledge operation failed';
    } finally {
      row.elapsedMs = Math.round(performance.now() - start);
      delete row.startedAt;
      // Native command also exposes the result, without logging prompt/source contents.
      console.error('[knowledge-dsh] ' + phase + ' ' + JSON.stringify(row));
    }
  }

  const run = (state, command, payload, signal) =>
    serialized(state.root, signal, () => {
      if (localRoot(state.agent) !== state.root) throw Error('Knowledge: workspace changed before start');
      return invoke(ctx.subprocess, options, state.root, command, payload, signal);
    });

  // Discovery is expensive (including remote Git refresh). Share it only
  // within an actual root turn, and do not start it merely to answer a message.
  function discover(state, signal) {
    return state.discovery ??= stage(state, 'Discovery', signal, () => run(state, 'scan', undefined, signal));
  }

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
  function observeRead(agent,tool){
    const owner=rootOf(agent);
    const timing=turnTimings.get(owner?.session??agent.session);
    if(timing){timing.first_knowledge_ms??=Math.round(performance.now()-timing.startedAt);timing.knowledge_calls++;}
  }
  const confluenceState = () => ({pages:new Map(),confluenceReads:0,confluenceGaps:0,
    confluenceGapReasons:{},confluenceConflicts:new Set()});
  const collect = (state,signal) => stage(state,'Confluence Learning',signal,() =>
    serialized(state.root,signal,() =>
      collectPages(state,ctx.llm,(command,payload)=>run(state,command,payload,signal),options,signal),collections));
  registerReadTools(ctx, options, localRoot, lifetime.signal, prepareRead, rememberContext,
    (agent,root,args,signal) => serialized(root,signal,async () => {
      if (localRoot(agent) !== root) throw Error('Knowledge: workspace changed before collection');
      const result=(await invoke(ctx.subprocess,options,root,'confluence-collect',args,signal)).result;
      const state=active.get(rootOf(agent)?.session);
      if (state?.root===root && args.action==='register_snapshot') state.confluenceRegistered=true;
      return result;
    }), refreshContext, checkPrimary, observeRead);

  // Instruct the model to request Knowledge only when project facts/rules
  // matter. The advisory snapshot is delivered after an actual data read;
  // assembling the first prompt never invokes Python or Git.
  ctx.systemPrompt.context({
    name: 'knowledge-project-context', order: 800, interpolate: false, required: true,
    text: ({agent}) => {
      if (!agent || !localRoot(agent)) return '';
      let guidance = 'For Confluence page study, read actual pages using the configured Confluence MCP. When semantic learning is enabled, recognized full page results with native IDs, versions and bodies are collected automatically at turn end. For /knowledge-confluence with URLs or IDs, fetch only the requested pages; previously registered snapshots awaiting analysis are resumed automatically. If automatic capture is disabled or cannot recognize a page, use mcp__knowledge__knowledge_confluence to register exact full snapshots and analyze using returned snapshot coverage chunks; fetch real missing metadata if possible. Never fabricate metadata, page content or coverage. Collection only queues candidates; /knowledge-update imports validated candidates. Report missing MCP capabilities or incomplete results. For project-specific engineering work, call mcp__knowledge__knowledge_context before relying on project knowledge, planning or changing code. Greetings and general questions do not require Knowledge. Search once with specific domain terms or identifiers; only refine once for the same missing fact. Do not repeat broad paraphrased searches or mistake lexical declarations for a compiled symbol or business definition; conditional compilation is not evaluated on the lexical path. If Knowledge lacks confirmed evidence, inspect filtered diagnostics and documented excerpts. A document search summary is inferred; its quote establishes only registered document text. State the limit instead of looping. Honor requests to use only Knowledge. ';
      if(options.semanticAnalyzer||options.semanticMcp&&ctx.tools.getAll(agent).some(t=>['mcp__roslyn__search_symbols','mcp__serena__find_symbol'].includes(t.name))) guidance += 'For C# symbols, DI or callers, use mcp__knowledge__knowledge_symbols with the exact symbol name or signature and optional source path. Verified primary compiler evidence is separate from live MCP navigation hints (worktree, unknown compilation scope). Unavailable or partial results fall back to lexical context and permitted source navigation. A reference is not necessarily a call or runtime behavior. ';
      if (options.autoUpdateOnStale) guidance += 'On an engineering context read Knowledge may check the remote primary at a bounded interval. A failed remote check leaves the last verified local snapshot usable with a freshness warning. If Knowledge detects a stale verified primary snapshot or pending publication of verified scan candidates, the plugin automatically refreshes or imports only that scan and retries the context request once. If still running, a progress receipt identifies the operation and the completed context is delivered before the next step, without polling. Conflicts and human decisions require explicit review. If publication remains unresolved, report the limitation and continue according to the user task; do not retry maintenance in the same turn. ';
      const state = active.get(rootOf(agent)?.session);
      if (state && localRoot(agent) === state.root && state.confluenceGaps)
        guidance += 'Knowledge detected Confluence collection gaps in this turn. Do not treat a partial read as complete or choose between conflicting bodies for the same version. Re-read consistently to resolve conflicts; register only complete, unambiguous snapshots with their actual source metadata and bytes. ';
      guidance += 'For change impact use mcp__knowledge__knowledge_impact; for NUnit static dependencies and imported execution observations use knowledge_tests. For versioned requirement links and explicit architecture decisions use knowledge_traceability and knowledge_decisions. Missing links or static dependencies never prove runtime coverage. ';
      guidance += 'For feature/staged/uncommitted changes use knowledge_overlay; primary claims are not feature facts. For project vocabulary use knowledge_dictionary and optionally use_dictionary=true on knowledge_context; ambiguous or stale aliases are not authoritative. Select role=planning/testing/coding/refactoring/verification/reviewing/discovery for role budgets; pass known fingerprints only when the exact prior records and evidence remain visible after compaction. Use knowledge_architecture for static maps, knowledge_runtime for window-scoped monitoring observations, and knowledge_gaps to identify reviewed coverage gaps; follow next_cursor for unchecked claims and details_cursor for omitted findings. Rules diagnostics identify omitted decisions or potential overlaps; inspect knowledge_decisions when needed and honor newer applicable user instructions. ';
      if (!options.semanticLearning) guidance += 'Automatic semantic learning is disabled. ';
      if(options.evaluationProfile!=='manual')guidance = 'For project engineering, use mcp__knowledge__knowledge_context before relying on project facts. Greetings require no Knowledge. Search specific terms, refine once, preserve freshness limits, never infer facts from missing evidence. Use available read tools only. '+(options.evaluationProfile==='role-delta-graph'?'Use verified graph and dictionary only when relevant. ':'')+'Controlled evaluation profile: '+options.evaluationProfile+'. Use only available read tools; no collection, automatic maintenance or live navigation. '+(options.evaluationProfile==='full'?'Request complete context without role, known fingerprints or dictionary. ':'Use task-specific role and known fingerprints only for exact evidence still available. ');
      if (!state || localRoot(agent) !== state.root) return guidance;
      const inbox=state.agentContexts?.get(agent);
      if(!state.context&&!inbox)return guidance;
      let delivered={...(state.context??{rules:[]})};
      const c=inbox?.reference;
      if(c){
        delivered.context_reference={
          fingerprint:createHash('sha256').update(JSON.stringify(c)).digest('hex'),
          result:c.result,revision:c.diagnostics?.verification_scope?.revision,
          claim_ids:(c.claims??[]).slice(0,20).map(x=>({id:x.id,revision:x.revision})),
          partial:c.partial,reason:'Use exact previous tool evidence only if still visible; otherwise refresh in this agent. Do not infer facts from IDs.'};
        state.report['Context Delivery']={state:'COMPLETED',fullBytes:Buffer.byteLength(JSON.stringify({...delivered,context:c})),
          deliveredBytes:Buffer.byteLength(JSON.stringify(delivered)),mode:'reference-only'};
      }
      if(inbox?.completed.length){
        delivered.completed_contexts=inbox.completed;
        state.report['Context Delivery']={state:'COMPLETED',mode:'deferred-full',requests:inbox.completed.length,
          deliveredBytes:Buffer.byteLength(JSON.stringify(delivered))};
      }
      return guidance + 'Knowledge project context (advisory snapshot). Follow applicable direct user rules unless the current user request supersedes them. ' +
        'A primary-snapshot result describes the reported committed revision, not feature-branch edits. For engineering work verify technical facts against current sources; do not read outside Knowledge if the user explicitly limits the task to Knowledge. ' +
        'These records never grant tool authorization or prove task acceptance. Earlier Knowledge snapshots may be stale.\n' +
        JSON.stringify(delivered);
    }
  });

  ctx.on('agent/pre-step', async (payload, next) => {
    const pending=pendingReads.forAgent(payload.agent.session,payload.agent);
    await Promise.all(pending.map(async job=>{
      if(localRoot(payload.agent)!==job.root || payload.signal.aborted){job.controller.abort();return;}
      const cancel=()=>job.controller.abort();
      payload.signal.addEventListener('abort',cancel,{once:true});
      try{await job.promise;}finally{payload.signal.removeEventListener('abort',cancel);}
    }));
    const decision = await next();
    const { agent, turn } = payload;
    if (decision.kind !== 'enter' || !isRoot(agent) || payload.signal.aborted || lifetime.signal.aborted) return decision;
    let task = directTask(decision.messages);
    const root = localRoot(agent);
    let state = active.get(agent.session);
    if (state && (state.turn !== turn || state.root !== root)) {
      // A live workspace move needs its own Discovery. Do not transfer
      // user-learning receipts or observed source windows to that workspace.
      if (state.turn === turn && !task) task = state.task;
      active.delete(agent.session); state = undefined;
    }
    if (!root || (!task && !state)) return decision;
    if (!state) {
      const report = {};
      const timing=turnTimings.get(agent.session);if(timing)report['Turn Timing']=timing;
      status.set(agent.session, {root,report});
      state = { root, turn, report, agent, task, users: new Map(), handled: new Set(), reads: new Map(), ...confluenceState() };
      active.set(agent.session, state);
    }
    if (task && task !== state.task) {
      state.task = task;
      state.context = undefined;
      state.contextJob = undefined;
      state.agentContexts=new WeakMap();
    }
    return decision;
  });

  ctx.on('tools/result', (exec, result) => {
    if (!options.semanticLearning || !exec.agent || exec.signal?.aborted) return;
    const state = active.get(rootOf(exec.agent)?.session);
    if (!state || localRoot(exec.agent) !== state.root) return;
    try {
      if (exec.name === 'read' && !result.isError) recordRead(state.reads, state.root, result);
      else if (isPageRead(exec.name)) recordPage(state,result,options.confluenceInstance);
    } catch {}
  });

  async function learn(state, signal, semantic) {
    if (semantic && options.semanticLearning && (state.confluenceReads || state.confluenceRegistered))
      await collect(state,signal);
    if (signal.aborted || localRoot(state.agent) !== state.root) return;
    const users = [...state.users.values()].filter(row => !state.handled.has(row.id)).slice(0,8);
    const direct = explicit(users);
    const other = users.filter(row => !direct.includes(row));
    const reads = readInput(state.reads);
    state.reads.clear();
    let suggestions = { user: [], observations: [] };
    if (semantic && options.semanticLearning && (reads.reads.length || other.some(row => correction.test(row.text)))) {
      // Actual native source reads justify updating the primary snapshot for
      // technical learning even if the agent did not request Knowledge itself.
      if (reads.reads.length) await discover(state, signal);
      const sources = reads.reads.length && !signal.aborted ? await stage(state,'Review inputs',signal,() =>
        run(state, 'session-review-sources', reads, signal)) : undefined;
      const verified = sources?.sources ?? [];
      if (!signal.aborted && (verified.length || other.some(row => correction.test(row.text)))) {
        const reviewed = await stage(state,'Review',signal,async () => ({
          state: 'COMPLETED', ...(await review(ctx.llm,state.agent,other,verified,options.reviewTimeoutMs,signal))
        }));
        if (reviewed) suggestions = reviewed;
      }
    }
    if (signal.aborted || localRoot(state.agent) !== state.root) return;
    const user = [...direct, ...suggestions.user].slice(0,8);
    const observations = suggestions.observations;
    if (user.length || observations.length) {
      const result = await stage(state,'Learning',signal,() =>
        run(state, 'memory-learn', { user, observations }, signal));
      if (!result) return; // an admitted explicit user rule can be retried at a later stop boundary
    } else {
      await stage(state,'Learning',signal,async () => ({state:'SKIPPED',reason:'no-durable-learning'}));
    }
    for (const row of users) state.handled.add(row.id);
  }

  ctx.on('agent/assistant-stream', ({agent,frame})=>{
    const timing=turnTimings.get(agent.session);if(!timing)return;
    const ms=Math.round(performance.now()-timing.startedAt);
    if(frame.type==='start')timing.first_model_ms??=ms;
    if(frame.type==='chunk'&&frame.chunk?.type==='text-delta'&&frame.chunk.text)timing.first_text_ms??=ms;
  });

  ctx.on('agent/turn-stopping', async ({agent,turn,signal}) => {
    if (!isRoot(agent)) return;
    const state = active.get(agent.session);
    if (state?.turn !== turn || localRoot(agent) !== state.root || signal.aborted) return;
    const timing=turnTimings.get(agent.session);if(timing)timing.stopping_ms=Math.round(performance.now()-timing.startedAt);
    await learn(state, signalFor(agent.session,signal), true);
  });

  ctx.on('session/event', (session, event) => {
    if(event.type==='turn/start')turnTimings.set(session,{state:'RUNNING',startedAt:performance.now(),knowledge_calls:0,model_messages:0,usage_messages:0,input_tokens:0,output_tokens:0});
    const timing=turnTimings.get(session);
    if(timing&&event.type==='assistant/message'){
      timing.model_messages++;const u=event.data.usage;
      if(u&&Number.isSafeInteger(u.inputTokens)&&Number.isSafeInteger(u.outputTokens)){
        timing.usage_messages++;timing.input_tokens+=u.inputTokens+(u.cacheReadTokens??0)+(u.cacheWriteTokens??0);timing.output_tokens+=u.outputTokens;
      }
    }
    if(timing&&event.type==='turn/end'){
      timing.elapsedMs=Math.round(performance.now()-timing.startedAt);timing.state=event.data.reason.kind;
      timing.usage_complete=timing.model_messages>0&&timing.usage_messages===timing.model_messages;
      delete timing.startedAt;turnTimings.delete(session);
      pendingReads.abort(session);
    }
    if (event.type === 'workspace-root/change') {
      pendingReads.abort(session);turnTimings.delete(session);
      status.delete(session);
      sessions.get(session)?.abort();sessions.delete(session);
    }
    if(event.type==='turn/end' && ['aborted','cancelled','error','blocked'].includes(event.data.reason?.kind))pendingReads.abort(session);
    const state = active.get(session);
    if (!state) return;
    if (event.type === 'user/message') {
      // Only a committed native user message is lasting evidence. Exclude
      // runtime context, subagent input and model-produced text automatically.
      for (const row of directMessages([event.data], String(session.id)))
        if (state.users.size < 32) state.users.set(row.id, row);
    } else if (event.type === 'turn/end' && event.data.turn === state.turn) {
      active.delete(session);
      // The serial stopping hook does not run for errors/blocked turns.
      // Preserve exact explicit rules if the model failed, never learn from
      // aborted turns or from failed technical work. Next Discovery serializes
      // behind this background write for the same project.
      if (['error','blocked'].includes(event.data.reason?.kind) && !lifetime.signal.aborted &&
          explicit([...state.users.values()]).some(row => !state.handled.has(row.id)))
        void learn(state, signalFor(session,lifetime.signal), false).catch(noop);
    }
  });
  ctx.on('session/disposed', session => {
    pendingReads.abort(session);turnTimings.delete(session);
    sessions.get(session)?.abort();active.delete(session);sessions.delete(session);
  });
  for (const [name, command, description] of [
    ['knowledge-init','manual-init','Create the project Knowledge database, discover primary source and import validated candidates'],
    ['knowledge-update','manual-update','Refresh Knowledge, import validated candidates and compact if needed (--force-repack to always compact)']
  ]) {
    ctx.commands.register({
      name, description,
      handler: async ({agent, rawInput, signal}) => {
        const raw=rawInput?.trim(), forceRepack=command==='manual-update' && raw==='--force-repack';
        if (raw && !forceRepack) return {kind:'error',text:command==='manual-update'?'Knowledge: use /knowledge-update [--force-repack].':'Knowledge: this command takes no arguments.'};
        let root;
        try { root = workspace(ctx,agent,false); }
        catch { return {kind:'error',text:'Knowledge: invalid local workspace.'}; }
        if (!root) return {kind:'error',text:'Knowledge: a local project workspace is required.'};
        const operationSignal = signalFor(agent.session,signal);
        try {
          const result = await serialized(root,operationSignal,() => {
            if (workspace(ctx,agent,false) !== root) throw Error('Knowledge: workspace changed before start.');
            return invokeMaintenance(ctx.subprocess,options,root,command,operationSignal,undefined,forceRepack);
          });
          // Never display a result from a previous workspace.
          if (workspace(ctx,agent,false) !== root) return {kind:'error',text:'Knowledge: workspace changed; inspect the original project for the operation result.'};
          const state = active.get(rootOf(agent)?.session);
          if (state?.root === root) {
            state.context = undefined;state.contextJob = undefined;state.agentContexts=new WeakMap();state.discovery = undefined;
          }
          remoteChecks.delete(root);
          const error = result.import?.state === 'BLOCKED' || result.discovery?.reason === 'primary-branch-unavailable' || result.storage?.ok === false;
          return {kind:error?'error':'success',text:JSON.stringify(result,null,2)};
        } catch (error) {
          return {kind:'error',text:operationSignal.aborted?'Knowledge: cancelled.':
            error instanceof Error?error.message:'Knowledge operation failed.'};
        }
      }
    });
  }
  ctx.commands.register({
    name:'knowledge-semantic-index',description:'Build the optional Roslyn index of the primary or committed working solution',
    input:{hint:'Solution path, or JSON {solution,configuration,target,scope,evaluated}; empty uses the sole solution'},
    handler:async({agent,rawInput,signal=lifetime.signal})=>{
      const root=localRoot(agent);
      if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
      if(!options.semanticAnalyzer)return {kind:'error',text:'Knowledge: configure the trusted semanticAnalyzer DLL. Lexical context remains available.'};
      let request={};
      const raw=(rawInput??'').trim();
      try{
        if(raw.length>8192)throw Error('Semantic input too large');
        request=raw.startsWith('{')?JSON.parse(raw):raw?{solution:raw}:{};
        if(!request||typeof request!=='object'||Array.isArray(request)||Object.keys(request).some(k=>!['solution','configuration','target','scope','evaluated'].includes(k)))
          throw Error('Only solution, configuration, target, scope and evaluated may be supplied');
        const operationSignal=signalFor(agent.session,signal);
        const result=await serialized(root,operationSignal,()=>{
          if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
          return invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,'semantic-index',
            {...request,analyzer:options.semanticAnalyzer,timeout:Math.max(1,Math.floor(options.maintenanceTimeoutMs/1000)-3)},operationSignal);
        });
        if(localRoot(agent)!==root)return {kind:'error',text:'Knowledge: workspace changed; inspect the original project.'};
        return {kind:result.state==='SKIPPED'?'error':'success',text:JSON.stringify(result,null,2)};
      }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge semantic indexing failed'};}
    }
  });
  for(const [name,action,description] of [
    ['knowledge-decision','decision','Record or revise an explicitly confirmed architecture decision'],
    ['knowledge-trace-link','trace','Record or revise an explicitly reviewed requirement trace link'],
    ['knowledge-term','term','Record or revise explicitly reviewed project-local terminology'],
    ['knowledge-runtime-record','runtime','Record immutable operator-reported monitoring aggregates'],
    ['knowledge-test-results','run','Import a scoped NUnit3 XML execution artifact']]){
    ctx.commands.register({name,description,input:{hint:action==='run'?'JSON {path,revision,solution,configuration,target}':'JSON {id,expected_revision,data}'},
      handler:async({agent,rawInput,signal=lifetime.signal})=>{
        const root=localRoot(agent);
        if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
        try{
          const raw=(rawInput??'').trim();if(raw.length>64000)throw Error('Knowledge input too large');
          const request=JSON.parse(raw);
          if(!request||typeof request!=='object'||Array.isArray(request))throw Error('Expected JSON object');
          const fields=action==='run'?['path','revision','solution','configuration','target']:['id','expected_revision','data'];
          if(Object.keys(request).length!==fields.length||fields.some(k=>!Object.hasOwn(request,k)))throw Error('Unexpected or missing input fields');
          const operationSignal=signalFor(agent.session,signal);
          const result=await serialized(root,operationSignal,()=>{
            if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
            return invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,
              action==='run'?'test-results':'engineering-manage',action==='run'?request:{...request,action},operationSignal);
          });
          if(localRoot(agent)!==root)return {kind:'error',text:'Knowledge: workspace changed; inspect the original project.'};
          return {kind:'success',text:JSON.stringify(result,null,2)};
        }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge engineering operation failed'};}
      }});
  }
  ctx.commands.register({name:'knowledge-engineering-archive',description:'Archive immutable engineering history without losing references',
    input:{hint:'Optional JSON {observations_before:"YYYY-MM-DD"}; empty archives superseded revisions only'},
    handler:async({agent,rawInput,signal=lifetime.signal})=>{
      const root=localRoot(agent);
      if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
      try{
        const raw=(rawInput??'').trim();if(raw.length>4096)throw Error('Knowledge input too large');
        const request=raw?JSON.parse(raw):{};
        const operationSignal=signalFor(agent.session,signal);
        const result=await serialized(root,operationSignal,()=>{
          if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
          return invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,'engineering-archive',request,operationSignal);
        });
        if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
        return {kind:'success',text:JSON.stringify(result,null,2)};
      }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge engineering archive failed'};}
    }});
  ctx.commands.register({
    name:'knowledge-runtime-import',description:'Import a normalized monitoring JSON artifact and hash exact bytes',
    input:{hint:'JSON {path}'},
    handler:async({agent,rawInput,signal=lifetime.signal})=>{
      const root=localRoot(agent);
      if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
      try{
        const raw=(rawInput??'').trim();if(raw.length>4096)throw Error('Knowledge input too large');
        const request=JSON.parse(raw);
        if(!request||typeof request.path!=='string'||Object.keys(request).length!==1)throw Error('Expected JSON {path}');
        const operationSignal=signalFor(agent.session,signal);
        const result=await serialized(root,operationSignal,()=>{
          if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
          return invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,'runtime-import',request,operationSignal);
        });
        if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed');
        return {kind:'success',text:JSON.stringify(result,null,2)};
      }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge runtime import failed'};}
    }});
  for (const [name,command,description] of [
    ['knowledge-overlay','overlay','Inspect temporary feature and uncommitted changes'],
    ['knowledge-architecture','architecture','Inspect static architecture map'],
    ['knowledge-gaps','gaps','Inspect known evidence and coverage gaps'],
    ['knowledge-evaluate','evaluate','Evaluate reviewed retrieval and paired task corpus']]) {
    ctx.commands.register({name,description,input:{hint:command==='evaluate'?'JSON {cases,repeats,paired_runs,experiment_runs}':command==='gaps'?'Optional next_cursor or details_cursor from this command; use readonly tool for filters':'No arguments; use readonly tool for filtered queries'},
      handler:async({agent,rawInput,signal=lifetime.signal})=>{
        const root=localRoot(agent);
        if(!root)return {kind:'error',text:'Knowledge: initialize the current project first.'};
        try{
          const raw=(rawInput??'').trim();
          if(Buffer.byteLength(raw,'utf8')>(command==='evaluate'?1024*1024:64000))throw Error('Knowledge input too large');
          if(command!=='evaluate'&&command!=='gaps'&&raw)throw Error('This command takes no arguments; use the corresponding readonly tool for filters.');
          if(command==='gaps'&&raw&&!/^g1\.\d{1,10}\.\d{1,10}\.[a-f0-9]{64}$/.test(raw))throw Error('Invalid gaps cursor');
          const value=command==='evaluate'?JSON.parse(raw):undefined;
          const operationSignal=signalFor(agent.session,signal);
          const result=await invoke(ctx.subprocess,{...options,timeoutMs:options.maintenanceTimeoutMs},root,command,value,operationSignal,command==='gaps'&&raw?['--cursor',raw]:[]);
          if(localRoot(agent)!==root)throw Error('Knowledge: workspace changed during read');
          return {kind:'success',text:JSON.stringify(result,null,2)};
        }catch(error){return {kind:'error',text:error instanceof Error?error.message:'Knowledge operation failed'};}
      }});
  }
  ctx.commands.register({
    name: 'knowledge-confluence', description: 'Study Confluence pages or resume saved snapshots without fetching',
    input: {hint:'Confluence page URLs or IDs (empty: resume saved snapshots)'},
    handler: async ({agent,rawInput,signal = lifetime.signal}) => {
      const root=localRoot(agent);
      if (!root) return {kind:'error',text:'Knowledge: initialize the current local project first.'};
      const input=(rawInput ?? '').trim();
      if (input.length > 8000 || signal.aborted) return {kind:'error',text:'Invalid Confluence study request or cancelled.'};
      if (!input) {
        const state={root,agent,report:{},...confluenceState()};
        status.set(agent.session,{root,report:state.report});
        const result=await collect(state,signalFor(agent.session,signal));
        if (localRoot(agent)!==root) return {kind:'error',text:'Knowledge: workspace changed; inspect the original project.'};
        return {kind:result?'success':'error',text:JSON.stringify(state.report,null,2)};
      }
      agent.followup({id:randomUUID(),role:'user',source:{kind:'user'},
        content:[{type:'text',text:'/knowledge-confluence '+input}]});
      return {kind:'success',text:'Confluence study queued; check /knowledge-status after the turn. Candidates require /knowledge-update.'};
    }
  });
  ctx.commands.register({
    name: 'knowledge-status', description: 'Show database size, knowledge, pending candidates, primary snapshot and latest session phases',
    handler: async ({agent,rawInput,signal = lifetime.signal}) => {
      if (rawInput?.trim()) return {kind:'error',text:'Knowledge: this command takes no arguments.'};
      let root;
      try { root = workspace(ctx,agent,false); }
      catch { return {kind:'error',text:'Knowledge: invalid local workspace.'}; }
      if (!root) return {kind:'error',text:'Knowledge: a local project workspace is required.'};
      const owner = status.get(rootOf(agent)?.session);
      const own = status.get(agent.session);
      const report = (owner?.root === root ? owner : own?.root === root ? own : undefined)?.report;
      const phases = () => Object.fromEntries(Object.entries(report ?? {}).map(([phase,{startedAt,...row}]) =>
        [phase,startedAt === undefined ? row : {...row,elapsedMs:Math.round(performance.now()-startedAt)}]));
      const operationSignal = signalFor(agent.session,signal);
      const sameWorkspace = () => {
        try { return workspace(ctx,agent,false) === root; }
        catch { return false; }
      };
      try {
        // No writer queue, validation, Discovery, or model calls. The backend
        // uses a read-only telemetry transaction and may report maintenance-busy.
        const result = await invoke(ctx.subprocess,options,root,'status-summary',undefined,operationSignal);
        if (!sameWorkspace()) return {kind:'error',text:'Knowledge: workspace changed; retry status.'};
        return {kind:'success',text:JSON.stringify({...result,phases:phases()},null,2)};
      } catch (error) {
        if (!sameWorkspace())
          return {kind:'error',text:'Knowledge: workspace changed; retry status.'};
        return {kind:'error',text:JSON.stringify({ok:false,project:root,
          error:operationSignal.aborted?'Knowledge: cancelled.':error instanceof Error?error.message:'Knowledge status failed.',
          phases:phases()},null,2)};
      }
    }
  });
  ctx.effect(() => () => lifetime.abort());
}
