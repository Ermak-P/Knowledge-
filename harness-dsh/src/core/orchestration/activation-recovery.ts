import {handoffJournal} from '../ui/handoff-state.ts'
import {recoveryActivation} from '../recovery/recovery-policy.ts'
import {recoverableAgentStop,activationRecoveryObjective} from '../recovery/agent-progress.ts'
import {testingRoleRetry} from './pre-red-coordination.ts'
import {frozenProposalMode} from '../testing/repair-proposal.ts'

// Restart only after disposal, settlement and the same workspace lock.
export function createActivationRecovery({run,host,recoveryConfig,timeoutMs,lock,tdd,assertUnchanged,fresh,log}){
  return async function spawn(role,state,extra,schema,childSignal){
    // The routing flag belongs to this Coding invocation, not a stale
    // receipt left by an earlier activation. Keep receipts for reuse.
    if(role==='coding'&&state)run.failedCodingChecks.delete(state)
    const taskId=state?.task.id??extra.task?.id??'@root',stage=extra.mode??role
    const initialRecovery=recoveryActivation(role,extra,state)
    const restartLimit=extra.mode==='scaffold'?0:role==='planning'?Math.min(1,recoveryConfig.maxAgentRestarts):recoveryConfig.maxAgentRestarts
    for(let retry=0;retry<=restartLimit;retry++){
      const attempt=retry?{kind:'restart',signature:extra.agentRecovery?.reason??'interruption'}:initialRecovery
      const ticket=attempt?run.recovery.reserve({taskId,role,stage,...attempt}):null
      let activationSignal=childSignal
      let usage=null,outcome='failed'
      try{
        let result
        try{
          activationSignal=run.recovery.operationSignal(taskId,childSignal)
          result=await host.spawnOnce(role,state,extra,schema,activationSignal,value=>{usage=value})
          outcome=result.structured?.verdict??'completed'
        }
        finally{if(ticket)run.recovery.settle(ticket,usage,outcome)}
        if(!childSignal.aborted)run.recovery.boundedMs(taskId,timeoutMs)
        return result
      }catch(error){
        if(role==='testing'&&state?.pendingScaffoldRepair&&!run.teardownFailed&&!childSignal.aborted&&!run.signal.aborted)return {structured:{verdict:'blocked',detail:state.pendingScaffoldRepair.reason}}
        if(activationSignal.aborted&&!childSignal.aborted&&!run.teardownFailed)throw Error('recovery time budget exhausted: '+taskId)
        const roleViolation=testingRoleRetry(error,role,extra.mode,retry,restartLimit,state?.testingRoleRecoveryUsed,childSignal.aborted||run.signal.aborted||run.teardownFailed||state?.red?.valid)
        if(role==='planning'&&(run.planningRestarts??0)>=1||retry>=restartLimit||extra.mode==='refactor'||extra.mode===frozenProposalMode||childSignal.aborted||run.signal.aborted||run.teardownFailed||!roleViolation&&!recoverableAgentStop(error.agentStop))throw error
        await Promise.allSettled([...run.checks]);await run.book.drain();lock.assertOwned()
        if(childSignal.aborted||run.signal.aborted||run.teardownFailed)throw error
        // Do not grant a fresh writable child after a trusted failed
        // test merely because the earlier child exhausted its budget.
        if(role==='coding'&&state&&run.failedCodingChecks.has(state))return {structured:{verdict:'rework',detail:'Host handoff after trusted failed TDD check and interrupted Coding activation; independent GREEN diagnosis required.'}}
        if(error.readOnlySnapshot)assertUnchanged(run,error.readOnlySnapshot,fresh([],taskId),role+' interrupted read-only agent')
        if(role==='planning'){
          run.planningRestarts=(run.planningRestarts??0)+1
          if(error.readOnlySnapshot&&error.planningReads){run.planningReads=error.planningReads;run.planningSnapshot=error.readOnlySnapshot;run.planningReferences=[...new Set([...(run.planningReferences??[]),...(error.planningReferences??[])])].slice(0,16)}
        }
        if(roleViolation){
          state.testingRoleRecoveryUsed=true
          if(state.architecturePending)await host.autoRegisterTesting(state,activationSignal)
          if(state.registrationBaseline?.productionFingerprint&&!tdd.productionBaselineCurrent(state,state.registrationBaseline))throw Error('Testing role recovery: production baseline changed')
          extra={...extra,task:state.task,registerTesting:!!state.architecturePending}
        }
        const diagnostic=String(error.message??error.agentStop).slice(0,1200)
        handoffJournal.diagnostic(run.id,{kind:'recovery',taskId:state?.task.id,role,phase:'agent-recovery',detail:diagnostic})
        log(run,{taskId:state?.task.id,phase:'agent-recovery',detail:role+': '+diagnostic})
        extra={...extra,agentRecovery:{reason:roleViolation?'testing-production-write-no-progress':error.agentStop,diagnostic,objective:activationRecoveryObjective(error.agentStop,diagnostic),completed:{redVerified:state?.red?.valid===true,testingScopeRegistered:state?.registrationBaseline?.comparable===true},instruction:roleViolation?'TESTING ONLY. Preserve existing tests. Do not edit production. NotImplementedException and missing registration are intentional RED conditions. Read and edit assigned tests, run checks, then return verdict.':'Inspect assigned files for partial edits. Continue under the same scope and checks.'}}
      }
    }
  }
}
