// No ACL changes, no new sandbox grants, no dotnet launch. Probe the same
// native shell and session policy used by trusted verification.
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep, join } from 'node:path'

function inTree(root,path){
  const rel=relative(root,path)
  return rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel)
}
export function existingProbeDirectory(root,path){
  let p=resolve(root,path)
  if(!inTree(root,p))throw Error('sandbox preflight directory outside workspace: '+p)
  while(!existsSync(p)){
    const parent=dirname(p)
    if(parent===p||!inTree(root,parent))throw Error('sandbox preflight has no existing workspace ancestor: '+p)
    p=parent
  }
  const st=lstatSync(p)
  if(!st.isDirectory()||st.isSymbolicLink()||relative(p,realpathSync.native(p))!=='')throw Error('sandbox preflight unsafe directory: '+p)
  return p
}
export function sandboxProbeDirectories(root,plan=[]){
  const directories=new Set([root])
  for(const task of plan){
    const files=[...task.codingFiles,...task.testFiles,...(task.sharedFiles??[]),...task.criteria.filter(c=>c.kind==='build'||c.kind==='test').map(c=>c.target)]
    for(const file of files){
      const directory=existingProbeDirectory(root,dirname(resolve(root,file)))
      directories.add(directory)
      for(const name of ['TestResults','obj']){
        const candidate=join(directory,name)
        if(existsSync(candidate))directories.add(existingProbeDirectory(root,candidate))
      }
    }
  }
  const rootResults=join(root,'TestResults')
  if(existsSync(rootResults))directories.add(existingProbeDirectory(root,rootResults))
  return [...directories]
}
const literal=value=>"'"+value.replaceAll("'","''")+"'"
export function sandboxProbeCommand(paths,token){
  // CREATE_NEW; do not overwrite user files. No child processes. Cleanup only
  // an exclusively created file, even when writing fails.
  const items=paths.map(literal).join(',')
  return '$ErrorActionPreference="Stop"; foreach($p in @('+items+')) { $created=$false; $stream=$null; try { $stream=[IO.File]::Open($p,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None); $created=$true; $stream.WriteByte(65) } catch { [Console]::Error.WriteLine("DSH sandbox preflight filesystem access failed: "+$p+"; "+$_.Exception.GetBaseException().Message); exit 125 } finally { if($null -ne $stream){$stream.Dispose()}; if($created){try{[IO.File]::Delete($p)}catch{[Console]::Error.WriteLine("DSH sandbox preflight filesystem access failed during cleanup: "+$p+"; "+$_.Exception.GetBaseException().Message); exit 125}} } }; [Console]::WriteLine('+literal(token)+'); exit 0'
}
export async function probeNativeSandbox(ctx,agent,root,signal,plan=[],platform=process.platform){
  if(platform!=='win32'||ctx.shell.sandboxMode===undefined)return {status:'skipped',directories:[]}
  signal.throwIfAborted()
  root=realpathSync.native(root)
  const directories=sandboxProbeDirectories(root,plan)
  const policy=(ctx.get?ctx.get('sandboxPolicy'):ctx.sandboxPolicy)?.resolve({session:agent.session})
  if(!policy)throw Error('native sandbox policy missing during preflight; directories: '+directories.join('; ').slice(0,1000))
  // A user-selected full-access session still passes its resolved policy to
  // trusted checks. There is no OS confinement to preflight in this mode.
  if(policy.mode==='danger-full-access')return {status:'skipped',mode:policy.mode,reason:'user-selected full access; Harness tool and path guards remain active',directories:[]}
  // Keep commands short enough for Windows command-line limits, even in large
  // plans. Ordinary one-project plans need only one native shell invocation.
  for(const batch of probeDirectoryBatches(directories)){
    signal.throwIfAborted()
    const token='DSH-PREFLIGHT-'+randomUUID()
    const paths=batch.map(dir=>join(dir,'.harness-dsh-probe-'+randomUUID()))
    const command=sandboxProbeCommand(paths,token)
    const request={command,workdir:root,timeoutMs:15000,signal,sandboxPolicy:policy}
    let result
    try{result=await (await ctx.shell.execute(ctx.shell.resolve(request))).result()}
    catch(error){
      const leftovers=paths.filter(p=>existsSync(p))
      throw Error('DSH sandbox preflight failed; directories: '+batch.join('; ')+'; '+String(error)+(leftovers.length?'; remaining probe files: '+leftovers.join('; '):''))
    }
    const leftovers=paths.filter(p=>existsSync(p))
    if(signal.aborted||result.exitCode!==0||result.aborted||result.timedOut||result.signal||result.sandbox?.denied||result.sandbox?.runnerFailed||!String(result.stdout?.text??'').split(/\r?\n/).some(l=>l.trim()===token)||leftovers.length){
      const output=String(result.stderr?.text||result.stdout?.text||'no success marker').slice(0,1000)
      throw Error('DSH sandbox preflight failed; exitCode: '+String(result.exitCode??'unknown')+'; '+output+'; directories: '+batch.join('; ').slice(0,700)+(leftovers.length?'; remaining probe files: '+leftovers.join('; '):''))
    }
  }
  return {status:'pass',directories,...(policy.mode?{mode:policy.mode}:{})}
}
export function probeDirectoryBatches(directories){
  const batches=[]
  let batch=[],size=0
  for(const dir of directories){
    const cost=dir.length*2+100
    if(cost>3000)throw Error('sandbox preflight directory path too long: '+dir.slice(0,500))
    if(batch.length&&(batch.length>=12||size+cost>3000)){batches.push(batch);batch=[];size=0}
    batch.push(dir);size+=cost
  }
  if(batch.length)batches.push(batch)
  return batches
}
