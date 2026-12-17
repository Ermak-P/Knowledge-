// XState v5.33.4 pure-transition adapter. The Host must supply the actual
// vendored XState package; no runtime shim, actors, or file/network effects.
// The shared recovery policy owns budgets, this machine owns one recovery
// episode's phase only. A transition is never authorization to edit files.
const text=v=>typeof v==='string'&&v.trim().length>0
const validDecision=d=>d&&text(d.decisionId)&&text(d.failureId)&&
  ['planning','coding','testing','verification','reviewing','host'].includes(d.role)
export function createRecoveryMachine({setup,assign}){
  if(typeof setup!=='function'||typeof assign!=='function')throw Error('actual XState v5 setup and assign required')
  const begin=assign({failure:({event})=>Object.freeze({...event.failure})})
  const decision=assign({decision:({event})=>Object.freeze({...event.decision})})
  const attempt=assign({attemptId:({event})=>event.attemptId,usedAttemptIds:({context,event})=>[...context.usedAttemptIds,event.attemptId]})
  const resetAttempt=assign({decision:()=>null,attemptId:()=>null})
  const error=assign({reason:({event})=>event.reason??event.type})
  return setup({guards:{
    failure:({event})=>event.failure&&text(event.failure.failureId)&&text(event.failure.taskId),
    deterministic:({context,event})=>event.confidence==='high'&&validDecision(event.decision)&&event.decision.failureId===context.failure?.failureId,
    ambiguous:({event})=>['medium','low','unknown'].includes(event.confidence),
    nextFailure:({context,event})=>event.failure&&text(event.failure.failureId)&&event.failure.taskId===context.failure?.taskId&&event.failure.failureId!==context.failure.failureId&&context.usedAttemptIds.length>0&&context.attemptId===null,
    diagnosed:({context,event})=>event.evidenceValidated===true&&validDecision(event.decision)&&event.decision.failureId===context.failure?.failureId,
    canDiagnose:({context,event})=>!context.diagnosticUsed&&event.budgetReserved===true,
    reserved:({context,event})=>event.budgetReserved===true&&text(event.attemptId)&&!context.usedAttemptIds.includes(event.attemptId)&&event.decisionId===context.decision?.decisionId,
    currentAttempt:({context,event})=>event.attemptId===context.attemptId,
    ordinaryVerified:({context,event})=>event.attemptId===context.attemptId&&event.verified===true
  }}).createMachine({
    id:'recovery',initial:'idle',context:{failure:null,decision:null,attemptId:null,usedAttemptIds:[],diagnosticUsed:false,reason:null},
    // All active phases handle cancellation, interference and unavailable
    // infrastructure. Final states reject further events in the wrapper.
    on:{
      CANCELLED:{target:'.cancelled',actions:error},
      CONCURRENT_MODIFICATION:{target:'.blocked',actions:error},
      INFRASTRUCTURE_FAILURE:{target:'.blocked',actions:error},
      BUDGET_EXHAUSTED:{target:'.blocked',actions:error},
      CYCLE_DETECTED:{target:'.blocked',actions:error}
    },
    states:{
      idle:{on:{FAILURE_DETECTED:{target:'classifying',guard:'failure',actions:begin}}},
      classifying:{on:{
        // A verified failed repair produces a new observation in the same
        // episode. Keep attempt identities; never reset the episode budget.
        FAILURE_DETECTED:{target:'classifying',guard:'nextFailure',actions:[begin,assign({diagnosticUsed:()=>false})]},
        CLASSIFICATION_DETERMINISTIC:{target:'repairing',guard:'deterministic',actions:decision},
        CLASSIFICATION_AMBIGUOUS:{target:'awaiting_verification',guard:'ambiguous'}
      }},
      awaiting_verification:{on:{
        VERIFICATION_CLASSIFIED:{target:'repairing',guard:'diagnosed',actions:decision},
        VERIFICATION_INSUFFICIENT:[
          {target:'awaiting_verification',guard:'canDiagnose',actions:assign({diagnosticUsed:()=>true})},
          {target:'blocked',actions:error}
        ]
      }},
      repairing:{on:{ATTEMPT_STARTED:{target:'repair_in_progress',guard:'reserved',actions:attempt}}},
      repair_in_progress:{on:{
        ATTEMPT_APPLIED:{target:'verifying',guard:'currentAttempt'},
        ATTEMPT_FAILED:{target:'repairing',guard:'currentAttempt',actions:assign({attemptId:()=>null})}
      }},
      verifying:{on:{
        VERIFICATION_PASSED:{target:'completed',guard:'ordinaryVerified'},
        VERIFICATION_FAILED:{target:'classifying',guard:'currentAttempt',actions:resetAttempt}
      }},
      completed:{type:'final'},blocked:{type:'final'},cancelled:{type:'final'}
    }
  })
}
export function createRecoveryCoordinator(xstate){
  const {initialTransition,transition}=xstate
  if(typeof initialTransition!=='function'||typeof transition!=='function')throw Error('actual XState v5 pure transition functions required')
  const machine=createRecoveryMachine(xstate)
  let [snapshot,actions]=initialTransition(machine)
  if(actions.length)throw Error('recovery machine must not emit executable effects')
  return {
    get state(){return snapshot.value},
    get context(){return JSON.parse(JSON.stringify(snapshot.context))},
    send(event){
      if(!event||!text(event.type)||snapshot.status==='done'||!snapshot.can(event))throw Error('invalid recovery transition '+String(snapshot.value)+' / '+String(event?.type))
      const [next,effects]=transition(machine,snapshot,event)
      if(effects.length)throw Error('recovery machine must not emit executable effects')
      snapshot=next
      return snapshot.value
    }
  }
}
