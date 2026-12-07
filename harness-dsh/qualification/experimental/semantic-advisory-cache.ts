// Persistent diagnostic cache. Never returns a trusted compiler receipt.
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,realpathSync,mkdirSync,readdirSync,readFileSync,openSync,writeFileSync,fsyncSync,closeSync,unlinkSync} from 'node:fs'
import {resolve,dirname,basename,relative,isAbsolute,sep,join} from 'node:path'
import {canonical,semanticCacheKey} from '../../src/core/testing/systematic-tdd-policy.ts'
const sha=x=>createHash('sha256').update(x).digest('hex')
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
const inside=(root,p)=>{const r=relative(root,p);return r===''||r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
const maxEntry=256*1024
export function openSemanticAdvisoryCache({workspace,directory,verifyObserved,limit=128}){
  if(!isAbsolute(workspace)||!isAbsolute(directory)||typeof verifyObserved!=='function'||!Number.isInteger(limit)||limit<1||limit>256)throw Error('invalid advisory cache configuration')
  const root=realpathSync.native(workspace),requested=resolve(directory),dir=join(realpathSync.native(dirname(requested)),basename(requested))
  if(inside(root,dir)||inside(dir,root))throw Error('advisory cache must be external to workspace')
  try{mkdirSync(dir,{mode:0o700})}catch(error){if(error.code!=='EEXIST')throw error}
  const guard=()=>{const st=lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink()||realpathSync.native(dir)!==dir)throw Error('advisory cache directory changed')}
  guard()
  function identity(inputs,provenance){
    const inputKey=semanticCacheKey(inputs,sha)
    if(!inputKey||provenance?.schemaVersion!==1||provenance.status!=='observed'||provenance.replayEligible!==false||provenance.cacheEligible!==false||!hex(provenance.identity)||!provenance.observedInputs)return null
    if(verifyObserved(provenance.observedInputs)!==true)return null
    const basis={schemaVersion:1,inputKey,observationIdentity:provenance.identity,observedInputsHash:sha(canonical(provenance.observedInputs))}
    return {key:sha(canonical(basis)),basis}
  }
  const file=key=>join(dir,key+'.json')
  const writer=join(dir,'.writer.lock')
  function read(key,basis){
    guard();const p=file(key),st=lstatSync(p)
    if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||realpathSync.native(p)!==p||st.size>maxEntry)return undefined
    const bytes=readFileSync(p),after=lstatSync(p)
    if(bytes.length!==st.size||['dev','ino','size','mtimeMs','ctimeMs','nlink'].some(k=>st[k]!==after[k]))return undefined
    const envelope=JSON.parse(bytes.toString('utf8'))
    if(!hex(envelope?.sha256)||sha(canonical(envelope.record))!==envelope.sha256||canonical(envelope.record.basis)!==canonical(basis)||envelope.record.key!==key||envelope.record.status!=='advisory'||envelope.record.acceptanceEligible!==false)return undefined
    return {status:'advisory',acceptanceEligible:false,artifact:envelope.record.artifact}
  }
  return {
    get(inputs,provenance){try{const id=identity(inputs,provenance);return id?read(id.key,id.basis):undefined}catch{return undefined}},
    put(inputs,provenance,artifact){
      try{
        const id=identity(inputs,provenance);if(!id)return false
        guard()
        const record={key:id.key,basis:id.basis,status:'advisory',acceptanceEligible:false,artifact}
        const data=canonical({record,sha256:sha(canonical(record))})
        if(Buffer.byteLength(data)>maxEntry)return false
        const p=file(id.key)
        if(existsSync(p))return canonical(read(id.key,id.basis)?.artifact)===canonical(artifact)
        // Serialize capacity checks across processes. An interrupted write
        // leaves the cache readable and prevents further advisory writes.
        const lock=openSync(writer,'wx',0o600)
        try{
          guard()
          if(existsSync(p))return canonical(read(id.key,id.basis)?.artifact)===canonical(artifact)
          if(readdirSync(dir).filter(name=>name!=='.writer.lock').length>=limit)return false
          const fd=openSync(p,'wx',0o600)
          try{writeFileSync(fd,data);fsyncSync(fd)}finally{closeSync(fd)}
          return true
        }finally{
          closeSync(lock)
          guard()
          unlinkSync(writer)
        }
      }catch{return false} // partial/corrupt entries are misses, never authority
    }
  }
}
