// Read-only diagnosis. A journal inspection never restores, retries, clears
// a reservation, or manufactures trusted post-publication GREEN evidence.
import {createHash} from 'node:crypto'
import {lstatSync,realpathSync,readFileSync} from 'node:fs'
import {resolve,relative,isAbsolute,sep,basename,join} from 'node:path'
import {relativeInput} from './systematic-tdd-policy.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const inside=(root,p)=>{const r=relative(root,p);return r===''||r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
function read(path,limit=2*1024*1024){
  let st
  try{st=lstatSync(path,{bigint:true})}catch(e){if(e.code==='ENOENT')return null;throw e}
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size>BigInt(limit)||realpathSync.native(path)!==path)throw Error('unsafe recovery file: '+path)
  const bytes=readFileSync(path),after=lstatSync(path,{bigint:true})
  if(BigInt(bytes.length)!==st.size||['dev','ino','size','mtimeNs','ctimeNs'].some(k=>st[k]!==after[k]))throw Error('recovery file changed during read')
  return bytes
}
export function inspectPublicationJournal({workspace,journal,terminalRecorded=false}){
  const blocked=(classification,detail,extra={})=>({status:'blocked',classification,detail,automaticRecoveryAllowed:false,...extra})
  try{
    if(!isAbsolute(workspace)||!isAbsolute(journal))throw Error('absolute recovery paths required')
    const root=realpathSync.native(workspace),dir=resolve(journal)
    if(!lstatSync(dir).isDirectory()||lstatSync(dir).isSymbolicLink()||realpathSync.native(dir)!==dir||inside(root,dir)||inside(dir,root))throw Error('unsafe recovery journal location')
    const raw=read(join(dir,'intent.json'),65536)
    if(!raw)return blocked('incomplete-intent','Publication intent was not durably recorded; preserve all files.')
    const i=JSON.parse(raw.toString('utf8'))
    if(i.version!==1||!hex(i.proofId)||i.proofId!==basename(dir)||!relativeInput(i.path)||!/\.cs$/i.test(i.path)||!hex(i.expectedHash)||!hex(i.candidateHash)||i.expectedHash===i.candidateHash||typeof i.expectedWorkspace!=='string'||!i.expectedWorkspace||typeof i.outside!=='string'||!i.outside)throw Error('invalid publication intent')
    if(i.workspace!==undefined&&i.workspace!==root)throw Error('publication intent belongs to a different workspace')
    const target=resolve(root,i.path)
    if(!inside(root,target)||target===root)throw Error('target escapes workspace')
    const hash=p=>{const b=read(p);return b===null?null:sha(b)}
    const actual={live:terminalRecorded?null:hash(target),original:hash(join(dir,'original.cs')),replacement:hash(join(dir,'replacement.cs')),backup:hash(join(dir,'previous.cs'))}
    const extra={path:i.path,proofId:i.proofId,expectedHash:i.expectedHash,candidateHash:i.candidateHash,expectedWorkspace:i.expectedWorkspace,workspace:i.workspace,outside:i.outside,intentHash:sha(raw),actual}
    if(actual.original!==i.expectedHash||actual.replacement!==null&&actual.replacement!==i.candidateHash||actual.backup!==null&&actual.backup!==i.expectedHash)return blocked('journal-integrity-conflict','Original, replacement or backup differs from durable intent; preserve the journal.',extra)
    const receiptBytes=read(join(dir,'receipt.json'),65536)
    if(receiptBytes){
      const receipt=JSON.parse(receiptBytes.toString('utf8'))
      if(receipt.version!==1||receipt.proofId!==i.proofId||receipt.path!==i.path||receipt.expectedHash!==i.expectedHash||receipt.candidateHash!==i.candidateHash||receipt.receiptsInvalidated!==true||typeof receipt.workspaceFingerprint!=='string'||!receipt.workspaceFingerprint)return blocked('receipt-integrity-conflict','Receipt is not bound to the durable intent.',extra)
      if((terminalRecorded||actual.live===i.candidateHash)&&actual.backup===i.expectedHash&&actual.replacement===null)return blocked('recorded-completion','Recorded replacement and receipt agree; fresh independent verification and explicit host recovery are still required.',{...extra,receiptFingerprint:receipt.workspaceFingerprint})
      return blocked('live-conflict','Receipt exists but current files differ; never overwrite user changes.',extra)
    }
    if(actual.live===i.expectedHash&&actual.backup===null&&actual.replacement===i.candidateHash)return blocked('not-replaced','Original is still present; do not automatically retry or reuse invalidated evidence.',extra)
    if(actual.live===i.candidateHash&&actual.backup===i.expectedHash&&actual.replacement===null)return blocked('replaced-unverified','Replacement may have committed without a terminal receipt; preserve original and candidate, independently verify before explicit recovery.',extra)
    return blocked('live-conflict','File state is ambiguous or changed concurrently; do not restore over it.',extra)
  }catch(error){return blocked('invalid-or-inaccessible-journal',String(error))}
}
