// Controlled checks retain their own timeout and inherit the active agent's cancellation signal.
export function createControlledCheckService({runtime,root,fresh,s,xml,timeoutMs}){
  const failProcessCleanup=(run,error)=>{
    run.teardownFailed=true;run.teardownReason=String(error).slice(0,2000)
    run.abort.abort(error)
  }
  const controlledCheck=async(run,agent,state,criterion,signal,reuse=undefined)=>{
    run.assertShared?.()
    const taskId=state?.task.id??'@root'
    const result=await runtime.runCheck(agent,root,criterion,()=>fresh([],taskId),s.compareFingerprints,xml,signal,timeoutMs,
      error=>failProcessCleanup(run,error),reuse,run.retainedEvidence?.capture)
    run.assertShared?.()
    return result
  }
  return {controlledCheck,failProcessCleanup}
}
