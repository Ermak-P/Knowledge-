import {randomUUID} from 'node:crypto'
import {resolve} from 'node:path'
import {roles,readOnlyRole,testingScopeReady,refactorInspectionIssue,frozenTestEvidence} from './role-policy.ts'
import {safePath,isControlFile} from '../../dotnet/discovery/workspace-paths.ts'
import {compactDiscoveryContext,createAgentProgress,agentUsage,interruptedAgentError,reasoningRecovery} from '../recovery/agent-progress.ts'
import {planningReadKey,rememberPlanningSessionReads} from '../planning/planning-boundary.ts'
import {createPlanSelfCheck,createAuthorOutputGuard,completedWithoutRed} from './author-self-check.ts'
import {createScopeRejectionTracker} from './resume-contract.ts'
import {compactReviewKind,compactReviewSchema,compactFinalReviewSchema,learningFinalReviewSchema,compactReviewHandoff} from '../testing/compact-review.ts'
import {compactGreenDiagnosis} from '../testing/test-review-policy.ts'
import {authorTestingSchema} from './role-schemas.ts'
import {createTestingCheckProgress} from '../testing/testing-author-policy.ts'
import {handoffJournal,handoffStage} from '../ui/handoff-state.ts'
import {buildActivationPrompt} from './activation-prompt.ts'

// One reserved child, one native activation, one finally-owned cleanup.
export function createAgentActivation({runtime,run,host,root,parent,request,fresh,assertUnchanged,reconcilePlanWorkspace=async(run,before,after,boundary,scope)=>{assertUnchanged(run,before,after,boundary,scope);return after},redDiagnostics,agentTextLimit,assignments,outputLimits,presets,subagentReasoningEffort,tdd,confirmedConventions,controlConventions,existingTestHints,extensionFindings,rememberConventions,checkMembership,authorTestingResult,authorCodingIssue}){
  return async function spawnOnce(role,state,extra,schema,childSignal,onUsage,previousReadOnly){
    if(role==='planning'&&(run.planningActivations=(run.planningActivations??0)+1)>(extra.replan&&run.replan?4:3))throw Error('Planning activation limit reached; return a concrete unresolved architecture diagnostic')
    if(!roles.includes(role)||childSignal.aborted)throw Error('invalid or cancelled role')
    await run.refreshKnowledgeCheckout?.()
    childSignal.throwIfAborted()
    if(role==='refactoring'&&(!state?.red?.valid||extra.mode!=='refactor'||run.refactorPermit?.state!==state||run.refactorPermit.red!==state.red||JSON.stringify(extra.writablePaths)!==JSON.stringify(run.refactorPermit.paths)))throw Error('Refactoring requires the active trusted host transaction')
    const readOnly=readOnlyRole(role,extra.mode)
    const taskId=state?.task.id??extra.task?.id??'@root'
    // Before scope registration Testing cannot mutate source. Bind retained discovery to a fresh snapshot.
    const scopePending=role==='testing'&&!!state?.architecturePending&&['RED','test and assess coverage'].includes(extra.mode)
    let before=readOnly||scopePending?fresh([],taskId):null
    const id=randomUUID()
    if((readOnly||scopePending)&&(!before?.available||!before.tree))throw Error(role+' fingerprint unavailable: '+(before?.reason??'no tree'))
    if(role==='planning'&&run.discoverySnapshot)assertUnchanged(run,run.discoverySnapshot,before,'planning project facts')
    if(extra.mode==='plan-coverage'&&run.planningSnapshot)before=await reconcilePlanWorkspace(run,run.planningSnapshot,before,'before plan coverage',previousReadOnly?undefined:{plan:extra.plan,queries:run.planningWorkspaceQueries})
    const qualityRecovery=role==='testing'&&state&&!state.architecturePending&&!frozenTestEvidence(state)?extra.agentRecovery?.qualityRepair:undefined
    const writablePaths=qualityRecovery?state.task.testFiles.filter(p=>qualityRecovery.paths.includes(p)&&/\.cs$/i.test(p)&&!isControlFile(p)&&(!state.testingRepair||state.testingRepair.paths.includes(p))):role==='refactoring'?run.refactorPermit.paths:role==='testing'&&extra.mode==='RED-repair'?state.task.testFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&(!state.testingRepair||state.testingRepair.paths.includes(p))&&(!extra.compileRepair||extra.compileRepair.errors?.some(e=>e.path===p))&&(!extra.qualityIssues||extra.qualityIssues.some(e=>e.path===p))):role==='coding'&&state?.task.tdd?(['scaffold','refactor'].includes(extra.mode)?extra.writablePaths:(state.regressionCodingPaths??state.task.codingFiles).filter(p=>!isControlFile(p))):undefined
    const correcting=role==='planning'&&!!extra.correction
    if(previousReadOnly)assertUnchanged(run,previousReadOnly.snapshot,before,role+' interrupted discovery')
    else if(role==='planning'&&(correcting||extra.agentRecovery)&&run.planningSnapshot)assertUnchanged(run,run.planningSnapshot,before,'planning correction')
    const reusable=role==='planning'&&(correcting||extra.agentRecovery)?run.planningReads??[]:previousReadOnly?.observations??[]
    const compactDiscovery=compactDiscoveryContext(reusable)
    const localAbort=new AbortController(),attemptSignal=AbortSignal.any([childSignal,localAbort.signal])
    let interrupted=null,usage=null,subject=null
    // Temporarily allow repetitive deliberation and tool calls; keep hard budgets and role guards.
    const monitor=createAgentProgress(role,reason=>{interrupted=reason;localAbort.abort(Error(reason))},{detectRepetition:false,textLimit:agentTextLimit,...(role==='planning'?{toolLimit:80,failureLimit:16}:{}),...(extra.mode==='scaffold'?{toolLimit:Math.min(80,Math.max(32,12+6*(writablePaths?.length??0)))}:{})})
    const focusedRepair=!!qualityRecovery||role==='testing'&&extra.mode==='RED-repair'&&(!!extra.qualityIssues||extra.compileRepair?.exactEditsComplete===true)
    if(role==='testing'&&state){state.lastTestingCheck=undefined;state.pendingScaffoldRepair=undefined}
    const a={role,state,run,mode:extra.mode,correcting,focusedRepair,qualityRecovery,stopFocusedRepair:reason=>{interrupted=reason;localAbort.abort(Error(reason))},monitor,attemptSignal,observed:new Set(),receipts:new Map(),discovery:new Set(compactDiscovery.observations.map(x=>planningReadKey(x.name,x.args))),deniedDiscovery:new Set(),planningReads:[...(reusable??[])],writablePaths,startedAt:performance.now(),toolResults:0,discoveryResults:0,discoveryChars:0,checkCalls:0,testCalls:0}
    if(role==='planning'||extra.mode==='plan-coverage')a.workspaceQueries=previousReadOnly||role==='planning'&&(correcting||extra.agentRecovery)&&!Array.isArray(run.planningWorkspaceQueries)?null:[...(role==='planning'&&(correcting||extra.agentRecovery)?run.planningWorkspaceQueries:[])]
    if(previousReadOnly&&['verification','reviewing'].includes(role))for(const row of compactDiscovery.observations)if(row.name==='read'){
      try{a.observed.add(safePath(root,resolve(root,row.args.file_path)))}catch{}
    }
    if(role==='planning'){
      a.authorPlan=createPlanSelfCheck()
      a.authorSnapshot=before
      a.stopAuthor=reason=>localAbort.abort(Error(reason))
    }
    if(role==='verification'&&extra.mode==='test-coverage'&&state){
      const retained=redDiagnostics.get(state)
      if(retained&&retained.evidence===extra.actualRedFailures)a.redDiagnostics=retained.raw
    }
    if(role==='verification'&&extra.mode==='green-diagnosis'&&state&&Array.isArray(extra.actualGreenFailures?.failures)){
      a.redDiagnostics=new Map(extra.actualGreenFailures.failures.map((row,i)=>['F'+(i+1),row]))
    }
    a.reviewKind=compactReviewKind(role,extra.mode)
    a.compactDiagnosis=role==='verification'&&extra.compactDiagnosis===true
    if(role==='refactoring'||a.reviewKind||a.compactDiagnosis){
      a.reviewExtra=extra
      a.reviewOutputGuard=createAuthorOutputGuard({sameLimit:3,totalLimit:5})
      a.stopAuthor=reason=>localAbort.abort(Error(reason))
    }
    if(role==='testing'&&extra.mode!=='RED-contract'){
      a.scopeRejections=createScopeRejectionTracker()
      a.authorChecks=new Map()
      a.authorRevision=0
      a.authorOutputGuard=createAuthorOutputGuard()
      a.testingMetrics={qualityBlocks:0,firstTestCompilation:null,testCompilationAttempts:0,reusedChecks:0,unchangedChecksPrevented:0}
      a.testingCheckProgress=createTestingCheckProgress()
      a.qualityPreflightGuard=createAuthorOutputGuard({sameLimit:3,totalLimit:8})
      a.stopAuthor=reason=>localAbort.abort(Error(reason))
      a.baselineCompileRepair=extra.baselineCompileRepair===true
      a.allowAlreadySatisfied=extra.allowAlreadySatisfied===true
      a.baselineFailures=extra.baseline?.failures??extra.baselineFailures??state?.registrationBaseline?.failures??[]
      a.recoveryFailures=extra.baseline?.recoveryFailures??extra.recoveryFailures??state?.registrationBaseline?.recoveryFailures??[]
      a.baselineRows=extra.baselineFailureRows??state?.registrationBaseline?.baselineFailureRows
    }
    if(role==='coding'&&state?.task.tdd&&['implementation','repair'].includes(extra.mode)){
      a.authorChecks=new Map()
      a.authorRevision=0
      a.codingCheckProgress=createTestingCheckProgress()
    }
    assignments.set(id,a) // reserve before the native child can issue a tool call
    const reviewBudget=outputLimits[role]
    let activation,promptChars=0,schemaChars=0,toolSchemaChars=null,stopReason=null
    const activationEvents=()=>{
      return runtime.agentEvents(subject??runtime.getAgent(id))
    }
    const retainPlanningEvidence=()=>{
      if(role!=='planning')return
      try{
        const events=runtime.agentEvents(subject??runtime.getAgent(id))
        for(const p of rememberPlanningSessionReads(a.planningReads,events))try{a.observed.add(safePath(root,resolve(root,p)))}catch{}
      }catch{}
    }
    let disposal
    let handoffOutcome={status:'blocked',detail:'Agent did not return a validated result'}
    handoffJournal.enter(run.id,{agentId:id,role,taskId:state?.task.id??extra.task?.id??null,objective:state?.task.objective??extra.task?.objective??'',attempt:state?.attempts??null,stage:handoffStage(role,extra),retry:!!extra.agentRecovery||!!extra.correction||!!extra.reviewCorrection,repairAttempt:extra.correction?.attempt??extra.compileRepair?.attempt??extra.repairEvidence?.attempt,diagnosticCodes:extra.correction?.diagnostic?.code?[extra.correction.diagnostic.code]:extra.compileRepair?.errors?.map(e=>e.code),reason:extra.reviewCorrection??extra.correction?.reason??(extra.compileRepair?extra.compileRepair.errors.map(e=>e.code+' '+e.path+':'+e.line+' '+e.message).join('\n'):extra.coverageIssues??(extra.qualityIssues?extra.qualityIssues.map(e=>e.kind+' '+e.path+':'+e.line).join('\n'):extra.repair??extra.reason??extra.mode??''))})
    const cancel=()=>{if(activation&&!disposal){disposal=activation.dispose();void disposal.catch(()=>{})}}
    try{
      const prompt=buildActivationPrompt({role,state,extra,run,root,request,a,writablePaths,correcting,focusedRepair,reusable,compactDiscovery,tdd,confirmedConventions,controlConventions,existingTestHints,extensionFindings})
      promptChars=prompt.length
      const outputSchema=a.reviewKind==='final'?(extra.knowledgeTeaching?learningFinalReviewSchema:compactFinalReviewSchema):a.reviewKind?compactReviewSchema:role==='testing'&&a.authorChecks?authorTestingSchema:schema
      schemaChars=JSON.stringify(outputSchema??null).length
      activation=await runtime.startAgent({childId:id,parent,cwd:root,label:(state?state.task.id+' ':'')+role,role,signal:attemptSignal,prompt,outputSchema,preset:presets[role]===null?undefined:presets[role]??'standard',reasoningEffort:await runtime.reasoningEffort(parent,qualityRecovery||reasoningRecovery(extra.agentRecovery?.reason,extra.agentRecovery?.diagnostic)?'recovery':subagentReasoningEffort,attemptSignal),maxTokens:reviewBudget})
      if(String(activation.childId)!==id)throw Error('native child did not preserve reserved identity')
      attemptSignal.addEventListener('abort',cancel,{once:true})
      if(attemptSignal.aborted)cancel()
      subject=runtime.getAgent(id)
      const result=await activation.result
      stopReason=result.stopReason
      retainPlanningEvidence()
      if(childSignal.aborted)throw Error('cancelled')
      if(a.authorFailure)throw Error(a.authorFailure)
      const stoppage=interrupted?{code:'agent-no-progress',detail:interrupted}:result.stopReason!=='completed'||!result.structured?interruptedAgentError(result,activationEvents()):null
      if(stoppage){
        // Do not restart a RED author just to force failures after its generation
        // budget was exhausted on a currently passing, fully executed suite.
        // This is a blocker, never a coverage attestation or accepted GREEN.
        if(role==='testing'&&['max-tokens','agent-no-progress'].includes(stoppage.code)&&!state?.architecturePending&&testingScopeReady(a)&&a.authorChecks&&!a.sharedPending&&!a.greenCheckRunning&&!a.greenCheckFailed&&!run.teardownFailed){
          const blocked=completedWithoutRed({task:state.task,mode:a.mode,allowAlreadySatisfied:a.allowAlreadySatisfied,receipts:a.authorChecks,baselineCompileRepair:a.baselineCompileRepair,compare:run.book.lib.s.compareFingerprints,fresh:()=>fresh([],taskId),interrupted:true})
          if(blocked){
            run.assertShared?.()
            handoffOutcome={status:'blocked',detail:blocked.structured.detail}
            return {...blocked,observedPaths:[...a.observed],producer:{agentId:id,sessionId:id}}
          }
        }
        const error=Error(role+' failed: '+stoppage.code+': '+stoppage.detail);error.agentStop=stoppage.code;throw error
      }
      if(result.stopReason!=='completed'||!result.structured)throw Error(role+' failed: '+result.stopReason)
      const confirmed=a.authorPlan?a.authorPlan.confirmed(result.structured):null
      let compactReviewed
      if(a.compactDiagnosis){const {error}=compactGreenDiagnosis(extra.task??state.task,extra.actualGreenFailures,{structured:result.structured,observedPaths:[...a.observed]},host.readReviewSource);if(error)throw Error('GREEN diagnosis output rejected: '+error)}
      if(a.reviewKind){
        const adapted=compactReviewHandoff(a.reviewKind,extra,result.structured,[...a.observed])
        if(adapted.issue)throw Error('Review output rejected: '+adapted.issue)
        compactReviewed=adapted.structured
      }
      if(a.sharedPending)throw Error('shared solution mutation not settled at handoff')
      if(a.state?.task.sharedFiles?.length&&['coding','testing'].includes(role)&&result.structured.verdict==='pass'){run.assertShared();checkMembership(state.task,role)}
      if(role==='testing'&&result.structured.verdict==='pass'&&(state?.architecturePending||!testingScopeReady(a)))throw Error('Testing passed without qualified scope and baseline')
      let trustedTesting,noRedCandidate=false
      if(a.authorChecks){
        if(role==='testing'){
          const derived=authorTestingResult(a,result.structured)
          if(derived.reason)throw Error('Testing self-check failed: '+derived.reason)
          trustedTesting=derived.structured;noRedCandidate=derived.noRedCandidate===true
        }else{
          const issue=authorCodingIssue(a,result.structured)
          if(issue)throw Error('Coding self-check failed: '+issue)
        }
      }
      let after=readOnly?fresh([],taskId):null
      if(readOnly&&(!after?.available||!after.tree))throw Error(role+' fingerprint unavailable: '+(after?.reason??'no tree'))
      if(readOnly){
        const queries=extra.mode==='plan-coverage'&&Array.isArray(run.planningWorkspaceQueries)&&Array.isArray(a.workspaceQueries)?[...run.planningWorkspaceQueries,...a.workspaceQueries]:null
        const scope=queries?{plan:extra.plan,queries}:role==='planning'&&Array.isArray(a.workspaceQueries)&&Array.isArray(confirmed?.structured?.tasks)?{plan:confirmed.structured.tasks,queries:a.workspaceQueries}:undefined
        after=scope?await reconcilePlanWorkspace(run,before,after,role,scope):(assertUnchanged(run,before,after,role),after)
        if(extra.mode==='plan-coverage')run.auditedWorkspaceQueries=queries
      }
      if(role==='planning'){
        run.planningSnapshot=after;run.planningReads=a.planningReads;run.planningWorkspaceQueries=a.workspaceQueries
        const prior=extra.correction||extra.agentRecovery?run.planningReferences??[]:[]
        run.planningReferences=[...new Set([...prior,...a.observed].filter(p=>/\.(csproj|props|targets)$/i.test(p)||/(?:^|\/)NuGet\.Config$/i.test(p)))].slice(0,16)
      }
      if(['planning','coding','testing'].includes(role))rememberConventions([...a.observed,...(role==='coding'&&extra.mode==='scaffold'?writablePaths??[]:[])])
      if(role==='reviewing'&&result.structured.verdict==='pass'&&!extra.changes.paths.every(p=>a.observed.has(p)))throw Error('review did not inspect every changed planned file')
      if(role==='refactoring'&&result.structured.verdict==='pass'){
        const issue=refactorInspectionIssue(writablePaths,a.observed)
        if(issue)throw Error(issue)
      }
      handoffOutcome={status:['verification','reviewing'].includes(role)||role==='refactoring'&&result.structured.verdict==='pass'?'validating':result.structured.verdict??'completed',detail:result.structured.detail??'Structured plan received'}
      if(handoffOutcome.status==='validating')handoffOutcome.detail='Agent response received; host acceptance pending. '+handoffOutcome.detail
      if(trustedTesting?.verdict==='blocked'&&result.structured.verdict==='pass')handoffOutcome={status:'blocked',detail:trustedTesting.detail}
      if(role==='testing'&&extra.compileRepair&&result.structured.verdict==='pass')handoffOutcome={status:'completed',detail:'Agent edit completed; compiler verification pending (not a verified pass)'}
      const structured=confirmed?confirmed.structured:trustedTesting??compactReviewed??result.structured
      return {structured,...(noRedCandidate?{noRedCandidate:true}:{}),...(a.reviewKind==='final'&&extra.knowledgeTeaching?{knowledgeSuggestions:result.structured.learning}:{}),...(confirmed?{authorDraft:confirmed.draft}:{}),observedPaths:[...a.observed],fingerprint:after,producer:{agentId:id,sessionId:id}}
    }catch(error){
      if(error?.cleanupUnconfirmed){run.teardownFailed=true;run.teardownReason=String(error).slice(0,2000);run.abort.abort(error)}
      retainPlanningEvidence()
      if(a.authorFailure&&!childSignal.aborted){error=Error(a.authorFailure);if(a.invalidOutput)error.agentStop='invalid-structured-output';else if(a.qualityPreflightExhausted)error.agentStop='agent-no-progress'}
      else if(interrupted&&!childSignal.aborted&&!error.agentStop){const stopped=Error(role+' failed: agent-no-progress: '+interrupted);stopped.agentStop='agent-no-progress';error=stopped}
      if(error.agentStop&&a.lastQualityCriterion)error.qualityCriterion=a.lastQualityCriterion
      if(error.agentStop&&(readOnly||scopePending&&state?.architecturePending)){error.readOnlySnapshot=before;if(role==='planning'){error.planningReads=a.planningReads;error.planningReferences=[...a.observed].filter(p=>/\.(csproj|props|targets)$/i.test(p)).slice(0,16)}else if(['verification','reviewing','testing'].includes(role))error.reviewReads=a.planningReads}
      handoffOutcome={status:childSignal.aborted?'cancelled':'blocked',detail:String(error)}
      throw error
    }finally{
      monitor.dispose()
      attemptSignal.removeEventListener('abort',cancel)
      try{
        const events=activationEvents()
        usage=agentUsage(events)
        const tools=events.findLast(event=>event.type==='request/header')?.data?.header?.tools
        if(Array.isArray(tools))toolSchemaChars=JSON.stringify(tools).length
      }catch{}
      let nativeStats
      try{nativeStats=runtime.agentStats?.(subject??runtime.getAgent(id))}catch{} // diagnostic only; never a recovery or acceptance input
      onUsage?.(usage)
      try{if(activation)await(disposal??activation.dispose());if(interrupted&&!activation)throw Error('interrupted activation did not return a disposable handle')}catch(error){run.teardownFailed=true;handoffOutcome={status:'blocked',detail:'Agent cleanup failed: '+String(error)};throw error}finally{assignments.delete(id);handoffJournal.leave(run.id,id,{...handoffOutcome,usage});console.error('[harness-dsh-agent] '+JSON.stringify({runId:run.id,agentId:id,role,taskId:state?.task.id??null,mode:a.mode??null,status:handoffOutcome.status,stopReason:monitor.stats().stopReason??stopReason,retry:!!(extra.agentRecovery||extra.correction||extra.reviewCorrection),elapsedMs:Math.round(performance.now()-a.startedAt),toolResults:a.toolResults,discoveryResults:a.discoveryResults,discoveryChars:a.discoveryChars,outputLimit:reviewBudget,promptChars,schemaChars,toolSchemaChars,authorSelfCheck:a.authorPlan?.stats(),retainedDiscovery:a.role==='planning'?a.planningReads.length:undefined,reusedDiscovery:a.role==='planning'?reusable.length:undefined,auditProtocolRejects:a.auditProtocolRejects,testingSelfChecks:a.authorChecks?[...a.authorChecks.keys()]:undefined,testingMetrics:a.testingMetrics?{...a.testingMetrics,outputRejections:a.authorOutputGuard.stats().total}:undefined,stream:monitor.stats(),usage,nativeStats}))}
    }
  }
}
