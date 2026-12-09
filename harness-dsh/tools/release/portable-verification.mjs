import {readFileSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
const chosen=["binders","contract-authority","oracle","engine","evidence-store","gate","oracles/deterministic","oracles/run-based"]
const names=["createMemoryBlobStore","mintContract","storePayload","bindSelectorForAc","TestRunOracle","FileExistsOracle","CommandExitOracle","VerificationEngine","CompletionGate"]
const header="// GENERATED from @bpc-oss/dsh-verification 1.0.0 (Apache-2.0).\n// Unmodified upstream library sections; excluded DSH plugin wiring.\n// See vendor/THIRD_PARTY_NOTICES.md and tools/release/portable-verification.mjs.\n"
export function extract(s){const sections=[...s.matchAll(/^\/\/ src\/(.*)\.ts$/gm)],chunks=[];for(const name of chosen){const matching=sections.map((m,i)=>[m,i]).filter(([m])=>m[1]===name);if(matching.length!==1)throw Error("Missing/ambiguous section: "+name);const [m,i]=matching[0];chunks.push(s.slice(m.index,sections[i+1]?.index??s.length).trimEnd())}const code=header+chunks.join("\n\n")+"\n\nexport {"+names.join(",")+"}\n";if(/from ["']@deepseek-ai\//.test(code))throw Error("Host SDK import in portable library");return code}
export function portableVerificationSource(archive){
  const bytes=readFileSync(archive)
  assert.equal(createHash('sha256').update(bytes).digest('hex'),'fe50df592d2b6217e44b8e0c11ef57975aafdff17b27ec7f3fb9f859733c2d8c','Unexpected upstream verification archive')
  const tar=gunzipSync(bytes)
  for(let pos=0;pos+512<=tar.length;){
    const h=tar.subarray(pos,pos+512),name=h.subarray(0,100).toString('utf8').split('\0')[0]
    if(!name)break
    const size=parseInt(h.subarray(124,136).toString('ascii').split('\0')[0].trim(),8)
    assert(Number.isSafeInteger(size)&&size>=0&&pos+512+size<=tar.length)
    if(name==='package/lib/index.js')return extract(tar.subarray(pos+512,pos+512+size).toString('utf8'))
    pos+=512+Math.ceil(size/512)*512
  }
  throw Error('Verification archive missing lib/index.js')
}
export function verifyPortableVerification(archive,generated){
  assert.equal(readFileSync(generated,'utf8').replace(/\r\n/g,'\n'),portableVerificationSource(archive),'Portable verification source differs from pinned upstream')
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]){
  verifyPortableVerification(fileURLToPath(new URL('../../vendor/dsh-verification-1.0.0.tgz',import.meta.url)),fileURLToPath(new URL('../../src/core/evidence/portable-verification.mjs',import.meta.url)))
  console.log('Pinned portable verification source matches upstream')
}
