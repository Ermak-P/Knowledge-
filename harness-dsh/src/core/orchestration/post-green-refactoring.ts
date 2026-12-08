import {resultSchema} from './role-schemas.ts'

// Post-GREEN source changes require the same guarded transaction and fresh proof.
export async function runPostGreenRefactoring(s,greenSnapshot,{host,book,signal,progress,check,child,settleReview,taskPrompt,rememberGreen}){
  if(!s.refactored){
    const paths=host.refactorPaths?.(s)??[]
    const trigger='mandatory post-GREEN assessment'
    if(!paths.length)progress('refactor-skipped',s.task,'No eligible existing production C# sources.')
    if(paths.length){
      if(!host.runRefactor)throw Error('trusted refactor guard unavailable')
      s.refactored=true;progress('refactor',s.task,trigger)
      let lastRefactor
      const activateRefactor=async(extra)=>{
        lastRefactor=await child('refactoring',s,{...taskPrompt(s),mode:'refactor',writablePaths:paths,refactorReason:trigger,redVerified:true,...extra},resultSchema)
        return lastRefactor
      }
      const recovery={
        verify:async()=>{
          s.greenPassed=false;book.beginAttempt(s)
          progress('refactor-verification',s.task)
          const verified=await host.green(s,s.red,signal)
          if(verified.status==='pass'){
            const issues=host.apiContractIssues?.(s)??[]
            if(issues.length)return {...verified,status:'fail',reason:'Refactor changed explicit API contract: '+JSON.stringify(issues)}
          }
          return verified
        },
        repair:async(evidence)=>{
          progress('refactor-repair',s.task,JSON.stringify(evidence))
          settleReview(lastRefactor,'rework','Post-refactor GREEN failed: '+evidence.reason)
          return activateRefactor({repairEvidence:evidence,repair:'Repair only the verified regression introduced by refactoring. Preserve frozen tests, API and behavior; no further cleanup.'})
        }
      }
      const refined=await host.runRefactor(s,s.red,paths,greenSnapshot,()=>activateRefactor({}),signal,recovery)
      check()
      if(refined.verifiedGreen){
        if(refined.verifiedGreen.status!=='pass')throw Error('refactor transaction returned unverified GREEN')
        s.greenPassed=true;s.lastGreenFailure=null;greenSnapshot=refined.verifiedGreen.run?.fingerprint
        if(refined.rolledBack){
          settleReview(lastRefactor,'rejected','Refactoring rolled back; original GREEN independently restored.')
          s.refactorOutcome='rolled-back';progress('refactor-rollback',s.task,'Restored checkpoint and verified GREEN again.')
        }else{settleReview(lastRefactor,'pass','Refactoring accepted after independent GREEN.');s.refactorOutcome='changed'}
      }else if(refined.result?.structured?.verdict!=='pass')throw Error('refactor blocked: '+String(refined.result?.structured?.detail??'no successful verdict'))
      else if(!refined.changed){
        settleReview(lastRefactor,'pass','No justified changes; current GREEN retained. '+String(refined.result.structured.detail??''))
        s.refactorOutcome='no-change';progress('refactor-no-change',s.task,'No assigned inputs changed; final gate still checks live evidence.')
      }else{
        // Invalidate all earlier receipts, including build/semantic checks.
        // Only post-refactor GREEN and subsequent verification can accept.
        s.greenPassed=false;book.beginAttempt(s)
        progress('refactor-verification',s.task)
        const after=await host.green(s,s.red,signal)
        if(after.status!=='pass'){rememberGreen(s,after);progress('refactor-verification',s.task);throw Error('refactor verification failed: '+after.reason)}
        s.greenPassed=true;s.lastGreenFailure=null;greenSnapshot=after.run?.fingerprint
        settleReview(lastRefactor,'pass','Refactoring accepted after independent GREEN.');s.refactorOutcome='changed'
      }
    }
  }
  return greenSnapshot
}
