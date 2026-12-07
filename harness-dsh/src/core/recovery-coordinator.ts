// XState v5.33.4 pure-transition adapter. The Host must supply the actual
// vendored XState package; no runtime shim, actors, or file/network effects.
// The shared recovery policy owns budgets, this machine owns one recovery
// episode's phase only. A transition is never authorization to edit files.
const text=v=>typeof v==='string'&&v.trim().length>0
const hex=v=>typeof v==='string'&&/^[0-9a-f]{64}$/.test(v)
const validDecision=d=>d&&text(d.decisionId)&&text(d.failureId)&&
  ['planning','coding','testing','verification','reviewing','host'].includes(d.role)&&typeof d.requiresPublication==='boolean'&&
  (!d.requiresPublication||d.role==='testing'&&d.requiresDefectProof===true)
export function createRecoveryMachine({setup,assign}){
  if(typeof setup!=='function'||typeof assign!=='function')throw Error('actual XState v5 setup and assign required')
  const begin=assign({failure:({event})=>Object.freeze({...event.failure})})
  const decision=assign({decision:({event})=>Object.freeze({...event.decision})})
  const attempt=assign({attemptId:({event})=>event.attemptId,usedAttemptIds:({context,event})=>[...context.usedAttemptIds,event.attemptId]})
  const resetAttempt=assign({decision:()=>null,attemptId:()=>null,candidateHash:()=>null,liveFingerprint:()=>null})
  const candidate=assign({candidateHash:({event})=>event.candidateHash})
  const live=assign({liveFingerprint:({event})=>event.workspaceFingerprint})
  const error=assign({reason:({event})=>event.reason??event.type})
  return setup({guards:{
    failure:({event})=>event.failure&&text(event.failure.failureId)&&text(event.failure.taskId),
    deterministic:({context,event})=>event.confidence==='high'&&validDecision(event.decision)&&event.decision.failureId===context.failure?.failureId,
    ambiguous:({event})=>['medium','low','unknown'].includes(event.confidence),
    diagnosed:({context,event})=>event.evidenceValidated===true&&validDecision(event.decision)&&event.decision.failureId===context.failure?.failureId,
    canDiagnose:({context,event})=>!context.diagnosticUsed&&event.budgetReserved===true,
    reserved:({context,event})=>event.budgetReserved===true&&text(event.attemptId)&&!context.usedAttemptIds.includes(event.attemptId)&&event.decisionId===context.decision?.decisionId,
    currentAttempt:({context,event})=>event.attemptId===context.attemptId,
    ordinaryVerified:({context,event})=>event.attemptId===context.attemptId&&event.verified===true&&context.decision?.requiresPublication===false,
    frozenVerified:({context,event})=>event.attemptId===context.attemptId&&event.verified===true&&context.decision?.requiresPublication===true&&hex(event.candidateHash)&&event.red===true&&event.negative===true&&event.green===true&&event.independentReview===true,
    published:({context,event})=>event.attemptId===context.attemptId&&event.candidateHash===context.candidateHash&&event.receiptConfirmed===true&&event.receiptsInvalidated===true,
    liveGreen:({context,event})=>event.attemptId===context.attemptId&&event.candidateHash===context.candidateHash&&event.verified===true&&text(event.workspaceFingerprint),
    contractAccepted:({context,event})=>event.attemptId===context.attemptId&&event.candidateHash===context.candidateHash&&event.workspaceFingerprint===context.liveFingerprint&&event.contractAccepted===true
  }}).createMachine({
    id:'recovery',initial:'idle',context:{failure:null,decision:null,attemptId:null,usedAttemptIds:[],candidateHash:null,liveFingerprint:null,diagnosticUsed:false,reason:null},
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
        VERIFICATION_PASSED:[
          {target:'publishing',guard:'frozenVerified',actions:candidate},
          {target:'completed',guard:'ordinaryVerified'}
        ],
        VERIFICATION_FAILED:{target:'classifying',guard:'currentAttempt',actions:resetAttempt}
      }},
      publishing:{on:{
        PUBLICATION_CONFIRMED:{target:'live_green',guard:'published'},
        PUBLICATION_INDETERMINATE:{target:'blocked',actions:error}
      }},
      live_green:{on:{
        LIVE_GREEN_CONFIRMED:{target:'accepting_contract',guard:'liveGreen',actions:live},
        LIVE_GREEN_FAILED:{target:'blocked',actions:error}
      }},
      accepting_contract:{on:{
        CONTRACT_ACCEPTED:{target:'completed',guard:'contractAccepted'},
        CONTRACT_REJECTED:{target:'blocked',actions:error}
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
