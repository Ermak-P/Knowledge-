// This is a delivery outbox, never a local canonical Knowledge database.
// The namespace binds the configured endpoint and token fingerprint, so
// changing accounts cannot replay someone else's private rule requests.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
const hash=value=>createHash('sha256').update(value).digest('hex');
const safeId=/^[a-f0-9]{64}$/;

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
  function records(){
    const folder=path();
    const rows=[];
    for(const name of readdirSync(folder).filter(v=>/^[a-f0-9]{64}\.json$/.test(v)).sort()){
      if(rows.length>=256)break;
      try{
        const filename=join(folder,name),stat=lstatSync(filename);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.size>8192)continue;
        const row=JSON.parse(readFileSync(filename,'utf8'));
        if(row.id+'.json'===name&&allowed.has(row.project)&&typeof row.text==='string'&&row.text.trim()&&row.text.length<=1000)
          rows.push(row);
      }catch(error){if(error.code!=='ENOENT')throw error;}
    }
    return rows;
  }
  return {
    records,
    save(row){
      if(!safeId.test(row.id)||!allowed.has(row.project)||typeof row.text!=='string'||row.text.length>1000)throw Error('Knowledge: invalid delivery receipt');
      const folder=path();
      const name=join(folder,row.id+'.json');
      if(records().length>=256&&!records().some(v=>v.id===row.id))throw Error('Knowledge: delivery outbox full');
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
