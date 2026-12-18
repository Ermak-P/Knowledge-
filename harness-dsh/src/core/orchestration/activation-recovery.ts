import {handoffJournal} from '../ui/handoff-state.ts'
import {recoveryActivation} from '../recovery/recovery-policy.ts'
import {recoverableAgentStop,activationRecoveryObjective} from '../recovery/agent-progress.ts'
import {testingRoleRetry} from './pre-red-coordination.ts'
import {frozenTestEvidence} from './role-policy.ts'
import {testingQualityRecovery} from '../testing/testing-author-policy.ts'

// Restart only after disposal, settlement and the same workspace lock.
export function createActivationRecovery({run,host,recoveryConfig,lock,tdd,log}){
  return async function spawn(role,state,extra,schema,childSignal){
    // The routing flag belongs to this Coding invocation, not a stale
    // receipt left by an earlier activation. Keep receipts for reuse.
    if(role==='coding'&&state)run.failedCodingChecks.delete(state)
    const taskId=state?.task.id??extra.task?.id??'@root',stage=extra.mode??role
    const initialRecovery=recoveryActivation(role,extra,state)
    const restartLimit=role==='planning'?Math.min(1,recoveryConfig.maxAgentRestarts):recoveryConfig.maxAgentRestarts
    let previousReadOnly
    const evidenceEligible=role==='coding'&&state?.red?.valid&&['implementation','repair'].includes(stage)&&typeof host.reconcileCodingWorkspace==='function'&&typeof tdd.codingInputDigest==='function'
    for(let retry=0;retry<=restartLimit;retry++){
      const before=evidenceEligible?tdd.codingInputDigest(state):undefined
      const attempt=retry?{kind:'restart',signature:extra.agentRecovery?.reason??'interruption'}:initialRecovery
      const ticket=attempt?run.recovery.reserve({taskId,role,stage,...attempt}):null
      let activationSignal=childSignal
      let usage=null,outcome='failed'
      try{
        let result
        try{
          if(ticket)activationSignal=run.recovery.operationSignal(taskId,childSignal)
          result=await host.spawnOnce(role,state,extra,schema,activationSignal,value=>{usage=value},previousReadOnly)
          outcome=result.structured?.verdict??'completed'
        }
        finally{if(ticket)run.recovery.settle(ticket,usage,outcome)}
        return result
      }catch(error){
        const hostBlock=role==='testing'&&(state?.pendingScaffoldRepair??state?.registrationBaseline?.planConflict)
        if(hostBlock&&!run.teardownFailed&&!error.cleanupUnconfirmed&&!childSignal.aborted&&!run.signal.aborted)return {structured:{verdict:'blocked',detail:hostBlock.reason}}
        if(activationSignal.aborted&&!childSignal.aborted&&!run.teardownFailed)throw Error('recovery time budget exhausted: '+taskId)
        // A generation stop is not a verdict on the implementation. Hand
        // useful, settled Coding changes to the ordinary Host GREEN path,
        // even when the agent restart allowance is exhausted. Never infer
        // success from the interrupted author's response or tool summaries.
        if(run.recovery.decide(taskId,'interrupted-coding',{verified:evidenceEligible&&['max-tokens','agent-no-progress','unexpected-agent-termination'].includes(error.agentStop),safe:!childSignal.aborted&&!run.signal.aborted&&!run.teardownFailed&&!error.cleanupUnconfirmed},error.message).action==='qualify'){
          await Promise.allSettled([...run.checks]);await run.book.drain();lock.assertOwned()
          if(childSignal.aborted||run.signal.aborted||run.teardownFailed)throw error
          const record=run.codingTransactions?.get(state)
          if(record?.transaction&&record.red===state.red&&(before!==undefined&&before!==tdd.codingInputDigest(state)||run.failedCodingChecks.has(state))){
            record.transaction.assertRestorable()
            run.assertShared()
            if([...run.book.tasks.values()].some(t=>frozenTestEvidence(t)&&!tdd.checkTdd(t,frozenTestEvidence(t))))throw Error('interrupted Coding: frozen TDD inputs changed')
            const detail='Interrupted Coding ('+error.agentStop+'); qualify settled implementation with independent GREEN before any restart.'
            log(run,{taskId,phase:'coding-recovery',detail})
            return {structured:{verdict:'rework',detail},interruptedCoding:true}
          }
        }
        const roleViolation=testingRoleRetry(error,role,extra.mode,retry,restartLimit,state?.testingRoleRecoveryUsed,childSignal.aborted||run.signal.aborted||run.teardownFailed||state?.red?.valid)
        if(role==='planning'&&(run.planningRestarts??0)>=1||retry>=restartLimit||extra.mode==='refactor'||childSignal.aborted||run.signal.aborted||run.teardownFailed||!roleViolation&&!recoverableAgentStop(error.agentStop))throw error
        await Promise.allSettled([...run.checks]);await run.book.drain();lock.assertOwned()
        if(childSignal.aborted||run.signal.aborted||run.teardownFailed)throw error
        // Resume Scaffold only within its existing, settled owned transaction.
        // Uncertain writes or external changes must still take the rollback path.
        if(extra.mode==='scaffold'){
          const transaction=run.scaffoldTransactions?.get(state)
          if(!transaction)throw error
          transaction.assertRestorable()
          run.assertShared?.()
        }
        // Do not grant a fresh writable child after a trusted failed
        // test merely because the earlier child exhausted its budget.
        if(role==='coding'&&state&&run.failedCodingChecks.has(state))return {structured:{verdict:'rework',detail:'Host handoff after trusted failed TDD check and interrupted Coding activation; independent GREEN diagnosis required.'}}
        const diagnostic=String(error.message??error.agentStop).slice(0,1200)
        // A targeted retry that repeats the same stop without new observations is not progress.
        if(error.readOnlySnapshot&&['verification','reviewing','testing'].includes(role)&&['agent-no-progress','max-tokens'].includes(error.agentStop)&&extra.agentRecovery?.reason===error.agentStop&&(error.reviewReads??[]).every(row=>previousReadOnly?.observations?.some(old=>old.key===row.key&&old.value===row.value)))throw error
        previousReadOnly=error.readOnlySnapshot?{snapshot:error.readOnlySnapshot,observations:error.reviewReads??[]}:undefined
        if(role==='planning'){
          run.planningRestarts=(run.planningRestarts??0)+1
          if(error.readOnlySnapshot&&error.planningReads){run.planningReads=error.planningReads;run.planningSnapshot=error.readOnlySnapshot;run.planningReferences=[...new Set([...(run.planningReferences??[]),...(error.planningReferences??[])])].slice(0,16)}
        }
        if(roleViolation){
          state.testingRoleRecoveryUsed=true
          if(state.architecturePending)await host.autoRegisterTesting(state,activationSignal)
          if(!state.architecturePending)previousReadOnly=undefined
          if(state.registrationBaseline?.productionFingerprint&&!tdd.productionBaselineCurrent(state,state.registrationBaseline))throw Error('Testing role recovery: production baseline changed')
          extra={...extra,task:state.task,registerTesting:!!state.architecturePending}
        }
        handoffJournal.diagnostic(run.id,{kind:'recovery',taskId:state?.task.id,role,phase:'agent-recovery',detail:diagnostic})
        log(run,{taskId:state?.task.id,phase:'agent-recovery',detail:role+': '+diagnostic})
        const qualityRepair=role==='testing'&&!roleViolation&&typeof run.authorTestQuality==='function'?testingQualityRecovery({state,mode:extra.mode,baselineCompileRepair:extra.baselineCompileRepair,criterionId:error.qualityCriterion,inspect:()=>run.authorTestQuality(state),digest:()=>host.testSourceDigest?.(state)}):null
        const registered=role==='testing'&&state&&!state.architecturePending&&!frozenTestEvidence(state)&&state.registrationBaseline?.comparable===true
        // The original invocation can predate scope registration. Always
        // resume with the actual current contract and the last runner outcome,
        // not with the provisional task or a request to rediscover the scope.
        const last=registered?state.lastTestingCheck:undefined
        const lastCheck=last?{criterionId:last.criterionId,kind:last.kind,outcome:last.outcome,classifier:last.classifier,summary:String(last.summary??'').slice(0,1800),compileErrors:last.compileErrors?.slice(0,16),instruction:'Historical observed check; may predate edits. Repair the concrete defect if it still exists, then obtain current receipts.'}:registered?extra.agentRecovery?.lastCheck:undefined
        if(registered)extra={...extra,task:state.task,registerTesting:false}
        if(qualityRepair){
          extra={...extra,task:state.task,registerTesting:false}
          const detail='Resume qualified test-source repair: '+JSON.stringify(qualityRepair.qualityIssues).slice(0,2000)
          handoffJournal.diagnostic(run.id,{kind:'recovery',taskId:state.task.id,role,phase:'agent-recovery',detail})
          log(run,{taskId:state.task.id,phase:'agent-recovery',detail})
        }
        extra={...extra,agentRecovery:{...(qualityRepair?{qualityRepair}:{}),...(lastCheck&&!qualityRepair?{lastCheck}:{}),reason:roleViolation?'testing-production-write-no-progress':error.agentStop,diagnostic,objective:activationRecoveryObjective(error.agentStop,diagnostic),completed:{redVerified:state?.red?.valid===true,testingScopeRegistered:state?.registrationBaseline?.comparable===true},instruction:qualityRepair?'Repair the current host-observed quality findings in the listed test sources. Read the affected files, edit immediately, then run the assigned check; do not rediscover the project or rerun a rejected check without changing its inputs. Preserve every case and assertion intention.':state?.architecturePending&&role==='testing'?'Use retained discovery. Inspect only missing facts required for registration; call harness_register_testing_scope before drafting tests, or report the exact missing registration prerequisite. Do not repeat the prior deliberation.':registered?'The test project and executable criteria are already registered. Continue from existing assigned test sources and the last observed check, if present. Do not repeat registration or project discovery.':previousReadOnly?'Use retained observations; inspect only missing evidence.':'Continue from completed work within the same scope.'}}
      }
    }
  }
}
