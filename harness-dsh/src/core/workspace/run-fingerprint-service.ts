import {createWorkspaceFingerprint,describeFingerprintDifference} from '../../dotnet/workspace-fingerprint.ts'
import {createFingerprintRecovery} from '../recovery/fingerprint-recovery.ts'

// All workspace snapshots remain fresh and lock-bound; reuse only the
// fingerprint engine's path encoding, never the acceptance result.
export function createRunFingerprintService({root,s,runs,budgetMs,recoveryBudgetMs,fingerprintStrategy,config}){
  const computeFresh=budget=>createWorkspaceFingerprint(root,s,budget,metrics=>{
    const run=runs.values().next().value
    if(!run)return
    run.fingerprintCount++;run.fingerprintMs+=metrics.totalMs
    run.lastFingerprint={phase:run.phase,attempt:run.fingerprintCount,...metrics}
    if(!metrics.available)run.lastFingerprintFailure=run.lastFingerprint
    if(config.fingerprintMetrics===true||!metrics.available)console.log('[harness-dsh-fingerprint] '+JSON.stringify({runId:run.id,...run.lastFingerprint}))
  },{strategy:fingerprintStrategy})
  const primary=computeFresh(budgetMs),recovery=recoveryBudgetMs===budgetMs?primary:computeFresh(recoveryBudgetMs)
  const fresh=(ignore=[],taskId='@root')=>{
    const run=runs.values().next().value
    if(!run)return {available:false,tree:null,reason:'no active workspace lock'}
    return run.fingerprintRecovery.fresh(ignore,taskId)
  }
  const fingerprintDiagnostic=run=>run?{strategy:fingerprintStrategy,...(run.lastWorkspaceDifference?{lastWorkspaceDifference:run.lastWorkspaceDifference}:{}),...run.fingerprintRecovery.state(),attempts:run.fingerprintCount,totalMs:Math.round(run.fingerprintMs),lastAttempt:run.lastFingerprint??null,lastFailure:run.lastFingerprintFailure??null}:undefined
  const assertUnchanged=(run,before,after,boundary)=>{
    if(s.compareFingerprints(before,after)==='same')return
    const detail=describeFingerprintDifference(before,after,20)
    run.lastWorkspaceDifference={boundary,detail}
    console.log('[harness-dsh-workspace-difference] '+JSON.stringify({runId:run.id,...run.lastWorkspaceDifference}))
    throw Error(boundary+' workspace changed: '+detail)
  }
  const bind=run=>{
    run.fingerprintRecovery=createFingerprintRecovery((ignore,budget,taskId)=>{
      const bounded=run.recovery.boundedMs(taskId,budget)
      const scan=bounded===budgetMs?primary:bounded===recoveryBudgetMs?recovery:computeFresh(bounded)
      const result=scan(ignore)
      run.recovery.boundedMs(taskId,budget)
      return result
    },()=>{
      run.lock.assertOwned()
      if(run.signal.aborted||run.teardownFailed)throw Error('fingerprint cancelled or cleanup unconfirmed')
    },budgetMs,recoveryBudgetMs,taskId=>{
      const ticket=run.recovery.reserve({taskId,kind:'transient',role:'host',stage:'fingerprint',signature:'workspace fingerprint timeout'})
      return outcome=>run.recovery.settle(ticket,'no-model',outcome)
    })
  }
  return {fresh,fingerprintDiagnostic,assertUnchanged,bind}
}
