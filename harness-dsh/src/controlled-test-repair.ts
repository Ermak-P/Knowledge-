// Orchestration for a future qualified native adapter. No production role
// receives live test writes through this module. The adapter owns isolation,
// actual test execution, source-change comparison and atomic publication.
import { canonical, validateReplay, validateDefectProof, assertMintedDefectProof } from './systematic-tdd-policy.ts'
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const steps=['stage','repair','analyze','red','negative','green','review','dispose']
const sameSet=(actual,expected)=>Array.isArray(actual)&&actual.every(v=>typeof v==='string')&&canonical([...actual].sort())===canonical([...expected].sort())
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
    return r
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
    guard();if(red.status!=='valid_red'||red.checkpointHash!==proof.checkpointHash)throw Error('candidate did not reproduce RED')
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
    record('publication',hash(canonical([mode,before.workspaceFingerprint,review.evidenceHash])))
    if(mode==='prepare-only'){
      const prepared=await adapter.prepare(staging,verified)
      guard()
      if(prepared?.candidateHash!==key||!hex(prepared.artifactHash)||prepared.liveWorkspaceUnchanged!==true)throw Error('prepared candidate artifact unverified')
      await dispose()
      record('settled',prepared.artifactHash)
      reservation.finish('prepared')
      return {status:'prepared',contract:red.contract,candidateHash:key,artifactHash:prepared.artifactHash}
    }
    publicationStarted=true
    const result=await adapter.publish(staging,verified)
    if(result?.committed!==true||result.candidateHash!==key||result.receiptsInvalidated!==true)throw Error('publication or receipt invalidation uncertain; manual recovery required')
    await dispose()
    record('settled',hash(canonical([result.candidateHash,result.receiptsInvalidated])))
    reservation.finish('published')
    return {status:'published',contract:red.contract,candidateHash:key}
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
