import catalog from './read-tools.json' with { type: 'json' };
import { collectionActions } from './confluence.js';
import { createReadPool } from './read-pool.js';
import { providerNavigation, semanticCatalog } from './semantic-providers.js';
import { busyError } from './update-flight.js';

// A single foreground deadline covers preparation, worker startup, SQLite/Git
// reads and managed cleanup. Abort the transport at expiry, but do not wait
// for a stuck subprocess to finish terminating before returning a partial result.
export async function withinContextDeadline(parent,ms,run,isCurrent) {
  parent.throwIfAborted();
  const deadline=AbortSignal.timeout(ms);
  const signal=AbortSignal.any([parent,deadline]);
  let cancel;
  try{
    const stopped=new Promise((_,reject)=>{
      cancel=()=>reject(signal.reason);
      signal.addEventListener('abort',cancel,{once:true});
      if(signal.aborted)cancel();
    });
    return await Promise.race([Promise.resolve().then(()=>run(signal)),stopped]);
  }catch(error){
    parent.throwIfAborted();
    if(!isCurrent())throw Error('Knowledge: project changed during read; retry');
    if(!deadline.aborted&&!busyError(error))throw error;
    return {content:[{type:'text',text:JSON.stringify({ok:true,result:deadline.aborted?'context-timeout':'context-busy',
      claims:[],evidence:[],partial:true,diagnostics:{next_action:'Continue with allowed source code; do not poll Knowledge.'}})}]};
  }finally{signal.removeEventListener('abort',cancel);}
}

function withRemoteGap(raw,remote,maxBytes){
  const value=JSON.parse(raw);
  value.partial=true;
  if(value.result==='matches')value.result='matches-with-gaps';
  value.diagnostics??={};
  value.diagnostics.remote_check=remote;
  let encoded=JSON.stringify(value);
  if(Buffer.byteLength(encoded,'utf8')<=maxBytes)return encoded;
  delete value.diagnostics.remote_check.note;
  encoded=JSON.stringify(value);
  if(Buffer.byteLength(encoded,'utf8')<=maxBytes)return encoded;
  // A stale/publication receipt already conveys a partial result. Otherwise
  // explicitly withhold facts rather than hiding the remote freshness gap.
  if(value.maintenance?.reason==='update-in-progress')return raw;
  return JSON.stringify({ok:true,result:'remote-check-'+remote.state.toLowerCase(),claims:[],partial:true,
    diagnostics:{remote_check:{state:remote.state}}});
}

// Live DSH registry: each Agent sees only its current local initialized project.
// No global selected project; each bounded worker range binds one fixed root.
export function registerReadTools(ctx, options, localRoot, lifetime, prepareRead, rememberContext, collect, refreshContext, checkPrimary=()=>undefined, observeRead=()=>{}) {
  // A native collection and an external Knowledge MCP must not both expose
  // the same tool names in one host. Fail admission before registering ours.
  const existing=ctx.tools.getAll().filter(tool=>tool.name.startsWith('mcp__knowledge__'));
  if(existing.length)throw Error('Knowledge: duplicate MCP registration; remove the external Knowledge MCP when using knowledge-dsh');
  const pool = createReadPool(ctx.subprocess,options,lifetime);
  const views = new WeakMap(), versions = new WeakMap();
  const version = session => versions.get(session) ?? 0;
  ctx.on('session/event', (session,event) => {
    if (event.type === 'workspace-root/change') versions.set(session,version(session)+1);
  });
  const collection = {name:'knowledge_confluence',
    description:'Collect Confluence source snapshots and source-bound candidates (no plan approval or canonical writes). Only exact full pages obtained from the configured Confluence MCP; snapshot returns coverage descriptors for analysis.',
    inputSchema:{type:'object',properties:{action:{type:'string',enum:collectionActions},request:{type:'object'}},required:['action','request']}};
  // Qualification profiles isolate the experimental variable. No mutation
  // tool is exposed in a controlled run; full and delta exclude graph
  // and dictionary discovery. Manual mode is unchanged.
  const experimental=(options.evaluationProfile??'manual')!=='manual';
  const graphTools=new Set(['knowledge_symbols','knowledge_impact','knowledge_tests','knowledge_traceability','knowledge_architecture','knowledge_dictionary']);
  const visibleCatalog=experimental?catalog.filter(t=>options.evaluationProfile==='delta-graph'||!graphTools.has(t.name)):[...catalog,collection];
  const definitions = (expectedRoot,session,revision) => visibleCatalog.map(({name,description,inputSchema}) => ({
    name: 'mcp__knowledge__' + name,
    description: '[knowledge-native-v1] '+(name==='knowledge_symbols' && options.semanticMcp ? description+' DSH can also consult existing Roslyn/Serena MCP tools for partial worktree navigation hints, separately from verified compiler evidence.' : name === 'knowledge_context' && options.autoUpdateOnStale
      ? description.replace('No mutation.', 'If the verified primary snapshot is stale or its scan has unpublished eligible candidates, DSH schedules scoped refresh/import in the background without blocking the agent. Human decisions and conflicts require explicit review.') : description),
    parameters: {...inputSchema, additionalProperties: false},
    output: {
      // Preserve the former MCP canonical result, including PTC program consumers.
      schema: {type:'object',properties:{content:{type:'array',items:{}}},required:['content'],additionalProperties:false},
      render: (_args,value) => value.content
    },
    async execute(args, exec) {
      const current = localRoot(exec.agent);
      if (!expectedRoot || exec.agent?.session !== session ||
          current !== expectedRoot || version(session) !== revision)
        throw Error('Knowledge: current local project is unavailable or has changed; retry in the current project');
      observeRead(exec.agent,name);
      if(name==='knowledge_context'&&experimental){
        if(options.evaluationProfile==='full')args={...args,known:null,use_dictionary:false};
        else if(options.evaluationProfile==='delta')args={...args,use_dictionary:false};
      }
      const callerSignal = AbortSignal.any([exec.signal,lifetime]);
      const isCurrent = () => localRoot(exec.agent) === expectedRoot && version(session) === revision;
      const perform=async signal=>{
        // Capability and help requests only describe tools; they never scan.
        // Do the foreground read before launching its own remote check so it
        // cannot race against a writer initiated by this very request.
        let remote;
        const prepared=['knowledge_context','knowledge_get_claim','knowledge_get_evidence'].includes(name)
          ? await prepareRead(exec.agent,current,signal,name==='knowledge_context') : undefined;
        signal.throwIfAborted();
        if (!isCurrent()) throw Error('Knowledge: project changed during preparation; retry');
        let result;
        if (name === 'knowledge_confluence') {
          result = JSON.stringify(await collect(exec.agent,current,args,signal));
        } else {
          const read = (readSignal,limit) => pool.read(current,name,limit===undefined?args:{...args,max_bytes:limit},readSignal);
          if(prepared?.task){
            try{
              const combined=JSON.parse(await pool.read(current,name,args,signal,prepared.task));
              signal.throwIfAborted();
              if(!isCurrent())throw Error('Knowledge: project changed during bundled read');
              prepared.accept(combined);
              result=combined.response;
              if(typeof result!=='string'||JSON.parse(result).ok!==true)throw Error(result ?? 'Knowledge bundled read failed');
            }catch(error){prepared.fail();throw error;}
          }else result = await read(signal);
          signal.throwIfAborted();
          if (name === 'knowledge_context' && options.autoUpdateOnStale && isCurrent()){
            remote=checkPrimary(exec.agent,current);
            result = refreshContext(exec.agent,current,result,read,signal,isCurrent,args.max_bytes ?? 16000,remote);
          }
          if(name==='knowledge_context' && remote?.remote_check==='PENDING'){
            result=withRemoteGap(result,{state:'PENDING',operation_id:remote.operation_id,
              note:'Remote check is running; facts are scoped to the reported local tracked revision.'},args.max_bytes??16000);
          }
          if(name==='knowledge_context' && remote?.remote_check==='UNAVAILABLE'){
            const fetched=JSON.parse(result).diagnostics?.verification_scope?.last_successful_fetch?.at;
            if(!fetched||!remote.checked_at||Date.parse(fetched)<Date.parse(remote.checked_at))
              result=withRemoteGap(result,{state:'UNAVAILABLE',reason:remote.reason,
                note:'Current remote revision could not be verified; local tracked snapshot only.'},args.max_bytes??16000);
          }
          if (name === 'knowledge_symbols' && options.semanticMcp && isCurrent())
            result = JSON.stringify(await providerNavigation(ctx,options,exec.agent,current,args,signal,isCurrent,JSON.parse(result),exec.toolStep));
          if (name === 'knowledge_capabilities') {
            const value=JSON.parse(result);
            result=JSON.stringify({...value,...(experimental?{tools:value.tools?.filter(t=>visibleCatalog.some(v=>v.name===t))}:{}),native_collection:experimental?{enabled:false}:{tool:'knowledge_confluence',actions:collectionActions,canonical_writes:false},evaluation_profile:options.evaluationProfile,semantic_mcp:{enabled:options.semanticMcp,tools:semanticCatalog(ctx,exec.agent),authority:'navigation-only'}});
          }
        }
        // A host workspace switch during the read must not deliver old-project data.
        signal.throwIfAborted();
        if (!isCurrent()) throw Error('Knowledge: project changed during read; retry');
        if (name === 'knowledge_context') rememberContext(exec.agent,current,result,true);
        return {content:[{type:'text',text:result}]};
      };
      return name==='knowledge_context'?withinContextDeadline(callerSignal,Math.min(options.contextTimeoutMs,options.readTimeoutMs),perform,isCurrent):perform(callerSignal);
    }
  }));
  const unscoped = definitions(undefined);
  function visible(agent) {
    if (agent === undefined) return unscoped; // catalogs and permission rules
    const root = localRoot(agent);
    if (!root) { views.delete(agent); return []; }
    let view = views.get(agent);
    const revision = version(agent.session);
    if (!view || view.root !== root || view.revision !== revision) {
      view = {root,revision,tools:definitions(root,agent.session,revision)};
      views.set(agent,view);
    }
    return view.tools;
  }
  ctx.tools.include({
    get: (name,agent) => visible(agent).find(tool => tool.name === name),
    getAll: visible
  });
}
