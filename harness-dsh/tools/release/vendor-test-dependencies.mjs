// Maintainer-only: materialize an existing lockfile, or prepare an explicitly selected upgrade in a disposable checkout.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync,readdirSync,existsSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const root=fileURLToPath(new URL('../..',import.meta.url))
const vendor=join(root,'vendor'),lockPath=join(root,'package-lock.json')
const upgrade=process.argv[2]==='--upgrade-0.3.0-alpha.1'
assert(process.argv.length===2||upgrade&&process.argv.length===3,'Unsupported vendor operation')
if(upgrade){
  assert(process.env.CI==='true','Upgrade requires a disposable CI checkout')
  const target='0.3.0-alpha.1',prefix='@deepseek-ai/',manifestPath=join(root,'package.json')
  const manifest=JSON.parse(readFileSync(manifestPath,'utf8'))
  const versions={'cordis':'4.2.0-alpha.4','cordis-plugin-loader':'1.2.0-alpha.4','schemastery':'3.20.0-alpha.4'}
  for(const deps of [manifest.dependencies,manifest.devDependencies])for(const name of Object.keys(deps)){
    if(name.startsWith(prefix+'dsh-'))deps[name]=target
    else if(name.startsWith(prefix)&&versions[name.slice(prefix.length)])deps[name]=versions[name.slice(prefix.length)]
  }
  // The new TestKit splits session ownership and native tool dispatch into
  // separate packages. Resolve their required upstream peers below.
  for(const name of ['session-data','session-data-persisted','session-store','working-directory-context','llm-replay','repeat-tool-reminder','tool-call-timeout-policy','compaction-basic','compaction-tool-result-pruner']){
    manifest.devDependencies[prefix+'dsh-'+name]=target
  }
  const npm=process.env.npm_execpath
  assert(npm,'Run the candidate operation via npm run vendor:upgrade')
  rmSync(lockPath,{force:true})
  for(let pass=0;;pass++){
    assert(pass<15,'Upstream peer closure did not converge')
    writeFileSync(manifestPath,JSON.stringify(manifest,null,2)+'\n')
    execFileSync(process.execPath,[npm,'install','--package-lock-only','--ignore-scripts','--legacy-peer-deps','--no-audit','--no-fund','--offline=false','--registry=https://registry.npmjs.org/'],{cwd:root,stdio:'inherit',timeout:600000})
    const resolved=JSON.parse(readFileSync(lockPath,'utf8')).packages
    const missing=new Map()
    for(const [path,entry] of Object.entries(resolved)){
      if(!path||!path.split('node_modules/').at(-1).startsWith(prefix))continue
      for(const [name,range] of Object.entries(entry.peerDependencies??{})){
        if(entry.peerDependenciesMeta?.[name]?.optional||!name.startsWith(prefix)||resolved['node_modules/'+name])continue
        missing.set(name,name.startsWith(prefix+'dsh-')?target:versions[name.slice(prefix.length)]??range)
      }
    }
    if(!missing.size){
      for(const [path,entry] of Object.entries(resolved))if(path.split('node_modules/').at(-1).startsWith(prefix+'dsh-'))assert.equal(entry.version,target,'Mixed DSH release: '+path)
      break
    }
    for(const [name,version] of missing)manifest.devDependencies[name]=version
  }
}
const lock=JSON.parse(readFileSync(lockPath,'utf8'))
const digest=(bytes,algorithm='sha512',encoding='base64')=>createHash(algorithm).update(bytes).digest(encoding)
const entries=Object.entries(lock.packages).filter(([path])=>path)
const byIntegrity=new Map(), sources=new Map(), names=new Map()
const validFile=/^[\w.-]+\.tgz$/
const verified=(file,expected)=>{
  assert(validFile.test(file),'Invalid vendor name: '+file)
  const bytes=readFileSync(join(vendor,file))
  assert.equal('sha512-'+digest(bytes),expected,'Integrity mismatch: '+file)
  return bytes
}
for(const [path,e] of entries){
  assert.match(e.integrity,/^sha512-[A-Za-z0-9+/]+={0,2}$/,'Invalid integrity: '+path)
  if(!e.resolved?.startsWith('file:vendor/'))continue
  const file=e.resolved.slice('file:vendor/'.length)
  verified(file,e.integrity)
  byIntegrity.set(e.integrity,file)
  names.set(file,e.integrity)
}
const pending=new Map()
for(const [path,e] of entries){
  if(byIntegrity.has(e.integrity)||pending.has(e.integrity))continue
  assert(upgrade||e.dev,'Missing production archive: '+path)
  const name=e.name??path.split('node_modules/').at(-1)
  assert.match(name,/^(?:@[\w.-]+\/)?[\w.-]+$/)
  assert.match(e.version,/^[\w.+-]+$/)
  const basename=name.split('/').at(-1)
  const file=name.replace(/^@/,'').replace('/','-')+'-'+e.version+'.tgz'
  assert(validFile.test(file))
  assert(!names.has(file)||names.get(file)===e.integrity,'Archive filename collision: '+file)
  names.set(file,e.integrity)
  const url='https://registry.npmjs.org/'+name+'/-/'+basename+'-'+e.version+'.tgz'
  pending.set(e.integrity,{file,url,name,version:e.version,license:e.license})
}
let count=0
for(const [integrity,item] of pending){
  const {file,url}=item
  if(existsSync(join(vendor,file)))verified(file,integrity)
  else{
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(120000)})
    assert(response.ok,'Download failed: '+response.status+' '+url)
    const bytes=Buffer.from(await response.arrayBuffer())
    assert.equal('sha512-'+digest(bytes),integrity,'Registry integrity mismatch: '+url)
    writeFileSync(join(vendor,file),bytes,{flag:'wx'})
  }
  byIntegrity.set(integrity,file)
  sources.set(file,item)
  console.log('Verified '+(++count)+'/'+pending.size+': '+file)
}
for(const [path,e] of entries){
  if(e.resolved?.startsWith('file:vendor/'))continue
  const file=byIntegrity.get(e.integrity)
  assert(file,'No archive for '+path)
  verified(file,e.integrity)
  e.resolved='file:vendor/'+file
}
const referenced=[...new Set(entries.map(([,e])=>e.resolved.slice('file:vendor/'.length)))].sort()
if(upgrade)for(const file of readdirSync(vendor).filter(x=>x.endsWith('.tgz')&&!referenced.includes(x)))rmSync(join(vendor,file))
const actual=readdirSync(vendor).filter(x=>x.endsWith('.tgz')).sort()
assert.deepEqual(actual,referenced,'Vendor archives must match the lockfile exactly')
writeFileSync(lockPath,JSON.stringify(lock,null,2)+'\n')
writeFileSync(join(vendor,'SHA256SUMS'),referenced.map(file=>digest(readFileSync(join(vendor,file)),'sha256','hex')+'  '+file).join('\n')+'\n')
if(sources.size){
  const provenance=join(vendor,'UPSTREAM.md')
  const appendix='\n## Development archives\n\nOriginal npm tarballs, verified against the unchanged SHA-512 integrity values in the source lockfile. Licenses and notices are retained inside the original archives where supplied.\n\n| Archive | License (lock metadata) | Source |\n| --- | --- | --- |\n'+[...sources.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([file,item])=>'| '+file+' | '+(item.license??'unknown')+' | [npm]('+item.url+') |').join('\n')+'\n'
  writeFileSync(provenance,readFileSync(provenance,'utf8')+appendix)
}
const csv=join(root,'docs','DEPENDENCIES.csv')
if(upgrade){
  const rootEntry=lock.packages['']
  const csvValue=v=>'"'+String(v??'').replaceAll('"','""')+'"'
  const rows=[['package','version','dependency type','lock path','installation source','license','reason vendored','platform and engine requirements','install lifecycle','peer requirements','optional peer names']]
  for(const [path,e] of entries.sort(([a],[b])=>a.localeCompare(b))){
    const name=e.name??path.split('node_modules/').at(-1)
    const direct=path==='node_modules/'+name&&(rootEntry.dependencies?.[name]||rootEntry.devDependencies?.[name])
    const requirements=['os','cpu','libc','engines'].filter(k=>e[k]!==undefined).map(k=>k+'='+JSON.stringify(e[k])).join(' ')
    rows.push([name,e.version,(direct?'direct ':'transitive ')+(e.dev?'development':'production'),path,e.resolved,e.license,'',requirements,!!e.hasInstallScript,JSON.stringify(e.peerDependencies??{}),Object.keys(e.peerDependenciesMeta??{}).filter(k=>e.peerDependenciesMeta[k]?.optional).join(';')])
  }
  writeFileSync(csv,rows.map(row=>row.map(csvValue).join(',')).join('\n')+'\n')
}
const inventory=readFileSync(csv,'utf8').replace(/"([^"]+)","npm registry \(configured default or scope\)"/g,(whole,path)=>{
  const entry=lock.packages[path]
  assert(entry?.resolved?.startsWith('file:vendor/'),'Missing inventory entry '+path)
  return '"'+path+'","'+entry.resolved+'"'
})
writeFileSync(csv,inventory)
console.log(JSON.stringify({lockEntries:entries.length,archives:referenced.length,downloadedOrReused:pending.size,registryEntries:entries.filter(([,e])=>!e.resolved.startsWith('file:vendor/')).length}))
