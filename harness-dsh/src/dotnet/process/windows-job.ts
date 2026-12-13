// Keep the actual .NET process inside the native DSH shell/sandbox. The
// Windows helper owns its own Job Object; a shell result is not cleanup proof.
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join, dirname, isAbsolute } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

import {semanticBuildArgument} from '../compiler/semantic-build.ts'

export const WINDOWS_JOB_CLEANUP_MS=12000
export function windowsJobSupervisor(){
  const helper=fileURLToPath(new URL('../../native/dotnet-job-win-x64.exe',import.meta.url))
  if(process.arch!=='x64'||!existsSync(helper))throw Error('Windows x64 .NET job supervisor unavailable; update the complete checkout')
  if(createHash('sha256').update(readFileSync(helper)).digest('hex')!=='62030ba65b359192515f835469667b4e5c8960a5ab0137aa05749de65fad95e3')throw Error('Windows .NET job supervisor checksum mismatch')
  return helper
}
export function shellPathArgument(p: string){if(/[\r\n"\x00export const WINDOWS_JOB_CLEANUP_MS=12000;!%^\x60]/.test(p))throw Error('unsafe shell argument');return '"'+p.replaceAll('\\','/')+'"'}

export class WindowsJobCleanupError extends Error {
  constructor(controlDir,detail){
    super('Windows .NET process cleanup unconfirmed; workspace lock must be retained; control directory: '+controlDir+'; '+detail)
    this.name='WindowsJobCleanupError'
  }
}
function readCompletion(dir){
  try{
    const path=join(dir,'done'),st=lstatSync(path)
    if(!st.isFile()||st.size!==1)return null
    const code=readFileSync(path,'ascii');return ['D','C','E'].includes(code)?code:null
  }catch{return null} // unreadable evidence is never cleanup proof
}
function isArmed(dir){
  try{lstatSync(join(dir,'armed'));return true}
  catch(error){if(error.code==='ENOENT')return false;throw new WindowsJobCleanupError(dir,'cannot inspect arm marker: '+String(error))}
}
function requestCancellation(dir){
  try{writeFileSync(join(dir,'cancel'),'',{flag:'wx'})}catch(error){if(error.code!=='EEXIST')throw error}
}
// The caller has already validated/quoted every path and frozen each argument.
// PowerShell resolves dotnet as an application, not a workspace executable or alias.
// The same fixed evaluation arguments are used in both native shell paths.
// No arbitrary MSBuild switches or model-provided commands.
export function msbuildEvaluationArgs(quote,framework,projectFacts=false){
  if(framework!==undefined&&!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(framework))throw Error('unsupported TargetFramework value')
  return ['-nologo','-nodeReuse:false',projectFacts?'-getProperty:TargetFramework,TargetFrameworks,TargetFrameworkVersion,MSBuildProjectFullPath,OutputType,IsTestProject,ImplicitUsings,Nullable,LangVersion':'-getProperty:TargetFramework,TargetFrameworks,TargetFrameworkVersion,TargetPath,IsTestProject,MSBuildProjectFullPath',projectFacts?'-getItem:ProjectReference,PackageReference':'-getItem:Compile,EmbeddedResource,AdditionalFiles,AnalyzerConfigFiles',...(framework===undefined?[]:['-p:TargetFramework='+framework])].map(quote).join(' ')
}
export function compilerBinlogArgument(quote,binlog){
  if(!isAbsolute(binlog)||!/[\\/]compile\.binlog$/.test(binlog)||/[;,%@$\r\n\0]/.test(binlog))throw Error('invalid host binary log path')
  // Append the fixed logger option inside the already quoted token.
  return quote('-bl:'+binlog).replace(/"$/, ';ProjectImports=None"')
}
export function msbuildGraphArgs(quote,entry,output,assembly,binlog=undefined){
  if(typeof assembly!=='string'||!isAbsolute(assembly)||!/[\\/]Harness\.NativeTasks\.dll$/.test(assembly)||!isAbsolute(entry)||!isAbsolute(output)||[assembly,entry,output].some(p=>/[;,%@$\r\n\0]/.test(p))||!/[\\/]evaluated-graph\.tsv$/.test(output)||!entry.toLowerCase().endsWith('.csproj'))throw Error('invalid host graph probe paths')
  const compiler=binlog===undefined?[]:['-p:HarnessBinlog='+binlog,'-p:HarnessCompilerOutput='+join(dirname(output),'compiler-inputs.json')]
  if(binlog!==undefined)compilerBinlogArgument(quote,binlog)
  return ['-nologo','-nodeReuse:false',binlog===undefined?'-t:Observe':'-t:ObserveGraphAndCompiler','-p:HarnessEntry='+entry,'-p:HarnessGraphOutput='+output,'-p:HarnessNativeTaskAssembly='+assembly,...compiler].map(quote).join(' ')
}
export function windowsDotnetCommand(quote,helper,controlDir,kind,target,resultsDir,framework=undefined,semanticBuild=false,noBuild=false,semanticHook=undefined,graphEntry=undefined,graphAssembly=undefined,compilerBinlog=undefined,projectFacts=false){
  if(projectFacts&&(kind!=='msbuild'||graphEntry)||!['build','test','msbuild','restore'].includes(kind)||semanticBuild&&kind!=='build'||noBuild&&kind!=='test'||semanticHook&&!semanticBuild||graphEntry&&(kind!=='msbuild'||!/[\\/]GraphProbe\.proj$/.test(target)))throw Error('unsupported Windows .NET command')
  const controlArg=quote(controlDir).replaceAll('/','\\')
  // Diagnose only a supervisor infrastructure exit using the same native shell/token.
  // The healthy path has no probe or additional process. Never retry the supervisor.
  const probe='$dshArmProbe=[IO.Path]::Combine('+controlArg+', "arm-probe"); try { $dshProbeStream=[IO.File]::Open($dshArmProbe,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None); try { $dshProbeStream.WriteByte(65) } finally { $dshProbeStream.Dispose() }; [IO.File]::Delete($dshArmProbe) } catch { [Console]::Error.WriteLine("DSH job control directory probe failed: "+$dshArmProbe+"; "+$_.Exception.GetBaseException().Message) }; '
  return '$env:DOTNET_NOLOGO="1"; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; $dshDotnet=(Get-Command dotnet -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source; & '+
    quote(helper)+' '+controlArg+' $PID $dshDotnet '+kind+' '+quote(target)+(kind==='msbuild'?' '+(graphEntry?msbuildGraphArgs(quote,graphEntry,resultsDir,graphAssembly,compilerBinlog):msbuildEvaluationArgs(quote,framework,projectFacts)):' --disable-build-servers')+
    (semanticBuild?' --no-incremental -p:RunAnalyzers=true -p:RunAnalyzersDuringBuild=true':'')+
    (noBuild?' --no-build --no-restore':'')+
    (semanticHook?semanticBuildArgument(quote,semanticHook):'')+
    (semanticBuild&&compilerBinlog?' '+compilerBinlogArgument(quote,compilerBinlog):'')+
    // VSTest must use the same dotnet application as its parent, rather than
    // a generated testhost.exe that may inherit a different integrity label.
    // A single PowerShell expression preserves spaces in the resolved path.
    (kind==='test'?' --logger trx --results-directory '+quote(resultsDir)+' -- ("RunConfiguration.DotNetHostPath="+$dshDotnet)':'')+'; $dshJobExit=$LASTEXITCODE; if ($dshJobExit -eq 125) { '+probe+' }; exit $dshJobExit'
}

export async function executeWindowsJob(shell,request,controlDir,cleanupMs=WINDOWS_JOB_CLEANUP_MS){
  const nativeAbort=new AbortController()
  // Let the supervisor terminate and drain the job before killing PowerShell.
  // Keep the resolved executor timeout cap; our watchdog owns the deadline.
  const spec=shell.resolve({...request,onExpiry:'none',signal:nativeAbort.signal})
  const timeoutMs=Math.min(request.timeoutMs,Number.isFinite(spec.timeoutMs)?spec.timeoutMs:request.timeoutMs)
  let cause=null,stoppedAt=0,markerError=null,deadlineTimer,watchdogTimer,hardTimer
  let hardResolve
  const hard=new Promise(resolve=>{hardResolve=resolve})
  const stop=kind=>{
    if(cause!==null)return
    cause=kind;stoppedAt=performance.now()
    try{requestCancellation(controlDir)}catch(error){markerError=error;nativeAbort.abort(error)}
    watchdogTimer=setTimeout(()=>nativeAbort.abort(Error('Windows .NET cleanup watchdog')),cleanupMs)
    hardTimer=setTimeout(()=>hardResolve({hard:true}),cleanupMs+2000)
  }
  const onAbort=()=>stop('cancelled')
  const normalize=value=>({...value,
    exitCode:value?.exitCode??null,signal:value?.signal??null,
    aborted:cause==='cancelled'||(cause===null&&value?.aborted===true),
    timedOut:cause==='timed_out'||(cause===null&&value?.timedOut===true),
    stdout:value?.stdout??{text:''},stderr:value?.stderr??{text:''}})
  try{
    request.signal.addEventListener('abort',onAbort,{once:true})
    if(request.signal.aborted)onAbort()
    if(cause===null)deadlineTimer=setTimeout(()=>stop('timed_out'),Math.max(1,timeoutMs))
    // Always settle the wrapped promise, including a late provider rejection.
    const pending=Promise.resolve().then(async()=>({value:await (await shell.execute(spec)).result()})).catch(error=>({error}))
    const outcome=await Promise.race([pending,hard])
    clearTimeout(deadlineTimer)
    let completion=readCompletion(controlDir)
    if(!completion){
      // An early shell exit is not enough. Fence any late supervisor launch
      // before checking whether it armed. Without an arm no child may start.
      stop('infra')
      if(markerError)throw new WindowsJobCleanupError(controlDir,'cancellation marker failed: '+String(markerError))
      if(isArmed(controlDir)){
        while(!completion&&performance.now()-stoppedAt<cleanupMs){
          await delay(25);completion=readCompletion(controlDir)
        }
        if(!completion)throw new WindowsJobCleanupError(controlDir,'armed supervisor did not confirm an empty job')
      }else{
        if(outcome.hard)throw new WindowsJobCleanupError(controlDir,'native shell did not settle after cancellation')
        if(cause==='cancelled'||cause==='timed_out')return normalize(outcome.value)
        throw Error('Windows .NET job did not arm; control directory: '+controlDir+'; exitCode: '+String(outcome.value?.exitCode??'unknown')+'; '+String(outcome.error??(outcome.value?.stderr?.text||outcome.value?.stdout?.text||'no completion marker')).slice(0,2000))
      }
    }
    if(outcome.hard)throw new WindowsJobCleanupError(controlDir,'native shell did not settle after cancellation')
    if(markerError)throw new WindowsJobCleanupError(controlDir,'cancellation marker failed: '+String(markerError))
    if(outcome.error&&cause!=='cancelled'&&cause!=='timed_out')throw outcome.error
    const result=normalize(outcome.value)
    if(completion==='E'||cause==='infra')return {...result,jobFailure:true}
    if(completion==='C'&&cause===null)return {...result,aborted:true}
    return result
  }catch(error){
    // Unexpected host errors after launch must not silently release ownership.
    if(error instanceof WindowsJobCleanupError)throw error
    if(isArmed(controlDir)&&!readCompletion(controlDir)){
      stop('infra');nativeAbort.abort(error)
      throw new WindowsJobCleanupError(controlDir,String(error))
    }
    throw error
  }finally{
    request.signal.removeEventListener('abort',onAbort)
    clearTimeout(deadlineTimer);clearTimeout(watchdogTimer);clearTimeout(hardTimer)
  }
}
