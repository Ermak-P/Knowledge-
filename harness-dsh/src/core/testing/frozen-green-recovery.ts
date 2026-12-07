// Isolated frozen-test recovery and diagnostic proposal path.
// Never grant live Testing write access. A proposal is not an acceptance receipt.
import {freeze} from '../planning/plan-validator.ts'
import {consumePublishedRepair,diagnosedRepairPaths,repairedInventoryIssue} from './controlled-test-repair.ts'

export async function recoverFrozenGreenFailure({host,book,state: s,green: g,evidence,reviewed,recovery,runId,signal,progress,check,child}){
  const id=s.task.id,d=reviewed.structured
  if(d.classification!=='test-defect')throw Error('frozen test recovery requires independently diagnosed test defect')
  if(d.classification==='test-defect'&&typeof host.recoverFrozenTest==='function'&&s.red.checkpoint?.replayEligible===true){
    if(typeof host.invalidateRepairReceipts!=='function'||typeof host.freshGreenAfterTestRepair!=='function'||typeof host.confirmReviewSnapshot!=='function')throw Error('qualified frozen repair continuation hooks unavailable')
    const authorizedPaths=freeze(diagnosedRepairPaths(s,book.tasks.values(),reviewed))
    if(authorizedPaths.length!==1)throw Error('controlled test repair requires one independently diagnosed test source outside every other frozen contract')
    recovery.classifyGreenRepair(id,'testing',{requiresPublication:true})
    const previousRed=s.red
    progress('frozen-test-recovery',s.task,'Qualified isolated recovery; no agent writes live tests')
    const ticket=recovery.reserve({taskId:id,kind:'repair',role:'testing',stage:'frozen-test-recovery',signature:s.lastGreenFailure?.recoverySignature??'frozen test repair'})
    let repaired,deadline=signal
    try{
      deadline=recovery.operationSignal(id,signal)??signal
      repaired=await host.recoverFrozenTest(s,g,evidence,reviewed,(extra,schema)=>child('testing',s,extra,schema),deadline,authorizedPaths)
    }
    finally{if(ticket)recovery.settle(ticket,null,repaired?.published?.status??'failed')}
    check();recovery.assertRemaining(id)
    if(s.red!==previousRed)throw Error('frozen test contract changed outside Host acceptance')
    if(repaired?.published?.status!=='published')throw Error('controlled test repair blocked: '+String(repaired?.published?.reason??'unverified publication'))
    const nextRed=freeze(repaired.red)
    const publication=consumePublishedRepair(repaired.published,{runId,taskId:s.task.id,previousRed,nextRed,paths:authorizedPaths})
    const {candidateHash,workspaceFingerprint,paths}=publication
    // Only consumePublishedRepair can establish that the real staged
    // protocol issued the receipt for this run and replacement RED.
    recovery.frozenStep(id,'ATTEMPT_APPLIED')
    recovery.frozenStep(id,'VERIFICATION_PASSED',{candidateHash,verified:true,red:true,negative:true,green:true,independentReview:true})
    s.lastGreenFailure={...s.lastGreenFailure,testRepairPublication:publication}
    const snapshot={available:true,tree:publication.workspaceFingerprint}
    if(!host.confirmReviewSnapshot(snapshot,id)||!host.checkTdd(s,nextRed))throw Error('published test repair differs from live inputs')
    await book.invalidateAfterTestRepair()
    if(await host.invalidateRepairReceipts()!==true)throw Error('published test repair receipt invalidation unconfirmed')
    recovery.frozenStep(id,'PUBLICATION_CONFIRMED',{candidateHash,receiptConfirmed:true,receiptsInvalidated:true})
    progress('green-after-test-repair',s.task,'Fresh live GREEN for the replacement frozen contract')
    const verified=await host.freshGreenAfterTestRepair(s,nextRed,deadline)
    check();recovery.assertRemaining(id)
    if(verified?.status!=='pass'||verified.run?.classifier!=='test_pass'||!verified.run.fingerprint?.available||
      book.lib.s.compareFingerprints(snapshot,verified.run.fingerprint)!=='same'||!host.confirmReviewSnapshot(verified.run.fingerprint,id)||!host.checkTdd(s,nextRed))throw Error('published test repair fresh GREEN unverified: '+String(verified?.reason??'missing runner evidence'))
    const inventoryIssue=repairedInventoryIssue(g.run,verified.run)
    if(inventoryIssue)throw Error('published test repair fresh GREEN rejected: '+inventoryIssue)
    if(host.recordRevalidatedRedInputs?.(s,nextRed)&&!host.confirmReviewSnapshot(verified.run.fingerprint,id))throw Error('published replacement RED input inventory became stale')
    recovery.frozenStep(id,'LIVE_GREEN_CONFIRMED',{candidateHash,workspaceFingerprint,verified:true})
    recovery.frozenStep(id,'CONTRACT_ACCEPTED',{candidateHash,workspaceFingerprint,contractAccepted:true})
    s.red=nextRed;s.greenPassed=true;s.lastGreenFailure=null
    s.reviewedTestRepair=freeze({paths:[...new Set([...(s.reviewedTestRepair?.paths??[]),...paths])],redReplayed:true,negativeControlsExecuted:true,verification:'pass'})
    progress('frozen-test-recovered',s.task,'Replacement RED contract accepted after fresh live GREEN')
    return {recoveredGreen:verified}
  }
  if(d.classification==='test-defect'){
    const checkpoint=s.red.checkpoint
    const unavailable=checkpoint?.replayEligible===true?'no qualified isolated execution and publication adapter':'no executable RED checkpoint'+(checkpoint?.reason?' ('+checkpoint.reason+')':'')
    let proposal=''
    if(host.prepareFrozenTestProposal){
      progress('frozen-test-proposal',s.task,'Preparing a diagnostic source proposal outside the workspace')
      try{
        const proposed=await host.prepareFrozenTestProposal(s,g,evidence,reviewed,(extra,schema)=>child('testing',s,extra,schema),signal)
        check()
        if(proposed?.status!=='unverified-proposal'||typeof proposed.directory!=='string'||!proposed.directory||typeof proposed.proposalId!=='string')throw Error('frozen test proposal was not persisted')
        s.lastGreenFailure={...s.lastGreenFailure,testRepairProposal:{status:proposed.status,proposalId:proposed.proposalId,directory:proposed.directory,path:proposed.path}}
        proposal='; unverified repair proposal saved at '+proposed.directory
      }catch(error){check();proposal='; proposal unavailable: '+String(error).slice(0,1000)}
      if(!host.checkTdd(s,s.red))throw Error('frozen tests changed during proposal')
    }
    throw Error('GREEN test-defect: controlled test repair unavailable: '+unavailable+proposal+'; trusted GREEN: '+g.reason+'; independent interpretation: '+d.detail)
  }
  throw Error('unreachable frozen test recovery state')
}
