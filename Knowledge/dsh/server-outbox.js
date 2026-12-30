// This is a delivery outbox, never a local canonical Knowledge database.
// The namespace binds the configured endpoint and token fingerprint, so
// changing accounts cannot replay someone else's private rule requests.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
const hash=value=>createHash('sha256').update(value).digest('hex');
const safeId=/^[a-f0-9]{64}$/;
const pendingName=/^[a-f0-9]{64}\.json$/;
const failedName=/^([a-f0-9]{64})\.([a-z0-9-]{1,80})\.failed\.json$/;
const maxBytes=1024*1024;
function valid(row,allowed){
  if(!row||!safeId.test(row.id)||!allowed.has(row.project))return false;
  if(!row.kind)return typeof row.text==='string'&&!!row.text.trim()&&row.text.length<=1000;
  if(row.kind==='source-lesson')return row.observation&&typeof row.observation.path==='string'&&Buffer.byteLength(JSON.stringify(row))<=8192;
  if(row.kind==='document')return row.page&&typeof row.page.content==='string'&&Buffer.byteLength(JSON.stringify(row))<=maxBytes;
  return false;
}

export function createOutbox(options){
  const path=()=>{
    const token=process.env[options.tokenEnv];
    if(!token)throw Error('Knowledge: server token is not configured');
    const folder=join(options.spoolDir,hash(JSON.stringify([options.url,hash(token)])));
    mkdirSync(folder,{recursive:true,mode:0o700});
    if(!lstatSync(folder).isDirectory()||lstatSync(folder).isSymbolicLink())throw Error('Knowledge: invalid delivery outbox');
    return folder;
  };
  const allowed=new Set(options.projects.values());
  function records(failed=false){
    const folder=path();
    const rows=[];let total=0;
    const names=readdirSync(folder).filter(v=>(failed?failedName:pendingName).test(v)).map(name=>{
      try{return {name,stat:lstatSync(join(folder,name))};}catch(error){if(error.code!=='ENOENT')throw error;return null;}
    }).filter(Boolean).sort((a,b)=>a.stat.mtimeMs-b.stat.mtimeMs||a.name.localeCompare(b.name));
    for(const {name,stat} of names){
      if(rows.length>=256)break;
      try{
        const filename=join(folder,name);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.size>maxBytes||total+stat.size>16*maxBytes)continue;
        const row=JSON.parse(readFileSync(filename,'utf8'));
        const match=failed?failedName.exec(name):null;
        if(valid(row,allowed)&&(failed?match?.[1]===row.id:row.id+'.json'===name)){rows.push(failed?{id:row.id,project:row.project,error:match[2]}:row);total+=stat.size;}
      }catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error;}
    }
    return rows;
  }
  return {
    records:()=>records(),
    failures:()=>records(true),
    defer(id){
      if(!safeId.test(id))throw Error('Knowledge: invalid delivery receipt');
      const name=join(path(),id+'.json');
      try{const stat=lstatSync(name);if(stat.isFile()&&!stat.isSymbolicLink())utimesSync(name,stat.atime,new Date(Math.max(Date.now(),stat.mtimeMs+1000)));}
      catch(error){if(error.code!=='ENOENT')throw error;}
    },
    quarantine(id,reason){
      if(!safeId.test(id)||!/^[a-z0-9-]{1,80}$/.test(reason))throw Error('Knowledge: invalid delivery failure');
      const folder=path();
      try{renameSync(join(folder,id+'.json'),join(folder,id+'.'+reason+'.failed.json'));}catch(error){if(error.code!=='ENOENT')throw error;}
    },
    save(row){
      if(!valid(row,allowed))throw Error('Knowledge: invalid delivery receipt');
      const folder=path();
      const name=join(folder,row.id+'.json');
      const existing=readdirSync(folder).filter(v=>pendingName.test(v)||failedName.test(v));
      if(existing.some(v=>failedName.exec(v)?.[1]===row.id))return;
      // Quarantined receipts count towards the same disk budget; an operator
      // must inspect and archive them rather than silently discarding data.
      const bytes=existing.reduce((n,v)=>{try{return n+(v===row.id+'.json'?0:lstatSync(join(folder,v)).size);}catch(error){if(error.code==='ENOENT')return n;throw error;}},0);
      if((existing.length>=256&&!existing.includes(row.id+'.json'))||bytes+Buffer.byteLength(JSON.stringify(row))>16*maxBytes)throw Error('Knowledge: delivery outbox full');
      const temp=join(folder,'.'+randomUUID()+'.tmp');
      try{
        writeFileSync(temp,JSON.stringify(row),{mode:0o600,flag:'wx',flush:true});
        renameSync(temp,name);
      }finally{try{unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}}
    },
    acknowledge(id){
      if(!safeId.test(id))throw Error('Knowledge: invalid delivery receipt');
      try{unlinkSync(join(path(),id+'.json'));}catch(error){if(error.code!=='ENOENT')throw error;}
    }
  };
}
