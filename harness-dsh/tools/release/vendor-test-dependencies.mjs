// Maintainer-only: materialize the existing lockfile, never resolve new versions.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,writeFileSync,readdirSync,existsSync,mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
const root=fileURLToPath(new URL('../..',import.meta.url))
const vendor=join(root,'vendor'),lockPath=join(root,'package-lock.json')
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
  assert(e.dev,'Missing production archive: '+path)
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
const actual=readdirSync(vendor).filter(x=>x.endsWith('.tgz')).sort()
assert.deepEqual(actual,referenced,'Vendor archives must match the lockfile exactly')
writeFileSync(lockPath,JSON.stringify(lock,null,2)+'\n')
writeFileSync(join(vendor,'SHA256SUMS'),referenced.map(file=>digest(readFileSync(join(vendor,file)),'sha256','hex')+'  '+file).join('\n')+'\n')
if(sources.size){
  const provenance=join(vendor,'UPSTREAM.md')
  const appendix='\n## Development archives\n\nOriginal npm tarballs, verified against the unchanged SHA-512 integrity values in the source lockfile. Licenses and notices are retained inside the original archives where supplied.\n\n| Archive | License (lock metadata) | Source |\n| --- | --- | --- |\n'+[...sources.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([file,item])=>'| '+file+' | '+(item.license??'unknown')+' | [npm]('+item.url+') |').join('\n')+'\n'
  writeFileSync(provenance,readFileSync(provenance,'utf8')+appendix)
}
const csv=join(root,'DEPENDENCIES.csv')
const inventory=readFileSync(csv,'utf8').replace(/"([^"]+)","npm registry \(configured default or scope\)"/g,(whole,path)=>{
  const entry=lock.packages[path]
  assert(entry?.resolved?.startsWith('file:vendor/'),'Missing inventory entry '+path)
  return '"'+path+'","'+entry.resolved+'"'
})
writeFileSync(csv,inventory)
console.log(JSON.stringify({lockEntries:entries.length,archives:referenced.length,downloadedOrReused:pending.size,registryEntries:entries.filter(([,e])=>!e.resolved.startsWith('file:vendor/')).length}))
