// Opt-in private diagnostic artifacts. Never used as acceptance evidence.
// No command/environment dumps, automatic uploads or workspace modifications.
import { mkdirSync, mkdtempSync, realpathSync, statSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, isAbsolute, sep } from 'node:path'
import { createHash } from 'node:crypto'

export function evidenceBase(workspace,base){
  if(base==null)return null
  if(typeof base!=='string'||!isAbsolute(base))throw Error('checkEvidenceDirectory must be an existing absolute directory outside the workspace')
  const root=realpathSync(workspace),dir=realpathSync(base),rel=relative(root,dir)
  if(!statSync(dir).isDirectory()||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+sep)))throw Error('checkEvidenceDirectory must be outside the workspace')
  return dir
}
export function createCheckEvidence(base,{maxBytes=64*1024*1024,maxChecks=128}={}){
  if(!base)return null
  const directory=mkdtempSync(join(base,'dsh-check-evidence-'))
  let count=0,bytes=0,contracts=0
  const capture=({criterion,shell,files=[],phase='settled',summary='',reused=false,project=undefined})=>{
    if(count>=maxChecks||bytes>=maxBytes)return {status:'limit',directory}
    const id=String(++count).padStart(4,'0'),target=join(directory,id)
    mkdirSync(target,{mode:0o700})
    const entries=[],omitted=[]
    const store=(name,data)=>{
      if(!Buffer.isBuffer(data))data=Buffer.from(String(data),'utf8')
      if(data.length>maxBytes-bytes){omitted.push(name);return}
      writeFileSync(join(target,name),data,{flag:'wx',mode:0o600})
      bytes+=data.length
      entries.push({name,bytes:data.length,sha256:createHash('sha256').update(data).digest('hex')})
    }
    if(shell){
      store('stdout.txt',shell.stdout?.text??'')
      store('stderr.txt',shell.stderr?.text??'')
    }
    for(const [i,path] of files.slice(0,100).entries()){
      const name='result-'+String(i+1).padStart(3,'0')+'.trx'
      try{
        const st=lstatSync(path)
        if(!st.isFile()||st.isSymbolicLink()||st.size>maxBytes-bytes){omitted.push(name);continue}
        store(name,readFileSync(path))
      }catch{omitted.push(name)}
    }
    if(files.length>100)omitted.push('additional TRX files')
    if(project)store('test-project.json',JSON.stringify(project))
    const manifest={version:1,projectProvenance:!!project,criterion:{id:criterion.id??null,kind:criterion.kind,target:criterion.target},phase,exitCode:shell?.exitCode??null,timedOut:!!shell?.timedOut,aborted:!!shell?.aborted,stdoutTruncated:!!shell?.stdout?.truncated,stderrTruncated:!!shell?.stderr?.truncated,reused,summary:String(summary).slice(0,4000),entries,omitted}
    writeFileSync(join(target,'manifest.json'),JSON.stringify(manifest,null,2),{flag:'wx',mode:0o600})
    return {status:omitted.length?'partial':'saved',directory:target}
  }
  const contract=({firstCheck,lastCheck,taskId,expected,baselineFailures,baselineRows,result})=>{
    if(firstCheck===lastCheck||contracts>=maxChecks)return
    const value=JSON.stringify({version:1,firstCheck,lastCheck,taskId,expected,baselineFailures,baselineRows,result:{valid:result.valid,reason:result.reason}},null,2)
    const data=Buffer.from(value)
    if(data.length>Math.min(1024*1024,maxBytes-bytes))return
    writeFileSync(join(directory,'red-contract-'+String(++contracts).padStart(4,'0')+'.json'),data,{flag:'wx',mode:0o600})
    bytes+=data.length
  }
  return {directory,capture,contract,stats:()=>({checks:count,bytes})}
}
