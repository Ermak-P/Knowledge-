import {canReturnBuildFailureToCoding} from '../recovery/compile-repair.ts'
import {observedRepairPaths,observedProductionRepairPaths} from '../testing/repair-scope.ts'
import {compactReviewIssue} from '../testing/compact-review.ts'
import {prepareRed} from './prepare-red.ts'
import {createTaskVerification} from './task-verification.ts'
import {runPostGreenRefactoring} from './post-green-refactoring.ts'
export {compactCompileDiagnostics,createCompileRepairHistory,compilerRepairGuidance} from '../recovery/compile-repair.ts'
import {resultSchema,verificationSchema,testingSchema,reviewSchema,assertEngineeringSchemas} from './role-schemas.ts'
export {authorTestingSchema,assertDshSchema,assertEngineeringSchemas} from './role-schemas.ts'
export {deduplicateIdenticalTasks} from '../planning/plan-validator.ts'
import {EvidenceBook} from '../evidence/evidence-book.ts'
export {semanticVerdictError} from '../evidence/evidence-book.ts'
import {compactPlanReviewSchema,acceptCompactPlanReview,replanArchitectureIssue} from '../planning/requirement-trace.ts'
import {architecturePlanSchema,planConfirmationSchema,needsTestingScope} from '../planning/architecture-plan.ts'
import {freeze,planError,deduplicateIdenticalTasks} from '../planning/plan-validator.ts'
import {activationPhase} from './activation-phase.ts'
import {frozenTestEvidence} from './role-policy.ts'
// Host-neutral task policy. All production evidence/oracles are supplied by the reviewed upstream packages.
import {PlanScopeError,planningDiagnostic} from '../planning/planning-boundary.ts'


async function runEngineering(host,book,request,basis,runId,sessionId,signal,maxAttempts=3){
  let stage='setup',acceptedPlan,activeState
  const planningMetrics={activations:0,formalAttempts:0,formalRejected:0,auditAttempts:0,auditRejected:0,corrections:0,diagnosticCodes:{}}
  const progress=(phase,task,detail='')=>{stage=phase;host.progress({phase,taskId:task?.id??null,detail})}
  const check=()=>{if(signal.aborted)throw Error('cancelled')}
  const child=async(role,state,extra,schema)=>{
    check();progress(activationPhase(role,extra),state?.task)
    const result=await host.spawn(role,state,extra,schema,signal)
    check()
    if(!result||!result.structured)throw Error(role+' returned no validated structured result')
    // Trust the actual controlled check, not a child summary. In particular,
    // a blocked quality repair must not relabel absent TRX or a production
    // compilation failure as an assertion-quality failure.
    if(role==='testing'&&state){
      const receipt=state.lastTestingCheck
      if(!state.pendingScaffoldRepair&&(receipt?.outcome==='unverified'&&receipt.classifier!=='compile_failure'||receipt?.classifier==='compile_failure'&&result.structured.verdict!=='pass'&&!canReturnBuildFailureToCoding(state.task,receipt,result.structured.verdict))){
        state.lastTestingFailure={...receipt,source:'Testing'}
        throw Error('Testing check '+(receipt.classifier??'infra_failure')+': '+String(receipt.summary??'controlled check unavailable').slice(0,3000))
      }
    }
    return result
  }
  const settleReview=(result,status,detail)=>host.settleReview?.(result,status,detail)
  // The immutable evidence contract stays host-side. The task already includes every scope and criterion; do not duplicate the contract and user basis in each child prompt.
  const taskPrompt=(s)=>({task:s.task})
  const recovery=host.recoveryPolicy
  const {rememberGreen,diagnose,verify}=createTaskVerification({host,book,request,signal,progress,check,child,settleReview,taskPrompt,recovery})
  const execute=async(s,reason)=>{
    activeState=s
    while((s.episodeAttempts??0)<maxAttempts){
      check();s.attempts++;s.episodeAttempts=(s.episodeAttempts??0)+1
      recovery.retryUnverifiedGreenRepair(s.task.id)
      let greenSnapshot,qualifiedGreen
      book.beginAttempt(s)
      if(s.attempts>1)progress('repair-attempt',s.task,String(s.attempts))
      // A late defect in an already-satisfied task cannot authorize Coding
      // without a newly established genuine RED.
      if(s.satisfied&&(!s.testingRepair?.regression||s.testingRepair.satisfied!==s.satisfied))throw Error('Previously accepted existing behavior requires a new genuine RED for repair: '+s.task.id)
      const restartingTesting=!!s.testingRepair
      if(restartingTesting){
        if(s.scaffoldOwnerRepair)throw Error('Scaffold dependency repair cannot change frozen tests')
        await book.invalidateAfterTestRepair()
        check();await host.restartTesting(s,s.testingRepair,signal);check()
        if(s.testingRepair.regression)s.regressionCodingPaths=s.testingRepair.productionPaths
        s.red=null;s.satisfied=undefined;s.greenPassed=false;s.lastAcceptedSnapshot=undefined;s.refactorOutcome=undefined
        s.registrationBaseline=s.redBaseline;s.lastTestingCheck=undefined;s.resumedTestReview=undefined
      }
      if(s.task.tdd&&!s.red)await prepareRed(s,{host,book,request,signal,progress,check,child,settleReview,taskPrompt,recoverScaffold})
      if(s.satisfied){
        if(host.apiContractIssues?.(s)?.length)throw Error('Already-satisfied API contract mismatch; a genuine RED is required for implementation')
        const gate=await verify(s,undefined,s.satisfied.workspaceFingerprint)
        check()
        if(gate.status==='fail'&&s.red?.valid&&!s.satisfied){reason=JSON.stringify(gate.details);continue}
        if(gate.status!=='pass'||!host.checkTdd?.(s,s.satisfied))throw Error('Already-satisfied acceptance unverified: '+JSON.stringify(gate.details))
        s.lastAcceptedSnapshot=gate.fingerprint;s.episodeAttempts=0;recovery.verified(s.task.id);progress('accepted',s.task,'already-satisfied; no Coding or RED claimed');return
      }
      if(restartingTesting){
        if(s.testingRepair.regression){await host.attestRegression?.(s,s.testingRepair,signal);check()}
        else reason=''
        s.testingRepair=undefined;s.lastGreenFailure=null
      }
      if(s.red)await host.beginCoding?.(s,s.red,signal)
      const priorFailure=s.lastGreenFailure??(s.red?.recovered&&s.red.redDiagnostic?{...s.red.redDiagnostic,source:'recovered-RED'}:null)
      const mode=s.regressionCodingPaths||!restartingTesting&&(reason||priorFailure||s.attempts>1)?'repair':'implementation'
      const before=s.red&&host.codingInputDigest?host.codingInputDigest(s):undefined
      let coded,codingError
      try{coded=await child('coding',s,{...taskPrompt(s),mode,repair:reason,...(priorFailure?{repairEvidence:priorFailure}:{}),...(s.regressionCodingPaths?{writablePaths:s.regressionCodingPaths,instruction:s.scaffoldOwnerRepair?'Repair only the independently diagnosed compiler conflict in the exact owned production paths. Preserve all prior behavior and frozen tests; do not implement the later task.':'Implement the independently diagnosed regression repair only in the listed production paths, including dependencies owned by another task. All tests are frozen.'}:{}),...(s.red?{redVerified:true}: {})},resultSchema)}catch(error){codingError=error}
      if(s.red&&host.reconcileCodingWorkspace&&await host.reconcileCodingWorkspace(s,signal,(s.episodeAttempts??0)<maxAttempts)){
        reason='Workspace changed externally; the host reproduced the original frozen RED. Implement the same approved behavior against current sources.'
        progress('workspace-recovery',s.task,reason);continue
      }
      if(codingError)throw codingError
      const unchanged=before!==undefined&&before===host.codingInputDigest(s)
      const interruptedCoding=coded.interruptedCoding===true
      if(interruptedCoding){
        if(!s.red?.valid||!host.reconcileCodingWorkspace)throw Error('Interrupted Coding requires a qualified frozen RED and reconciled workspace')
        progress('coding-recovery',s.task,coded.structured.detail)
      }
      // A non-pass model verdict must not bypass trusted GREEN routing. In
      // particular, rework and no-change exits after a failed child test used
      // to permit another Coding activation without independent diagnosis.
      if(s.red&&(interruptedCoding||host.hasFailedCodingCheck?.(s)&&(unchanged||coded.structured.verdict!=='pass')||unchanged&&recovery.canReassessGreen(s.task.id,s.lastGreenFailure))){
        const g=await host.green(s,s.red,signal)
        check()
        if(g.status==='fail'){
          s.greenPassed=false;rememberGreen(s,g);reason=await diagnose(s,g)
          continue
        }
        if(g.status==='blocked')throw Error(interruptedCoding?'Interrupted Coding evidence unavailable: '+g.reason:g.reason)
        if(g.status==='pass'){
          recovery.finishGreenAttempt(s.task.id,true)
          if(interruptedCoding){
            qualifiedGreen=g
            progress('coding-recovered',s.task,'Independent GREEN confirmed; proceed with normal API and semantic verification.')
            // Host-qualified handoff, not an author claim or task acceptance.
            coded={structured:{verdict:'pass',detail:'Interrupted Coding qualified by Host GREEN'}}
          }
        }else if(interruptedCoding)throw Error('Interrupted Coding evidence unavailable: '+g.reason)
      }
      if(!qualifiedGreen&&unchanged&&s.red&&!s.greenPassed){
        const diagnostic=s.lastGreenFailure??(s.red.redDiagnostic?{...s.red.redDiagnostic,source:s.red.recovered?'recovered-RED':'RED',reason:'previous trusted RED failed'}:null)
        if(diagnostic)s.lastGreenFailure=diagnostic
        progress('coding-no-change',s.task,'Coding did not change assigned production inputs; GREEN not rerun.')
        if(s.episodeAttempts>=maxAttempts||coded.structured.verdict==='blocked')throw Error('Coding made no changes; unchanged failing inputs; '+(diagnostic?.reason??reason??'verified RED still unresolved'))
        reason='Coding made no changes after verified RED. Implement the actual behavior; do not return scaffold completion.'
        continue
      }
      if(coded.structured.verdict==='rework'){reason=coded.structured.detail;continue}
      if(coded.structured.verdict!=='pass'){
        throw Error('Coding did not complete: '+coded.structured.detail)
      }
      if(!s.task.tdd&&(s.architecturePending||s.task.testFiles.length||s.task.criteria.some(c=>c.kind==='test'))){
        const tested=await child('testing',s,{...taskPrompt(s),mode:'test and assess coverage',...(s.architecturePending?{registerTesting:true}:{})},testingSchema)
        if(s.architecturePending)throw Error('Testing did not register a qualified execution contract: '+tested.structured.detail)
        if(tested.structured.verdict==='rework'){
          const receipt=s.lastTestingCheck
          reason='Testing self-check: '+tested.structured.detail
          if(canReturnBuildFailureToCoding(s.task,receipt,'rework')){
            reason+='; controlled compiler diagnostics: '+JSON.stringify(receipt.compileErrors).slice(0,3000)
            progress('coding-repair',s.task,reason)
          }
          continue
        }
        if(tested.structured.verdict!=='pass')throw Error('Testing did not accept test quality: '+tested.structured.detail)
      }
      const apiContradictions=host.apiContractIssues?.(s)??[]
      if(apiContradictions.length){
        reason='Explicit API contract mismatch: '+JSON.stringify(apiContradictions)
        progress('api-contract-repair',s.task,reason)
        continue
      }
      if(s.red){
        progress('green-verification',s.task)
        const g=qualifiedGreen??await host.green(s,s.red,signal)
        if(g.status==='blocked'){
          if(host.reconcileCodingWorkspace&&await host.reconcileCodingWorkspace(s,signal,(s.episodeAttempts??0)<maxAttempts)){reason='External workspace changes: frozen RED requalified; continue Coding.';progress('workspace-recovery',s.task,reason);continue}
          rememberGreen(s,g);throw Error(g.reason)
        }
        if(g.status==='fail'){
          s.greenPassed=false;rememberGreen(s,g);reason=await diagnose(s,g)
          continue
        }
        recovery.finishGreenAttempt(s.task.id,true)
        s.greenPassed=true;s.lastGreenFailure=null;greenSnapshot=g.run?.fingerprint
      }
      let gate
      try{gate=await verify(s,undefined,greenSnapshot)}catch(error){
        if(!error.workspaceBefore||!host.refreshFinalWorkspace||!await host.refreshFinalWorkspace(error.workspaceBefore,signal))throw error
        progress('workspace-recovery',s.task,'Refresh deterministic and independent verification evidence');gate=await verify(s)
      }
      if(gate.status==='pass'){s.regressionCodingPaths=undefined;s.lastAcceptedSnapshot=gate.fingerprint;s.episodeAttempts=0;recovery.verified(s.task.id);progress('accepted',s.task);return}
      if(gate.status==='blocked')throw Error('unverified '+s.task.id+': '+JSON.stringify(gate.details))
      reason=JSON.stringify(gate.details);progress('repair',s.task,reason)
    }
    throw Error('repair limit reached for '+s.task.id+(s.lastGreenFailure?.reason?'; last trusted failure: '+s.lastGreenFailure.reason:reason?'; last diagnostic: '+String(reason).slice(0,1200):''))
  }
  // Retain the current scaffold in its transaction so the compiler can
  // verify both sides of the conflict. Only an independently diagnosed prior
  // owner may edit its own exact paths; normal Coding/GREEN still apply.
  const recoverScaffold=async(current,paths,checked)=>{
    if(current.scaffoldConflictUsed||!host.scaffoldRecoveryGuard||!host.rollbackScaffoldOwner)return false
    const index=acceptedPlan.findIndex(t=>t.id===current.task.id)
    const prior=acceptedPlan.slice(0,index).map(t=>book.tasks.get(t.id)).filter(s=>s?.lastAcceptedSnapshot?.available&&s.red?.valid&&s.greenPassed&&(s.episodeAttempts??0)<maxAttempts)
    if(!prior.length)return false
    const built=checked??await host.scaffoldCheck(current,paths,signal)
    const failure=current.lastScaffoldFailure,errors=failure?.compileErrors
    const plan=[...prior.map(s=>s.task),current.task]
    if(built?.outcome!=='fail'||failure?.classifier!=='compile_failure'||!built.fingerprint?.available||!built.fingerprint.tree||!Array.isArray(errors)||!errors.length||errors.some(e=>!/^CS\d+$/.test(e.code)||!e.message||!plan.some(t=>t.codingFiles.includes(e.path))))return false
    current.scaffoldConflictUsed=true
    await host.scaffoldRecoveryGuard(current,built.fingerprint,signal)
    const payload={mode:'scaffold-conflict',plan,scaffoldConflict:{taskId:current.task.id,errors}}
    const reviewed=await child('verification',current,payload,reviewSchema)
    const invalid=compactReviewIssue('final',payload,reviewed.structured,reviewed.observedPaths)
    if(invalid||reviewed.structured.verdict!=='rework'||!reviewed.producer?.agentId||!reviewed.producer?.sessionId||!reviewed.fingerprint?.available||book.lib.s.compareFingerprints(built.fingerprint,reviewed.fingerprint)!=='same'){
      settleReview(reviewed,'blocked',invalid??'No independently established prior task defect');return false
    }
    const issue=reviewed.structured.issues[0],owner=prior.find(s=>s.task.id===issue.taskId)
    if(!owner||issue.productionPaths.some(p=>paths.includes(p)||[...book.tasks.values()].some(s=>frozenTestEvidence(s)&&(frozenTestEvidence(s).testProject?.inputs??[]).includes(p)))){settleReview(reviewed,'blocked','Repair scope overlaps current scaffold or frozen inputs');return false}
    await host.scaffoldRecoveryGuard(current,reviewed.fingerprint,signal)
    settleReview(reviewed,'rework',issue.detail)
    owner.scaffoldOwnerRepair=reviewed.fingerprint;owner.regressionCodingPaths=issue.productionPaths;owner.greenPassed=false
    try{
      progress('scaffold-repair',owner.task,issue.detail)
      await execute(owner,'Independent compiler diagnosis for '+current.task.id+': '+issue.detail+'; actual diagnostics: '+JSON.stringify(errors))
      await host.scaffoldRecoveryGuard(current,owner.lastAcceptedSnapshot,signal,owner)
      const verified=await host.scaffoldCheck(current,paths,signal)
      const issues=[...(host.scaffoldApiIssues?.(current)??[]),...(host.scaffoldStubIssues?.(current,paths)??[])]
      if(verified.outcome!=='pass'||issues.length)throw Error('Scaffold dependency repair did not establish a valid build and API: '+(verified.summary??JSON.stringify(issues)))
      await host.scaffoldRecoveryGuard(current,owner.lastAcceptedSnapshot,signal,owner)
      await host.commitScaffold(current)
      return true
    }catch(error){
      await host.rollbackScaffoldOwner(owner)
      throw error
    }finally{owner.scaffoldOwnerRepair=undefined;owner.regressionCodingPaths=undefined;activeState=current}
  }
  try{
    check()
    assertEngineeringSchemas(host.assertSupportedJsonSchema)
    if(typeof host.validateDraft!=='function')throw Error('Missing required Host capability: validateDraft')
    for(const name of ['recordGreenFailure','canReassessGreen','beginGreenDiagnosis','resolveGreenRepair','finishGreenAttempt','retryUnverifiedGreenRepair','endGreen','verified','reserve','settle','operationSignal','assertRemaining'])if(typeof recovery?.[name]!=='function')throw Error('Missing required Recovery capability: '+name)
    if(typeof host.beginArchitectureExecution!=='function')throw Error('Missing required Host capability: beginArchitectureExecution')
    const resumed=await host.resumePlan?.()
    let plan=resumed
    if(!plan){
      // Never mutate a frozen/approved plan. Repair only tentative read-only output.
      // Exactly one bounded correction, using the same validator as draft submission.
      let correction
      const defects=new Set(),maxPlanCorrections=1
      for(let attempt=0;attempt<=maxPlanCorrections;attempt++){
        planningMetrics.activations++
        const planned=await child('planning',null,{request,...(host.priorPlanConflict?{priorPlanConflict:host.priorPlanConflict}:{}),...(correction?{correction}:{})},planConfirmationSchema)
        plan=undefined
        let acceptedFingerprint=planned.fingerprint
        let origin='formal'
        try{
          planningMetrics.formalAttempts++
          const normalized=deduplicateIdenticalTasks(planned.structured,change=>progress('planning',null,'PLAN_IDENTICAL_TASK_REMOVED '+JSON.stringify(change)))
          const result=await host.validateDraft(normalized,planned.fingerprint)
          if(!result.valid)throw planError(result.diagnostics)
          if(result.clarification){
            if(!host.planningDecision)throw Error('planning clarification unavailable')
            return {...await host.planningDecision(planned.structured,null,planned.fingerprint),planningMetrics}
          }
          plan=result.plan
          if(!Array.isArray(plan)||!plan.length||!plan.every(t=>t.architectureOnly===true&&Array.isArray(t.criteria)&&!t.criteria.length&&Array.isArray(t.testFiles)&&!t.testFiles.length))throw planError([{code:'PLAN_ARCH_TASK',path:'tasks',reason:'Planning may return only an architectural contract; execution criteria belong to the Host and Testing'}])
          {
            origin='semantic'
            planningMetrics.auditAttempts++
            const auditContext=host.planAuditContext?.(plan)??{}
            const audit=await child('verification',null,{mode:'plan-coverage',request,plan,...auditContext},compactPlanReviewSchema)
            try{
              plan=freeze(acceptCompactPlanReview(plan,audit.structured,auditContext.requiredPlanReads,audit.observedPaths))
              acceptedFingerprint=audit.fingerprint??planned.fingerprint
              settleReview(audit,'pass','Independent plan review accepted')
            }catch(error){settleReview(audit,audit.structured.verdict==='rework'?'rework':audit.structured.verdict==='blocked'?'blocked':'rejected',String(error));throw error}
            progress('planning',null,'Requirement trace verified')
          }
        }catch(error){
          if(!(error instanceof PlanScopeError))throw error
          check()
          const diagnostics=error.diagnostics??[planningDiagnostic(error)],diagnostic=diagnostics[0]
          if(origin==='formal')planningMetrics.formalRejected++
          else planningMetrics.auditRejected++
          for(const row of diagnostics)planningMetrics.diagnosticCodes[row.code]=(planningMetrics.diagnosticCodes[row.code]??0)+1
          const defect=JSON.stringify(diagnostics)
          progress('planning',null,JSON.stringify({origin,diagnostics}).slice(0,12000))
          if(origin==='formal'||attempt===maxPlanCorrections||defects.has(defect))throw error
          defects.add(defect);planningMetrics.corrections++
          correction={origin,reason:error.message,diagnostic,diagnostics,attempt:attempt+1,previousPlan:planned.authorDraft?.tasks??plan??planned.structured.tasks,instruction:'Repair only identified architecture/requirement defects and dependent fields. Keep valid scope and expectations. task-N means the Nth delivery task. Validate the corrected compact candidate; return only the new planId. Do not repeat discovery. Ask only genuinely unresolved questions.'}
          progress('planning',null,'PLAN_REPAIR '+JSON.stringify({origin,diagnostics}).slice(0,12000))
          continue
        }
        await host.acceptPlan?.(plan)
        acceptedPlan=plan
        const decision=await host.planningDecision?.(planned.structured,plan,acceptedFingerprint)
        if(decision)return {...decision,planningMetrics}
        break
      }
    }else {
      // Approved plan is immutable. Revalidate its structural scope without
      // altering already-audited requirement identities or re-running the LLM.
      const validated=await host.validateDraft({tasks:plan})
      if(!validated.valid)throw planError(validated.diagnostics)
      if(!Array.isArray(plan)||!plan.length||!plan.every(t=>t.architectureOnly===true&&Array.isArray(t.criteria)&&!t.criteria.length&&Array.isArray(t.testFiles)&&!t.testFiles.length))throw planError([{code:'PLAN_ARCH_TASK',path:'tasks',reason:'Approval requires an architectural contract'}])
      if(JSON.stringify(validated.plan)!==JSON.stringify(plan))throw Error('approved plan validation would change the frozen contract; obtain a new approval')
      await host.acceptPlan?.(plan);acceptedPlan=plan
    }
    host.planReady?.(plan)
    let architecture=plan
    const provisional=await host.beginArchitectureExecution(architecture)
    if(!Array.isArray(provisional)||provisional.length!==architecture.length||provisional.some((t,i)=>t.id!==architecture[i].id||t.architectureOnly===true))throw Error('Host did not materialize the approved architecture')
    if(host.preflightPlan){progress('sandbox-plan-preflight',null);await host.preflightPlan(provisional);check()}
    const states=provisional.map((t,i)=>{
      const state=book.add(t,runId,sessionId,basis)
      if(needsTestingScope(architecture[i])){state.architecturePending=architecture[i];state.registrationRequired=true}
      return state
    })
    let replanned=false
    for(let i=0;i<states.length;){
      const s=states[i]
      try{await execute(s,'');i++}catch(error){
        // Only a Host-proven pre-RED cross-task baseline conflict can replace
        // the unfinished suffix. Model prose and post-freeze failures cannot.
        if(recovery.decide(s.task.id,'plan-conflict',{verified:error.code==='PLAN_CROSS_TASK_RED'&&!!error.planConflict,safe:!signal.aborted&&!states.slice(i).some(t=>frozenTestEvidence(t))&&states.slice(0,i).every(t=>t.lastAcceptedSnapshot?.available),available:!replanned&&!!host.prepareReplan&&!!host.acceptReplan},error.message).action!=='replan')throw error
        replanned=true
        const context=await host.prepareReplan(architecture,i,s,error.planConflict)
        check();progress('planning-recovery',s.task,error.message)
        planningMetrics.activations++;planningMetrics.corrections++
        const revised=await child('planning',null,{request,replan:context,correction:{reason:error.message,diagnostic:{code:'PLAN_CROSS_TASK_RED'},instruction:context.instruction}},planConfirmationSchema)
        planningMetrics.formalAttempts++
        const checked=await host.validateDraft(revised.structured,revised.fingerprint)
        if(!checked.valid||checked.clarification){planningMetrics.formalRejected++;throw planError(checked.diagnostics?.length?checked.diagnostics:[{code:'PLAN_REPLAN_SCOPE',path:'tasks',reason:'Replacement must preserve the original request'}])}
        const candidate=checked.plan
        const issue=replanArchitectureIssue(architecture,candidate,i,error.planConflict)
        if(issue)throw Error(issue)
        planningMetrics.auditAttempts++
        const auditContext=host.planAuditContext?.(candidate)??{}
        const requiredPlanReads=[...new Set([...(auditContext.requiredPlanReads??[]),...(context.requiredPlanReads??[])])]
        const audit=await child('verification',null,{mode:'plan-coverage',request,plan:candidate,...auditContext,requiredPlanReads,replan:context},compactPlanReviewSchema)
        try{acceptCompactPlanReview(candidate,audit.structured,requiredPlanReads,audit.observedPaths)}catch(e){planningMetrics.auditRejected++;settleReview(audit,'rejected',String(e));throw e}
        settleReview(audit,'pass','Independent review accepted the replacement unfinished architecture')
        const replacement=await host.acceptReplan(candidate,audit.fingerprint??revised.fingerprint)
        if(!Array.isArray(replacement)||replacement.length!==candidate.length-i||replacement.some((t,j)=>t.id!==candidate[i+j].id||t.architectureOnly===true))throw Error('Host did not materialize the replacement architecture')
        if(host.preflightPlan){await host.preflightPlan(replacement);check()}
        await book.drain()
        const old=states.slice(i),attempts=new Map(old.map(t=>[t.task.id,{total:t.attempts,episode:t.episodeAttempts}]))
        for(const t of old)book.tasks.delete(t.task.id)
        architecture=freeze(candidate);acceptedPlan=architecture
        states.splice(i,states.length-i,...replacement.map((t,j)=>{
          const state=book.add(t,runId,sessionId,basis)
          state.attempts=attempts.get(t.id)?.total??0;state.episodeAttempts=attempts.get(t.id)?.episode??0
          if(needsTestingScope(architecture[i+j])){state.architecturePending=architecture[i+j];state.registrationRequired=true}
          return state
        }))
        activeState=states[i]
        host.planReady?.(architecture,true)
        progress('planning-recovered',states[i].task,'Replaced only unfinished tasks; retained accepted task contracts and existing test files.')
      }
    }
    if(states.some(s=>s.architecturePending))throw Error('unqualified Testing contract cannot enter final verification')
    plan=freeze(states.map(s=>s.task));acceptedPlan=plan
    let pendingReviewRepairs=new Map()
    // A review round can queue work and the next round can execute it. Each
    // repair still consumes one of the original per-task attempts.
    finalRounds:for(let round=0;round<=2*maxAttempts*states.length;round++){
      check();progress('final-verification',null)
      for(const s of states){const seal=frozenTestEvidence(s);if(seal&&host.checkTdd&&!host.checkTdd(s,seal))throw Error('frozen TDD inputs changed: '+s.task.id)}
      // Fast path: all tasks already have fresh independent acceptance evidence.
      // If any task needs work, refresh each affected task and recheck the whole
      // group afterward. Never retain a pass across a check or repair.
      let repaired=false,refreshed=false,lastRefreshSnapshot,provisionalPrefix=false
      // A queued repair of the first task immediately invalidates the batch.
      // No previous dependency needs refreshing, so scanning here cannot
      // contribute to any verdict. The repair and final gate still qualify
      // their own inputs. Later queued repairs keep the full prefix check.
      const initial=states.length>1&&!pendingReviewRepairs.has(states[0])?await book.evaluateMany(states):null
      for(let i=0;i<states.length;i++){
        const s=states[i]
        activeState=s
        if(pendingReviewRepairs.has(s)){
          const repair=pendingReviewRepairs.get(s)
          if(repair.testingRepair)s.testingRepair=repair.testingRepair
          await execute(s,repair.detail)
          pendingReviewRepairs.delete(s)
          repaired=true
          break
        }
        if(initial&&!refreshed&&initial[i].status==='pass')continue
        // This is only scheduling the read-only final reviewer. A prior task
        // pass cannot authorize completion; the fresh post-review gate below
        // always verifies every receipt against current inputs.
        if(round===0&&states.length===1&&s.lastAcceptedSnapshot?.available&&s.lastAcceptedSnapshot.tree){
          await book.drain()
          const advisory=await book.evaluateAt(s,s.lastAcceptedSnapshot)
          if(advisory.status==='pass')continue
        }
        // A preceding trusted gate may schedule missing work for the next
        // task, not authorize its acceptance or repair. verify() still checks
        // live evidence before any verdict, and the whole group is rechecked.
        let gate
        try{gate=await verify(s,initial&&!refreshed?initial[i]:undefined,lastRefreshSnapshot,!!initial&&!pendingReviewRepairs.size)}catch(error){
          if(!error.workspaceBefore||!host.refreshFinalWorkspace||!await host.refreshFinalWorkspace(error.workspaceBefore,signal))throw error
          progress('workspace-recovery',s.task,'Refresh all task verification evidence');continue finalRounds
        }
        refreshed=true
        lastRefreshSnapshot=gate.status==='pass'?gate.fingerprint:undefined
        if(gate.status==='blocked')throw Error('final verification unavailable for '+s.task.id+(s.lastGreenFailure?.reason?'; last trusted failure: '+s.lastGreenFailure.reason:''))
        if(gate.status==='fail'){
          // A later repair may not rely on a provisional dependency pass.
          if(provisionalPrefix){
            const prefix=await book.evaluateMany(states.slice(0,i))
            if(prefix.some(g=>g.status!=='pass'))throw Error('final verification evidence changed before ordered repair: '+JSON.stringify(prefix.flatMap(g=>g.details)).slice(0,4000))
          }
          await execute(s,JSON.stringify(gate.details));repaired=true;break
        }
        provisionalPrefix||=gate.provisional===true
      }
      if(repaired){if([...pendingReviewRepairs.values()].some(r=>r.testingRepair))pendingReviewRepairs.clear();continue}
      if(initial&&refreshed){
        const refreshedGates=await book.evaluateMany(states)
        const invalid=refreshedGates.flatMap((g,i)=>g.status==='pass'?[]:[{taskId:states[i].task.id,status:g.status,details:g.details}])
        if(invalid.length)throw Error('final verification evidence changed during refresh: '+JSON.stringify(invalid).slice(0,4000))
      }
      let reviewed
      try{reviewed=await child('reviewing',null,{request,plan,attempts:states.map(s=>({taskId:s.task.id,attempts:s.attempts})),...(states.some(s=>s.satisfied)?{alreadySatisfiedTasks:states.filter(s=>s.satisfied).map(s=>s.task.id)}:{}),changes:await host.changes(),...(host.knowledgeTeaching?{knowledgeTeaching:host.knowledgeTeaching}:{}),...(host.apiAdvisories?{apiAdvisories:states.flatMap(s=>host.apiAdvisories(s))}:{})},reviewSchema)}catch(error){
        if(error.workspaceBefore&&host.refreshFinalWorkspace&&await host.refreshFinalWorkspace(error.workspaceBefore,signal)){progress('workspace-recovery',null,'Refresh final checks and review');continue}
        throw error
      }
      const r=reviewed.structured
      progress('review-outcome',null,r.verdict)
      if(r.verdict==='pass'&&Array.isArray(r.issues)&&!r.issues.length){
        if(!reviewed.fingerprint?.available||!reviewed.fingerprint.tree)throw Error('review snapshot stale')
        const gates=await book.evaluateMany(states,reviewed.fingerprint)
        if(gates.some(g=>g.status!=='pass')){
          if(host.refreshFinalWorkspace&&await host.refreshFinalWorkspace(reviewed.fingerprint,signal)){settleReview(reviewed,'rejected','Workspace changed; repeat final checks and review');progress('workspace-recovery',null,'Refresh final checks and review');continue}
          throw Error('evidence changed after review: '+JSON.stringify(gates.flatMap(g=>g.details)))
        }
        check()
        settleReview(reviewed,'pass',r.detail)
        // A quality suggestion is optional, never a prerequisite for GREEN.
        // Admit one exact, observed, eligible refactor per task, against the
        // same freshly accepted workspace. Re-review any resulting changes.
        if(r.refactor){
          const s=book.tasks.get(r.refactor.taskId)
          const paths=observedProductionRepairPaths(s?[s.task]:[],r.refactor.productionPaths,reviewed.observedPaths)
          if(s?.red?.valid&&s.greenPassed&&!s.refactored&&paths.length&&paths.every(p=>(host.refactorPaths?.(s)??[]).includes(p))){
            activeState=s
            await runPostGreenRefactoring(s,reviewed.fingerprint,{host,book,signal,progress,check,child,settleReview,taskPrompt,rememberGreen},r.refactor)
            continue finalRounds
          }
        }
        if(host.afterKnowledgeDiscovery){
          progress('knowledge-after',null)
          try{await host.afterKnowledgeDiscovery(reviewed.fingerprint,reviewed.knowledgeSuggestions,reviewed.observedPaths);check()}catch(error){
            if(error.workspaceBefore&&host.refreshFinalWorkspace&&await host.refreshFinalWorkspace(error.workspaceBefore,signal)){progress('workspace-recovery',null,'Refresh final checks and review after checkout change');continue}
            throw error
          }
        }
        progress('completed',null);return {status:'completed',planningMetrics,plan:acceptedPlan,tasks:states.map(s=>({id:s.task.id,attempts:s.attempts,tdd:s.task.tdd,redVerified:s.task.tdd?!!s.red?.valid:null,currentRedVerified:s.task.tdd?!!s.red?.valid:null,...(s.satisfied?{satisfaction:'already-satisfied'}:{}),...(s.refactorOutcome?{refactoring:s.refactorOutcome}:{}),verification:'pass',review:'pass'}))}
      }
      if(r.verdict!=='rework'||!Array.isArray(r.issues)||!r.issues.length){settleReview(reviewed,r.verdict==='blocked'?'blocked':'rejected',r.detail);throw Error('review blocked: '+r.detail)}
      const affected=new Map()
      for(const issue of r.issues){
        const s=book.tasks.get(issue.taskId)
        if(!s||typeof issue.detail!=='string'||!issue.detail.trim())throw Error('invalid review finding')
        const repair=affected.get(s)??{detail:''}
        repair.detail+='\n'+issue.detail
        if(issue.regressionTestPath!==undefined){
          const paths=observedRepairPaths(s,states,reviewed,[...new Set([...(repair.testingRepair?.paths??[]),issue.regressionTestPath])],undefined,true)
          const explicit=issue.productionPaths===undefined?undefined:observedProductionRepairPaths(states.map(state=>state.task),issue.productionPaths,reviewed.observedPaths)
          if(explicit&&(!explicit.length||explicit.some(p=>states.some(state=>frozenTestEvidence(state)&&(frozenTestEvidence(state).testProject?.inputs??[]).includes(p)))))throw Error('controlled production regression repair unavailable: '+s.task.id)
          const productionPaths=explicit||repair.testingRepair?.productionPaths?[...new Set([...(repair.testingRepair?.productionPaths??[]),...(explicit??s.task.codingFiles.filter(p=>/\.cs$/i.test(p)))])]:undefined
          if(!paths.length||!host.restartTesting||!host.coverageReview?.(s)||!reviewed.fingerprint?.available)throw Error('controlled regression test repair unavailable: '+s.task.id)
          repair.testingRepair={red:s.red,...(s.satisfied?{satisfied:s.satisfied}:{}),paths,...(productionPaths?{productionPaths}:{}),diagnosis:{detail:repair.detail},reviewSnapshot:reviewed.fingerprint,regression:true}
        }
        if(repair.testingRepair)repair.testingRepair.diagnosis.detail=repair.detail
        affected.set(s,repair)
      }
      settleReview(reviewed,'rework',r.detail)
      // Sweep in delivery order. A repair can regress an earlier dependency
      // of the next queued task, so refresh preceding gates before its repair.
      pendingReviewRepairs=affected
    }
    throw Error('final review repair limit reached')
  }catch(error){
    const status=signal.aborted?'cancelled':'blocked',failedStage=stage
    let rollback
    if(activeState&&host.rollbackScaffold)try{rollback=await host.rollbackScaffold(activeState)}catch(restoreError){rollback={status:'unavailable',reason:String(restoreError)}}
    const scaffoldFailure=activeState?.lastScaffoldFailure
    const reason=scaffoldFailure&&!/^Error: Scaffold check /.test(String(error))?'Scaffold check '+scaffoldFailure.classifier+': '+scaffoldFailure.summary+'; handoff: '+String(error):String(error)
    if(activeState)recovery.endGreen(activeState.task.id,signal.aborted?'CANCELLED':error?.code==='BUDGET_EXHAUSTED'?'BUDGET_EXHAUSTED':'INFRASTRUCTURE_FAILURE',String(error))
    progress(status,null,reason)
    return {status,failedStage,reason,planningMetrics,...(rollback?{rollback}:{}),...(error instanceof PlanScopeError?{planningDiagnostic:planningDiagnostic(error),...(error.diagnostics?{planningDiagnostics:error.diagnostics}:{})}:{}),...(activeState?.lastGreenFailure||activeState?.lastTestingFailure||scaffoldFailure?{lastFailure:activeState.lastGreenFailure??activeState.lastTestingFailure??scaffoldFailure}:{}),...(acceptedPlan?{plan:acceptedPlan}: {})}
  }
}

export { freeze, architecturePlanSchema, planConfirmationSchema, resultSchema, verificationSchema, testingSchema, reviewSchema, EvidenceBook, runEngineering }
