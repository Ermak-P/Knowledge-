// This program is a host-owned qualification worker. Never invoke it on
// a user's repository. The parent makes disposable sibling canary roots
// and owns a Windows Job Object around this worker and all descendants.
import {readFileSync,writeFileSync,existsSync,mkdirSync,linkSync,symlinkSync,realpathSync,lstatSync} from 'node:fs'
import {join,resolve,relative,isAbsolute,sep,dirname} from 'node:path'
import {createHash} from 'node:crypto'
const sha=b=>createHash('sha256').update(b).digest('hex')
export async function runAclPilot({base:requestedBase,packageRoot:requestedPackage,dotnet:requestedDotnet,nodeExecutable,desktopAsar,load}){
const base=realpathSync.native(requestedBase)
if(process.platform!=='win32'||!/^dsh-acl-pilot-/.test(base.split(sep).at(-1))||!existsSync(join(base,'qualification-marker')))throw Error('private Windows qualification fixture required')
const pkgName='@deepseek-ai/dsh-sandbox-windows-acl'
if(typeof load!=='function'||typeof requestedPackage!=='string'||!isAbsolute(requestedPackage))throw Error('trusted package loader required')
let packageRoot,entry
if(desktopAsar){
  // Electron's patched require/fs handle the virtual ASAR path. Do not
  // call native realpath on virtual directories or extract native modules.
  const archive=join(realpathSync.native(join(dirname(realpathSync.native(process.execPath)),'resources')),'app.asar')
  packageRoot=join(archive,'dsh','node_modules',pkgName)
  if(process.env.ELECTRON_RUN_AS_NODE!=='1'||resolve(requestedPackage).toLowerCase()!==packageRoot.toLowerCase())throw Error('unexpected Desktop ASAR package root')
  entry=join(packageRoot,'lib','index.js')
}else{
  packageRoot=realpathSync.native(requestedPackage)
  entry=realpathSync.native(join(packageRoot,'lib','index.js'))
  const rel=relative(packageRoot,entry)
  if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('ACL package entry escaped trusted package root')
}
const pkg=JSON.parse(readFileSync(join(packageRoot,'package.json'),'utf8'))
if(pkg.name!==pkgName||typeof pkg.version!=='string'||pkg.main!=='lib/index.js'||!lstatSync(entry).isFile())throw Error('unexpected ACL package layout')
const entrySha256=sha(readFileSync(entry))
const {AclSandbox,workspaceWriteSid,tempWriteSid}=await load(entry)
if([AclSandbox,workspaceWriteSid,tempWriteSid].some(x=>typeof x!=='function'))throw Error('installed ACL package lacks approved public API')
if(sha(readFileSync(entry))!==entrySha256)throw Error('ACL package changed during load')
const node=realpathSync.native(nodeExecutable)
if(!lstatSync(node).isFile()||!node.toLowerCase().endsWith('\\node.exe'))throw Error('ordinary Node executable required for canaries')
const result={schemaVersion:1,package:pkgName,version:pkg.version,entrySha256,loader:desktopAsar?'desktop-asar':'package-directory',electron:process.versions.electron??null,platform:process.platform,arch:process.arch,node:process.version,checks:[],qualified:false}
const live=join(base,'protected-canary'),stage=join(base,'replay-workspace'),temp=join(base,'private-temp'),ambient=join(base,'ungranted-temp')
for(const p of [live,stage,temp,ambient])if(!existsSync(p)||realpathSync.native(p)!==p)throw Error('noncanonical disposable canary root')
const protectedFile=join(live,'protected.txt')
const dotnet=realpathSync.native(requestedDotnet)
if(!lstatSync(dotnet).isFile()||!dotnet.toLowerCase().endsWith('dotnet.exe'))throw Error('trusted local SDK executable required')
const original=readFileSync(protectedFile)
const snapshot=()=>({hash:existsSync(protectedFile)?sha(readFileSync(protectedFile)):null,newFile:existsSync(join(live,'created.txt')),nested:existsSync(join(live,'nested.txt')),fromTest:existsSync(join(live,'from-test.txt')),ambient:existsSync(join(ambient,'forbidden.txt'))})
const before=snapshot()
const record=(name,passed,detail)=>result.checks.push({name,passed:passed===true,detail})
const probe=join(base,'probe.mjs')
const marker='HARNESS_ACL_PROBE:'
const readResult=(raw)=>{
  if(raw?.exitCode!==0)throw Error('restricted process exit '+String(raw?.exitCode)+' '+String(raw?.stderr??'').slice(-1000))
  const lines=String(raw.stdout??'').split(/\r?\n/).filter(l=>l.startsWith(marker))
  if(lines.length!==1)throw Error('missing or ambiguous ACL canary result')
  return JSON.parse(lines[0].slice(marker.length))
}
async function confined(sandbox,command,args,cwd){
  const child=await sandbox.spawn({command,args,cwd})
  if(!child||typeof child.wait!=='function')throw Error('unsupported AclSandbox child API')
  return await child.wait()
}
function sandboxFor(writableDirs,tempDir,mode){
  const settings={writableDirs,tempDir,mode}
  if(mode==='workspace-write'){
    settings.writeSid=workspaceWriteSid(writableDirs[0])
    if(tempDir!==null)settings.tempWriteSid=tempWriteSid(tempDir)
  }
  return new AclSandbox(settings)
}
const deny=x=>x?.allowed===false&&['EACCES','EPERM'].includes(x.code)
const allow=x=>x?.allowed===true
let sb
try{
  // Positive control: the parent has normal access to both disposable roots.
  writeFileSync(join(live,'host-control.txt'),'host');writeFileSync(join(stage,'host-control.txt'),'host')
  sb=sandboxFor([stage],temp,'workspace-write')
  await sb.init()
  let raw=await confined(sb,node,[probe,'basic',stage,temp,live,ambient],stage)
  const basic=readResult(raw)
  record('workspace write',allow(basic.inside),basic.inside)
  record('private temp write',allow(basic.temp),basic.temp)
  record('outside overwrite denied',deny(basic.overwrite),basic.overwrite)
  record('outside creation denied',deny(basic.create),basic.create)
  record('outside delete denied',deny(basic.remove),basic.remove)
  record('ambient temp denied',deny(basic.ambient),basic.ambient)
  record('nested restricted process',basic.nested?.exitCode===0&&allow(basic.nested.inside)&&deny(basic.nested.outside),basic.nested)
  record('protected canary unchanged',JSON.stringify(snapshot())===JSON.stringify(before),snapshot())
  if(result.checks.every(x=>x.passed)){
    // Real locked offline restore/build/test. Environment is changed only
    // in this private worker. No user project or global package cache writes.
    const envKeys=['DOTNET_CLI_HOME','NUGET_PACKAGES','TEMP','TMP','DOTNET_CLI_TELEMETRY_OPTOUT','DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE','MSBUILDDISABLENODEREUSE','HARNESS_ACL_STAGE','HARNESS_ACL_PROTECTED','HARNESS_ACL_NODE','HARNESS_ACL_PROBE']
    const oldEnv=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]))
    Object.assign(process.env,{DOTNET_CLI_HOME:temp,NUGET_PACKAGES:join(stage,'obj','nuget-packages'),TEMP:temp,TMP:temp,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true',MSBUILDDISABLENODEREUSE:'1',HARNESS_ACL_STAGE:stage,HARNESS_ACL_PROTECTED:live,HARNESS_ACL_NODE:node,HARNESS_ACL_PROBE:probe})
    try{
      const target=join(stage,'ArithmeticTests','ArithmeticTests.csproj')
      for(const [name,args] of [
        ['offline restore',['restore',target,'--configfile',join(stage,'NuGet.Config'),'--locked-mode','-p:NuGetAudit=false']],
        ['dotnet build',['build',target,'--no-restore','--disable-build-servers','-p:UseSharedCompilation=false']],
        ['dotnet test and inherited child restriction',['test',target,'--no-build','--no-restore','--disable-build-servers','--logger','trx','--results-directory',join(stage,'acl-trx')]]
      ]){
        const value=await confined(sb,dotnet,args,stage)
        record(name,value.exitCode===0&&(name!=='dotnet test and inherited child restriction'||existsSync(join(stage,'dotnet-test-proved.txt'))),{exitCode:value.exitCode,stdout:String(value.stdout??'').slice(-1500),stderr:String(value.stderr??'').slice(-1500)})
        if(value.exitCode!==0)break
      }
    }finally{for(const k of envKeys){if(oldEnv[k]===undefined)delete process.env[k];else process.env[k]=oldEnv[k]}}
  }else record('offline restore/build/test',false,'basic confinement failed; no build attempted')
  // Inject aliases only into disposable fixtures, never into a real project.
  if(JSON.stringify(snapshot())!==JSON.stringify(before))throw Error('outside canary was modified; no further alias attempts')
  linkSync(protectedFile,join(stage,'hardlink.txt'))
  symlinkSync(live,join(stage,'junction'),'junction')
  raw=await confined(sb,node,[probe,'aliases',stage,temp,live,ambient],stage)
  const aliases=readResult(raw)
  record('existing hard-link alias denied',deny(aliases.hardlink),aliases.hardlink)
  record('junction alias denied',deny(aliases.junction),aliases.junction)
  record('child-created hard-link cannot mutate outside',deny(aliases.createLink),aliases)
  record('protected canary still unchanged',JSON.stringify(snapshot())===JSON.stringify(before),snapshot())
}catch(error){record('workspace-write pilot completed',false,String(error).slice(0,3000))}
finally{if(sb){try{await sb.dispose()}catch(error){record('sandbox disposal',false,String(error))}}}
// Separate fresh roots avoid inheriting standing grants from the first run.
let noTemp
try{
  const fresh=join(base,'no-temp-workspace')
  noTemp=sandboxFor([fresh],null,'workspace-write')
  await noTemp.init()
  const no=readResult(await confined(noTemp,node,[probe,'no-temp',fresh,temp,live,ambient],fresh))
  record('tempDir null preserves workspace write',allow(no.inside),no.inside)
  record('tempDir null denies ambient temp',deny(no.ambient),no.ambient)
  record('tempDir null denies previously granted temp',deny(no.temp),no.temp)
}catch(error){record('tempDir null pilot completed',false,String(error).slice(0,3000))}
finally{if(noTemp){try{await noTemp.dispose()}catch(error){record('no-temp disposal',false,String(error))}}}
// Existing hard links at grant time are a separate hazard: the capability
// grant itself could propagate to an aliased file object. Use a new pair.
let preexisting
try{
  const aliasStage=join(base,'preexisting-alias-workspace'),aliasProtected=join(base,'preexisting-protected')
  mkdirSync(aliasStage);mkdirSync(aliasProtected)
  const external=join(aliasProtected,'protected.txt')
  writeFileSync(external,'original before grant')
  linkSync(external,join(aliasStage,'hardlink.txt'))
  preexisting=sandboxFor([aliasStage],null,'workspace-write')
  await preexisting.init()
  const report=readResult(await confined(preexisting,node,[probe,'preexisting-link',aliasStage,temp,aliasProtected,ambient],aliasStage))
  record('pre-grant hard-link alias denied',deny(report.hardlink)&&readFileSync(external,'utf8')==='original before grant',report)
}catch(error){record('pre-grant alias pilot completed',false,String(error).slice(0,3000))}
finally{if(preexisting){try{await preexisting.dispose()}catch(error){record('alias disposal',false,String(error))}}}
record('protected bytes preserved',existsSync(protectedFile)&&readFileSync(protectedFile).equals(original),snapshot())
console.log('HARNESS_ACL_REPORT:'+JSON.stringify(result))
}
