// Check all offline tarballs, including archives npm skips on this OS.
import assert from 'node:assert/strict'
import {readdirSync,statSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {json,readVendorSums,verifyLockedArchive} from './release-support.mjs'
import {commonLock} from './release-common.mjs'
const root=fileURLToPath(new URL('../../',import.meta.url))
export function auditVendor(base=root){
  const lock=json(join(base,'package-lock.json')),sums=readVendorSums(base),verified=new Map()
  for(const [path,entry] of Object.entries(lock.packages)){
    if(!path)continue
    assert.match(entry.resolved,/^file:vendor\/[\w.-]+\.tgz$/)
    const filename=entry.resolved.slice('file:vendor/'.length)
    if(verified.has(filename))assert.equal(entry.integrity,verified.get(filename),'conflicting lock integrity: '+filename)
    else{verifyLockedArchive(base,sums,entry);verified.set(filename,entry.integrity)}
  }
  const files=readdirSync(join(base,'vendor'),{withFileTypes:true}).filter(e=>e.name.endsWith('.tgz'))
  assert(files.every(e=>e.isFile()),'nonregular vendor archive')
  const actual=files.map(e=>e.name).sort(),expected=[...verified.keys()].sort()
  assert.deepEqual(actual,expected,'vendor archives differ from lockfile')
  assert.deepEqual([...sums.keys()].sort(),expected,'vendor checksums differ from lockfile')
  const shared=commonLock(lock,'harness-core',lock.version)
  const sharedArchives=new Set(Object.entries(shared.packages).filter(([p])=>p).map(([,e])=>e.resolved.slice('file:vendor/'.length)))
  sharedArchives.add('dsh-verification-1.0.0.tgz')
  assert([...sharedArchives].every(name=>verified.has(name)),'missing shared archive')
  return {lockEntries:Object.keys(lock.packages).length-1,archives:expected.length,bytes:actual.reduce((n,f)=>n+statSync(join(base,'vendor',f)).size,0),sharedArchives:sharedArchives.size,developmentAndDshArchives:expected.length-sharedArchives.size}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(auditVendor(),null,2))
