import { createHash } from 'node:crypto';
import { applyServer } from './server.js';
import { isPageRead, recordPage, collectPages } from './confluence.js';
import { settings, workspace, invoke } from './backend.js';
import { registerReadTools } from './read-tools.js';
import { createContextService } from './context-service.js';
import { registerContextPrompt } from './context-prompt.js';
import { registerProjectCommands } from './project-commands.js';
import { createReadPool } from './read-pool.js';
import { createLearningQueue } from './learning-queue.js';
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
  if (config?.serverUrl !== undefined) return applyServer(ctx,config);
  const options = settings(config), lifetime = new AbortController();
  const learningPool=createReadPool(ctx.subprocess,options,lifetime.signal,true);
  const active = new WeakMap(), status = new WeakMap(), sessions = new WeakMap(), jobs = new Map(), collections = new Map(), turnTimings=new WeakMap();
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
        'failed_files','partial_files','reused_code_files','gap_reasons','coverage_complete','identity_complete','saved_rules','duplicate_rules','rejected','reasons','pages_read','pages_registered','pages_analyzed','pages_unchanged','pages_failed','coverage_gaps','retry_count','review_retries','review_retry_reasons','page_failures','publication','import','discovery','remote_check','checked_at','remaining_files','processed_this_call','checkpoint_pending','cache_hit','learning_profile','retry_pending','retry_after_ms','remaining_ready','token_usage'])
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
      if(options.persistentLearning&&(['scan','session-review-sources','session-review-ack','memory-learn'].includes(command)||command==='confluence-collect'&&payload?.action!=='register_snapshot'))
        return learningPool.pooled(state.root,{command,payload,total_files:options.learningMaxFiles,budget_ms:options.learningBudgetMs,interval_ms:options.remoteCheckIntervalMs,profile:options.profileLearning},signal).then(response=>response===undefined?invoke(ctx.subprocess,options,state.root,command,payload,signal):JSON.parse(response));
      return invoke(ctx.subprocess, options, state.root, command, payload, signal);
    });

  // Discovery is expensive (including remote Git refresh). Share it only
  // within an actual root turn, and do not start it merely to answer a message.
  function discover(state, signal) {
    return state.discovery ??= stage(state, 'Discovery', signal, () => run(state, 'scan', undefined, signal));
  }

  const contextService = createContextService(ctx, { options, lifetime, active, status, rootOf,
    localRoot, signalFor, serialized, stage, run });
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
  registerReadTools(ctx, options, localRoot, lifetime.signal, contextService.prepareRead, contextService.rememberContext,
    (agent,root,args,signal) => serialized(root,signal,async () => {
      if (localRoot(agent) !== root) throw Error('Knowledge: workspace changed before collection');
      const result=(await invoke(ctx.subprocess,options,root,'confluence-collect',args,signal)).result;
      const state=active.get(rootOf(agent)?.session);
      if (state?.root===root && args.action==='register_snapshot') state.confluenceRegistered=true;
      return result;
    }), contextService.refreshContext, contextService.checkPrimary, observeRead);

  registerContextPrompt(ctx, { options, active, rootOf, localRoot });

  ctx.on('agent/pre-step', async (payload, next) => {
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
    background.attach(agent,root);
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
    if (signal.aborted || localRoot(state.agent) !== state.root) return false;
    const users = [...state.users.values()].filter(row => !state.handled.has(row.id)).slice(0,8);
    const direct = explicit(users);
    const other = users.filter(row => !direct.includes(row));
    if(options.backgroundLearning&&semantic&&direct.length){
      const saved=await stage(state,'Explicit learning',signal,()=>run(state,'memory-learn',{user:direct,observations:[]},signal));
      if(!saved||saved.state==='SKIPPED')return false;
      for(const row of direct)state.handled.add(row.id);
      direct.length=0;
    }
    state.checkpoint?.();
    if (semantic && options.semanticLearning && !state.confluenceDone && (state.confluenceReads || state.confluenceRegistered)){
      const collected=await collect(state,signal);
      if(!collected)return false;
      if(state.checkpoint&&collected.retry_pending)return false;
      state.confluenceDone=true;state.checkpoint?.();
    }
    if(state.learningDone){
      if(state.reviewAck){
        const ack=await stage(state,'Review cache',signal,()=>run(state,'session-review-ack',state.reviewAck,signal));
        if(!ack&&state.report['Review cache']?.reason!=='Knowledge: review-cache-source-changed')return false;
        state.reviewAck=undefined;state.checkpoint?.();
      }
      return true;
    }
    const reads = state.savedReads??readInput(state.reads);
    let reviewKey,reviewRoute,reviewCompleted=false;
    let suggestions = { user: [], observations: [] };
    if (semantic && options.semanticLearning && (reads.reads.length || other.some(row => correction.test(row.text)))) {
      // Actual native source reads justify updating the primary snapshot for
      // technical learning even if the agent did not request Knowledge itself.
      if (reads.reads.length) {
        const discovery=await discover(state,signal);
        if(!discovery||discovery.checkpoint_pending)return false;
      }
      const route=options.learningRoute??state.agent.model.current();
      const cacheable=route&&!other.some(row=>correction.test(row.text));
      const sources = reads.reads.length && !signal.aborted ? await stage(state,'Review inputs',signal,() =>
        run(state, 'session-review-sources', {...reads,...(cacheable?{review_route:[route.provider,route.model]}:{})}, signal)) : undefined;
      if(reads.reads.length&&!sources)return false;
      const verified = sources?.sources ?? [];
      reviewKey=sources?.review_key;reviewRoute=cacheable?[route.provider,route.model]:undefined;
      if (!signal.aborted && (verified.length || other.some(row => correction.test(row.text)))) {
        if(!route)return false;
        const inputKey=createHash('sha256').update(JSON.stringify([route.provider,route.model,cacheable?[]:other,verified])).digest('hex');
        const prior=state.reviewResult;
        if(prior?.inputKey===inputKey){
          // Rehydrate anchors from freshly verified primary bytes, not from
          // the spool. Model proposals remain untrusted until Python admission.
          suggestions={user:other.filter(u=>prior.user.includes(u.id)),observations:prior.observations.flatMap(item=>{
            const source=verified.find(s=>s.path===item.path&&s.hash===item.hash);
            const anchor=source?.lines.find(l=>l.number===item.line)?.text;
            return anchor?[{path:item.path,line:item.line,statement:item.statement,anchor,hashes:[item.hash]}]:[];
          })};
          reviewCompleted=prior.cacheable&&suggestions.observations.length===prior.observations.length;
        }else{
          const reviewed = await stage(state,'Review',signal,async () => ({
            state: 'COMPLETED', ...(await review(ctx.llm,state.agent,cacheable?[]:other,verified,options.reviewTimeoutMs,signal,route))
          }));
          if (!reviewed)return false;
          suggestions=reviewed;reviewCompleted=reviewed.cacheable===true;
          // Save only bounded untrusted proposals, source hashes and selected
          // exact user IDs; do not persist source anchors or model reasoning.
          if(state.checkpoint){
            state.reviewResult={inputKey,cacheable:reviewCompleted,user:reviewed.user.map(u=>u.id),
              observations:reviewed.observations.map(o=>({path:o.path,line:o.line,statement:o.statement,hash:o.hashes[0]}))};
            state.checkpoint();
          }
        }
      }
    }
    if (signal.aborted || localRoot(state.agent) !== state.root) return false;
    const user = [...direct, ...suggestions.user].slice(0,8);
    const observations = suggestions.observations;
    if (user.length || observations.length) {
      const result = await stage(state,'Learning',signal,() =>
        run(state, 'memory-learn', { user, observations }, signal));
      if (!result||result.state==='SKIPPED') return false;
      if(result.rejected)reviewCompleted=false;
    } else {
      await stage(state,'Learning',signal,async () => ({state:'SKIPPED',reason:'no-durable-learning'}));
    }
    for (const row of users) state.handled.add(row.id);
    // Persist the completed admission before acknowledging the review cache.
    // The receipt contains only verified input hashes, never model output.
    state.learningDone=true;state.reviewResult=undefined;
    if(reviewCompleted&&reviewKey)state.reviewAck={...reads,review_route:reviewRoute,review_key:reviewKey};
    state.checkpoint?.();
    if(state.reviewAck){
      const ack=await stage(state,'Review cache',signal,()=>run(state,'session-review-ack',state.reviewAck,signal));
      if(!ack&&state.report['Review cache']?.reason!=='Knowledge: review-cache-source-changed')return false;
      state.reviewAck=undefined;state.checkpoint?.();
    }
    state.reads.clear();
    return true;
  }

  const background=createLearningQueue({lifetime:lifetime.signal,localRoot,learn,enabled:options.backgroundLearning&&options.semanticLearning,preemptAll:options.learningPreemptAll});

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
    if(!options.backgroundLearning||!options.semanticLearning)await learn(state, signalFor(agent.session,signal), true);
  });

  ctx.on('session/event', (session, event) => {
    if(event.type==='turn/start')background.start(session);
    if(event.type==='turn/end')background.end(session);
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
      contextService.abort(session);
    }
    if (event.type === 'workspace-root/change') {
      contextService.abort(session);turnTimings.delete(session);
      status.delete(session);
      background.detach(session,true);
      sessions.get(session)?.abort();sessions.delete(session);
    }
    if(event.type==='turn/end' && ['aborted','cancelled','error','blocked'].includes(event.data.reason?.kind))contextService.abort(session);
    const state = active.get(session);
    if (!state) return;
    if (event.type === 'user/message') {
      // Only a committed native user message is lasting evidence. Exclude
      // runtime context, subagent input and model-produced text automatically.
      for (const row of directMessages([event.data], String(session.id)))
        state.users.set(row.id, row);
    } else if (event.type === 'turn/end' && event.data.turn === state.turn) {
      active.delete(session);
      if(options.backgroundLearning&&options.semanticLearning&&event.data.reason?.kind==='completed'&&localRoot(state.agent)===state.root)background.enqueue(state);
      // The serial stopping hook does not run for errors/blocked turns.
      // Preserve exact explicit rules if the model failed, never learn from
      // aborted turns or from failed technical work. Next Discovery serializes
      // behind this background write for the same project.
      if (['error','blocked'].includes(event.data.reason?.kind) && !lifetime.signal.aborted &&
          explicit([...state.users.values()]).some(row => !state.handled.has(row.id))){
        if(options.backgroundLearning&&options.semanticLearning)background.enqueue({...state,...confluenceState(),captureIssues:new Map(),
          users:new Map(explicit([...state.users.values()]).map(u=>[u.id,u])),reads:new Map()});
        else void learn(state, signalFor(session,lifetime.signal), false).catch(noop);
      }
    }
  });
  ctx.on('session/disposed', session => {
    contextService.abort(session);turnTimings.delete(session);
    background.detach(session);
    sessions.get(session)?.abort();active.delete(session);sessions.delete(session);
  });
  registerProjectCommands(ctx, { options, lifetime, active, status, rootOf, localRoot,
    signalFor, serialized, invalidateRoot: contextService.invalidateRoot, maintenanceStatus:contextService.maintenanceStatus, collect, confluenceState, learningStatus:background.status,learningRetry:background.retryFailed });
  ctx.effect(() => () => lifetime.abort());
}
