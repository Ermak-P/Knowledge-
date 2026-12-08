// Check execution and recovery budget use the same host-owned receipts.
export function createControlledCheckService({runtime,root,fresh,s,xml,timeoutMs}){
  const failProcessCleanup=(run,error)=>{
    run.teardownFailed=true;run.teardownReason=String(error).slice(0,2000)
    run.abort.abort(error)
  }
  const checkWithRecoveryBudget=async(run,agent,state,criterion,signal,reuse=undefined)=>{
    run.assertShared?.()
    const taskId=state?.task.id??'@root'
    const result=await runtime.runCheck(agent,root,criterion,()=>fresh([],taskId),s.compareFingerprints,xml,signal,timeoutMs,
      error=>failProcessCleanup(run,error),reuse,run.retainedEvidence?.capture,elapsed=>({
        signal:run.recovery.operationSignal(taskId,signal),timeoutMs:Math.min(timeoutMs,elapsed+run.recovery.boundedMs(taskId,timeoutMs))
      }))
    if(!signal.aborted&&!result.cleanupIncomplete)run.recovery.boundedMs(taskId,timeoutMs)
    run.assertShared?.()
    return result
  }
  return {checkWithRecoveryBudget,failProcessCleanup}
}
