// One existing test file, a private same-volume journal, and native atomic
// replacement. No multi-file transaction claim. An incomplete intent blocks
// future repairs; original/candidate bytes are retained for manual recovery.
import {createHash} from 'node:crypto'
import {lstatSync,realpathSync,readFileSync,openSync,writeFileSync,fsyncSync,closeSync,mkdirSync,existsSync} from 'node:fs'
import {join,relative,isAbsolute,sep,resolve,parse} from 'node:path'
import {canonical,relativeInput} from './systematic-tdd-policy.ts'
import {inspectPublicationJournal} from './publication-recovery.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const inside=(root,p)=>{const r=relative(root,p);return r!==''&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
function regular(path){
  const st=lstatSync(path,{bigint:true})
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size>2097152n||realpathSync.native(path)!==path)throw Error('unsupported publication file '+path)
  const bytes=readFileSync(path),after=lstatSync(path,{bigint:true})
  if(BigInt(bytes.length)!==st.size||['dev','ino','size','mtimeNs','ctimeNs','nlink'].some(k=>st[k]!==after[k]))throw Error('publication file changed during read: '+path)
  return bytes
}
function newFile(path,data){
  const fd=openSync(path,'wx',0o600)
  try{writeFileSync(fd,data);fsyncSync(fd)}finally{closeSync(fd)}
}
function requireSnapshot(fresh){
  const fp=fresh()
  if(!fp?.available||!fp.tree)throw Error('publication fingerprint unavailable')
  return fp
}
export async function publishSingleTestFile({workspace,staging,path,authorizedPaths,expectedHash,candidateHash,expectedWorkspace,journalParent,proofId,signal,assertOwned,fresh,compare,replace,invalidate,verifyPublished,bindIntent}){
  if(!relativeInput(path)||!path.toLowerCase().endsWith('.cs')||!Array.isArray(authorizedPaths)||authorizedPaths.length!==1||authorizedPaths[0]!==path||!hex(expectedHash)||!hex(candidateHash)||expectedHash===candidateHash||!hex(proofId))throw Error('single-file test publication contract invalid')
  if([assertOwned,fresh,compare,replace,invalidate,verifyPublished].some(fn=>typeof fn!=='function'))throw Error('publication native adapter missing')
  workspace=realpathSync.native(workspace);staging=realpathSync.native(staging);journalParent=realpathSync.native(journalParent)
  if(workspace===staging||inside(workspace,staging)||inside(staging,workspace)||journalParent===workspace||inside(workspace,journalParent)||inside(journalParent,workspace)||journalParent===staging||inside(staging,journalParent))throw Error('publication storage overlaps live or staging workspace')
  const target=resolve(workspace,path),candidate=resolve(staging,path)
  if(!inside(workspace,target)||!inside(staging,candidate)||parse(target).root.toLowerCase()!==parse(journalParent).root.toLowerCase())throw Error('publication path or volume mismatch')
  const check=()=>{assertOwned();if(signal?.aborted)throw Error('publication cancelled')}
  check()
  if(requireSnapshot(fresh).tree!==expectedWorkspace||sha(regular(target))!==expectedHash)throw Error('live publication inputs changed')
  const candidateBytes=regular(candidate)
  if(sha(candidateBytes)!==candidateHash)throw Error('prepared test candidate changed')
  const outside=requireSnapshot(()=>fresh(['./'+path]))
  const dir=join(journalParent,proofId)
  mkdirSync(dir,{mode:0o700}) // exclusive transaction, never overwrite evidence
  const replacement=join(dir,'replacement.cs'),backup=join(dir,'previous.cs')
  newFile(replacement,candidateBytes)
  newFile(join(dir,'original.cs'),regular(target))
  if(sha(regular(join(dir,'original.cs')))!==expectedHash)throw Error('live test changed during journal preparation')
  const intent=canonical({version:1,path,proofId,expectedHash,candidateHash,expectedWorkspace,workspace,outside:outside.tree})
  const intentPath=join(dir,'intent.json')
  newFile(intentPath,intent)
  bindIntent?.(sha(intent))
  check()
  if(requireSnapshot(fresh).tree!==expectedWorkspace||sha(regular(target))!==expectedHash)throw Error('live publication inputs changed after journal preparation')
  // Invalidate before any live mutation; never let old GREEN authorize the
  // newly published file, even if the process crashes immediately afterwards.
  if(await invalidate()!==true)throw Error('dependent evidence invalidation unconfirmed')
  check()
  if(requireSnapshot(fresh).tree!==expectedWorkspace||sha(regular(target))!==expectedHash||sha(regular(intentPath))!==sha(intent))throw Error('live publication inputs changed before native replacement')
  const result=await replace({target,replacement,backup,expectedHash,candidateHash,signal})
  if(result?.verified!==true||existsSync(replacement)||!existsSync(backup)||sha(regular(backup))!==expectedHash||sha(regular(target))!==candidateHash)throw Error('native publication uncertain; keep journal '+dir)
  check()
  if(compare(outside,requireSnapshot(()=>fresh(['./'+path])))!=='same')throw Error('non-test workspace changed during publication; keep journal '+dir)
  const snapshot=requireSnapshot(fresh)
  if(await verifyPublished(snapshot)!==true)throw Error('published test did not pass live verification; keep journal '+dir)
  check()
  if(compare(snapshot,requireSnapshot(fresh))!=='same'||sha(regular(target))!==candidateHash||sha(regular(intentPath))!==sha(intent))throw Error('publication changed after live verification; keep journal '+dir)
  newFile(join(dir,'receipt.json'),canonical({version:1,proofId,path,expectedHash,candidateHash,workspaceFingerprint:snapshot.tree,receiptsInvalidated:true}))
  return {committed:true,candidateHash,receiptsInvalidated:true,journal:dir,workspaceFingerprint:snapshot.tree}
}


// Confirm an ALREADY replaced file after a crash. This is not a retry of
// File.Replace, a rollback, or authority to settle a persisted reservation.
// Only a qualified Host that has re-established the original transaction,
// evidence and exclusive lock may call this. A not-replaced journal is
// deliberately ineligible. The returned receipt still requires settlement
// of the matching repair phase journal by that Host.
export async function confirmReplacedPublication({workspace,journal,expected,signal,assertOwned,fresh,compare,invalidate,verifyPublished,authorize}){
  if(!expected||!hex(expected.proofId)||!relativeInput(expected.path)||!hex(expected.expectedHash)||!hex(expected.candidateHash)||
    typeof expected.expectedWorkspace!=='string'||!expected.expectedWorkspace||
    [assertOwned,fresh,compare,invalidate,verifyPublished,authorize].some(fn=>typeof fn!=='function'))throw Error('publication recovery authority unavailable')
  const check=()=>{assertOwned();if(signal?.aborted)throw Error('publication recovery cancelled')}
  const inspect=()=>{
    check()
    const observed=inspectPublicationJournal({workspace,journal})
    if(!['replaced-unverified','recorded-completion'].includes(observed.classification))throw Error('publication recovery cannot confirm '+observed.classification)
    for(const k of ['proofId','path','expectedHash','candidateHash','expectedWorkspace'])if(observed[k]!==expected[k])throw Error('publication recovery intent differs: '+k)
    if(observed.actual.live!==expected.candidateHash||observed.actual.backup!==expected.expectedHash||observed.actual.replacement!==null)throw Error('publication recovery bytes differ')
    return observed
  }
  const before=inspect()
  const outside=requireSnapshot(()=>fresh(['./'+before.path]))
  if(outside.tree!==before.outside)throw Error('publication recovery non-test workspace changed')
  const snapshot=requireSnapshot(fresh)
  if(before.receiptFingerprint&&before.receiptFingerprint!==snapshot.tree)throw Error('publication recovery receipt fingerprint differs')
  // Authorization must come from the Host's independent verified journal
  // and execution context, never a recovered JSON capability or LLM verdict.
  if(await authorize({intent:before,workspaceFingerprint:snapshot.tree})!==true)throw Error('publication recovery authority rejected')
  const unchanged=()=>{
    const now=inspect()
    if(now.classification!==before.classification||now.intentHash!==before.intentHash||now.receiptFingerprint!==before.receiptFingerprint||
      compare(snapshot,requireSnapshot(fresh))!=='same'||compare(outside,requireSnapshot(()=>fresh(['./'+before.path])))!=='same')throw Error('publication recovery inputs changed')
  }
  unchanged()
  if(await invalidate()!==true)throw Error('publication recovery evidence invalidation unconfirmed')
  unchanged()
  if(await verifyPublished(snapshot)!==true)throw Error('publication recovery fresh independent GREEN failed')
  unchanged()
  if(before.classification==='replaced-unverified'){
    // Exclusive creation: never overwrite a concurrent or historical receipt.
    newFile(join(journal,'receipt.json'),canonical({version:1,proofId:before.proofId,path:before.path,expectedHash:before.expectedHash,candidateHash:before.candidateHash,workspaceFingerprint:snapshot.tree,receiptsInvalidated:true}))
  }
  const confirmed=inspect()
  if(confirmed.classification!=='recorded-completion'||confirmed.intentHash!==before.intentHash||confirmed.receiptFingerprint!==snapshot.tree||compare(snapshot,requireSnapshot(fresh))!=='same')throw Error('publication recovery confirmation uncertain')
  return {status:'confirmed',candidateHash:before.candidateHash,workspaceFingerprint:snapshot.tree,journal,receiptsInvalidated:true}
}
