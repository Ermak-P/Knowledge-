import {createAgentActivation} from './agent-activation.ts'
import {createActivationRecovery} from './activation-recovery.ts'
import {suspectedFrozenOracleFindings} from '../testing/test-quality.ts'
import type {EngineeringRuntime} from '../../contracts/engineering-runtime.ts'
import {registerEngineeringTools} from './engineering-tools.ts'
import {installEngineeringObservers} from './engineering-observers.ts'
import {installEngineeringGuard} from './engineering-guard.ts'
import {createSharedRegistration} from './shared-registration.ts'
import {createAuthorValidation} from './author-validation.ts'
import {createDiscoveryService,initializeProjectFacts} from './project-discovery-service.ts'
import {createCheckReceipt} from '../../contracts/execution-contract.ts'
import {createRunFingerprintService} from '../workspace/run-fingerprint-service.ts'
import {createRootRouting} from './root-routing.ts'
import {createControlledCheckService} from './controlled-check-service.ts'
import {resolveEngineeringConfig} from './config.ts'
import {assertEngineeringRuntime,defineTool} from '../../contracts/engineering-runtime.ts'
import {authorizeWorkspaceWrite} from '../workspace/workspace-write-policy.ts'
import {roles,commandTool,canReadRedDiagnostic,planTool,canExpandTesting,testingTaskView,testingScopeTool,canRegisterTesting,testingScopeReady,readOnlyToolNames,planAuditToolAllowed,canCheck,reserveCodingCheck,refactorInspectionIssue,refactorWriteAuthorized,frozenTestPath,frozenRegistrationInput,formatHarnessSummary} from './role-policy.ts'
export {testingTaskView,testingScopeTool,canRegisterTesting,testingScopeReady,readOnlyToolNames,planAuditToolAllowed,canCheck,reserveCodingCheck,refactorInspectionIssue,refactorWriteAuthorized,frozenTestPath,frozenRegistrationInput,formatHarnessSummary} from './role-policy.ts'
import {rolePrompt,testAssertionGuidance} from './role-prompts.ts'
export {rolePrompt,testAssertionGuidance} from './role-prompts.ts'
// Production composition. No mock fallback is imported by this module.
import {createScaffoldTransaction} from '../workspace/scaffold-transaction.ts'
import { createCheckEvidence } from '../evidence/check-evidence.ts'
import { randomUUID, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { realpathSync, existsSync, statSync, readFileSync, lstatSync } from 'node:fs'
import { resolve, relative, isAbsolute, sep } from 'node:path'
import {runEngineering} from './lifecycle.ts'
import {EvidenceBook} from '../evidence/evidence-book.ts'
import {validateFormalPlan,deduplicateIdenticalTasks} from '../planning/plan-validator.ts'
import {validateArchitecture,materializeExecutionTask,provisionalProductionTask,needsTestingScope} from '../planning/architecture-plan.ts'
import {registrationProjects,missingSolutionProjects} from '../../dotnet/discovery/shared-solution.ts'
import {nunitAuthorGuidance,recordTestingAudit} from '../testing/testing-author-policy.ts'
import { safePath, discoverProjects, validateTaskPaths, hashFiles, runCheck, isTestPath, isControlFile, controlFiles, plannedTestProjects, gitContainsPath, createTrxParser, scopedCompileRepair, gitFiles, fingerprintedWorkspacePaths, normalizeTentativePlan, productionProjectsForTask } from '../../dotnet/index.ts'
import { tddController, greenFailure } from '../testing/tdd.ts'
import {newPublicClassIssues,publicApiFacts} from '../../dotnet/compiler/compile-routing.ts'
import {redCauseIssues} from '../testing/red-cause-policy.ts'
import { acquireWorkspaceLock } from '../workspace/workspace-lock.ts'
import {openTddStore} from '../testing/tdd-checkpoint-store.ts'
import {frozenProposalMode,prepareFrozenTestProposal} from '../testing/repair-proposal.ts'
import {diagnosedRepairPaths} from '../testing/repair-scope.ts'
import {verifyObservedInputs} from '../../dotnet/compiler/observed-input-seal.ts'
import {handoffJournal} from '../ui/handoff-state.ts'
import {missingScaffoldPaths,missingScaffoldTypeRoute,conflictScope,scopeExpansionIssue,plannedScaffoldClassIssue,automaticTestingProposal,autoProjectReferenceIssue} from './pre-red-coordination.ts'
import {extensionTestFindings} from '../testing/extension-quality.ts'
import {isResumeRequest,recoverOriginalRequest} from './resume-contract.ts'
import {continuation,planApprovalResponse,cleanPlanningContext} from '../planning/planning-boundary.ts'
import { blockedResult } from '../recovery/run-failure.ts'
import {createRecoveryPolicy} from '../recovery/recovery-policy.ts'
import {applyKnownProjectFacts,existingTestFactTargets,verifiedTestIdentity,testIdentityDiagnostic} from '../../dotnet/discovery/project-facts.ts'

import {userBasis,object,resultForCapture,diagnostic} from './host-protocol.ts'
export {knowledgeTimeout} from './host-protocol.ts'
export function mountEngineeringCore(runtime:EngineeringRuntime,config,libs,xml){
  assertEngineeringRuntime(runtime)
  const sessionId=agent=>runtime.sessionId(agent)
  const basisFor=agent=>userBasis(runtime.sessionEvents(agent),sessionId(agent))
  for(const role of roles)rolePrompt(role)
  const {root,checkEvidenceBase,checkpointBase,checkpointLimits,semanticAnalyzer,nativeTaskAssembly,recoveryConfig,maxAttempts,fingerprintStrategy,budgetMs,recoveryBudgetMs,timeoutMs,knowledgeReadTimeoutMs,outputLimits,agentTextLimit,trustedReads,presets,subagentReasoningEffort,approval,tddMode}=resolveEngineeringConfig(config)
  const s=libs.s
  const runs=new Map(),assignments=new Map(),seenTurns=new Map(),pendingPlans=new Map(),blockedTurns=new Map()
  const fingerprints=createRunFingerprintService({root,s,runs,budgetMs,recoveryBudgetMs,fingerprintStrategy,config})
  const {fresh,fingerprintDiagnostic,assertUnchanged}=fingerprints
  const own=agent=>runtime.owns(agent)
  // Native hosts and Windows fixtures can report a short-name, junction
  // or alternate-volume spelling of the already approved working directory.
  // Resolve the working directory itself before resolving tool-relative paths.
  // Never canonicalize an untrusted tool argument through a symlink.
  const cwdOf=agent=>{
    const cwd=runtime.cwd(agent)
    if(typeof cwd!=='string')return cwd
    try{return realpathSync.native(cwd)}catch{return cwd}
  }
  const inProject=(agent)=>{
    const cwd=cwdOf(agent)
    if(typeof cwd!=='string')return false
    let path=resolve(cwd)
    try{path=realpathSync.native(path)}catch{}
    const rel=relative(root,path)
    return rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel)
  }
  const isRoot=(agent)=>own(agent)&&inProject(agent)&&runtime.isRoot(agent)
  const blockedThisTurn=agent=>{const sid=sessionId(agent);if(!blockedTurns.has(sid))return false;try{return blockedTurns.get(sid)===basisFor(agent).seq}catch{return true}}
  const assignment=(agent)=>own(agent)?assignments.get(sessionId(agent)):undefined
  const routing=createRootRouting({runtime,sessionId,isRoot})
  const {hideRootAgentTools,maskTerminalRoot}=routing
  const scoped=(agent)=>inProject(agent)||!!assignment(agent)
  const log=(run,p)=>console.log('[harness-dsh] '+JSON.stringify({runId:run.id,taskId:p.taskId,phase:p.phase,detail:p.detail?.slice(0,1000)}))
  const deny=reason=>'harness-dsh: '+reason
  const {checkWithRecoveryBudget,failProcessCleanup}=createControlledCheckService({runtime,root,fresh,s,xml,timeoutMs})
  const allowedWrite=(a,agent,args,hostRegistration=false)=>authorizeWorkspaceWrite(root,a,()=>cwdOf(agent),args,hostRegistration)
  runtime.setWriteAuthorizer((agent,args)=>{
    const a=assignment(agent)
    if(!a||!allowedWrite(a,agent,args))throw Error('write authorization lost before filesystem mutation')
    a.run.lock.assertOwned()
  })
  const {readShared,sharedText,checkMembership,proposedSharedWrite,referenceIssues,autoRegisterShared}=createSharedRegistration({root,allowedWrite,log})
  const {stopAuthor,rejectTestingOutput,rejectReviewOutput,authorCodingIssue,authorTestingResult}=createAuthorValidation({s,fresh})
  installEngineeringGuard({runtime,assignment,hideRootAgentTools,trustedReads,scoped,own,deny,isRoot,blockedThisTurn,root,cwdOf,runs,basisFor,seenTurns,sessionId,pendingPlans,stopAuthor,rejectReviewOutput,rejectTestingOutput,authorTestingResult,authorCodingIssue,checkMembership,allowedWrite,proposedSharedWrite})
  installEngineeringObservers({runtime,assignment,knowledgeReadTimeoutMs,log,rejectReviewOutput,rejectTestingOutput,readShared,root,cwdOf,sessionId})
  registerEngineeringTools({runtime,assignment,stopAuthor,referenceIssues,autoRegisterShared,checkMembership,root,checkWithRecoveryBudget})
  runtime.registerTool(defineTool('harness_run',"FIRST AND ONLY TOOL for direct software changes. Call with {} immediately; Planning owns discovery. After it returns, report the authoritative Host result and stop; no further tools or speculation. For approval or clarification present the returned plan/questions and exact continuation commands. On direct RESUME, recover the original blocked task from this session. For completed or blocked report hostSummary, exact status and reason. A DSH turn ending does not prove engineering success. Read-only questions need not call this tool.",object(),async(_args,exec)=>{
    const parent=exec.agent
    if(!isRoot(parent)||runs.size)throw Error('a managed root agent and exclusive workspace are required')
    const current=basisFor(parent)
    const sid=sessionId(parent), pending=pendingPlans.get(sid)
    const seq=current.seq
    if(seenTurns.get(sid)===seq)throw Error('this user request already started a Harness run; a new user request is required')
    const decision=continuation(pending,current.request)
    if(decision.action==='waiting'||decision.action==='invalid'){
      seenTurns.set(sid,seq);maskTerminalRoot(parent)
      return JSON.stringify({...(pending?.kind==='approval'?planApprovalResponse(pending):{status:pending?'awaiting_clarification':'blocked',...(pending?{questions:pending.questions,answerCommand:'ANSWER '+pending.token+' <answers>',cancelCommand:'CANCEL '+pending.token}: {})}),reason:'No valid continuation command; pending plan unchanged',...(pending?{continuationToken:pending.token}: {})})
    }
    if(decision.action==='cancel'){
      seenTurns.set(sid,seq);pendingPlans.delete(sid);maskTerminalRoot(parent)
      return JSON.stringify({status:'cancelled',reason:'User cancelled pending plan'})
    }
    const approved=decision.action==='approve'
    const resumed=!pending&&isResumeRequest(current.request)?recoverOriginalRequest(runtime.sessionEvents(parent),seq,sid):null
    if(resumed?.reason){seenTurns.set(sid,seq);blockedTurns.set(sid,seq);maskTerminalRoot(parent);return JSON.stringify(blockedResult(randomUUID(),'resume-contract',resumed.reason))}
    const request=pending?(approved?pending.request:pending.request+'\nUser follow-up: '+decision.text):resumed?.request??current.request
    const basis=pending?[...pending.basis,...current.basis]:resumed?[...resumed.basis,...current.basis]:current.basis
    const requireApproval=approval==='always'||(approval==='on-request'&&(pending?.requireApproval||pending?.kind==='approval'||/^PLAN APPROVAL:/i.test(request)||/approve|approval|утвержд|согласован|покажи.*план/i.test(request)))
    seenTurns.set(sid,seq)
    const runId=randomUUID(),runStartedAt=performance.now()
    handoffJournal.start({runId,sessionId:sessionId(parent),workspace:root})
    let lock
    try{lock=acquireWorkspaceLock(root)}catch(error){
      blockedTurns.set(sid,seq);maskTerminalRoot(parent)
      const result=blockedResult(runId,'workspace-lock',error)
      handoffJournal.phase(runId,{phase:'workspace-lock',detail:result.reason})
      handoffJournal.finish(runId,'blocked',result.reason,result)
      return JSON.stringify(result)
    }
    if(pending)pendingPlans.delete(sid) // consume the old token before any new work
    let run,displayResult
    try{
    seenTurns.set(sessionId(parent),seq)
    const abort=new AbortController()
    const signal=AbortSignal.any([exec.signal,abort.signal])
    const projectPaths=discoverProjects(root)
    const retainedEvidence=createCheckEvidence(checkEvidenceBase)
    const tddStore=checkpointBase?openTddStore(resolve(checkpointBase,'harness-tdd-'+createHash('sha256').update(root).digest('hex').slice(0,32)),lock.assertOwned,checkpointLimits):null
    const unfinished=tddStore?.pendingRepairs(root)[0]
    if(unfinished)throw Error('unfinished controlled test repair for '+unfinished.taskId+'; preserve and inspect '+unfinished.directory+(unfinished.reason?' ('+unfinished.reason+')':''))
    run={id:runId,parent,abort,signal,lock,checks:new Set(),checkReceipts:new Map(),failedCodingChecks:new Set(),scaffoldTransactions:new Map(),teardownFailed:false,fingerprintCount:0,fingerprintMs:0,phase:'setup',planValidationCalls:0,planValidationRejected:0,planValidationCodes:Object.create(null),book:new EvidenceBook(libs,()=>fresh()),retainedEvidence,projectPaths,testProjects:projectPaths.filter(p=>/Tests\.csproj$/i.test(p)),approvedControls:new Set(approved?pending.controlFiles??[]:resumed?.plan?controlFiles(resumed.plan):[])}
    const recoveryRuntime={signal,onEvent:event=>{console.log('[harness-dsh-recovery] '+JSON.stringify({runId:run.id,...event}));handoffJournal.diagnostic(run.id,{kind:'recovery',taskId:event.taskId,phase:event.phase,type:event.event??event.type,role:event.role,status:event.outcome,detail:[event.type,event.kind,event.stage,event.reason].filter(v=>typeof v==='string').join(' · ')})}}
    run.recovery=pending?.recovery??createRecoveryPolicy(recoveryConfig,{clock:()=>performance.now()})
    run.recovery.bindRuntime(recoveryRuntime)
    fingerprints.bind(run)
    runs.set(run.id,run)
    if(retainedEvidence)log(run,{phase:'check-evidence-directory',detail:retainedEvidence.directory})
    hideRootAgentTools(parent)
    const baseline=new Map()
    run.sharedSeals=new Map()
    run.assertShared=()=>{
      lock.assertOwned()
      for(const [path,expected] of run.sharedSeals)if(!expected.equals(readShared(path)))throw Error('shared solution changed outside a verified registration: '+path)
    }
    const {existingTestHints,extensionFindings,rememberConventions,controlConventions,confirmedConventions}=createDiscoveryService({root,run,readReviewSource:path=>host.readReviewSource(path)})
    run.phase='sandbox-preflight'
    const preflight=await runtime.preflight(parent,root,signal)
    log(run,{phase:'sandbox-preflight',detail:JSON.stringify(preflight)})
    const observedHostCheck=async(state,c,checkSignal,reuse)=>{
      const value=await checkWithRecoveryBudget(run,parent,state,c,checkSignal,reuse)
      if(value.outcome!=='pass'||value.cleanupIncomplete)handoffJournal.diagnostic(run.id,{kind:'check',taskId:state.task.id,phase:run.phase,criterion:c.id,check:value,detail:'Host-controlled check; RED may be expected before implementation'})
      return value
    }
    const checkRaw=(state,c,checkSignal)=>observedHostCheck(state,c,checkSignal)
    const checkCurrent=(state,c,checkSignal)=>observedHostCheck(state,c,checkSignal,run.checkReceipts.get(state)?.get(c.id))
    const {qualifiedProjectFacts,evaluateProjectFact}=await initializeProjectFacts({run,approved,pending,config,request,root,parent,runtime,signal,s,xml,timeoutMs,fresh,assertUnchanged,log,failProcessCleanup})
    const captureTrusted=async(state,c,value)=>{
      await run.book.capture({taskId:state.task.id,role:'host',agentId:'harness:'+run.id,sessionId:sessionId(parent)},{callId:randomUUID(),name:commandTool,arguments:{criterion_id:c.id},isError:false,value:resultForCapture(value)})
      log(run,{taskId:state.task.id,phase:'check:'+c.kind,detail:JSON.stringify(diagnostic(value))})
      return value
    }
    const semanticCheck=config.experimentalSemanticCompilation===true?async(state,criterion,checkSignal,phase='red')=>{
      host.progress({phase:'semantic-compilation',taskId:state.task.id,detail:'Project-configured compiler and analyzers (experimental)'})
      const paths=state.task.testFiles.filter(p=>/\.cs$/i.test(p)&&existsSync(resolve(root,p)))
      const started=performance.now()
      const compiled=await checkRaw(state,{id:'semantic-compilation',kind:'build',target:criterion.target,semanticAnalysis:true,...(config.experimentalEvaluatedGraph===true?{evaluatedGraph:true,nativeTaskAssembly}:{}),...(config.experimentalCompilerProvenance===true?{compilerProvenance:true}:{}),...(semanticAnalyzer&&paths.length?{semanticFacts:{analyzer:semanticAnalyzer,paths}}:{})},checkSignal)
      if(config.experimentalCompilerProvenance===true)log(run,{taskId:state.task.id,phase:'compiler-provenance',detail:JSON.stringify({outcome:compiled.outcome,elapsedMs:Math.round(performance.now()-started),observation:compiled.semanticCompilation?.compilerProvenance})})
      host.progress({phase:phase+'-verification',taskId:state.task.id,detail:compiled.summary})
      return compiled
    }:undefined
    const redDiagnostics=new WeakMap()
    const tdd=tddController(root,run.testProjects,checkRaw,fresh,s.compareFingerprints,semanticCheck,{
      redCausePolicy:(rows,task)=>redCauseIssues(rows,task,path=>run.readAuthorSource(path)),
      verifyShared:()=>run.assertShared(),compileIsolation:state=>productionProjectsForTask(state.task,run.projectPaths,run.testProjects),
      otherTasks:state=>[...run.book.tasks.values()].filter(task=>task!==state),testRoots:()=>run.approvedTestRoots??[],
      additiveSolutions:()=>[...(run.additiveSolutions??[])],retainRedDiagnostics:(state,evidence,raw)=>redDiagnostics.set(state,{evidence,raw})
    })
    run.authorTestQuality=state=>tdd.quality(state)
    run.suspectedFrozenOracleFindings=state=>suspectedFrozenOracleFindings(tdd.quality(state))
    const greenCheck=async(state,red,checkSignal,runner=checkCurrent)=>{
      const g=await tdd.green(state,red,checkSignal,runner)
      // A raw test pass is not acceptance if the frozen TDD inventory or
      // command changed. Never capture that raw pass as usable evidence.
      if(g.run||g.status==='blocked')await captureTrusted(state,state.task.criteria.find(c=>c.kind==='test'),g.status==='blocked'?{kind:'test',exitCode:null,fingerprint:{available:false,tree:null},...g.run,outcome:'unverified',summary:g.reason}:g.run)
      if(g.failure)console.log('[harness-dsh-green-failure] '+JSON.stringify({runId:run.id,taskId:state.task.id,...g.failure}))
      if(g.status!=='pass')handoffJournal.diagnostic(run.id,{kind:'green-verdict',taskId:state.task.id,phase:run.phase,status:g.status,detail:g.reason,check:g.failure??g.run})
      return g
    }
    const host={
      preparePlan:raw=>applyKnownProjectFacts(raw,run.discoveredFacts),
      async validateDraft(raw,plannedFingerprint,qualifyTestIdentity=false){
        if(raw?.tasks?.length&&raw.tasks.every(t=>t.architectureOnly===true))return run.validateArchitecture(raw,true)
        const draft=run.validatePlanningDraft(raw,true)
        if(!draft.valid||draft.clarification)return draft
        // Normal development evaluates the exact existing test targets,
        // even when broad advisory discovery is disabled.
        {
          const targets=existingTestFactTargets(draft.plan,run.projectPaths)
          if(targets.length>16)throw Error('too many existing test projects for bounded plan qualification')
          const diagnostics=[]
          const snapshot=()=>{
            const now=fresh()
            if(plannedFingerprint)assertUnchanged(run,plannedFingerprint,now,'selected test project facts')
            return now
          }
          for(const target of targets){
            let fact=run.discoveredFacts.find(f=>f.project===target)
            if(qualifyTestIdentity){
              // Advisory facts may predate restore or a source change. Only a
              // current qualification result may be reused, never a stale hint.
              const current=snapshot(),saved=qualifiedProjectFacts.get(target)
              if(saved&&s.compareFingerprints(saved.fingerprint,current)==='same')fact=saved.facts
              else{
                let initial=current
                const result=await evaluateProjectFact(target,()=>{if(initial){const value=initial;initial=null;return value}return snapshot()},true)
                if(result.outcome!=='pass')throw Error('MSBuild selected test project facts unavailable for '+target+': '+result.summary)
                fact=result.facts;qualifiedProjectFacts.set(target,result)
              }
            }else if(!fact){
              const result=await evaluateProjectFact(target,snapshot,false)
              if(result.outcome!=='pass')throw Error('MSBuild selected test project facts unavailable for '+target+': '+result.summary)
              fact=result.facts
            }
            if(!verifiedTestIdentity(fact))diagnostics.push({code:'PLAN_TEST_PROJECT_IDENTITY',path:target,reason:'PLAN_TEST_PROJECT_IDENTITY at '+target+': evaluated MSBuild IsTestProject is not true for every target framework'+(qualifyTestIdentity?' after qualification (including restore when indicated)':'')+'; '+JSON.stringify(testIdentityDiagnostic(fact)).slice(0,2000)})
            else{
              const actual=[...new Set(fact.variants.flatMap(v=>v.testFrameworks??[]))]
              for(const task of draft.plan.filter(t=>t.criteria.some(c=>c.kind==='test'&&c.target===target)))if(task.testFramework&&(!fact.variants.every(v=>v.testFrameworks?.length===1&&v.testFrameworks[0]===task.testFramework)))diagnostics.push({code:'TEST_FRAMEWORK',path:target,reason:'Existing test project framework is '+(actual.join(', ')||'unverified')+'; current authoring requires '+task.testFramework+'. Preserve the existing project; do not migrate implicitly.'})
            }
          }
          if(diagnostics.length)return {valid:false,diagnostics}
        }
        return run.validatePlanningDraft(raw,false)
      },
      recordCompileRepairOutcome:(state,result,outcome)=>handoffJournal.verifyCompileRepair(run.id,result.producer?.agentId,state.task.id,outcome),
      assertSupportedJsonSchema:libs.schemaValidator,
      planReady:plan=>handoffJournal.planReady(run.id,plan),
      settleReview:(result,status,detail)=>handoffJournal.settleReview(run.id,result?.producer?.agentId,{status,detail}),
      recoveryPolicy:run.recovery,
      progress:p=>{run.phase=p.phase;handoffJournal.phase(run.id,p);if(p.detail&&/repair|failure|blocked|correction|diagnos|rollback|rejected|validation|no-change/i.test(p.phase))handoffJournal.diagnostic(run.id,{kind:'host-phase',...p});log(run,p)},
      async planningDecision(raw,plan,plannedFingerprint){
        if(signal.aborted)throw Error('cancelled')
        const questions=raw.questions??[]
        if(questions.length){
          const token=randomUUID()
          pendingPlans.set(sid,{kind:'clarification',request,basis,token,requireApproval,questions,recovery:run.recovery})
          return {status:'awaiting_clarification',questions,answerCommand:'ANSWER '+token+' <answers>',cancelCommand:'CANCEL '+token}
        }
        if(approved)return null
        const protectedFiles=controlFiles(plan)
        if(approval!=='auto'&&(requireApproval||protectedFiles.length)){
          const token=randomUUID(),snapshot=plannedFingerprint
          if(!snapshot?.available||!snapshot.tree)throw Error('cannot establish proposed plan freshness')
          pendingPlans.set(sid,{kind:'approval',request,basis,plan,token,snapshot,discoveredFacts:[...run.discoveredFacts],requireApproval:true,controlFiles:protectedFiles,recovery:run.recovery})
          return planApprovalResponse(pendingPlans.get(sid))
        }
        // Automatic acceptance is not unrestricted permission: only the
        // exact audited plan's controls, on its unchanged workspace, qualify.
        lock.assertOwned()
        if(!plannedFingerprint?.available||!plannedFingerprint.tree)throw Error('cannot establish proposed plan freshness')
        const now=fresh()
        if(!now?.available||!now.tree)throw Error('cannot establish automatic plan acceptance freshness')
        assertUnchanged(run,plannedFingerprint,now,'automatically accepted plan')
        run.approvedArchitectureSnapshot=now
        run.approvedControls=new Set(protectedFiles)
        log(run,{phase:'plan-auto-accepted',detail:JSON.stringify({mode:approval,protectedFiles,tddTasks:plan.filter(t=>t.tdd).map(t=>t.id)})})
        return null
      },
      async resumePlan(){
        if(resumed?.plan){
          const now=fresh();if(!now?.available||!now.tree)throw Error('resume workspace fingerprint unavailable')
          run.approvedArchitectureSnapshot=now
          log(run,{phase:'resume-contract',detail:'Original audited architecture restored from direct user event '+resumed.originalSeq+'; all current evidence must be revalidated'})
          return resumed.plan
        }
        if(!approved)return null
        const now=fresh();assertUnchanged(run,pending.snapshot,now,'approved plan')
        run.approvedArchitectureSnapshot=now
        return pending.plan
      },
      async acceptPlan(plan){
        run.classVisibilityBaseline??=new Map()
        for(const path of new Set(plan.flatMap(t=>t.codingFiles).filter(p=>/\.cs$/i.test(p)))){
          if(run.classVisibilityBaseline.has(path))continue
          try{run.classVisibilityBaseline.set(path,existsSync(resolve(root,path))?host.readReviewSource(path):null)}catch{run.classVisibilityBaseline.set(path,undefined)}
        }
        if(plan.every(t=>t.architectureOnly===true))return
        run.testProjects.push(...plannedTestProjects(plan).filter(p=>!run.testProjects.includes(p)))
        for(const path of new Set(plan.flatMap(t=>t.sharedFiles??[])))if(!run.sharedSeals.has(path))run.sharedSeals.set(path,readShared(path))
        for(const p of new Set(plan.flatMap(t=>t.codingFiles.concat(t.testFiles,t.sharedFiles??[]))))if(!baseline.has(p))baseline.set(p,hashFiles(root,[p]))
      },
      async autoRegisterTesting(state,checkSignal){
        if(!state.architecturePending)return null
        const task=state.architecturePending,hints=existingTestHints(task)
        const proposal=automaticTestingProposal(task,run.projectPaths,hints,productionProjectsForTask(task,run.projectPaths,run.testProjects),{resumed:!!resumed})
        if(!proposal)return null
        const result=await run.registerTesting(state,proposal,checkSignal,true)
        log(run,{taskId:task.id,phase:'testing-auto-scope',detail:result.valid?'Host qualified '+result.task.testFiles.length+' exact test files in '+proposal.testTarget:JSON.stringify(result.diagnostics).slice(0,2000)})
        return result.valid?result:null
      },
      async prepareExecutionTask(task,proposal,previous,architecture,snapshot){
        const hints=existingTestHints(task)
        // Recovery may reuse the exact discovered files of the explicitly selected existing project.
        // All normal ownership, project-layout, evaluated-identity and preflight gates still run.
        const matched=hints.find(x=>x.project===proposal?.testTarget)
        if(resumed&&matched&&Array.isArray(proposal.testFiles)&&!proposal.testFiles.length)proposal={...proposal,testFiles:matched.sources}
        const augmented=conflictScope(task,proposal,hints,path=>extensionFindings(task,path))
        proposal=augmented.proposal
        const selected=materializeExecutionTask(task,proposal,{productionTargets:productionProjectsForTask(task,run.projectPaths,run.testProjects),requireRequirements:true,isNewTestTarget:p=>{try{return safePath(root,resolve(root,p))===p&&!existsSync(resolve(root,p))&&!gitContainsPath(root,p)}catch{return false}}})
        if(!selected.valid)return selected
        const frozen=selected.task.testFiles.find(p=>frozenTestPath(run.book.tasks.values(),p))
        if(frozen)return {valid:false,diagnostics:[{code:'TEST_SCOPE',path:frozen,reason:'Test source belongs to an earlier frozen RED; cannot expand scope'}]}
        const candidate=[...previous,selected.task]
        // Reject cross-task production/test ownership before granting writes.
        const overlaps=architecture.filter(t=>t.id!==task.id).flatMap(t=>t.codingFiles).filter(p=>selected.task.testFiles.some(x=>x.toLowerCase()===p.toLowerCase()))
        if(overlaps.length)return {valid:false,diagnostics:[{code:'TEST_SCOPE',path:task.id,reason:'test files overlap another task production scope: '+overlaps.join(', ')}]}
        const target=selected.task.criteria.find(c=>c.kind==='test')?.target
        if(target){
          const frozenOwner=[...run.book.tasks.values()].find(s=>s.red?.valid&&s.task.criteria.some(c=>c.kind==='test'&&c.target.toLowerCase()===target.toLowerCase()))
          if(frozenOwner)return {valid:false,diagnostics:[{code:'TEST_PROJECT_FROZEN',path:target,reason:'Test project already has a frozen RED for '+frozenOwner.task.id+'; select a separate project in the approved test scope.'}]}
          const dir=p=>p.toLowerCase().split('/').slice(0,-1).join('/'),selectedDir=dir(target)
          const colliding=run.projectPaths.filter(p=>p.toLowerCase()!==target.toLowerCase()).find(p=>{const other=dir(p);return !other||!selectedDir||other===selectedDir||other.startsWith(selectedDir+'/')||selectedDir.startsWith(other+'/')})
          if(colliding)return {valid:false,diagnostics:[{code:'TEST_PROJECT_LAYOUT',path:target,reason:'selected test project directory overlaps another existing project: '+colliding}]}
        }
        const checked=await host.validateDraft({tasks:candidate},snapshot,true)
        return checked.valid?{valid:true,task:checked.plan.at(-1),diagnostics:[],extensionFindings:augmented.findings}:checked
      },
      async beginArchitectureExecution(architecture){
        const snapshot=run.approvedArchitectureSnapshot??run.planningSnapshot
        if(!snapshot?.available||!snapshot.tree)throw Error('approved architectural snapshot unavailable')
        assertUnchanged(run,snapshot,fresh(),'approved architecture before execution')
        run.architectureTasks=architecture
        if(architecture.length>1)run.approvedTestRoots=[...new Set(architecture.flatMap(task=>task.testRoots))]
        const firstTdd=architecture.findIndex(task=>task.tdd)
        run.additiveSolutions=new Set(firstTdd<0?[]:architecture.slice(firstTdd+1).flatMap(task=>task.sharedFiles))
        const provisional=[]
        for(const task of architecture){
          if(needsTestingScope(task))provisional.push(provisionalProductionTask(task,productionProjectsForTask(task,run.projectPaths,run.testProjects)))
          else{
            const selected=materializeExecutionTask(task,null,{requireRequirements:true})
            if(!selected.valid)throw Error('non-test execution contract invalid: '+JSON.stringify(selected.diagnostics))
            const checked=await host.validateDraft({tasks:[selected.task]},snapshot)
            if(!checked.valid)throw Error('non-test execution contract invalid: '+JSON.stringify(checked.diagnostics))
            provisional.push(checked.plan[0])
          }
        }
        assertUnchanged(run,snapshot,fresh(),'approved architecture after production qualification')
        await host.acceptPlan(provisional)
        return provisional
      },
      async preflightPlan(plan){
        const result=await runtime.preflight(parent,root,signal,plan)
        log(run,{phase:'sandbox-plan-preflight',detail:JSON.stringify(result)})
      },
      async check(state,c,checkSignal){
        if(state.red&&c.kind==='test'){
          const g=await greenCheck(state,state.red,checkSignal)
          return {...g.run,outcome:g.status==='blocked'?'unverified':g.status,reason:g.reason,...(g.failure?{failure:g.failure}:{})}
        }
        return captureTrusted(state,c,await checkCurrent(state,c,checkSignal))
      },
      beginScaffold(state,paths){
        lock.assertOwned()
        if(run.scaffoldTransactions.has(state))throw Error('scaffold transaction already active')
        run.scaffoldTransactions.set(state,createScaffoldTransaction(root,paths,lock.assertOwned))
      },
      commitScaffold(state){
        run.scaffoldTransactions.get(state)?.commit()
        run.scaffoldTransactions.delete(state)
      },
      async rollbackScaffold(state){
        const tx=run.scaffoldTransactions.get(state)
        if(!tx)return undefined
        await Promise.allSettled([...run.checks])
        if(run.teardownFailed)return {status:'unavailable',reason:'native process or agent cleanup unconfirmed'}
        lock.assertOwned()
        const result=tx.rollback()
        run.scaffoldTransactions.delete(state)
        run.scaffoldReceipts?.clear();run.checkReceipts.delete(state)
        log(run,{taskId:state.task.id,phase:'scaffold-rollback',detail:JSON.stringify(result)})
        return result
      },
      scaffoldRepairDigest(_state,paths){return hashFiles(root,paths)},
      // With explicit requirement contracts, prose-derived lexical hints
      // cannot block a plan or authorize widening an API.
      scaffoldApiIssues:state=>[...(state.task.architectureOnly||state.architecturePending||state.task.requirements?tdd.declaredApiIssues(state):tdd.apiIssues(state)),...state.task.codingFiles.filter(p=>run.classVisibilityBaseline?.has(p)).flatMap(p=>{try{return newPublicClassIssues(p,host.readReviewSource(p),run.classVisibilityBaseline.get(p))}catch{return []}})],
      scaffoldStubIssues(state,paths){
        const missing=(state.newScaffoldPaths??[]).filter(p=>paths.includes(p)&&!existsSync(resolve(root,p))).map(path=>({path,kind:'missing-scaffold-file',reason:'Assigned new scaffold source was not created',repairable:/\.cs$/i.test(path)}))
        const types=(state.newScaffoldPaths??[]).filter(p=>paths.includes(p)&&/\.cs$/i.test(p)&&existsSync(resolve(root,p))).flatMap(path=>{const issue=plannedScaffoldClassIssue(state.task,path,publicApiFacts(path,host.readReviewSource(path)));return issue?[issue]:[]})
        return [...missing,...types,...tdd.scaffoldStubIssues(state,paths)]
      },
      missingScaffoldRoute(state,errors){return missingScaffoldTypeRoute(state.task,errors,(path,line)=>{try{return host.readReviewSource(path).split(/\r?\n/)[line-1]}catch{return ''}},path=>!existsSync(resolve(root,path))&&!gitContainsPath(root,path))},
      async repairMissingScaffold(state,base,route,action,checkSignal){
        const verified=host.missingScaffoldRoute(state,route.errors)
        if(!verified||JSON.stringify(verified.paths)!==JSON.stringify(route.paths))throw Error('Missing scaffold compiler route no longer established')
        const result=await tdd.repairMissingScaffold(state,base,route,async()=>{
          state.newScaffoldPaths=[...new Set([...(state.newScaffoldPaths??[]),...route.paths])]
          await host.beginScaffold(state,route.paths)
          await action()
          const built=await host.scaffoldCheck(state,route.paths,checkSignal)
          if(built.outcome!=='pass')throw Error('Missing scaffold repair build failed: '+built.summary)
          const issues=[...host.scaffoldApiIssues(state),...host.scaffoldStubIssues(state,route.paths)]
          if(issues.length)throw Error('Missing scaffold repair API invalid: '+JSON.stringify(issues))
        },checkSignal)
        await host.commitScaffold(state)
        return result
      },
      apiContractIssues:state=>[...(state.task.requirements?tdd.declaredApiIssues(state):tdd.modifierIssues(state)),...state.task.codingFiles.filter(p=>run.classVisibilityBaseline?.has(p)).flatMap(p=>{try{return newPublicClassIssues(p,host.readReviewSource(p),run.classVisibilityBaseline.get(p))}catch{return []}})],
      apiAdvisories:state=>tdd.modifierIssues(state),
      friendGrantDigest:tdd.friendGrantDigest,
      confirmReviewSnapshot(expected,taskId){lock.assertOwned();return s.compareFingerprints(expected,fresh([],taskId))==='same'},
      readReviewSource(path){
        lock.assertOwned()
        const file=resolve(root,safePath(root,path,'hash')),st=lstatSync(file)
        if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>2*1024*1024||realpathSync.native(file)!==file)throw Error('review source unavailable: '+path)
        const bytes=readFileSync(file)
        if(bytes.length!==st.size)throw Error('review source changed: '+path)
        const encoding=bytes[0]===0xff&&bytes[1]===0xfe?'utf-16le':bytes[0]===0xfe&&bytes[1]===0xff?'utf-16be':'utf-8'
        return new TextDecoder(encoding,{fatal:true}).decode(bytes)
      },
      ...(config.experimentalFrozenTestProposal===true?{prepareFrozenTestProposal(state,green,evidence,review,propose,checkSignal){
        if(diagnosedRepairPaths(state,run.book.tasks.values(),review).length!==1)throw Error('proposal requires one independently diagnosed test source outside every other frozen contract')
        return prepareFrozenTestProposal({store:tddStore,workspace:root,runId:run.id,state,green,evidence,review,testProjects:run.testProjects,fresh,compare:s.compareFingerprints,checkTdd:tdd.checkTdd,assertOwned:lock.assertOwned,signal:checkSignal,propose,compact:true,allowObserved:true})
      }}:{}),
      ...(tddStore?{captureCheckpoint(state,red,checkSignal){
        host.progress({phase:'tdd-checkpoint',taskId:state.task.id,detail:'Persist observed repository inputs before Coding'})
        try{
          if(checkSignal.aborted||s.compareFingerprints(red.workspaceFingerprint,fresh())!=='same')throw Error('RED workspace changed before checkpoint')
          const graph=red.semanticCompilation?.evaluatedGraph
          const compiler=red.semanticCompilation?.compilerProvenance
          const observedInputs=red.semanticCompilation?.observedInputs
          if(observedInputs)verifyObservedInputs(root,observedInputs)
          const inputs=observedInputs?.entries??graph?.entries??[]
          const observedWorkspacePaths=inputs.filter(e=>e.id.startsWith('workspace:')).map(e=>e.id.slice('workspace:'.length))
          const sealedPaths=fingerprintedWorkspacePaths(red.workspaceFingerprint)??gitFiles(root)
          const paths=[...new Set([...sealedPaths,...state.task.codingFiles,...state.task.testFiles,...(state.task.sharedFiles??[]),...(red.testProject?.inputs??[]),...observedWorkspacePaths])].sort()
          const identity=createHash('sha256').update(JSON.stringify([state.task.id,paths,red.commandHash,compiler?.identity??graph?.identity??null])).digest('hex')
          const externalInputs=inputs.filter(e=>e.id.startsWith('external:')).map(e=>({id:e.id,sha256:e.sha256}))
          const captured=tddStore.capture({workspace:root,runId:run.id,taskId:state.task.id,closure:{qualified:false,identity},observedOnly:true,paths,externalInputs,commandHash:red.commandHash,fresh:()=>{
            const fp=fresh()
            if(s.compareFingerprints(red.workspaceFingerprint,fp)!=='same')throw Error('RED workspace changed during checkpoint')
            return fp
          },signal:checkSignal})
          if(observedInputs)verifyObservedInputs(root,observedInputs)
          const result={status:'observed',checkpointHash:captured.checkpointHash,replayEligible:false,reason:compiler?compiler.reason:graph?'repository inputs and evaluated MSBuild graph persisted; resolved compiler/runtime closure not qualified':'repository inputs persisted; full evaluated MSBuild dependency closure not qualified'}
          log(run,{phase:'tdd-checkpoint',taskId:state.task.id,detail:JSON.stringify(result)})
          return result
        }catch(error){
          if(checkSignal.aborted)throw error
          const result={status:'unavailable',replayEligible:false,reason:String(error).slice(0,1200)}
          log(run,{phase:'tdd-checkpoint',taskId:state.task.id,detail:JSON.stringify(result)})
          return result
        }
      }}:{}),
      reviewProductionPaths:state=>state.task.codingFiles.filter(p=>/\.cs$/i.test(p)&&existsSync(resolve(root,p))),
      hasFailedCodingCheck:state=>run.failedCodingChecks.has(state),
      coverageReview:state=>state.task.tdd&&state.task.testFiles.some(p=>/\.cs$/i.test(p)),
      recordTestingAudit:(state,outcome)=>{
        run.testingAudits??=new Map()
        const metrics=recordTestingAudit(run.testingAudits.get(state.task.id),outcome)
        run.testingAudits.set(state.task.id,metrics)
        console.log('[harness-dsh-testing-audit] '+JSON.stringify({runId:run.id,taskId:state.task.id,...metrics}))
      },
      scaffoldPaths(state){
        const task=state.task
        if(!task.tdd)return []
        const missing=missingScaffoldPaths(task,p=>existsSync(resolve(root,p)),p=>gitContainsPath(root,p))
        const registrations=[...new Set(missingSolutionProjects(task,'coding',sharedText).map(row=>row.solution))]
        state.newScaffoldPaths=missing
        return [...new Set([...task.codingFiles.filter(p=>isControlFile(p)),...missing,...registrations])]
      },
      async scaffoldCheck(state,paths,checkSignal){
        run.assertShared();checkMembership(state.task,'coding')
        // Build new production projects before spending LLM time on tests.
        const targets=[...new Set(paths.filter(p=>/\.csproj$/i.test(p)&&!isTestPath(p,run.testProjects)))]
        if(!targets.length)targets.push(...state.task.criteria.filter(c=>c.kind==='build'&&/\.csproj$/i.test(c.target)&&!isTestPath(c.target,run.testProjects)).map(c=>c.target))
        for(const target of targets){
          const criterion={id:'scaffold-build',kind:'build',target,scaffoldDiagnostics:true}
          const receipts=run.scaffoldReceipts??=new Map()
          const key=state.task.id+'\0'+target
          const result=await checkWithRecoveryBudget(run,parent,state,criterion,checkSignal,receipts.get(key))
          const cached=createCheckReceipt(criterion,result)
          if(cached)receipts.set(key,cached)
          else receipts.delete(key)
          log(run,{taskId:state.task.id,phase:'scaffold-build-result',detail:JSON.stringify(diagnostic(result))})
          if(result.outcome!=='pass'){
            const classifier=result.sdkDiagnostics?.some(row=>/^CS\d+$/.test(row.code))&&!result.sdkDiagnostics.some(row=>!/^CS\d+$/.test(row.code))?'compile_failure':result.outcome==='unverified'?'infra_failure':'build_failure'
            state.lastScaffoldFailure={source:'Scaffold',classifier,outcome:result.outcome,summary:(result.sdkDiagnostics?.length?result.sdkDiagnostics.map(row=>row.message).join('\n').slice(0,3000)+(result.outcome==='unverified'?'\nEvidence unavailable: '+result.summary:''):result.summary),sdkDiagnostics:result.sdkDiagnostics??[],buildDiagnosis:result.buildDiagnosis,compileErrors:result.compileErrors??[]}
            return {...result,compileErrors:scopedCompileRepair(result.compileErrors,paths)}
          }
        }
        state.lastScaffoldFailure=undefined
        return {outcome:'pass'}
      },
      baseline:tdd.baseline,async red(state,base,expected,signal){
        run.assertShared();checkMembership(state.task,'coding');checkMembership(state.task,'testing')
        const firstCheck=retainedEvidence?.stats().checks
        redDiagnostics.delete(state)
        const result=await tdd.red(state,base,expected,signal)
        if(!result.valid){redDiagnostics.delete(state);handoffJournal.diagnostic(run.id,{kind:'host-phase',taskId:state.task.id,phase:'red-verification',detail:result.reason})}
        if(retainedEvidence)try{retainedEvidence.contract({firstCheck,lastCheck:retainedEvidence.stats().checks,taskId:state.task.id,expected,baselineFailures:base.failures,baselineRows:base.baselineFailureRows??[],result})}catch(error){console.warn('[harness-dsh] RED replay contract retention failed: '+String(error).slice(0,500))}
        return result
      },repairScaffold:tdd.repairScaffold,checkTdd:tdd.checkTdd,codingInputDigest:tdd.codingInputDigest,testSourceDigest:tdd.testSourceDigest,compileRepairSuggestions:tdd.compileRepairSuggestions,
      correctedRedSelectors:tdd.correctedRedSelectors,
      testQuality:tdd.quality,repairTests:tdd.repairTests,rebaselineExtensionRecovery:(...args)=>tdd.rebaselineExtensionRecovery(...args),rebaselineAfterQualityRepair:(state,base,signal)=>base.resumeAuthorGuard?tdd.rebaselineExtensionRecovery(state,base,signal):tdd.rebaselineAfterQualityRepair(state,base,signal),
      green:greenCheck,
      // Available only to a future qualified adapter; bypass cached Coding receipts.
      refactorPaths:state=>tdd.refactorPaths(state).filter(p=>!frozenTestPath(run.book.tasks.values(),p)),
      async runRefactor(state,red,paths,snapshot,action,checkSignal,recovery){
        if(run.refactorPermit)throw Error('nested refactor transaction')
        const permit={state,red,paths:[...paths]}
        run.refactorPermit=permit
        try{
          const result=await tdd.runRefactor(state,red,paths,snapshot,action,checkSignal,recovery&&{
            ...recovery,verify:async()=>{
              run.checkReceipts.delete(state)
              return recovery.verify()
            }
          })
          if(result.changed)run.checkReceipts.delete(state)
          return result
        }finally{run.refactorPermit=null}
      },
      async changes(){
        run.assertShared()
        const paths=[...baseline.keys()].filter(p=>hashFiles(root,[p])!==baseline.get(p))
        let diff=''
        try{if(paths.length)diff=execFileSync('git',['diff','--no-ext-diff','HEAD','--',...paths],{cwd:root,timeout:30000,maxBuffer:2*1024*1024,stdio:['ignore','pipe','pipe']}).toString('utf8').slice(0,16000)}catch{diff='Git diff unavailable; inspect all changed files directly.'}
        return {paths,diff,scope:'HEAD diff may include pre-existing edits; changed paths are measured against the run baseline. New files must be read directly.'}
      },

    }
    host.spawnOnce=createAgentActivation({runtime,run,host,root,parent,request,fresh,assertUnchanged,redDiagnostics,agentTextLimit,assignments,outputLimits,presets,subagentReasoningEffort,tdd,confirmedConventions,controlConventions,existingTestHints,extensionFindings,rememberConventions,checkMembership,authorTestingResult,authorCodingIssue})
    host.spawn=createActivationRecovery({run,host,recoveryConfig,timeoutMs,lock,tdd,assertUnchanged,fresh,log})
    run.missingScaffoldRoute=(state,errors)=>host.missingScaffoldRoute(state,errors)
    run.expandTesting=async(state,proposal,checkSignal)=>{
      const architecture=state.registeredArchitecture,base=state.registrationBaseline
      if(!architecture||!base?.comparable||state.red?.valid||state.testingScopeExpanded||checkSignal.aborted)throw Error('Testing expansion unavailable')
      const findings=conflictScope(architecture,proposal,existingTestHints(architecture),path=>extensionFindings(architecture,path)).findings
      const issue=scopeExpansionIssue(state.task,proposal,findings.map(f=>f.path))
      if(issue)return {valid:false,diagnostics:[{code:'TEST_SCOPE_EXPANSION',reason:issue}]}
      const snapshot=fresh([],state.task.id)
      const previous=[...run.book.tasks.values()].filter(s=>s!==state&&!s.architecturePending&&s.attempts>0).map(s=>s.task)
      const selected=await host.prepareExecutionTask(architecture,proposal,previous,run.architectureTasks,snapshot)
      if(!selected.valid)return selected
      if(state.task.testFiles.some(p=>!selected.task.testFiles.includes(p))||JSON.stringify(state.task.criteria)!==JSON.stringify(selected.task.criteria))throw Error('Testing expansion changed frozen criteria or removed scope')
      await host.preflightPlan([selected.task]);assertUnchanged(run,snapshot,fresh([],state.task.id),'Testing scope expansion qualification')
      const additions=selected.task.testFiles.filter(p=>!state.task.testFiles.includes(p))
      if(additions.some(p=>!findings.some(f=>f.path===p)))throw Error('unverified scope addition')
      const nextBase=tdd.expandTestingBaseline(state,base,selected.task,checkSignal)
      await host.acceptPlan([selected.task]);if(checkSignal.aborted)throw Error('Testing expansion cancelled');assertUnchanged(run,snapshot,fresh([],state.task.id),'Testing expansion before grant');state.architecturePending=architecture
      await run.book.qualify(state,selected.task,run.id,sessionId(parent),basis)
      state.registrationBaseline=nextBase;state.testingScopeExpanded=true;state.extensionRepairPaths=[...new Set([...(state.extensionRepairPaths??[]),...additions])]
      run.checkReceipts.delete(state)
      return {valid:true,task:state.task,baseline:{comparable:nextBase.comparable,newProject:nextBase.newProject===true,failures:nextBase.failures??[],recoveryFailures:nextBase.recoveryFailures??[],baselineFailureRows:nextBase.baselineFailureRows},extensionFindings:findings,note:'Expanded only confirmed conflicting test sources. Preserve all prior cases; rerun build and tests.'}
    }
    run.registerTesting=async(state,proposal,checkSignal,automatic=false)=>{
      const architecture=state.architecturePending
      if(!architecture||state.red||checkSignal.aborted)throw Error('invalid Testing scope transition')
      if(proposal.verdict!=='pass')return {valid:false,diagnostics:[{code:'TEST_SCOPE',reason:'Select an executable scope or return blocked to Harness.'}]}
      lock.assertOwned();run.assertShared()
      const snapshot=fresh([],state.task.id)
      if(!snapshot?.available||!snapshot.tree)throw Error('Testing scope snapshot unavailable')
      const previous=[...run.book.tasks.values()].filter(s=>s!==state&&!s.architecturePending&&s.attempts>0).map(s=>s.task)
      const selected=await host.prepareExecutionTask(architecture,proposal,previous,run.architectureTasks,snapshot)
      if(!selected.valid)return selected
      if(checkSignal.aborted)throw Error('Testing scope registration cancelled')
      if(automatic){
        const issue=autoProjectReferenceIssue(run.discoveredFacts.find(f=>f.project===proposal.testTarget),proposal.buildTargets)
        if(issue)return {valid:false,diagnostics:[{code:'TEST_AUTO_SCOPE',reason:issue}]}
      }
      // Ensure the exact same production/control contract and preflight the
      // proposed paths before they become writable.
      for(const k of ['codingFiles','sharedFiles'])if(JSON.stringify(selected.task[k]??[])!==JSON.stringify(architecture[k]??[]))throw Error('Testing selection changed approved '+k)
      await host.preflightPlan([selected.task])
      assertUnchanged(run,snapshot,fresh([],state.task.id),'Testing scope qualification')
      if(checkSignal.aborted)throw Error('Testing scope registration cancelled')
      await host.acceptPlan([selected.task])
      await run.book.qualify(state,selected.task,run.id,sessionId(parent),basis)
      state.registeredArchitecture=architecture
      state.extensionRepairPaths=[...new Set((selected.extensionFindings??[]).map(f=>f.path))]
      state.extensionFindings=selected.extensionFindings??[]
      state.resumeTestAuthoring=!!resumed&&state.task.tdd
      state.autoTestingScope=automatic
      run.checkReceipts.delete(state)
      state.registrationBaseline=state.task.tdd?await host.baseline(state,checkSignal):{comparable:true}
      if(checkSignal.aborted)throw Error('Testing baseline cancelled')
      const base=state.registrationBaseline
      return {valid:true,task:state.task,extensionFindings:selected.extensionFindings??[],baseline:{comparable:base.comparable,newProject:base.newProject===true,failures:base.failures??[],recoveryFailures:base.recoveryFailures??[],baselineFailureRows:base.baselineFailureRows,reason:base.reason,compileErrors:base.compileErrors,compileRoute:base.compileRoute},sharedRegistration:{files:state.task.sharedFiles??[],projects:registrationProjects(state.task,'testing')},note:base.comparable?'Scope registered. Continue with tests in this activation.':'Baseline unavailable; return blocked for independent repair routing.'}
    }
    run.requireRequirements=true
    run.validateArchitecture=(raw,internal)=>{
      lock.assertOwned()
      return validateArchitecture(raw,{request,internal,tddMode,requireRequirements:true,scope:plan=>validateTaskPaths(root,plan,run.testProjects,run.approvedArchitectureSnapshot?[...run.approvedControls]:controlFiles(plan),run.projectPaths,{architectureOnly:true})})
    }
    run.readAuthorSource=path=>host.readReviewSource(path)
    run.validateAuthorPlan=(raw,snapshot)=>host.validateDraft(raw,snapshot)
    run.validatePlanningDraft=(raw,deferFacts=true)=>{
      lock.assertOwned()
      return validateFormalPlan(deduplicateIdenticalTasks(raw),{request,requireRequirements:true,allowOverlappingQuotes:true,prepare:host.preparePlan,
        scope:plan=>{
          // A tentative read-only plan may name an existing nonstandard
          // test project. This provisional identity never grants writes.
          const candidates=deferFacts?existingTestFactTargets(plan,run.projectPaths):[]
          validateTaskPaths(root,plan,[...new Set([...run.testProjects,...candidates])],run.approvedArchitectureSnapshot?[...run.approvedControls]:controlFiles(plan),run.projectPaths)
        }})
    }
    run.scaffoldSelfCheck=(state,signal)=>host.scaffoldCheck(state,state.task.codingFiles,signal)
    const result=await runEngineering(host,run.book,request,basis,run.id,sessionId(parent),signal,maxAttempts)
    if(['awaiting_clarification','awaiting_plan_approval'].includes(result.status))run.recovery.verified('@root')
    else pendingPlans.delete(sid)
    lock.assertOwned()
    if(result.status==='blocked'){
      blockedTurns.set(sid,seq)
      displayResult={...blockedResult(run.id,result.failedStage??run.phase,result.reason,!run.teardownFailed&&result.failedStage==='planning'),fingerprint:fingerprintDiagnostic(run),...(result.plan?{plan:result.plan}: {}),...(result.lastFailure?{lastFailure:result.lastFailure}:{}),...(result.rollback?{rollback:result.rollback}:{}),...(result.planningDiagnostic?{planningDiagnostic:result.planningDiagnostic}:{})}
    }else displayResult={...result,runId:run.id,fingerprint:fingerprintDiagnostic(run)}
    displayResult={...displayResult,planningMetrics:{...result.planningMetrics,actualActivations:run.planningActivations??0,restarts:run.planningRestarts??0,selfChecks:run.planSelfChecks??0,rejectedSelfChecks:run.planSelfCheckRejected??0,reviewProtocolRejected:run.planReviewProtocolRejected??0,retainedDiscovery:run.planningReads?.length??0,submittedPlans:run.planValidationCalls,rejectedSubmissions:run.planValidationRejected,submissionDiagnosticCodes:run.planValidationCodes,...(result.planningDiagnostics?{diagnostics:result.planningDiagnostics}:{})}}
    const recoverySummary=run.recovery.snapshot()
    if(run.testingAudits?.size)displayResult={...displayResult,testingAuditMetrics:Object.fromEntries(run.testingAudits)}
    if(recoverySummary.length)displayResult={...displayResult,recovery:recoverySummary}
    displayResult={...displayResult,runtimeOptions:{discoveredFacts:config.discoveredFacts===true,observedProjects:run.discoveredFacts.map(f=>f.project),requirementAudit:true,concludeRootTurn:config.concludeRootTurn!==false,nativeConcludeTurnAvailable:runtime.canConcludeTurn(exec)},hostSummary:formatHarnessSummary(displayResult)}
    return JSON.stringify(displayResult)
    }catch(error){
      pendingPlans.delete(sid);blockedTurns.set(sid,seq)
      displayResult={...blockedResult(runId,run?.phase??'setup',error),...(run?{fingerprint:fingerprintDiagnostic(run)}:{})}
      displayResult={...displayResult,hostSummary:formatHarnessSummary(displayResult)}
      return JSON.stringify(displayResult)
    }finally{
      if(!run){try{lock.release()}finally{handoffJournal.finish(runId,displayResult?.status??'blocked',displayResult?.reason??'Initialization did not complete',displayResult);maskTerminalRoot(parent)}}
      else{
        let cleaned=false
        try{
          await Promise.allSettled([...run.checks])
          await run.book.drain()
          if(run.teardownFailed)throw Error('Harness teardown failed; workspace lock retained: '+lock.path+(run.teardownReason?'; '+run.teardownReason:''))
          lock.release()
          cleaned=true
        }finally{
          if(!cleaned){pendingPlans.delete(sid);blockedTurns.set(sid,seq)}
          const terminalStatus=run.teardownFailed?'blocked':run.signal.aborted?'cancelled':cleaned&&displayResult?displayResult.status:'blocked'
          const terminalReason=run.teardownReason??(cleaned&&displayResult?displayResult.reason??'':'Run ended before a final result or cleanup did not complete')
          handoffJournal.finish(run.id,terminalStatus,terminalReason,cleaned?displayResult:{failureClass:'cleanup-unconfirmed',failedStage:run.phase,recovery:run.recovery.snapshot()})
          console.log('[harness-dsh-run] '+JSON.stringify({runId:run.id,sessionId:sid,status:terminalStatus,elapsedMs:Math.round(performance.now()-runStartedAt),recovery:run.recovery.snapshot()}))
          runs.delete(run.id);maskTerminalRoot(parent)
          console.log('[harness-dsh] '+JSON.stringify({runId:run.id,phase:'fingerprint-summary',...fingerprintDiagnostic(run)}))
        }
        // The native dispatcher persists the Host tool result before concluding the turn.
        // Leave approval and clarification turns open for the Main response.
        if(cleaned&&!run.signal.aborted){const mode=runtime.concludeRoot(exec,displayResult?.status,config.concludeRootTurn!==false);if(['completed','blocked'].includes(displayResult?.status))log(run,{phase:'root-turn-conclusion',detail:mode})}
      }
    }
  }),{when:({agent})=>isRoot(agent)&&!blockedThisTurn(agent)})
  runtime.onSessionDisposed(session=>{const sid=String(session.id);routing.releaseSession(sid,()=>{for(const run of runs.values())if(sessionId(run.parent)===sid)run.abort.abort();seenTurns.delete(sid);pendingPlans.delete(sid);blockedTurns.delete(sid)})})
  runtime.onDispose(()=>routing.dispose(()=>{for(const r of runs.values())r.abort.abort();seenTurns.clear();pendingPlans.clear();blockedTurns.clear()}))
}

