// A bounded, fixed-workspace readonly worker. The Python process owns its
// validation cache; no model-supplied digest can activate or skip validation.
import { invokeRead } from './backend.js';
import { fileURLToPath } from 'node:url';

const MAX_FRAME = 6 * 1024 * 1024;
const MAX_INPUT = 65536;
const MAX_WORKERS = 4;
// Keep the allowlist aligned with native_read.POOLED_READ_TOOLS. Context
// and engineering have independent lanes to avoid a head-of-line slow gap
// scan. Busy lanes use the existing managed one-shot fallback, never queue.
export const POOLED_READ_TOOLS = new Set([
  'knowledge_context','knowledge_get_claim','knowledge_get_evidence',
  'knowledge_symbols','knowledge_impact','knowledge_tests',
  'knowledge_traceability','knowledge_decisions','knowledge_overlay',
  'knowledge_dictionary','knowledge_architecture','knowledge_runtime','knowledge_gaps'
]);

export function createReadPool(subprocess, options, lifetime, learning=false) {
  const workers = new Map(), settling=new Set();
  const idleMs=options.readWorkerIdleMs;
  let sequence=0;
  function retire(w, error=Error('Knowledge read worker stopped')) {
    if (w.closed) return w.settled;
    w.closed=true;
    clearTimeout(w.idle);
    if (workers.get(w.key)===w) workers.delete(w.key);
    w.fail?.(error);
    w.handle.terminate();
    w.settled=Promise.resolve().then(async()=>{
      if (!await w.handle.waitForExit(AbortSignal.timeout(10000)))
        throw Error('Knowledge read worker range did not settle');
    });
    settling.add(w.settled);
    w.settled.then(()=>settling.delete(w.settled),()=>settling.delete(w.settled));
    w.settled.catch(()=>{});
    return w.settled;
  }
  function arm(w) {
    clearTimeout(w.idle);
    w.idle=setTimeout(()=>{void retire(w);},idleMs);
    w.idle.unref?.();
  }
  function start(root,key) {
    const handle=subprocess.spawn({
      argv:[options.python,'-I','-B','-X','utf8','-m',...(learning?['knowledge.core.learning_worker','--root',root]:['knowledge.adapters.dsh.native_read','--root',root,'--worker',...(options.profileReads?['--profile']:[])])],
      // Keep the installed plugin directory as cwd so an idle Windows child
      // cannot pin a project directory. --root is the sole project binding.
      cwd:fileURLToPath(new URL('.',import.meta.url)), signal:lifetime, graceMs:2000,
      stdio:{stdin:'pipe',stdout:'pipe',stderr:{maxBytes:4096}}
    });
    const w={root,key,handle,busy:false,closed:false,parts:[],bytes:0};
    workers.set(key,w);
    const stop=error=>{void retire(w,error instanceof Error?error:undefined);};
    handle.done.then(()=>stop(Error('Knowledge read worker exited')),stop);
    handle.stdin?.on('error',stop);
    handle.stdout?.on('error',stop);
    if(!handle.stdin||!handle.stdout){stop(Error('Knowledge read worker pipes unavailable'));throw Error('Knowledge read worker pipes unavailable');}
    handle.stdout.on('data',chunk=>{
      if(w.closed)return;
      const data=Buffer.from(chunk);
      const newline=data.indexOf(10);
      if(!w.busy || w.bytes+data.length>MAX_FRAME || (newline!==-1 && newline!==data.length-1)){
        stop(Error('Knowledge read worker invalid frame'));return;
      }
      w.parts.push(data);w.bytes+=data.length;
      if(newline<0)return;
      const raw=Buffer.concat(w.parts,w.bytes);
      w.parts=[];w.bytes=0;
      try{
        const frame=JSON.parse(raw.toString('utf8'));
        if(frame.id!==w.id || typeof frame.response!=='string')throw Error('Knowledge read worker invalid response');
        w.finish(frame);
      }catch(error){stop(error);}
    });
    return w;
  }
  async function pooled(root,request,signal) {
    signal.throwIfAborted();lifetime.throwIfAborted();
    const key=JSON.stringify([root,learning?'learning':request.tool==='knowledge_context'?'context':'engineering']);
    let w=workers.get(key);
    const started=performance.now(), reused=!!w;
    // A concurrent caller gets its own managed one-shot process. Its timeout
    // and cancellation cannot terminate another caller's active read.
    if(w?.busy)return undefined;
    if(!w){
      if(workers.size+settling.size>=MAX_WORKERS){
        const idle=[...workers.values()].find(x=>!x.busy);
        if(!idle)return undefined;
        await retire(idle);signal.throwIfAborted();lifetime.throwIfAborted();
        if(workers.has(key)||workers.size+settling.size>=MAX_WORKERS)return undefined;
      }
      w=start(root,key);
    }
    clearTimeout(w.idle);
    const id=++sequence, input=JSON.stringify({id,request})+'\n';
    if(Buffer.byteLength(input,'utf8')>MAX_INPUT){arm(w);return undefined;}
    w.busy=true;w.id=id;
    const deadline=AbortSignal.any([signal,lifetime,AbortSignal.timeout(learning?options.timeoutMs:options.readTimeoutMs)]);
    try{
      const frame=await new Promise((resolve,reject)=>{
        w.finish=resolve;w.fail=reject;
        const cancel=()=>{void retire(w,deadline.reason);};
        w.cancel=cancel;
        deadline.addEventListener('abort',cancel,{once:true});
        if(deadline.aborted){cancel();return;}
        w.handle.stdin.write(input,'utf8',error=>{if(error)void retire(w,error);});
      });
      deadline.throwIfAborted();
      const value=JSON.parse(frame.response);
      if(typeof value?.ok!=='boolean')throw Error('Knowledge read worker invalid result');
      if(options.profileReads && frame.profile?.phase==='knowledge-read' && Number.isFinite(frame.profile.elapsed_ms)){
        // Same opt-in numeric timing keys as the one-shot read.
        const keys=['projection_load','projection_save','projection_logical_digest','snapshot_digest','physical_snapshot_stream','semantic_graph_decode','gate_wait','sqlite_open','sqlite_records','graph_validation','receipt_validation','receipt_ownership',
          'git_snapshot','git_evidence','primary_selection','ranking','assembly','serialization','rules','mcp_transport','mcp_load','mcp_registration'];
        const timings=Object.fromEntries(keys.filter(k=>Number.isFinite(frame.profile.timings?.[k]?.ms)&&Number.isSafeInteger(frame.profile.timings[k]?.calls))
          .map(k=>[k,{ms:frame.profile.timings[k].ms,calls:frame.profile.timings[k].calls}]));
        console.error('[knowledge-dsh] Read timings '+JSON.stringify({worker:true,elapsed_ms:frame.profile.elapsed_ms,timings}));
      }
      if(learning&&value.learning_profile){
        const elapsedMs=Math.round(performance.now()-started);
        value.learning_profile={...value.learning_profile,worker_reused:reused,transport_ms:Math.max(0,elapsedMs-value.learning_profile.elapsed_ms)};
      }
      if(!value.ok)throw Error(learning?'Knowledge: '+(/^[a-z0-9-]{1,100}$/.test(value.error)?value.error:'backend-failed'):frame.response);
      return learning?JSON.stringify(value):frame.response;
    } catch(error) {
      // No automatic reuse of an uncertain/cancelled process.
      await retire(w,error);
      throw error;
    } finally {
      if(w.cancel)deadline.removeEventListener('abort',w.cancel);
      w.finish=w.fail=w.cancel=undefined;
      w.busy=false;
      if(!w.closed)arm(w);
    }
  }
  const dispose=async()=>{
    for(const w of [...workers.values()])void retire(w);
    await Promise.allSettled([...settling]);
  };
  lifetime.addEventListener('abort',()=>{void dispose();},{once:true});
  async function read(root,tool,args,signal,rulesTask) {
    // Engineering tools retain MCP validation in the Python worker.
    if(options.persistentReads && POOLED_READ_TOOLS.has(tool)){
      const response=await pooled(root,{tool,arguments:args,...(rulesTask?{rules_task:rulesTask}:{})},signal);
      if(response!==undefined)return response;
    }
    return invokeRead(subprocess,options,root,tool,args,signal,rulesTask);
  }
  return {read,dispose,pooled};
}
