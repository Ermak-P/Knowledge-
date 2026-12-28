// Project-local, durable intents. Source code is represented by line hashes;
// explicit/correction quotations and captured Confluence snapshots retain
// their original provenance for backend validation. No model output is stored.
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync, lstatSync, realpathSync, readdirSync, openSync, writeFileSync,
  fsyncSync, closeSync, renameSync, unlinkSync, readFileSync } from 'node:fs';
import { readInput, explicit } from './learning.js';
const hash=value=>createHash('sha256').update(value).digest('hex');
const MAX_JOBS=64, MAX_BYTES=17*1024*1024, MAX_TOTAL=32*1024*1024;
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
function entries(path){return path?readdirSync(path).filter(x=>/^[a-f0-9]{64}\.json$/.test(x)).sort():[];}
function save(root,payload){
  const path=directory(root,true), value={version:1,root,...payload};
  const json=JSON.stringify(value), id=hash(json)+'.json', bytes=Buffer.byteLength(json);
  if(bytes>MAX_BYTES)throw Error('Knowledge learning queue input too large');
  const files=entries(path);if(files.includes(id))return id;
  if(files.length>=MAX_JOBS||files.reduce((total,file)=>total+lstatSync(join(path,file)).size,0)+bytes>MAX_TOTAL)
    throw Error('Knowledge learning queue full');
  const temp=join(path,randomUUID()+'.tmp'), fd=openSync(temp,'wx',0o600);
  try{writeFileSync(fd,json);fsyncSync(fd);}finally{closeSync(fd);}
  try{renameSync(temp,join(path,id));}catch(error){try{unlinkSync(temp);}catch{}throw error;}
  if(process.platform!=='win32'){const fd=openSync(path,'r');try{fsyncSync(fd);}finally{closeSync(fd);}}
  return id;
}
function load(root,id){
  const path=join(directory(root),id), stat=lstatSync(path);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>MAX_BYTES)throw Error('Unsafe Knowledge learning job');
  const raw=readFileSync(path,'utf8'),value=JSON.parse(raw);
  if(hash(raw)+'.json'!==id||value.version!==1||value.root!==root||!Array.isArray(value.reads?.reads)||
    !Array.isArray(value.users)||!Array.isArray(value.pages)||!Array.isArray(value.conflicts)||!Array.isArray(value.issues))throw Error('Invalid Knowledge learning job');
  return value;
}
function capture(state){
  const reads=readInput(state.reads);
  const hashed={reads:reads.reads.map(({path,lines})=>({path,lines:lines.map(({number,text})=>({number,sha256:hash(text.trim())}))}))};
  const users=[...state.users.values()].filter(u=>!state.handled.has(u.id)&&!secret.test(u.text)&&
    (explicit([u]).length||correction.test(u.text))).slice(0,8);
  return {reads:hashed,users,pages:[...state.pages.entries()],conflicts:[...state.confluenceConflicts],
    issues:[...(state.captureIssues??new Map()).entries()],confluenceReads:state.confluenceReads,
    confluenceRegistered:!!state.confluenceRegistered,confluenceGaps:state.confluenceGaps,confluenceGapReasons:state.confluenceGapReasons};
}
function restore(root,agent,id,value,report){
  return {root,agent,report,users:new Map(value.users.map(u=>[u.id,u])),handled:new Set(),reads:new Map(),
    savedReads:value.reads,jobId:id,pages:new Map(value.pages),confluenceConflicts:new Set(value.conflicts),
    captureIssues:new Map(value.issues),confluenceReads:value.confluenceReads,confluenceRegistered:value.confluenceRegistered,
    confluenceGaps:value.confluenceGaps,confluenceGapReasons:value.confluenceGapReasons};
}
export function createLearningQueue({lifetime,localRoot,learn,enabled}){
  const foreground=new Set(), agents=new Map(), reports=new Map(), latest=new Map(), retries=new Map();
  let current,timer;
  const status=root=>{
    if(!enabled)return {state:'DISABLED',pending:0};
    try{return {state:current?.root===root?'RUNNING':foreground.size?'PAUSED':'IDLE',pending:entries(directory(root)).length,latest_phases:Object.fromEntries(Object.entries(latest.get(root)??{}).map(([phase,{startedAt,...row}])=>[phase,startedAt===undefined?row:{...row,elapsedMs:Math.round(performance.now()-startedAt)}]))};}
    catch{return {state:'UNAVAILABLE'};}
  };
  function schedule(delay=0){
    if(!enabled||lifetime.aborted||foreground.size||current||timer)return;
    timer=setTimeout(()=>{timer=undefined;void pump();},delay);timer.unref?.();
  }
  async function pump(){
    if(lifetime.aborted||foreground.size||current)return;
    let selected, nextRetry=Infinity;
    for(const [root,agent] of agents){
      if(localRoot(agent)!==root){agents.delete(root);continue;}
      try{
        for(const id of entries(directory(root))){
          const key=JSON.stringify([root,id]), retry=retries.get(key);
          if(retry&&retry.at>Date.now()){nextRetry=Math.min(nextRetry,retry.at);continue;}
          selected={root,agent,id,key};break;
        }
        if(selected)break;
      }catch{console.error('[knowledge-dsh] Learning queue unavailable');}
    }
    if(!selected){if(Number.isFinite(nextRetry))schedule(Math.max(100,nextRetry-Date.now()));return;}
    const {root,agent,id,key}=selected;
    const controller=new AbortController();current={root,agent,controller};
    const signal=AbortSignal.any([lifetime,controller.signal]);
    const report=reports.get(key)??{};latest.set(root,report);
    let completed=false;
    try{
      const state=restore(root,agent,id,load(root,id),report);
      report['Background Learning']={state:'RUNNING',pending:entries(directory(root)).length};
      completed=await learn(state,signal,true);
      if(completed&&!signal.aborted){
        try{unlinkSync(join(directory(root),id));}catch(error){if(error.code!=='ENOENT')throw error;}
        reports.delete(key);retries.delete(key);
        report['Background Learning']={state:'COMPLETED',pending:entries(directory(root)).length};
      }else completed=false;
    }catch{completed=false;}
    finally{
      if(!completed){
        const attempts=(retries.get(key)?.attempts??0)+1;
        const wait=signal.aborted?0:report.Discovery?.checkpoint_pending?1000:Math.min(60000,1000*2**Math.min(attempts,6));
        retries.set(key,{attempts,at:Date.now()+wait});
        report['Background Learning']={state:'QUEUED',reason:'retry-pending',attempts};
      }
      current=undefined;schedule();
    }
  }
  lifetime.addEventListener('abort',()=>{clearTimeout(timer);current?.controller.abort();},{once:true});
  return {
    status,
    attach(agent,root){if(enabled)agents.set(root,agent);},
    start(session){if(enabled){foreground.add(session);clearTimeout(timer);timer=undefined;current?.controller.abort();}},
    end(session){foreground.delete(session);schedule();},
    detach(session,keepForeground=false){if(!keepForeground)foreground.delete(session);for(const [root,agent] of agents)if(agent.session===session){agents.delete(root);latest.delete(root);for(const key of reports.keys())if(JSON.parse(key)[0]===root)reports.delete(key);for(const key of retries.keys())if(JSON.parse(key)[0]===root)retries.delete(key);if(current?.root===root)current.controller.abort();}schedule();},
    enqueue(state){
      if(!enabled)return;
      const value=capture(state);
      if(!value.reads.reads.length&&!value.users.length&&!value.confluenceReads&&!value.confluenceRegistered){
        state.report.Learning={state:'SKIPPED',reason:'no-durable-learning'};return;
      }
      try{
        const id=save(state.root,value),key=JSON.stringify([state.root,id]);
        reports.set(key,state.report);
        state.report['Background Learning']={state:'QUEUED',pending:entries(directory(state.root)).length};
        schedule();
      }catch{state.report['Background Learning']={state:'FAILED',reason:'learning-queue-write-failed'};}
    }
  };
}
