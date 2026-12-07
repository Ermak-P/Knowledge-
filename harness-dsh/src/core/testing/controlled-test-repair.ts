// Orchestration for a qualified native adapter. No production role
// receives live test writes through this module. The adapter owns isolation,
// actual test execution, source-change comparison and atomic publication.
import { canonical, validateReplay, validateDefectProof, assertMintedDefectProof } from './systematic-tdd-policy.ts'
import { redRowKey } from '../../reprolab/red-verifier.ts'
import { freeze } from '../planning/plan-validator.ts'
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const steps=['stage','repair','analyze','red','negative','green','review','dispose']
const sameSet=(actual,expected)=>Array.isArray(actual)&&actual.every(v=>typeof v==='string')&&canonical([...actual].sort())===canonical([...expected].sort())
export function diagnosedRepairPaths(state,states,review,caseInsensitive=process.platform==='win32'){
  const d=review?.structured,task=state?.task,red=state?.red
  if(!red?.valid||!task||d?.classification!=='test-defect'||!review.producer?.agentId||!review.producer?.sessionId)return []
  const paths=d.repairPaths??d.paths?.filter(p=>task.testFiles.includes(p))??[]
  if(!Array.isArray(paths)||!paths.length||paths.length>4||paths.some(p=>typeof p!=='string'))return []
  const key=p=>caseInsensitive?p.toLowerCase():p
  if(new Set(paths.map(key)).size!==paths.length)return []
  const all=[...states]
  for(const p of paths){
    if(!task.testFiles.includes(p)||!/\.cs$/i.test(p)||task.codingFiles.some(x=>key(x)===key(p))||!d.paths?.includes(p)||!review.observedPaths?.includes(p))return []
    if(all.some(s=>s!==state&&s.red?.valid&&[...s.task.testFiles,...(s.task.sharedFiles??[]),...(s.red.testProject?.inputs??[])].some(x=>key(x)===key(p))))return []
  }
  return [...paths]
}
export function repairedInventoryIssue(before,after){
  const old=before?.results,current=after?.results
  if(before?.classifier!=='test_failure'||!Array.isArray(old)||!old.length||!Array.isArray(current)||current.length!==old.length||after.classifier!=='test_pass'||after.outcome!=='pass'||after.failed!==0||after.passed!==current.length||current.some(r=>r.outcome!=='Passed'))return 'Repair must execute the complete previous GREEN inventory and pass every case.'
  const original=old.map(redRowKey),repaired=current.map(redRowKey)
  if(new Set(original).size!==original.length||!sameSet(repaired,original))return 'Test identities or case counts changed during repair.'
  return null
}
// In-process receipt; serialized results never confer live write or resume authority.
const publishedRepairs=new WeakMap()
export async function controlledTestRepair({adapter,store,proof,oldContract,live,hash,clock=Date.now,signal,defectSignature,mode='publish'}){
  if(!['publish','prepare-only'].includes(mode)||adapter?.qualified!==true||[...steps,mode==='publish'?'publish':'prepare'].some(k=>typeof adapter[k]!=='function')||typeof live!=='function')return {status:'blocked',reason:'isolated replay/publication adapter not qualified'}
  let reservation,staging,stagingStarted=false,publicationStarted=false,disposalStarted=false
  const dispose=async()=>{
    if(!staging)return
    disposalStarted=true
    await adapter.dispose(staging)
  }
  const guard=()=>{
    if(signal?.aborted)throw Error('controlled test repair cancelled')
    assertMintedDefectProof(proof)
    const state=live()
    const invalid=validateDefectProof(proof,state,hash,clock())
    if(invalid)throw Error(invalid)
    return state
  }
  const candidateReceipt=(r,kind,digest)=>{
    if(r?.verified!==true||r.kind!==kind||r.candidateHash!==digest||!hex(r.evidenceHash))throw Error('unverified or stale '+kind+' evidence')
    return freeze(structuredClone(r))
  }
  try{
    const state=guard()
    if(hash(canonical(oldContract))!==proof.testContractId)throw Error('repair contract differs from the proof')
    reservation=store.reserve({proof,live:state,now:clock(),defectSignature,journalPhases:true})
    stagingStarted=true
    staging=await adapter.stage(proof,signal)
    guard()
    if(staging?.isolated!==true||staging.checkpointHash!==proof.checkpointHash)throw Error('isolated checkpoint not reproduced')
    reservation.record('stage',{candidateHash:null,evidenceHash:proof.checkpointHash})
    const changed=await adapter.repair(staging,proof.authorizedPaths,signal)
    guard()
    if(!hex(changed?.candidateHash)||!Array.isArray(changed.paths)||!changed.paths.length||new Set(changed.paths).size!==changed.paths.length||changed.paths.some(p=>!proof.authorizedPaths.includes(p))||changed.candidateHash===proof.frozenTestHash)throw Error('test repair exceeded scope or made no changes')
    const key=changed.candidateHash
    const record=(phase,evidenceHash)=>reservation.record(phase,{candidateHash:key,evidenceHash})
    record('candidate',hash(canonical(changed.paths)))
    const semantic=candidateReceipt(await adapter.analyze(staging,key,signal),'semantic',key)
    guard();if(semantic.status!=='pass')throw Error('candidate semantic analysis failed')
    record('semantic',semantic.evidenceHash)
    const red=candidateReceipt(await adapter.red(staging,key,signal),'red',key)
    guard();if(red.status!=='valid_red'||red.checkpointHash!==proof.checkpointHash||!sameSet(red.failedTestIdentities,oldContract.expectedFailures))throw Error('candidate did not reproduce the authorized RED failures')
    const mismatch=validateReplay(oldContract,red.contract)
    if(mismatch)throw Error(mismatch)
    record('red',red.evidenceHash)
    const negative=candidateReceipt(await adapter.negative(staging,key,proof,signal),'negative',key)
    guard()
    if(negative.status!=='valid_red'||!hex(negative.mutantHash)||validateReplay(oldContract,negative.contract)||!sameSet(negative.criterionIds,proof.criterionIds)||!sameSet(negative.failedTestIdentities,proof.testIdentities))throw Error('candidate did not fail the requirement-derived negative control')
    record('negative',hash(canonical([negative.evidenceHash,negative.mutantHash])))
    const green=candidateReceipt(await adapter.green(staging,key,signal),'green',key)
    guard();if(green.status!=='valid_green'||validateReplay(oldContract,green.contract))throw Error('candidate GREEN or inventory rejected')
    record('green',green.evidenceHash)
    const review=candidateReceipt(await adapter.review(staging,key,{red,negative,green},signal),'review',key)
    guard();if(review.status!=='pass'||review.redEvidenceHash!==red.evidenceHash||review.negativeEvidenceHash!==negative.evidenceHash||review.greenEvidenceHash!==green.evidenceHash||review.independent!==true||review.requirementsPreserved!==true||review.assertionsPreserved!==true)throw Error('candidate independent review rejected')
    record('review',review.evidenceHash)
    // Publication must use the native journaled replacement protocol. This
    // fingerprint is a precondition; independent filesystem writers can race it.
    const before=guard()
    const verified={candidateHash:key,expectedWorkspace:before.workspaceFingerprint,authorizedPaths:proof.authorizedPaths,red,negative,green,review,signal}
    if(mode==='prepare-only'){
      record('publication',hash(canonical([mode,before.workspaceFingerprint,review.evidenceHash])))
      const prepared=await adapter.prepare(staging,verified)
      guard()
      if(prepared?.candidateHash!==key||!hex(prepared.artifactHash)||prepared.liveWorkspaceUnchanged!==true)throw Error('prepared candidate artifact unverified')
      await dispose()
      guard()
      record('settled',prepared.artifactHash)
      reservation.finish('prepared')
      return {status:'prepared',contract:red.contract,candidateHash:key,artifactHash:prepared.artifactHash}
    }
    publicationStarted=true
    let intentBound=false
    const result=await adapter.publish(staging,{...verified,bindIntent(intentHash){
      guard()
      if(intentBound||!hex(intentHash))throw Error('invalid or duplicate publication intent')
      record('publication',hash(canonical([mode,before.workspaceFingerprint,review.evidenceHash,intentHash])))
      intentBound=true
    }})
    if(!intentBound||result?.committed!==true||result.candidateHash!==key||result.receiptsInvalidated!==true||typeof result.workspaceFingerprint!=='string'||!result.workspaceFingerprint)throw Error('publication or receipt invalidation uncertain; manual recovery required')
    await dispose()
    if(signal?.aborted)throw Error('controlled test repair cancelled after publication; verify and settle the publication journal')
    const settledAt=clock()
    if(!Number.isSafeInteger(settledAt)||settledAt>=proof.expiresAt)throw Error('controlled test repair proof expired after publication; verify and settle the publication journal')
    record('settled',hash(canonical([key,true,result.workspaceFingerprint])))
    reservation.finish('published')
    const completed=Object.freeze({status:'published',contract:JSON.parse(canonical(red.contract)),candidateHash:key})
    publishedRepairs.set(completed,{runId:proof.runId,taskId:proof.taskId,checkpointHash:proof.checkpointHash,commandHash:proof.commandHash,
      candidateHash:key,contract:canonical(red.contract),redFingerprint:red.redFingerprint,testPatchHash:red.testPatchHash,
      workspaceFingerprint:result.workspaceFingerprint,journal:result.journal,paths:Object.freeze([...proof.authorizedPaths])})
    return completed
  }catch(error){
    // Once publication begins, a throw may mean partial writes. Leave the
    // reservation unfinished. Never retry or restore over user changes.
    if(publicationStarted||disposalStarted||(stagingStarted&&!staging))return {status:'blocked',reason:String(error),manualRecovery:true}
    try{
      await dispose()
      if(reservation)reservation.finish(signal?.aborted?'cancelled':'rejected')
      return {status:'blocked',reason:String(error),manualRecovery:false}
    }catch(recoveryError){
      return {status:'blocked',reason:String(error)+'; settlement unconfirmed: '+String(recoveryError),manualRecovery:true}
    }
  }
}


// Host-only seam for the production lifecycle. A qualified replay adapter
// must map staging identities back to the exact live test project and
// capture a new executable RED checkpoint. A proposal cannot thaw tests.
export function consumePublishedRepair(result,{runId,taskId,previousRed,nextRed,paths}){
  const receipt=publishedRepairs.get(result)
  if(!receipt||result.status!=='published'||receipt.candidateHash!==result.candidateHash||receipt.contract!==canonical(result.contract))throw Error('published repair was not issued by this host or was already consumed')
  if(receipt.runId!==runId||receipt.taskId!==taskId||!previousRed?.valid||previousRed.checkpoint?.replayEligible!==true||
    previousRed.checkpoint.checkpointHash!==receipt.checkpointHash||previousRed.commandHash!==receipt.commandHash)throw Error('published repair belongs to a different frozen contract')
  if(!hex(receipt.redFingerprint)||!hex(receipt.testPatchHash)||typeof receipt.workspaceFingerprint!=='string'||!receipt.workspaceFingerprint||
    typeof receipt.journal!=='string'||!receipt.journal)throw Error('published repair lacks candidate-bound live publication or RED evidence')
  if(!Array.isArray(paths)||!paths.length||!sameSet(receipt.paths,paths))throw Error('published repair differs from authorized test scope')
  if(!nextRed?.valid||nextRed.commandHash!==previousRed.commandHash||nextRed.testPatchHash!==receipt.testPatchHash||
    nextRed.testPatchHash===previousRed.testPatchHash||nextRed.fingerprint!==receipt.redFingerprint||
    !nextRed.workspaceFingerprint?.available||!nextRed.workspaceFingerprint.tree||
    nextRed.checkpoint?.replayEligible!==true||!hex(nextRed.checkpoint.checkpointHash)||nextRed.checkpoint.checkpointHash===receipt.checkpointHash||
    !nextRed.failureEvidence?.groups?.length||nextRed.redDiagnostic?.classifier!=='test_failure')throw Error('replacement RED receipt or executable checkpoint invalid')
  for(const key of ['redResults','redExpected','redCaseInventory','baseline']){
    if(!Array.isArray(previousRed[key])||!sameSet(nextRed[key],previousRed[key]))throw Error('replacement RED changed '+key)
  }
  if(!previousRed.testProject||canonical(nextRed.testProject??null)!==canonical(previousRed.testProject)||
    nextRed.newProject!==previousRed.newProject||nextRed.recovered!==previousRed.recovered||
    previousRed.semanticCompilation?.compilerProvenance&&!nextRed.semanticCompilation?.compilerProvenance)throw Error('replacement RED changed evaluated project or baseline provenance')
  publishedRepairs.delete(result)
  return Object.freeze({candidateHash:receipt.candidateHash,workspaceFingerprint:receipt.workspaceFingerprint,journal:receipt.journal,paths:receipt.paths})
}
