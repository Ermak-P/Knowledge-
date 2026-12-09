// The standard fixture restores from the checked-in feed into a private cache.
// An explicitly provided local feed can supply optional FsCheck dependencies.
import {realpathSync,readFileSync,writeFileSync,copyFileSync,existsSync,readdirSync,rmSync,lstatSync} from 'node:fs'
import {join,relative,isAbsolute} from 'node:path'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {runQualificationProcess} from '../../tests/qualification/qualification-process.mjs'
const sha=b=>createHash('sha256').update(b).digest('hex')
const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
export const nunitVersions={NUnit:'5.0.0','NUnit.Analyzers':'4.15.0',NUnit3TestAdapter:'6.3.1','Microsoft.NET.Test.Sdk':'17.14.1'}
export function nunitOfflineSettings(){
  const local=process.env.DSH_NUNIT_PACKAGE_CACHE
  if(local!==undefined&&(!isAbsolute(local)||!existsSync(local)))throw Error('Set DSH_NUNIT_PACKAGE_CACHE to an existing local package cache')
  const cache=local===undefined?null:realpathSync.native(local),feed=fileURLToPath(new URL('../../vendor/nuget/',import.meta.url))
  const versions={...nunitVersions}
  const checksums=new Map(readFileSync(join(feed,'SHA256SUMS'),'utf8').trim().split(/\r?\n/).map(line=>line.split(/ +/).reverse()))
  const fscheck=process.env.DSH_FSCHECK_NUNIT_VERSION
  if(fscheck!==undefined){if(!/^\d+\.\d+\.\d+$/.test(fscheck))throw Error('Use an exact locally available FsCheck.NUnit version');versions['FsCheck.NUnit']=fscheck}
  for(const [name,version] of Object.entries(versions)){
    const id=name.toLowerCase(),nupkg=id+'.'+version+'.nupkg',vendored=join(feed,nupkg)
    if(name==='FsCheck.NUnit'&&cache&&existsSync(join(cache,id,version,nupkg)))continue
    if(!existsSync(vendored)||sha(readFileSync(vendored))!==checksums.get(nupkg))throw Error('Missing or changed offline NUnit qualification package '+nupkg)
  }
  return {cache,feed,versions}
}
export function initializeNunitFixture(root,settings){
  const project=join(root,'ArithmeticTests','ArithmeticTests.csproj')
  writeFileSync(project,'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup>'+
    Object.entries(settings.versions).map(([id,v])=>'<PackageReference Include="'+id+'" Version="['+v+']" />').join('')+
    '<ProjectReference Include="../App/App.csproj" /></ItemGroup></Project>')
  const lock=join(root,'ArithmeticTests','packages.lock.json'),locked=settings.versions['FsCheck.NUnit']===undefined
  if(locked)copyFileSync(new URL('./nunit-packages.lock.json',import.meta.url),lock)
  else rmSync(lock,{force:true})
  const local=settings.cache?'<add key="local" value="'+xml(settings.cache)+'"/>':''
  writeFileSync(join(root,'NuGet.Config'),'<configuration><packageSources><clear/><add key="fixture" value="'+xml(settings.feed)+'"/>'+local+'</packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders><config><add key="globalPackagesFolder" value="obj/nuget-packages"/></config></configuration>')
  const result=runQualificationProcess('dotnet',['restore',project,'--configfile',join(root,'NuGet.Config'),'-p:RestoreLockedMode='+locked,'-p:NuGetAudit=false'],{cwd:root,encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024,windowsHide:true})
  if(result.cleanupUnverified)throw Object.assign(Error('NUnit fixture restore cleanup unconfirmed'),{cleanupUnverified:true})
  if(result.error||result.status!==0)throw Error('Offline NUnit fixture restore failed: '+String(result.error??'')+'\n'+result.stdout+'\n'+result.stderr)
  if(!existsSync(lock))throw Error('NUnit fixture lockfile missing after restore')
  const cache=join(root,'obj','nuget-packages'),entries=[]
  // Collect the exact archives actually restored, then verify against the
  // original local sources on every replay, not the entire user's cache.
  for(const id of readdirSync(cache).sort())for(const version of readdirSync(join(cache,id)).sort()){
    const name=id+'.'+version+'.nupkg',file=join(cache,id,version,name)
    if(!existsSync(file))throw Error('Missing restored package archive '+name)
    const hash=sha(readFileSync(file))
    const sources=[join(settings.feed,name),...(settings.cache?[join(settings.cache,id,version,name)]:[])].filter(p=>existsSync(p)&&lstatSync(p).isFile()&&sha(readFileSync(p))===hash)
    if(!sources.length)throw Error('Restored package cannot be linked to exact local source '+name)
    entries.push({id:'nunit-package:'+name,sha256:hash,source:sources[0]})
  }
  return entries.sort((a,b)=>a.id.localeCompare(b.id))
}
export function verifyNunitPackages(entries){
  try{return entries.every(e=>existsSync(e.source)&&sha(readFileSync(e.source))===e.sha256)}catch{return false}
}
