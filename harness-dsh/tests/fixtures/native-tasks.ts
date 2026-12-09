// Build from checked-in sources, against the actual local SDK. No downloads,
// no PowerShell execution-policy modifications, and no writes to the project.
import {cpSync,mkdirSync,writeFileSync,realpathSync,lstatSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {runQualificationProcess} from '../../tests/qualification/qualification-process.mjs'
const sha=b=>createHash('sha256').update(b).digest('hex')
const xml=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
export function buildNativeTasks(base){
  const root=join(base,'native-task-build'),empty=join(base,'native-empty-feed')
  mkdirSync(root);mkdirSync(empty)
  cpSync(fileURLToPath(new URL('../../tools/runtime/native-tasks/',import.meta.url)),root,{recursive:true,filter:p=>!/[\\/](bin|obj)$/.test(p)})
  const env={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true',MSBUILDDISABLENODEREUSE:'1'}
  const run=(args,timeout=120000)=>{
    const result=runQualificationProcess('dotnet',args,{cwd:root,env,encoding:'utf8',timeout,maxBuffer:4*1024*1024,windowsHide:true})
    if(result.cleanupUnverified)throw Object.assign(Error('Native SDK task build cleanup unconfirmed'),{cleanupUnverified:true})
    if(result.error||result.status!==0)throw Error('Native SDK task build failed: '+String(result.error??'')+'\n'+result.stdout+'\n'+result.stderr)
    return result.stdout.trim()
  }
  const sdk=run(['--version'])
  if(!/^10\.\d+\.\d+$/.test(sdk))throw Error('Select a locally installed stable .NET 10 SDK')
  writeFileSync(join(root,'global.json'),JSON.stringify({sdk:{version:sdk,rollForward:'disable',allowPrerelease:false}}))
  const config=join(root,'NuGet.Config')
  writeFileSync(config,'<configuration><packageSources><clear/><add key="empty" value="'+xml(empty)+'"/></packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders></configuration>')
  const project=join(root,'NativeTasks.csproj'),out=join(root,'bin-out')
  run(['restore',project,'--configfile',config,'--source',empty,'-p:NuGetAudit=false'])
  run(['build',project,'--no-restore','--disable-build-servers','-o',out])
  const assembly=realpathSync.native(join(out,'Harness.NativeTasks.dll'))
  if(!lstatSync(assembly).isFile())throw Error('native SDK task build output incomplete')
  const digest=sha(readFileSync(assembly))
  return {assembly,sdk,assertUnchanged(){
    if(sha(readFileSync(assembly))!==digest)throw Error('Native SDK task helper changed')
  }}
}
