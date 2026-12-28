// Project-local, durable intents. Source code is represented by line hashes;
// explicit/correction quotations and captured Confluence snapshots retain
// their original provenance for backend validation. A completed review may
// retain bounded untrusted proposals without source anchors until admission.
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync, lstatSync, realpathSync, readdirSync, openSync, writeFileSync,
  fsyncSync, closeSync, renameSync, unlinkSync, readFileSync } from 'node:fs';
import { readInput, explicit } from './learning.js';
const hash=value=>createHash('sha256').update(value).digest('hex');
const MAX_BYTES=17*1024*1024;
const MAX_ATTEMPTS=8;
const correction=/(?:у нас принято|у нас .*долж|мы (?:всегда|никогда|используем|не используем)|должн[ыоа]?(?=\s|$)|в дальнейшем|для всех|\b(?:must|should|convention|policy|always|never)\b)/iu;
// Match the backend's deny patterns before quoting a user message in the spool.
// The backend still performs its own authoritative admission checks.
const secret=/(?:password|api[_-]?key|access[_-]?token|secret)\s*[:=]\s*\S+|-----BEGIN .*PRIVATE KEY|\bBearer\s+\S+|\b(?:sk-|ghp_)[a-zA-Z0-9_-]{20,}|https?:\/\/[^/\s]+:[^/@\s]+@|--(?:password|token|secret)(?:[ =]|\\u0020)/i;
function directory(root,create=false){
  const base=join(root,'.knowledge'),path=join(base,'learning-jobs');
  if(realpathSync.native(base)!==base)throw Error('Unsafe Knowledge runtime');
  if(create)mkdirSync(path,{mode:0o700,recursive:true});
  try{
    const stat=lstatSync(path);
    if(!stat.isDirectory()||stat.isSymbolicLink()||realpathSync.native(path)!==path)throw Error('Unsafe Knowledge learning queue');
  }catch(error){if(!create&&error.code==='ENOENT')return undefined;throw error;}
  return path;
}
function entries(path){
  return path?readdirSync(path).filter(x=>/^[a-f0-9]{64}\.json$/.test(x)).map(id=>({id,at:lstatSync(join(path,id)).mtimeMs})).sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id)):[];
}
function atomic(path,name,json){
  const temp=join(path,randomUUID()+'.tmp'), fd=openSync(temp,'wx',0o600);
  try{
    try{writeFileSync(fd,json);fsyncSync(fd);}finally{closeSync(fd);}
    renameSync(temp,join(path,name));
    if(process.platform!=='win32'){const fd=openSync(path,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}
  }finally{try{unlinkSync(temp);}catch{}}
}
function cleanup(root){
  const path=directory(root);if(!path)return;
  for(const name of readdirSync(path).filter(x=>/^[a-f0-9-]{36}\.tmp$/.test(x))){
    try{const item=join(path,name),stat=lstatSync(item);if(stat.isFile()&&!stat.isSymbolicLink()&&Date.now()-stat.mtimeMs>86400000)unlinkSync(item);}catch{}
  }
}
function save(root,payload){
  const path=directory(root,true);
  const value={version:1,root,...payload};
  const json=JSON.stringify(value), id=hash(json)+'.json';
  if(Buffer.byteLength(json)>MAX_BYTES)throw Error('Knowledge learning queue input too large');
  // Disk is the backlog, not a fixed in-memory window. A full window must
  // never discard an explicit instruction. Each individual intent is bounded.
  try{lstatSync(join(path,id));return id;}catch(error){if(error.code!=='ENOENT')throw error;}
  atomic(path,id,json);
  persist(root,id,{version:1,handled:[],confluenceDone:false,priority:explicit(payload.users).length?0:1,created:Date.now()});
  return id;
}
function progress(root,id){
  const path=join(directory(root),id+'.progress');
  try{
    const stat=lstatSync(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>65536)throw Error('Invalid learning progress');
    const {value,checksum}=JSON.parse(readFileSync(path,'utf8'));
    if(checksum!==hash(JSON.stringify([id,value]))||value.version!==1)throw Error('Invalid learning progress');
    return value;
  }catch(error){if(error.code==='ENOENT')return {version:1,handled:[],confluenceDone:false};throw error;}
}
function persist(root,id,value){
  atomic(directory(root),id+'.progress',JSON.stringify({value,checksum:hash(JSON.stringify([id,value]))}));
}
function remove(root,id){
  const path=directory(root);
  for(const name of [id,id+'.progress'])try{unlinkSync(join(path,name));}catch(error){if(error.code!=='ENOENT')throw error;}
}
function load(root,id){
  const path=join(directory(root),id), stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>MAX_BYTES)throw Error('Unsafe Knowledge learning job');
  const raw=readFileSync(path,'utf8'),value=JSON.parse(raw);
  if(hash(raw)+'.json'!==id||value.version!==1||value.root!==root||!Array.isArray(value.reads?.reads)||
    !Array.isArray(value.users)||!Array.isArray(value.pages)||!Array.isArray(value.conflicts)||!Array.isArray(value.issues))throw Error('Invalid Knowledge learning job');
  return value;
}
function capture(state,reads=readInput(state.reads)){
  const hashed={reads:reads.reads.map(({path,lines})=>({path,lines:lines.map(({number,text})=>({number,sha256:hash(text.trim())}))}))};
  const users=[...state.users.values()].filter(u=>!state.handled.has(u.id)&&!secret.test(u.text)&&
    (explicit([u]).length||correction.test(u.text)));
  return {reads:hashed,users,pages:[...state.pages.entries()],conflicts:[...state.confluenceConflicts],
    issues:[...(state.captureIssues??new Map()).entries()],confluenceReads:state.confluenceReads,
    confluenceRegistered:!!state.confluenceRegistered,confluenceGaps:state.confluenceGaps,confluenceGapReasons:state.confluenceGapReasons};
}
function restore(root,agent,id,value,report,checkpoint){
  const saved=progress(root,id);
  const state={root,agent,report,users:new Map(value.users.map(u=>[u.id,u])),handled:new Set(saved.handled),reads:new Map(),
    savedReads:value.reads,jobId:id,pages:new Map(value.pages.filter(([k])=>!saved.registered?.includes(k))),confluenceConflicts:new Set(value.conflicts),
    captureIssues:new Map(value.issues.filter(([k])=>!saved.captured?.includes(k))),confluenceReads:value.confluenceReads,confluenceRegistered:value.confluenceRegistered||saved.confluenceRegistered,
    confluenceGaps:value.confluenceGaps,confluenceGapReasons:value.confluenceGapReasons,
    confluenceDone:saved.confluenceDone,learningDone:saved.learningDone,reviewAck:saved.reviewAck,reviewResult:saved.reviewResult};
  state.checkpoint=()=>checkpoint({...saved,handled:[...state.handled],confluenceDone:!!state.confluenceDone,
    learningDone:!!state.learningDone,reviewAck:state.reviewAck,reviewResult:state.reviewResult?.observations.some(o=>secret.test(o.statement))?undefined:state.reviewResult,
    registered:value.pages.filter(([k])=>!state.pages.has(k)).map(([k])=>k),
    captured:value.issues.filter(([k])=>!state.captureIssues.has(k)).map(([k])=>k),
    confluenceRegistered:!!state.confluenceRegistered});
  return state;
}
export function createLearningQueue({lifetime,localRoot,learn,enabled,preemptAll=true}){
  const foreground=new Set(), agents=new Map(), reports=new Map(), latest=new Map(), retries=new Map(), pendingWrites=[], metrics=new Map();
  function stats(root){if(!metrics.has(root))metrics.set(root,{completed:0,cancelled:0,retried:0,samples:[],cache_hits:0,cache_misses:0});return metrics.get(root);}
  function summary(root){const {samples,...rest}=stats(root),ordered=[...samples].sort((a,b)=>a-b);return {...rest,samples:ordered.length,p50_ms:ordered[Math.ceil(ordered.length*.5)-1]??null,p95_ms:ordered[Math.ceil(ordered.length*.95)-1]??null};}
  let lastRoot;
  let current,timer;
  const rootFor=session=>[...agents].find(([,sessions])=>sessions.has(session))?.[0];
  const blocked=root=>[...foreground].some(session=>preemptAll||!rootFor(session)||rootFor(session)===root);
  const blockedAll=()=>foreground.size>0&&(preemptAll||[...foreground].some(session=>!rootFor(session)));
  const status=root=>{
    if(!enabled)return {state:'DISABLED',pending:0};
    try{const jobs=entries(directory(root));return {state:current?.root===root?'RUNNING':blocked(root)?'PAUSED':'IDLE',pending:jobs.length,metrics:summary(root),oldest_ms:jobs.length?Math.max(0,Date.now()-jobs[0].at):0,unsaved:pendingWrites.filter(x=>x.root===root).length,failed:jobs.filter(({id})=>{try{return !!progress(root,id).failed;}catch{return true;}}).length,failed_jobs:jobs.flatMap(({id})=>{try{const p=progress(root,id);return p.failed?[{id,reason:p.reason,attempts:p.retry?.attempts}]:[];}catch{return [{id,reason:'invalid-learning-progress'}];}}).slice(0,12),latest_phases:Object.fromEntries(Object.entries(latest.get(root)??{}).map(([phase,{startedAt,...row}])=>[phase,startedAt===undefined?row:{...row,elapsedMs:Math.round(performance.now()-startedAt)}]))};}
    catch{return {state:'UNAVAILABLE'};}
  };
  function schedule(delay=0){
    if(!enabled||lifetime.aborted||blockedAll()||current||timer)return;
    timer=setTimeout(()=>{timer=undefined;void pump();},delay);timer.unref?.();
  }
  async function pump(){
    if(lifetime.aborted||blockedAll()||current)return;
    let selected, nextRetry=Infinity;
    for(let i=pendingWrites.length-1;i>=0;i--){
      const job=pendingWrites[i];try{const id=save(job.root,job.value);reports.set(JSON.stringify([job.root,id]),job.report);pendingWrites.splice(i,1);}catch{nextRetry=Math.min(nextRetry,Date.now()+5000);}
    }
    const roots=[...agents.keys()];const offset=(roots.indexOf(lastRoot)+1)%Math.max(1,roots.length);
    for(const root of [...roots.slice(offset),...roots.slice(0,offset)]){
      if(blocked(root))continue;
      const sessions=agents.get(root);
      for(const [session,agent] of sessions)if(localRoot(agent)!==root)sessions.delete(session);
      const agent=sessions.values().next().value;
      if(!agent){agents.delete(root);continue;}
      try{
        const candidates=entries(directory(root)).flatMap(job=>{try{return [{...job,saved:progress(root,job.id)}];}catch{return [];}})
          .sort((a,b)=>(a.saved.priority??1)-(b.saved.priority??1)||a.at-b.at||a.id.localeCompare(b.id));
        for(const {id,saved} of candidates){
          const key=JSON.stringify([root,id]);
          if(saved.failed)continue;
          const retry=retries.get(key)??saved.retry;
          if(retry&&retry.at>Date.now()){nextRetry=Math.min(nextRetry,retry.at);continue;}
          selected={root,agent,id,key};break;
        }
        if(selected)break;
      }catch{console.error('[knowledge-dsh] Learning queue unavailable');}
    }
    if(!selected){if(Number.isFinite(nextRetry))schedule(Math.max(100,nextRetry-Date.now()));return;}
    const {root,agent,id,key}=selected;lastRoot=root;
    const controller=new AbortController();current={root,agent,controller};
    const signal=AbortSignal.any([lifetime,controller.signal]);
    const report=reports.get(key)??{};latest.set(root,report);
    const started=performance.now();
    let completed=false, invalid=false, failure;
    try{
      let value;try{value=load(root,id);}catch(error){invalid=true;throw error;}
      const state=restore(root,agent,id,value,report,value=>persist(root,id,value));
      report['Background Learning']={state:'RUNNING',pending:entries(directory(root)).length};
      completed=await learn(state,signal,true);
      if(completed&&!signal.aborted){
        remove(root,id);
        reports.delete(key);retries.delete(key);
        const m=stats(root);m.completed++;m.samples.push(Math.round(performance.now()-started));if(m.samples.length>128)m.samples.shift();
        if(report['Review inputs']?.cache_hit===true)m.cache_hits++;else if(report['Review inputs']?.cache_hit===false)m.cache_misses++;
        report['Background Learning']={state:'COMPLETED',pending:entries(directory(root)).length};
      }else completed=false;
    }catch(error){completed=false;failure=error instanceof Error?error.message.slice(0,200):'learning-failed';}
    finally{
      if(!completed){
        if(signal.aborted)stats(root).cancelled++;else stats(root).retried++;
        let saved;try{saved=progress(root,id);}catch{saved={version:1,handled:[]};invalid=true;}
        const paused=signal.aborted||report.Discovery?.checkpoint_pending||report['Confluence Learning']?.retry_pending&&!report['Confluence Learning']?.pages_failed;
        const attempts=(retries.get(key)?.attempts??saved.retry?.attempts??0)+(paused?0:1);
        const wait=signal.aborted?0:report['Confluence Learning']?.retry_after_ms??((report.Discovery?.checkpoint_pending||report['Confluence Learning']?.retry_pending&&!report['Confluence Learning']?.pages_failed)?1000:Math.min(60000,1000*2**Math.min(attempts,6)));
        const retry={attempts,at:Date.now()+wait};retries.set(key,retry);
        const reason=failure??Object.values(report).find(x=>x.state==='FAILED')?.reason??'retry-pending';
        const failed=invalid||attempts>=MAX_ATTEMPTS;
        try{persist(root,id,{...saved,retry,failed,reason});}catch{}
        report['Background Learning']={state:failed?'FAILED':'QUEUED',reason,attempts};
      }
      current=undefined;schedule();
    }
  }
  lifetime.addEventListener('abort',()=>{clearTimeout(timer);current?.controller.abort();},{once:true});
  return {
    status,
    retryFailed(root){
      let count=0;for(const {id} of entries(directory(root))){let p;try{p=progress(root,id);}catch{continue;}if(!p.failed)continue;
        // A corrupt immutable job is not repaired by retry, but is retained.
        persist(root,id,{...p,failed:false,retry:{attempts:0,at:0}});retries.delete(JSON.stringify([root,id]));count++;}
      clearTimeout(timer);timer=undefined;schedule();return count;
    },
    attach(agent,root){if(enabled){if(!agents.has(root)){agents.set(root,new Map());try{cleanup(root);}catch{}}agents.get(root).set(agent.session,agent);schedule();}},
    start(session){if(enabled){foreground.add(session);clearTimeout(timer);timer=undefined;if(current&&blocked(current.root))current.controller.abort();schedule();}},
    end(session){foreground.delete(session);schedule();},
    detach(session,keepForeground=false){
      if(!keepForeground)foreground.delete(session);
      for(const [root,sessions] of agents){sessions.delete(session);if(!sessions.size){agents.delete(root);latest.delete(root);}}
      if(current?.agent.session===session)current.controller.abort();schedule();
    },
    enqueue(state){
      if(!enabled)return;
      const input=readInput(state.reads),value=capture(state,input);
      if(!value.reads.reads.length&&!value.users.length&&!value.confluenceReads&&!value.confluenceRegistered){
        state.report.Learning={state:'SKIPPED',reason:'no-durable-learning'};return;
      }
      // Preserve direct rules first, then semantic corrections in bounded
      // batches. Source/Confluence payload belongs to only one intent.
      const empty={...value,users:[],reads:{reads:[]},pages:[],conflicts:[],issues:[],confluenceReads:0,confluenceRegistered:false,confluenceGaps:0,confluenceGapReasons:{}};
      const jobs=[];
      const direct=explicit(value.users),other=value.users.filter(u=>!direct.includes(u));
      for(let i=0;i<direct.length;i+=8)jobs.push({...empty,users:direct.slice(i,i+8)});
      const groups=[];let group=[],size=0;
      for(const row of input.reads){
        let lines=[];
        for(const line of row.lines){
          const bytes=Buffer.byteLength(JSON.stringify(line))+160;
          if(size+bytes>14000){if(lines.length)group.push({path:row.path,lines});if(group.length)groups.push(group);group=[];lines=[];size=0;}
          lines.push({number:line.number,sha256:hash(line.text.trim())});size+=bytes;
        }
        if(lines.length)group.push({path:row.path,lines});
      }
      if(group.length)groups.push(group);
      for(let i=0;i<other.length;i+=8)jobs.push({...empty,users:other.slice(i,i+8),reads:{reads:groups.shift()??[]}});
      for(const reads of groups)jobs.push({...empty,reads:{reads}});
      if(value.confluenceReads||value.confluenceRegistered)jobs.push({...value,users:[],reads:{reads:[]}});
      // Multiple jobs can share a session report but never drop an intent.
      for(const job of jobs){
        try{const id=save(state.root,job);reports.set(JSON.stringify([state.root,id]),{});}
        catch{pendingWrites.push({root:state.root,value:job,report:{}});}
      }
      state.report['Background Learning']={state:pendingWrites.some(j=>j.root===state.root)?'FAILED':'QUEUED',pending:(()=>{try{return entries(directory(state.root)).length;}catch{return 0;}})(),
        ...(pendingWrites.some(j=>j.root===state.root)?{reason:'learning-queue-write-failed; retained for retry'}:{})};
      clearTimeout(timer);timer=undefined;schedule();
    }
  };
}
