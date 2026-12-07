// Persistent, bounded checkpoint and single-use proof reservation.
// NOT an isolated build adapter: the caller must qualify the complete input
// closure and supply trusted freshness checks. Never publish to live sources.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync, readdirSync, rmSync } from 'node:fs'
import { inspectPublicationJournal } from '../publication-recovery.ts'
import { confirmReplacedPublication } from '../test-publication.ts'
import { resolve, relative, isAbsolute, join, dirname, basename, sep } from 'node:path'
import { canonical, relativeInput, checkpointManifest, validateDefectProof, assertMintedDefectProof } from '../systematic-tdd-policy.ts'

const sha=data=>createHash('sha256').update(data).digest('hex')
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const repairPhases=['stage','candidate','semantic','red','negative','green','review','publication','settled']
const phaseFile=index=>'phase-'+String(index+1).padStart(2,'0')+'.json'
function repairTrace(folder,reservationHash,journalPhases){
  const files=readdirSync(folder).filter(name=>name.startsWith('phase-')).sort()
  let head=reservationHash,lastPhase=null,candidateHash=null
  const phases=[]
  for(const [index,name] of files.entries()){
    if(journalPhases!==true||index>=repairPhases.length||name!==phaseFile(index))throw Error('invalid repair phase inventory')
    const bytes=readRegular(join(folder,name),4096),row=JSON.parse(bytes.toString('utf8'))
    if(row.version!==1||row.previous!==head||row.phase!==repairPhases[index]||!hex(row.evidenceHash)||
      (index===0?row.candidateHash!==null:!hex(row.candidateHash)||index>1&&row.candidateHash!==candidateHash))throw Error('invalid repair phase evidence')
    head=sha(bytes);lastPhase=row.phase;candidateHash=row.candidateHash
    phases.push({phase:row.phase,candidateHash,evidenceHash:row.evidenceHash,recordHash:head})
  }
  return {count:files.length,head,lastPhase,candidateHash,phases}
}
const inside=(root,p)=>{const r=relative(root,p);return r!==''&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
function plain(path,dir=false){
  const s=lstatSync(path)
  if(s.isSymbolicLink()||(dir?!s.isDirectory():!s.isFile()||s.nlink!==1))throw Error('checkpoint path is not a private regular '+(dir?'directory':'file')+': '+path)
  return s
}
function privateDir(path){
  if(!existsSync(path))mkdirSync(path,{mode:0o700})
  plain(path,true)
  if(realpathSync.native(path)!==path)throw Error('noncanonical checkpoint directory')
  return path
}
function durableNew(path,data){
  const fd=openSync(path,'wx',0o600)
  try{writeFileSync(fd,data);fsyncSync(fd)}finally{closeSync(fd)}
}
function readRegular(path,maxBytes){
  const st=plain(path)
  if(st.size>maxBytes)throw Error('checkpoint evidence exceeds limit')
  const b=readFileSync(path)
  if(b.length!==st.size)throw Error('checkpoint file changed during read')
  return b
}
function checkedPath(root,p){
  if(!relativeInput(p))throw Error('invalid checkpoint relative path')
  const parts=p.split('/')
  let cursor=root
  for(const [i,name] of parts.entries()){
    cursor=join(cursor,name)
    if(!inside(root,cursor))throw Error('checkpoint path escapes root')
    let st
    try{st=lstatSync(cursor)}catch(error){if(error.code==='ENOENT')return {path:join(root,...parts),missing:true};throw error}
    const last=i===parts.length-1
    if(st.isSymbolicLink()||(!last&&!st.isDirectory())||(last&&(!st.isFile()||st.nlink!==1)))throw Error('unsupported checkpoint path: '+p)
    if(realpathSync.native(cursor)!==cursor)throw Error('noncanonical checkpoint path: '+p)
  }
  return {path:cursor,missing:false}
}
function current(fresh){
  const value=fresh()
  if(!value?.available||typeof value.tree!=='string'||!value.tree)throw Error('checkpoint freshness unavailable')
  return value.tree
}
export function openTddStore(directory,assertOwned,{maxBytes=128*1024*1024,maxFiles=20000}={}){
  if(typeof assertOwned!=='function'||!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isSafeInteger(maxFiles)||maxFiles<1)throw Error('invalid checkpoint store configuration')
  // Resolve an existing parent first: Windows TEMP may contain an 8.3 alias.
  // Do not canonicalize a symlink at the store leaf into an authorized root.
  const requested=resolve(directory)
  assertOwned()
  if(existsSync(requested))plain(requested,true)
  const root=join(realpathSync.native(dirname(requested)),basename(requested))
  privateDir(root)
  const blobs=privateDir(join(root,'blobs')),manifests=privateDir(join(root,'checkpoints')),journal=privateDir(join(root,'repairs')),proposals=privateDir(join(root,'proposals')),publication=privateDir(join(root,'publications'))
  const checked=()=>{assertOwned();for(const dir of [root,blobs,manifests,journal,proposals,publication]){plain(dir,true);if(realpathSync.native(dir)!==dir)throw Error('checkpoint store path changed')}}
  const saveBlob=(hash,b)=>{const p=join(blobs,hash);try{durableNew(p,b)}catch(e){if(e.code!=='EEXIST')throw e;if(sha(readRegular(p,maxBytes))!==hash)throw Error('checkpoint blob corrupted')}}
  const load=(hash)=>{
    checked();if(!hex(hash))throw Error('invalid checkpoint ID')
    const bytes=readRegular(join(manifests,hash+'.json'),Math.min(maxBytes,8*1024*1024))
    if(sha(bytes)!==hash)throw Error('checkpoint manifest corrupted')
    const manifest=JSON.parse(bytes.toString('utf8'))
    const validated=checkpointManifest({runId:manifest.runId,taskId:manifest.taskId,closure:{qualified:manifest.replayEligible!==false,identity:manifest.closureIdentity},observedOnly:manifest.replayEligible===false,entries:manifest.entries,externalInputs:manifest.externalInputs,commandHash:manifest.commandHash,sourceFingerprint:manifest.sourceFingerprint},sha)
    if(validated.checkpointHash!==hash)throw Error('checkpoint manifest invalid')
    return manifest
  }
  const taskPath=(runId,taskId)=>join(journal,sha(canonical([runId,taskId])))
  const readAttempts=dir=>readdirSync(dir).sort().map((name,index)=>{
    if(index>1||name!=='attempt-'+(index+1))throw Error('unknown repair journal entry')
    const folder=join(dir,name);plain(folder,true)
    const reservationBytes=readRegular(join(folder,'reservation.json'),1024*1024)
    const reservation=JSON.parse(reservationBytes.toString('utf8'))
    const proofBytes=readRegular(join(folder,'proof.json'),1024*1024)
    const proof=JSON.parse(proofBytes.toString('utf8'))
    if(reservation.schemaVersion!==1||reservation.attempt!==index+1||taskPath(proof.runId,proof.taskId)!==dir||!hex(reservation.proofHash)||!hex(reservation.defectSignature)||sha(proofBytes)!==reservation.proofHash||reservation.proofId!==proof.proofId||reservation.taskId!==proof.taskId||reservation.contractId!==proof.testContractId)throw Error('corrupt repair reservation')
    const reservationHash=sha(reservationBytes),trace=repairTrace(folder,reservationHash,reservation.journalPhases)
    const terminal=existsSync(join(folder,'terminal.json'))?JSON.parse(readRegular(join(folder,'terminal.json'),1024*1024).toString('utf8')):null
    if(terminal&&(terminal.schemaVersion!==1||terminal.reservationHash!==reservationHash||!['rejected','published','cancelled','prepared'].includes(terminal.status)||
      reservation.journalPhases===true&&(terminal.phaseHash!==trace.head||['published','prepared'].includes(terminal.status)&&trace.lastPhase!=='settled')))throw Error('corrupt repair terminal state')
    return {folder,reservation,reservationHash,terminal,proof,trace}
  })
  const publicationPhaseMatches=(row,intent)=>{
    const review=row.trace.phases.find(p=>p.phase==='review')
    const publish=row.trace.phases.find(p=>p.phase==='publication')
    return !!review&&!!publish&&hex(intent.intentHash)&&publish.evidenceHash===sha(canonical(['publish',row.proof.workspaceFingerprint,review.evidenceHash,intent.intentHash]))
  }
  const settlementHash=(candidateHash,fingerprint)=>sha(canonical([candidateHash,true,fingerprint]))
  return {
    publicationDirectory(){checked();return publication},
    capture({workspace,runId,taskId,closure,paths,externalInputs,commandHash,fresh,signal,observedOnly=false}){
      checked();if(signal?.aborted)throw Error('checkpoint cancelled')
      if((closure?.qualified!==true&&!(observedOnly&&closure?.qualified===false))||!hex(closure.identity)||!Array.isArray(paths)||paths.length<1||paths.length>maxFiles||paths.some(p=>!relativeInput(p))||new Set(paths.map(p=>p.toLowerCase())).size!==paths.length)throw Error('complete qualified closure required')
      const source=realpathSync.native(workspace),before=current(fresh),entries=[]
      let total=0
      for(const path of paths){
        if(signal?.aborted)throw Error('checkpoint cancelled')
        const file=checkedPath(source,path)
        if(file.missing){entries.push({path,kind:'missing'});continue}
        const bytes=readRegular(file.path,maxBytes-total);total+=bytes.length
        const sha256=sha(bytes);saveBlob(sha256,bytes);entries.push({path,kind:'file',sha256,bytes:bytes.length})
      }
      if(signal?.aborted||current(fresh)!==before)throw Error('checkpoint inputs changed or cancelled')
      checked()
      const {manifest,checkpointHash}=checkpointManifest({runId,taskId,closure,entries,externalInputs,commandHash,sourceFingerprint:before,observedOnly},sha)
      const data=canonical(manifest)
      if(Buffer.byteLength(data)>Math.min(maxBytes,8*1024*1024))throw Error('checkpoint manifest exceeds limit')
      const file=join(manifests,checkpointHash+'.json')
      try{durableNew(file,data)}catch(e){if(e.code!=='EEXIST'||sha(readRegular(file,maxBytes))!==checkpointHash)throw e}
      return {checkpointId:checkpointHash,checkpointHash,manifest,sourceFingerprint:before}
    },
    // A source observation is available for a read-only proposal, even if
    // the checkpoint cannot authorize build replay. No materialization or
    // write capability is granted by reading these bounded source bytes.
    readReviewSources({checkpointHash,runId,taskId,commandHash,sourceFingerprint,paths,maxBytes=48*1024}){
      const manifest=load(checkpointHash)
      if(manifest.runId!==runId||manifest.taskId!==taskId||manifest.commandHash!==commandHash||manifest.sourceFingerprint!==sourceFingerprint)throw Error('foreign or stale review checkpoint')
      if(!Array.isArray(paths)||!paths.length||paths.length>24||new Set(paths).size!==paths.length||paths.some(p=>!relativeInput(p)||!/\.cs$/i.test(p))||!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>48*1024)throw Error('invalid review source scope')
      const entries=new Map(manifest.entries.map(e=>[e.path,e])),result=new Map()
      let total=0
      for(const p of paths){
        const e=entries.get(p)
        if(e?.kind!=='file')throw Error('review source absent from RED checkpoint: '+p)
        const b=readRegular(join(blobs,e.sha256),maxBytes-total)
        if(b.length!==e.bytes||sha(b)!==e.sha256)throw Error('review source blob corrupted')
        total+=b.length;result.set(p,b)
      }
      checked();return result
    },
    saveReviewProposal({manifest,candidate}){
      checked()
      const m=manifest,cp=load(m?.checkpointHash)
      if(m?.schemaVersion!==1||m.status!=='unverified-proposal'||m.runId!==cp.runId||m.taskId!==cp.taskId||m.commandHash!==cp.commandHash||!hex(m.defectSignature)||!hex(m.expectedHash)||!hex(m.candidateHash)||m.candidateHash===m.expectedHash||!relativeInput(m.path)||!/\.cs$/i.test(m.path)||!Buffer.isBuffer(candidate)||!candidate.length||candidate.length>48*1024||sha(candidate)!==m.candidateHash||!cp.entries.some(e=>e.path===m.path&&e.kind==='file'&&e.sha256===m.expectedHash))throw Error('invalid review proposal artifact')
      const data=canonical(m)
      if(Buffer.byteLength(data)>32*1024)throw Error('review proposal manifest exceeds limit')
      const id=sha(canonical([m.runId,m.taskId,m.defectSignature]))
      const dir=join(proposals,id)
      mkdirSync(dir,{mode:0o700}) // one proposal per observed defect; no overwrite
      durableNew(join(dir,'candidate.cs'),candidate)
      durableNew(join(dir,'manifest.json'),data)
      checked();return {proposalId:id,directory:dir}
    },
    // Fresh empty directory only; no overlay onto a real repository.
    materialize({checkpointHash,workspace,stagingParent,verifyExternal,signal}){
      const manifest=load(checkpointHash)
      if(manifest.replayEligible===false)throw Error('checkpoint contains observed repository inputs only; complete build closure not qualified')
      const source=realpathSync.native(workspace),parent=realpathSync.native(stagingParent)
      if(parent===source||inside(source,parent)||parent===root||inside(root,parent)||inside(parent,source)||inside(parent,root))throw Error('checkpoint replay parent overlaps workspace or storage')
      if(typeof verifyExternal!=='function'||verifyExternal(manifest.externalInputs)!==true)throw Error('checkpoint external inputs not reproduced')
      if(signal?.aborted)throw Error('checkpoint replay cancelled')
      const staging=mkdtempSync(join(parent,'harness-red-'))
      let total=0
      try{
        for(const e of manifest.entries){
          if(signal?.aborted)throw Error('checkpoint replay cancelled')
          if(e.kind==='missing')continue
          const b=readRegular(join(blobs,e.sha256),maxBytes-total);total+=b.length
          if(b.length!==e.bytes||sha(b)!==e.sha256)throw Error('checkpoint blob corrupted')
          const path=join(staging,...e.path.split('/'))
          if(!inside(staging,path))throw Error('invalid replay path')
          mkdirSync(dirname(path),{recursive:true})
          durableNew(path,b)
        }
        checked();if(signal?.aborted||verifyExternal(manifest.externalInputs)!==true)throw Error('checkpoint replay cancelled or external inputs changed')
        return {staging,manifest}
      }catch(error){rmSync(staging,{recursive:true,force:true});throw error}
    },
    // Reserve before granting any repair capability. Interrupted reservation,
    // unknown terminal state and partial files deliberately block recovery.
    reserve({proof,live,now,defectSignature,journalPhases=false}){
      checked()
      assertMintedDefectProof(proof)
      const invalid=validateDefectProof(proof,live,sha,now)
      if(invalid)throw Error(invalid)
      const checkpoint=load(proof.checkpointHash)
      if(checkpoint.replayEligible===false||proof.checkpointId!==proof.checkpointHash||checkpoint.runId!==proof.runId||checkpoint.taskId!==proof.taskId||checkpoint.commandHash!==proof.commandHash)throw Error('proof checkpoint is unqualified or belongs to a different contract')
      if(journalPhases&&(proof.authorizedPaths.length!==1||!checkpoint.entries.some(e=>e.path===proof.authorizedPaths[0]&&e.kind==='file'&&e.sha256===proof.frozenTestHash)))throw Error('proof does not match the frozen checkpoint test source')
      if(!hex(defectSignature))throw Error('invalid trusted defect signature')
      const dir=privateDir(taskPath(proof.runId,proof.taskId)),attempts=readAttempts(dir)
      if(attempts.some(a=>!a.terminal||!['rejected','published','cancelled','prepared'].includes(a.terminal.status)))throw Error('unfinished test repair; manual recovery required')
      if(attempts.some(a=>a.reservation.proofId===proof.proofId))throw Error('defect proof already consumed')
      if(attempts.some(a=>a.reservation.defectSignature===defectSignature))throw Error('same test defect repeated without progress')
      if(attempts.length>=2)throw Error('controlled test repair limit reached')
      const folder=join(dir,'attempt-'+(attempts.length+1))
      mkdirSync(folder) // exclusive, persistent reservation
      const attempt=attempts.length+1
      const reservation={schemaVersion:1,proofId:proof.proofId,proofHash:sha(canonical(proof)),defectSignature,createdAt:now,taskId:proof.taskId,contractId:proof.testContractId,attempt,...(journalPhases?{journalPhases:true}:{})}
      durableNew(join(folder,'proof.json'),canonical(proof))
      const reservationBytes=canonical(reservation)
      durableNew(join(folder,'reservation.json'),reservationBytes)
      const reservationHash=sha(reservationBytes),terminalPath=join(folder,'terminal.json')
      return {attempt,record(phase,{candidateHash,evidenceHash}){
        checked()
        if(!journalPhases||existsSync(terminalPath))throw Error('repair phase recording unavailable or terminal')
        const trace=repairTrace(folder,reservationHash,true)
        if(phase!==repairPhases[trace.count])throw Error('repair phase out of order')
        if(!hex(evidenceHash)||(trace.count===0?candidateHash!==null:!hex(candidateHash)||trace.count>1&&candidateHash!==trace.candidateHash))throw Error('invalid candidate or repair evidence')
        durableNew(join(folder,phaseFile(trace.count)),canonical({version:1,phase,previous:trace.head,candidateHash,evidenceHash}))
      },finish(status){
        checked()
        // This ledger records a terminal status; it never authorizes or
        // performs publication, which requires the qualified native adapter.
        if(!['rejected','published','cancelled','prepared'].includes(status))throw Error('invalid repair terminal status')
        const trace=repairTrace(folder,reservationHash,journalPhases)
        if(journalPhases&&['published','prepared'].includes(status)&&trace.lastPhase!=='settled')throw Error('incomplete repair phase journal')
        durableNew(terminalPath,canonical({schemaVersion:1,status,reservationHash,...(journalPhases?{phaseHash:trace.head}:{})}))
      }}
    },
    // Never forget unfinished transactions just because a new run ID was minted.
    pendingRepairs(workspace){
      checked()
      const pending=[],published=new Map(),unsettled=new Map()
      for(const name of readdirSync(journal)){
        if(!hex(name))throw Error('unknown repair journal directory')
        const dir=join(journal,name)
        try{
          plain(dir,true)
          if(realpathSync.native(dir)!==dir)throw Error('noncanonical repair journal directory')
          for(const row of readAttempts(dir)){
            const info={taskId:row.reservation.taskId,proofId:row.reservation.proofId,directory:row.folder,...(row.trace.lastPhase?{lastPhase:row.trace.lastPhase,candidateHash:row.trace.candidateHash}:{})}
            if(!row.terminal){
              const id=sha(row.reservation.proofId)
              if(unsettled.has(id))throw Error('duplicate unfinished proof')
              unsettled.set(id,{info,row});pending.push(info)
            }
            if(row.terminal?.status==='published'){
              const id=sha(row.reservation.proofId)
              if(published.has(id))throw Error('duplicate published proof')
              published.set(id,{...info,row})
            }
          }
        }catch(error){throw Error('repair reservation requires recovery at '+dir+': '+String(error))}
      }
      for(const id of readdirSync(publication)){
        const directory=join(publication,id),record=published.get(id),interrupted=unsettled.get(id)
        if(!hex(id))throw Error('unknown publication journal entry at '+directory)
        const result=inspectPublicationJournal({workspace,journal:directory,terminalRecorded:!!record})
        if(interrupted){
          interrupted.info.reason=result.classification+(publicationPhaseMatches(interrupted.row,result)?'; awaiting independent publication confirmation':'; no matching bound publication phase')
        }
        const proof=record?.row.proof
        const phases=record?.row.trace.phases??[]
        const settled=phases.at(-1)?.evidenceHash
        // Historical receipts used a pre-intent publication hash. They can
        // describe a completed transaction but cannot authorize settlement.
        const bound=phases.length===repairPhases.length&&result.classification==='recorded-completion'&&(result.workspace===undefined?
          settled===sha(canonical([result.candidateHash,true]))&&phases.at(-2).evidenceHash===sha(canonical(['publish',proof.workspaceFingerprint,phases.at(-3).evidenceHash])):
          publicationPhaseMatches(record.row,result)&&settled===settlementHash(result.candidateHash,result.receiptFingerprint))
        if(!record||result.classification!=='recorded-completion'||result.expectedHash!==proof.frozenTestHash||record.candidateHash&&result.candidateHash!==record.candidateHash||
          proof.authorizedPaths?.length!==1||result.path!==proof.authorizedPaths[0]||result.expectedWorkspace!==proof.workspaceFingerprint||!bound){
          pending.push({taskId:record?.taskId??'publication',proofId:record?.proofId??id,directory,reason:record?result.classification:'publication without matching terminal reservation: '+result.classification})
        }
        published.delete(id)
      }
      for(const record of published.values())pending.push({taskId:record.taskId,proofId:record.proofId,directory:record.directory,reason:'published reservation missing its publication journal'})
      return pending
    },
    // Called only by a qualified Host with the workspace lock and an
    // independently verified original execution context. The result is an
    // observation of journal settlement. It is never a live repair receipt.
    async settleReplacedPublication({workspace,runId,taskId,proofId,signal,fresh,compare,invalidate,verifyPublished,authorize}){
      const check=()=>{checked();if(signal?.aborted)throw Error('publication settlement cancelled')}
      const lookup=()=>{
        check()
        const dir=taskPath(runId,taskId)
        if(!existsSync(dir))throw Error('original transaction not found')
        plain(dir,true)
        if(realpathSync.native(dir)!==dir)throw Error('original transaction directory changed')
        const row=readAttempts(dir).find(r=>r.proof.proofId===proofId)
        if(!row||row.proof.runId!==runId||row.proof.taskId!==taskId||!['publication','settled'].includes(row.trace.lastPhase))throw Error('original transaction has no bound publication phase')
        return row
      }
      const original=lookup(),{proof,trace}=original
      const checkpoint=load(proof.checkpointHash)
      const [path]=proof.authorizedPaths
      if(checkpoint.replayEligible===false||checkpoint.runId!==runId||checkpoint.taskId!==taskId||checkpoint.commandHash!==proof.commandHash||
        trace.phases[0].evidenceHash!==proof.checkpointHash||proof.authorizedPaths.length!==1||!checkpoint.entries.some(e=>e.path===path&&e.sha256===proof.frozenTestHash))throw Error('original transaction checkpoint or proof differs')
      const journalId=sha(proofId),publicationJournal=join(publication,journalId)
      const expected={proofId:journalId,path,expectedHash:proof.frozenTestHash,candidateHash:trace.candidateHash,expectedWorkspace:proof.workspaceFingerprint}
      const validateIntent=intent=>{
        if(Object.keys(expected).some(k=>expected[k]!==intent[k])||intent.workspace!==realpathSync.native(workspace)||!publicationPhaseMatches(original,intent))throw Error('publication intent differs from original repair phase')
      }
      const unchanged=()=>{
        const current=lookup()
        if(current.terminal||current.reservationHash!==original.reservationHash||current.trace.head!==trace.head)throw Error('original transaction changed during settlement')
      }
      if(original.terminal){
        const intent=inspectPublicationJournal({workspace,journal:publicationJournal,terminalRecorded:true})
        validateIntent(intent)
        if(original.terminal.status!=='published'||intent.classification!=='recorded-completion'||trace.phases.at(-1).evidenceHash!==settlementHash(trace.candidateHash,intent.receiptFingerprint))throw Error('original transaction has a conflicting terminal record')
        return {status:'already-settled'}
      }
      if(typeof authorize!=='function')throw Error('publication recovery authority unavailable')
      const confirmed=await confirmReplacedPublication({workspace,journal:publicationJournal,expected,signal,assertOwned:unchanged,fresh,compare,invalidate,verifyPublished,
        async authorize(observed){
          validateIntent(observed.intent)
          return authorize(structuredClone({...observed,proof,checkpoint,phases:trace.phases}))
        }})
      unchanged()
      const evidenceHash=settlementHash(trace.candidateHash,confirmed.workspaceFingerprint)
      let phaseHash=trace.head
      if(trace.lastPhase==='settled'){
        if(trace.phases.at(-1).evidenceHash!==evidenceHash)throw Error('existing settlement differs from confirmed receipt')
      }else{
        const phase=canonical({version:1,phase:'settled',previous:trace.head,candidateHash:trace.candidateHash,evidenceHash})
        durableNew(join(original.folder,phaseFile(trace.count)),phase)
        phaseHash=sha(phase)
      }
      check()
      durableNew(join(original.folder,'terminal.json'),canonical({schemaVersion:1,status:'published',reservationHash:original.reservationHash,phaseHash}))
      return {status:'settled'}
    },
    inspect(runId,taskId){
      checked()
      const dir=taskPath(runId,taskId)
      try{plain(dir,true)}catch(error){if(error.code==='ENOENT')return [];throw error}
      try{
        if(realpathSync.native(dir)!==dir)throw Error('noncanonical repair journal directory')
        return readAttempts(dir).map(({reservation,terminal,trace})=>({reservation,terminal,...(trace.lastPhase?{lastPhase:trace.lastPhase,candidateHash:trace.candidateHash,phases:trace.phases}:{})}))
      }catch(error){throw Error('repair reservation requires recovery at '+dir+': '+String(error))}
    }
  }
}
