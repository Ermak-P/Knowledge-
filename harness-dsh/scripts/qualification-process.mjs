// Local qualification process runner. Windows reuses the already checked-in
// native Job Object supervisor, not global process-name termination.
import {spawn,spawnSync} from 'node:child_process'
import {existsSync,statSync,readFileSync,mkdtempSync,rmSync,realpathSync,writeFileSync} from 'node:fs'
import {join,isAbsolute,delimiter} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'

const helper=fileURLToPath(new URL('../src/native/dotnet-job-win-x64.exe',import.meta.url))
const helperHash='62030ba65b359192515f835469667b4e5c8960a5ab0137aa05749de65fad95e3'
const failure=message=>({status:null,signal:null,stdout:'',stderr:'',error:Error(message)})
const windowsExecutable=(exe,env)=>{
  if(isAbsolute(exe))return realpathSync.native(exe)
  if(!/^[A-Za-z0-9._-]+$/.test(exe))throw Error('invalid qualification executable')
  const name=/\.exe$/i.test(exe)?exe:exe+'.exe'
  for(const entry of (env?.PATH??env?.Path??process.env.PATH??'').split(delimiter)){
    if(!isAbsolute(entry))continue
    const path=join(entry,name)
    try{if(statSync(path).isFile())return realpathSync.native(path)}catch{}
  }
  throw Error('qualification executable unavailable on absolute PATH: '+exe)
}
export function runQualificationProcess(exe,args,options){
  if(!Number.isFinite(options?.timeout)||options.timeout<=0)return failure('qualification process needs a finite timeout')
  const spec={...options,shell:false,killSignal:'SIGKILL'}
  if(process.platform!=='win32'){
    const result=spawnSync(exe,args,spec)
    return {...result,cleanupUnverified:['ETIMEDOUT','ENOBUFS'].includes(result.error?.code)}
  }
  let dir
  try{
    if(process.arch!=='x64'||!existsSync(helper)||createHash('sha256').update(readFileSync(helper)).digest('hex')!==helperHash)return failure('Windows qualification job supervisor missing or checksum mismatch')
    const application=windowsExecutable(exe,spec.env)
    dir=mkdtempSync(join(tmpdir(),'dsh-qualification-job-'))
    const result=spawnSync(helper,[dir,String(process.pid),application,...args],spec)
    let done=null
    try{const p=join(dir,'done');if(statSync(p).size===1)done=readFileSync(p,'ascii')}catch{}
    const armed=existsSync(join(dir,'armed'))
    const unverified=['ETIMEDOUT','ENOBUFS'].includes(result.error?.code)||(armed&&!['D','C','E'].includes(done))
    if(unverified)return {...result,cleanupUnverified:true,controlDirectory:dir,error:result.error??Error('qualification job settlement unconfirmed')}
    rmSync(dir,{recursive:true,force:true})
    if(done!=='D')return {...result,error:result.error??Error('qualification job did not complete normally')}
    return result
  }catch(error){return {...failure(String(error)),...(dir?{cleanupUnverified:true,controlDirectory:dir}:{})}}
}

// A testkit success never certifies E1-E10 or the installed Desktop.
export function qualificationVerdict(stages,testkitOnly,platform=process.platform,arch=process.arch){
  const passed=stages.length>0&&stages.every(s=>s.status==='passed')
  const testkitStatus=passed?(platform==='win32'&&arch==='x64'?'passed-native-windows-testkit':'passed-native-testkit-other-platform'):'failed-or-blocked'
  return {testkitStatus,status:!passed?'failed-or-blocked':testkitOnly?testkitStatus:'testkit-passed-architecture-unverified',exitCode:!passed?1:testkitOnly?0:2}
}

// Deliberate native cancellation pilot. Reuse the same checked-in job
// binary and cancellation marker protocol; never kill by executable name.
// A missing settlement marker retains the job's directory and blocks cleanup.
export async function runQualificationCancellation(exe,args,options,readyFile,{crashController=false}={}){
  if(process.platform!=='win32'||process.arch!=='x64'||!isAbsolute(readyFile)||existsSync(readyFile)||!Number.isFinite(options?.timeout)||options.timeout<1000||options.timeout>120000)return {...failure('invalid Windows qualification cancellation request'),cleanupUnverified:false}
  let dir
  try{
    if(!existsSync(helper)||createHash('sha256').update(readFileSync(helper)).digest('hex')!==helperHash)return {...failure('Windows qualification job supervisor missing or checksum mismatch'),cleanupUnverified:false}
    const application=windowsExecutable(exe,options.env)
    dir=mkdtempSync(join(tmpdir(),'dsh-qualification-cancel-'))
    // A disposable launcher holds the parent identity seen by the native
    // supervisor. Terminating it exercises the supervisor's parent-death
    // path without terminating the observer that checks its durable receipt.
    const launcher="const [helper,dir,exe,...args]=process.argv.slice(1);const child=require('node:child_process').spawn(helper,[dir,String(process.pid),exe,...args],{windowsHide:true,stdio:'inherit'});child.on('error',e=>{console.error(e.message);process.exitCode=125});child.on('exit',code=>{process.exitCode=code??125});"
    const executable=crashController?process.execPath:helper
    const invocation=crashController?['-e',launcher,'--',helper,dir,application,...args]:[dir,String(process.pid),application,...args]
    const result=await new Promise(resolve=>{
      const child=spawn(executable,invocation,{cwd:options.cwd,env:options.env,windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']})
      let ready=false,sent=false,crashed=false,forced=false,problem,stdout='',stderr='',bytes=0,settleAt=0
      const start=performance.now(),limit=options.maxBuffer??4*1024*1024
      const cancel=()=>{
        if(sent)return
        sent=true;settleAt=performance.now()
        try{
          if(crashController&&ready){
            crashed=child.kill('SIGKILL')
            if(!crashed)throw Error('could not terminate the disposable controller')
          }else writeFileSync(join(dir,'cancel'),'C',{flag:'wx'})
        }catch(error){problem=error}
      }
      function collect(chunk,isError){
        bytes+=chunk.length
        if(bytes>limit){problem=Error('qualification cancellation output budget exceeded');cancel();return}
        if(isError)stderr+=chunk.toString('utf8');else stdout+=chunk.toString('utf8')
      }
      child.stdout.on('data',c=>collect(c,false));child.stderr.on('data',c=>collect(c,true))
      child.on('error',e=>{problem=e;cancel()})
      const finish=(status,signal)=>{
        clearInterval(timer)
        resolve({status,signal,stdout,stderr,ready,cancelSent:sent,controllerTerminated:crashed,forced,error:problem})
      }
      const timer=setInterval(()=>{
        const now=performance.now()
        if(!sent){
          try{const marker=JSON.parse(readFileSync(readyFile,'utf8'));if(marker.ready===true){ready=true;cancel()}}catch{}
          if(!sent&&now-start>options.timeout){problem=Error('AppContainer cancellation canary did not become ready');cancel()}
        }else if(!forced&&now-settleAt>15000){
          forced=true;problem=Error('native cancellation settlement unconfirmed')
          child.kill('SIGKILL')
          child.stdout.destroy()
          child.stderr.destroy()
          finish(null,null)
        }
      },50)
      child.once('close',finish)
    })
    let done=null
    try{const p=join(dir,'done');if(statSync(p).size===1)done=readFileSync(p,'ascii')}catch{}
    const unverified=result.forced||!['D','C','E'].includes(done)
    if(unverified)return {...result,done,cleanupUnverified:true,controlDirectory:dir,error:result.error??Error('qualification cancellation job settlement unconfirmed')}
    rmSync(dir,{recursive:true,force:true})
    return {...result,done,cleanupUnverified:false}
  }catch(error){return {...failure(String(error)),cleanupUnverified:!!dir,...(dir?{controlDirectory:dir}:{})}}
}
