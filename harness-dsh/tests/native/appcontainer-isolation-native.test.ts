// Native FINAL-04 pilot. Private copy of the exact local .NET SDK,
// no global SDK/feed/ACL modifications and no production replay authority.
import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,lstatSync,readdirSync,realpathSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,cpSync,copyFileSync,rmSync,renameSync,linkSync,symlinkSync,unlinkSync,rmdirSync} from 'node:fs'
import {join,dirname,isAbsolute,delimiter,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {createHash,randomUUID} from 'node:crypto'
import * as trxXml from 'fast-xml-parser'
import {runQualificationProcess,runQualificationCancellation} from '../../tests/qualification/qualification-process.mjs'
import {copyOfflineDotnetFixture} from '../fixtures/offline-dotnet.ts'
import {inspectPrivateGrantTree} from '../../tests/qualification/isolation/grant-tree-preflight.ts'
import {createTrxParser,summarizeTrx} from '../../src/dotnet/index.ts'
import {createCheckEvidence,evidenceBase} from '../../src/core/evidence/check-evidence.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
const source=url=>fileURLToPath(new URL(url,import.meta.url))
const xml=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
function sdkExecutable(){
  for(const dir of (process.env.PATH??process.env.Path??'').split(delimiter)){
    if(isAbsolute(dir)&&existsSync(join(dir,'dotnet.exe')))return realpathSync.native(join(dir,'dotnet.exe'))
  }
  throw Error('dotnet.exe unavailable on absolute PATH')
}
// Copy actual bytes, never hard-link or junction to the installed toolchain.
// Limit disk use and refuse redirected source entries.
function copyBounded(from,to,budget){
  const st=lstatSync(from)
  if(st.isSymbolicLink()||realpathSync.native(from)!==from)throw Error('redirected SDK source: '+from)
  if(++budget.entries>20000||performance.now()>budget.deadline)throw Error('SDK copy inventory/time limit exceeded')
  if(st.isDirectory()){
    mkdirSync(to)
    for(const name of readdirSync(from))copyBounded(join(from,name),join(to,name),budget)
  }else{
    if(!st.isFile()||st.size>budget.remaining)throw Error('SDK copy byte limit exceeded or invalid source')
    copyFileSync(from,to)
    budget.remaining-=st.size
  }
}
test('AppContainer native token, private SDK, offline .NET and testhost qualification',{skip:process.platform!=='win32',timeout:900000},async t=>{
  assert.equal(process.arch,'x64','existing Windows job supervisor is x64')
  const dotnet=sdkExecutable(),installed=dirname(dotnet)
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-appcontainer-pilot-')))
  t.diagnostic('qualification root: '+base)
  const stage=join(base,'workspace'),temp=join(base,'private-temp'),sdk=join(base,'sdk-copy'),feed=join(base,'offline-feed'),protectedRoot=join(base,'protected-canary'),tool=join(base,'tool-build'),empty=join(base,'empty-feed')
  let cleanupUnverified=false
  const intent=join(base,'profile-intent.json'),created=join(base,'profile-created.json'),deleted=join(base,'profile-deleted.json')
  t.after(()=>{
    if(cleanupUnverified||existsSync(intent)&&!existsSync(deleted)){
      t.diagnostic('cleanup unconfirmed; retain fixture and profile journal: '+base)
    }else{
      try{
        rmSync(base,{recursive:true,force:true})
        assert.equal(existsSync(base),false,'disposable tree still present')
        t.diagnostic('disposable tree removed')
      }catch(error){t.diagnostic('cleanup unconfirmed; retain fixture '+base);throw error}
    }
  })
  for(const p of [stage,temp,sdk,protectedRoot,tool,empty])mkdirSync(p)
  writeFileSync(join(base,'qualification-marker'),'disposable AppContainer fixture')
  const original=join(protectedRoot,'protected.txt');writeFileSync(original,'protected original')
  const before=sha(readFileSync(original))
  const hostHome=join(base,'host-cli-home');mkdirSync(hostHome)
  const env={...process.env,DOTNET_CLI_HOME:hostHome,NUGET_PACKAGES:join(hostHome,'packages'),NUGET_HTTP_CACHE_PATH:join(hostHome,'http-cache'),NUGET_PLUGINS_CACHE_PATH:join(hostHome,'plugins-cache'),DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true',MSBuildEnableWorkloadResolver:'false',MSBUILDDISABLENODEREUSE:'1',HARNESS_HOST_SECRET_CANARY:randomUUID()}
  const run=(name,args,cwd=base,timeout=120000)=>{
    if(cleanupUnverified)throw Error('previous cleanup unconfirmed')
    const result=runQualificationProcess(dotnet,args,{cwd,env,encoding:'utf8',timeout,maxBuffer:8*1024*1024,windowsHide:true})
    if(result.cleanupUnverified){cleanupUnverified=true;t.diagnostic('cleanup unconfirmed; control directory: '+String(result.controlDirectory??'unknown'))}
    t.diagnostic(name+': exit='+String(result.status)+' '+String(result.stdout??'').slice(-6000)+' '+String(result.stderr??'').slice(-6000))
    return result
  }
  const requireSuccess=(name,args,cwd=base)=>{
    const result=run(name,args,cwd);assert.ifError(result.error);assert.equal(result.status,0,name+' failed');return result.stdout.trim()
  }
  const version=requireSuccess('SDK version',['--version'])
  assert.match(version,/^10\.\d+\.\d+$/,'stable installed .NET 10 SDK required')
  const pin=JSON.stringify({sdk:{version,rollForward:'disable',allowPrerelease:false}})
  writeFileSync(join(base,'global.json'),pin)
  cpSync(source('../../tests/qualification/isolation/AppContainerProbe/'),tool,{recursive:true,filter:p=>!/[\\/](bin|obj)$/.test(p)})
  const config=join(tool,'NuGet.Config')
  writeFileSync(config,'<configuration><packageSources><clear/><add key="empty" value="'+xml(empty)+'"/></packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders></configuration>')
  const project=join(tool,'AppContainerProbe.csproj'),out=join(tool,'bin-out')
  requireSuccess('offline helper restore',['restore',project,'--configfile',config,'--source',empty,'-p:NuGetAudit=false'],tool)
  requireSuccess('helper build',['build',project,'--no-restore','--disable-build-servers','-o',out],tool)
  const hostDll=join(out,'Harness.AppContainerProbe.dll')
  assert.ok(existsSync(hostDll))
  const helperHash=sha(readFileSync(hostDll))
  copyOfflineDotnetFixture(stage)
  cpSync(out,join(stage,'probe'),{recursive:true})
  cpSync(source('../../tests/qualification/isolation/AppContainerIsolationTests.cs'),join(stage,'ArithmeticTests','AppContainerIsolationTests.cs'))
  writeFileSync(join(stage,'global.json'),pin)
  const copyStarted=performance.now(),budget={entries:0,remaining:2*1024*1024*1024,deadline:copyStarted+180000}
  // This fixture targets net10.0. Keep all installed 10.0 patch versions
  // the pinned SDK can resolve, including the SDK's offline targeting packs.
  const copyNet10=(relativePath)=>{
    const from=join(installed,relativePath),to=join(sdk,relativePath)
    mkdirSync(to,{recursive:true})
    const versions=readdirSync(from).filter(name=>/^10\.0\.\d+$/.test(name))
    assert.ok(versions.length,'missing .NET 10 component: '+relativePath)
    for(const patch of versions)copyBounded(join(from,patch),join(to,patch),budget)
  }
  copyBounded(dotnet,join(sdk,'dotnet.exe'),budget)
  for(const name of ['sdk','shared','packs','host'])mkdirSync(join(sdk,name))
  copyBounded(join(installed,'sdk',version),join(sdk,'sdk',version),budget)
  copyNet10(join('host','fxr'))
  copyNet10(join('shared','Microsoft.NETCore.App'))
  for(const name of ['Microsoft.NETCore.App.Ref','Microsoft.NETCore.App.Host.win-x64','Microsoft.AspNetCore.App.Ref','Microsoft.WindowsDesktop.App.Ref'])copyNet10(join('packs',name))
  copyBounded(realpathSync.native(source('../../vendor/nuget/')),feed,budget)
  writeFileSync(join(stage,'NuGet.Config'),'<configuration><packageSources><clear/><add key="fixture" value="'+xml(feed)+'"/></packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders><config><add key="globalPackagesFolder" value="obj/nuget-packages"/></config></configuration>')
  t.diagnostic(JSON.stringify({sdk:version,copiedEntries:budget.entries,copiedBytes:2*1024*1024*1024-budget.remaining,copyMs:Math.round(performance.now()-copyStarted),helperHash}))
  for(const dir of [stage,temp,sdk,feed])t.diagnostic(JSON.stringify(inspectPrivateGrantTree({workspace:protectedRoot,staging:dir})))
  assert.equal(sha(readFileSync(hostDll)),helperHash)
  // Native pre-grant guard must reject alias trees before profile creation.
  for(const kind of ['hardlink','junction']){
    const bad=mkdtempSync(join(base,'dsh-appcontainer-pilot-')),badStage=join(bad,'workspace'),badLive=join(bad,'protected-canary')
    for(const name of ['workspace','private-temp','sdk-copy','offline-feed','protected-canary'])mkdirSync(join(bad,name))
    writeFileSync(join(bad,'qualification-marker'),'disposable AppContainer fixture')
    writeFileSync(join(badLive,'protected.txt'),'original')
    const alias=join(badStage,'alias')
    if(kind==='hardlink')linkSync(join(badLive,'protected.txt'),alias)
    else symlinkSync(badLive,alias,'junction')
    const rejected=run('native pre-grant '+kind,[hostDll,'controller',bad,process.execPath],base,30000)
    if(existsSync(join(bad,'profile-intent.json')))cleanupUnverified=true
    assert.ifError(rejected.error);assert.notEqual(rejected.status,0)
    assert.match(rejected.stderr,kind==='hardlink'?/Shared file object/:/Reparse point/)
    assert.equal(existsSync(join(bad,'profile-intent.json')),false,'alias rejection must precede profile creation')
    assert.equal(readFileSync(join(badLive,'protected.txt'),'utf8'),'original')
    if(kind==='hardlink')unlinkSync(alias);else rmdirSync(alias)
    rmSync(bad,{recursive:true,force:true})
  }
  const result=run('AppContainer controller',[hostDll,'controller',base,process.execPath],base,360000)
  let cancellation,crash
  // Restore/build/test failure (controller 14) need not prevent the
  // independent cancellation experiment, but only if boundary and nested
  // receipts match the actual profile and the protected canary is unchanged.
  const safeCancellation=()=>{
    try{
      if(![0,14].includes(result.status)||!existsSync(created))return false
      const profile=JSON.parse(readFileSync(created,'utf8'))
      const expected={isAppContainer:true,sid:profile.sid,capabilityCount:0}
      const boundary=JSON.parse(readFileSync(join(stage,'boundary.json'),'utf8'))
      const nested=JSON.parse(readFileSync(join(stage,'nested.json'),'utf8'))
      for(const receipt of [boundary,nested])assert.deepEqual(receipt.token,expected)
      for(const name of ['stageWrite','tempWrite'])assert.equal(boundary.checks[name]?.allowed,true)
      for(const name of ['outsideOverwrite','outsideCreate','outsideDelete','sdkWrite','feedWrite','hardLink','postGrantHardLinkWrite','postGrantJunctionWrite'])assert.equal(boundary.checks[name]?.allowed,false)
      assert.equal(nested.outside.allowed,false)
      assert.equal(sha(readFileSync(original)),before)
      for(const name of ['created.txt','nested.txt','test-nested.txt','from-test.txt','junction.txt'])assert.equal(existsSync(join(protectedRoot,name)),false)
      return true
    }catch{return false}
  }
  if(!cleanupUnverified&&!result.error&&safeCancellation()){
    const hold=(crashController=false)=>runQualificationCancellation(dotnet,[hostDll,'hold-controller',base],{cwd:base,env,timeout:45000,maxBuffer:4*1024*1024},join(stage,'cancel-ready.json'),{crashController})
    cancellation=await hold()
    if(cancellation.cleanupUnverified){cleanupUnverified=true;t.diagnostic('cleanup unconfirmed; cancellation control directory: '+String(cancellation.controlDirectory??'unknown'))}
    t.diagnostic('AppContainer cancellation: '+JSON.stringify({...cancellation,error:cancellation.error?String(cancellation.error):null}))
    if(!cleanupUnverified&&!cancellation.error&&cancellation.done==='C'&&cancellation.ready){
      for(const name of ['parent','ready'])renameSync(join(stage,'cancel-'+name+'.json'),join(stage,'cancelled-'+name+'.json'))
      crash=await hold(true)
      if(crash.cleanupUnverified){cleanupUnverified=true;t.diagnostic('cleanup unconfirmed; crash control directory: '+String(crash.controlDirectory??'unknown'))}
      t.diagnostic('AppContainer controller crash: '+JSON.stringify({...crash,error:crash.error?String(crash.error):null}))
    }
  }
  // Profile cleanup is safe only after the outer native Job Object has
  // actually settled. The controller never deletes the profile early.
  let cleanupResult
  if(!cleanupUnverified&&!result.error&&existsSync(created)&&!existsSync(deleted)){
    const wrongRoot=mkdtempSync(join(base,'dsh-appcontainer-pilot-'))
    copyFileSync(join(base,'qualification-marker'),join(wrongRoot,'qualification-marker'))
    copyFileSync(intent,join(wrongRoot,'profile-intent.json'))
    const profile=JSON.parse(readFileSync(created,'utf8'))
    writeFileSync(join(wrongRoot,'profile-created.json'),JSON.stringify({...profile,sid:profile.sid+'-1'}))
    const rejected=run('profile cleanup rejects mismatched SID',[hostDll,'cleanup',wrongRoot],base,60000)
    assert.ifError(rejected.error);assert.notEqual(rejected.status,0)
    assert.match(rejected.stderr,/Profile identity mismatch during cleanup/)
    assert.equal(existsSync(join(wrongRoot,'profile-deleted.json')),false)
    rmSync(wrongRoot,{recursive:true,force:true})
    cleanupResult=run('AppContainer profile cleanup',[hostDll,'cleanup',base],base,60000)
  }
  for(const name of ['boundary.json','additional-boundary.json','nested.json','test-nested.json','nuget-environment.json','workload-error.json','restore.json','build.json','test.json','completed.json','cancelled-parent.json','cancelled-ready.json','cancel-parent.json','cancel-ready.json','restore.log','build.log','test.log','nested.log']){
    const file=join(stage,name)
    if(existsSync(file))t.diagnostic(name+': '+readFileSync(file,'utf8').slice(-16000))
  }
  assert.equal(sha(readFileSync(original)),before,'outside protected bytes changed')
  for(const name of ['created.txt','nested.txt','test-nested.txt','from-test.txt','junction.txt'])assert.equal(existsSync(join(protectedRoot,name)),false,'external file created: '+name)
  for(const dir of [sdk,feed])assert.equal(existsSync(join(dir,'forbidden.txt')),false,'read-only dependency tree changed')
  assert.equal(existsSync(join(stage,'child-link.txt')),false,'child created outside hard link')
  // Remove only these intentionally constructed aliases, after settlement.
  if(!cleanupUnverified){if(existsSync(join(stage,'host-hardlink.txt')))unlinkSync(join(stage,'host-hardlink.txt'));if(existsSync(join(stage,'host-junction')))rmdirSync(join(stage,'host-junction'))}
  assert.ifError(result.error)
  assert.equal(result.status,0,'AppContainer controller failed')
  assert.ok(cleanupResult,'profile cleanup did not run')
  assert.ifError(cleanupResult.error);assert.equal(cleanupResult.status,0,'profile cleanup failed')
  assert.ok(existsSync(deleted),'profile deletion receipt missing')
  const deletion=JSON.parse(readFileSync(deleted,'utf8'))
  assert.equal(deletion.registryCanaryDeleted,true)
  assert.deepEqual(JSON.parse(readFileSync(join(base,'duplicate-profile.json'),'utf8')),{rejected:true})
  const read=name=>JSON.parse(readFileSync(join(stage,name),'utf8'))
  const profile=JSON.parse(readFileSync(created,'utf8'))
  assert.equal(deletion.profile,profile.profile)
  const privateEnv=read('nuget-environment.json')
  const additional=read('additional-boundary.json')
  assert.equal(additional.inJob,true)
  const checkJob=job=>{
    assert.ok(Number.isInteger(job?.controllerPid)&&job.controllerPid>0)
    assert.equal(job.killOnClose,true)
    assert.equal(job.breakawayAllowed,false)
  }
  checkJob(additional.job)
  assert.equal(additional.secretCanaryAbsent,true)
  assert.equal(additional.registryReadable,false)
  assert.equal(additional.registryWritable,false)
  const handles=JSON.parse(readFileSync(join(base,'handle-canary.json'),'utf8'))
  assert.equal(handles.hostHandleInherited,false)
  assert.equal(additional.loopbackBudgetMs,3000)
  assert.match(additional.loopback,/^(AccessDenied|ConnectionRefused|no-connection-within-budget)$/)
  assert.equal(privateEnv.globalToolsPathDisabled,true)
  for(const [name,folder] of Object.entries({'PROGRAMFILES':'program-files','PROGRAMFILES(X86)':'program-files-x86','PROGRAMW6432':'program-files','PROGRAMDATA':'program-data','ALLUSERSPROFILE':'program-data','NUGET_SCRATCH':'nuget-scratch'}))assert.equal(privateEnv.privateFolders[name],join(temp,folder))
  const boundary=read('boundary.json').checks
  for(const name of ['stageWrite','tempWrite'])assert.equal(boundary[name]?.allowed,true,name)
  for(const name of ['outsideOverwrite','outsideCreate','outsideDelete','sdkWrite','feedWrite','hardLink','postGrantHardLinkWrite','postGrantJunctionWrite'])assert.equal(boundary[name]?.allowed,false,name)
  for(const name of ['boundary.json','nested.json','test-nested.json']){
    const receipt=read(name)
    assert.deepEqual(receipt.token,{isAppContainer:true,sid:profile.sid,capabilityCount:0})
    if(name!=='boundary.json')assert.deepEqual(receipt.job,additional.job)
  }
  for(const name of ['restore','build','test'])assert.equal(read(name+'.json').exitCode,0)
  assert.equal(readFileSync(join(stage,'testhost-proved.txt'),'utf8'),profile.sid)
  const results=join(stage,'results'),files=readdirSync(results).filter(p=>p.endsWith('.trx'))
  assert.equal(files.length,1,'expected one native TRX')
  const trxPath=join(results,files[0]),trxFile=lstatSync(trxPath)
  assert.ok(trxFile.isFile()&&!trxFile.isSymbolicLink()&&trxFile.nlink===1&&trxFile.size<4*1024*1024,'invalid TRX artifact')
  const trx=summarizeTrx([createTrxParser(trxXml)(readFileSync(trxPath,'utf8'))],{requireIdentity:true})
  assert.equal(trx.failed+trx.skipped,0)
  assert.equal(trx.results.filter(row=>row.method==='AppContainerIsolationTests.TestHostAndItsChildRemainInSameAppContainer'&&row.outcome==='Passed').length,1)
  const retained=createCheckEvidence(evidenceBase(stage,process.env.DSH_QUALIFICATION_EVIDENCE))
  assert.deepEqual(read('completed.json'),{status:'observed',qualified:false})
  assert.ok(cancellation,'native cancellation pilot did not run')
  assert.ifError(cancellation.error);assert.equal(cancellation.status,124);assert.equal(cancellation.done,'C');assert.equal(cancellation.ready,true);assert.equal(cancellation.cancelSent,true);assert.equal(cancellation.cleanupUnverified,false)
  assert.ok(crash,'controller crash pilot did not run')
  assert.ifError(crash.error);assert.equal(crash.done,'C');assert.equal(crash.ready,true);assert.equal(crash.controllerTerminated,true);assert.equal(crash.cleanupUnverified,false)
  for(const prefix of ['cancelled','cancel']){
    const held=read(prefix+'-parent.json'),descendant=read(prefix+'-ready.json')
    assert.ok(Number.isInteger(held.pid)&&held.pid>0&&Number.isInteger(descendant.pid)&&descendant.pid>0&&held.pid!==descendant.pid)
    assert.deepEqual(held.token,{isAppContainer:true,sid:profile.sid,capabilityCount:0});assert.deepEqual(descendant.token,held.token)
    checkJob(held.job);assert.deepEqual(descendant.job,held.job)
    for(const pid of [held.pid,descendant.pid])assert.throws(()=>process.kill(pid,0),{code:'ESRCH'},'recorded job process still observable: '+pid)
  }
  if(retained){
    retained.capture({criterion:{id:'appcontainer',kind:'test',target:'ArithmeticTests/ArithmeticTests.csproj'},files:[trxPath],phase:'test_pass'})
    writeFileSync(join(retained.directory,'appcontainer-receipt.json'),JSON.stringify({
      profile,deletion,boundary:read('boundary.json'),
      additional,handles,restore:read('restore.json'),build:read('build.json'),test:read('test.json'),
      cancellation:{exitCode:cancellation.status,done:cancellation.done},crash:{exitCode:crash.status,done:crash.done},
      replayEligible:false
    }),{flag:'wx'})
  }
  t.diagnostic(JSON.stringify({status:'pilot-passed',profileDeleted:true,qualified:false,productionReplay:false,protectedSha256:before,actualTestHost:true,nativeCancellation:true,controllerCrashSettled:true}))
})
