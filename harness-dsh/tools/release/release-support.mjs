// Shared release mechanics. Distribution-specific manifests and smoke checks stay at their entry points.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync,readdirSync,writeFileSync,rmSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {join} from 'node:path'

// Only native runtime helpers belong in installed distributions, not the
// development release and diagnostic tools in adjacent directories.
export const runtimeToolPaths=Object.freeze(['tools/appcontainer-probe','tools/native-tasks','tools/semantic-facts'])
export const json=path=>JSON.parse(readFileSync(path,'utf8'))
export const digest=(path,algorithm='sha256',encoding='hex')=>createHash(algorithm).update(readFileSync(path)).digest(encoding)
export function readVendorSums(root){
  const sums=new Map()
  for(const line of readFileSync(join(root,'vendor','SHA256SUMS'),'utf8').trim().split(/\r?\n/)){
    const match=/^([a-f0-9]{64}) {2}([\w.-]+\.tgz)$/.exec(line)
    assert(match,'Invalid vendor checksum line')
    assert(!sums.has(match[2]),'Duplicate vendor checksum: '+match[2])
    sums.set(match[2],match[1])
  }
  return sums
}
export function verifyLockedArchive(root,sums,entry){
  assert.match(entry.resolved,/^file:vendor\/[\w.-]+\.tgz$/)
  assert(entry.integrity,'Missing vendor integrity')
  const filename=entry.resolved.slice('file:vendor/'.length)
  const source=join(root,'vendor',filename)
  assert.equal(digest(source),sums.get(filename),'vendor SHA-256 mismatch: '+filename)
  assert.equal('sha512-'+digest(source,'sha512','base64'),entry.integrity,'vendor integrity mismatch: '+filename)
  return {filename,source}
}
export function compileDistributionSources(stage){
  for(const path of readdirSync(join(stage,'src'),{recursive:true})){
    if(!/\.(?:ts|mjs|js)$/.test(path))continue
    const input=join(stage,'src',path),source=readFileSync(input,'utf8')
    const javascript=(path.endsWith('.ts')?stripTypeScriptTypes(source):source)
      .replace(/((?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["']\.{1,2}\/[^"']+)\.ts(["'])/g,'$1.js$2')
    const dest=path.endsWith('.ts')?input.slice(0,-3)+'.js':input
    writeFileSync(dest,javascript)
    if(dest!==input)rmSync(input)
  }
}
