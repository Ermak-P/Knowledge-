// One existing test file, a private same-volume journal, and native atomic
// replacement. No multi-file transaction claim. An incomplete intent blocks
// future repairs; original/candidate bytes are retained for manual recovery.
import {createHash} from 'node:crypto'
import {lstatSync,realpathSync,readFileSync,openSync,writeFileSync,fsyncSync,closeSync,mkdirSync,existsSync} from 'node:fs'
import {join,relative,isAbsolute,sep,resolve,parse} from 'node:path'
import {canonical,relativeInput} from './systematic-tdd-policy.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const inside=(root,p)=>{const r=relative(root,p);return r!==''&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
function regular(path){
  const st=lstatSync(path)
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>2*1024*1024||realpathSync.native(path)!==path)throw Error('unsupported publication file '+path)
  return readFileSync(path)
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
export async function publishSingleTestFile({workspace,staging,path,authorizedPaths,expectedHash,candidateHash,expectedWorkspace,journalParent,proofId,signal,assertOwned,fresh,compare,replace,invalidate,verifyPublished}){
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
  newFile(join(dir,'intent.json'),canonical({version:1,path,proofId,expectedHash,candidateHash,expectedWorkspace,outside:outside.tree}))
  check()
  if(requireSnapshot(fresh).tree!==expectedWorkspace||sha(regular(target))!==expectedHash)throw Error('live publication inputs changed after journal preparation')
  // Invalidate before any live mutation; never let old GREEN authorize the
  // newly published file, even if the process crashes immediately afterwards.
  if(await invalidate()!==true)throw Error('dependent evidence invalidation unconfirmed')
  check()
  if(requireSnapshot(fresh).tree!==expectedWorkspace||sha(regular(target))!==expectedHash)throw Error('live publication inputs changed before native replacement')
  const result=await replace({target,replacement,backup,expectedHash,candidateHash,signal})
  if(result?.verified!==true||!existsSync(backup)||sha(regular(backup))!==expectedHash||sha(regular(target))!==candidateHash)throw Error('native publication uncertain; keep journal '+dir)
  check()
  if(compare(outside,requireSnapshot(()=>fresh(['./'+path])))!=='same')throw Error('non-test workspace changed during publication; keep journal '+dir)
  const snapshot=requireSnapshot(fresh)
  if(await verifyPublished(snapshot)!==true)throw Error('published test did not pass live verification; keep journal '+dir)
  check()
  if(compare(snapshot,requireSnapshot(fresh))!=='same'||sha(regular(target))!==candidateHash)throw Error('publication changed after live verification; keep journal '+dir)
  newFile(join(dir,'receipt.json'),canonical({version:1,proofId,path,expectedHash,candidateHash,workspaceFingerprint:snapshot.tree,receiptsInvalidated:true}))
  return {committed:true,candidateHash,receiptsInvalidated:true,journal:dir}
}
