// Local qualification process runner. Windows reuses the already checked-in
// native Job Object supervisor, not global process-name termination.
import {spawnSync} from 'node:child_process'
import {existsSync,statSync,readFileSync,mkdtempSync,rmSync,realpathSync} from 'node:fs'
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
