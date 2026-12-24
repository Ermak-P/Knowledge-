import {sameOwnedRollbackContent,workspaceChangedPaths} from '../../dotnet/workspace-fingerprint.ts'
import {createAgentActivation} from './agent-activation.ts'
import {createActivationRecovery} from './activation-recovery.ts'
import {suspectedFrozenOracleFindings} from '../testing/test-quality.ts'
import type {EngineeringRuntime} from '../../contracts/engineering-runtime.ts'
import {registerEngineeringTools} from './engineering-tools.ts'
import {installEngineeringObservers} from './engineering-observers.ts'
import {installEngineeringGuard} from './engineering-guard.ts'
import {createSharedRegistration} from './shared-registration.ts'
import {createAuthorValidation} from './author-validation.ts'
import {createDiscoveryService,initializeProjectFacts,createExecutionContractQualification,runKnowledgeDiscovery,knowledgeLearningPayload} from './project-discovery-service.ts'

import {createRunFingerprintService} from '../workspace/run-fingerprint-service.ts'
import {createRootRouting} from './root-routing.ts'
import {createControlledCheckService} from './controlled-check-service.ts'
import {resolveEngineeringConfig,knowledgeWriteOwner} from './config.ts'
import {assertEngineeringRuntime,defineTool} from '../../contracts/engineering-runtime.ts'
import {authorizeWorkspaceWrite} from '../workspace/workspace-write-policy.ts'
import {roles,commandTool,frozenTestPath,frozenTestEvidence,formatHarnessSummary} from './role-policy.ts'
export {testingTaskView,testingScopeTool,canRegisterTesting,testingScopeReady,readOnlyToolNames,planAuditToolAllowed,canCheck,reserveCodingCheck,refactorInspectionIssue,refactorWriteAuthorized,frozenTestPath,frozenRegistrationInput,formatHarnessSummary} from './role-policy.ts'
import {rolePrompt} from './role-prompts.ts'
export {rolePrompt} from './role-prompts.ts'
// Production composition. No mock fallback is imported by this module.
import {createScaffoldHost} from './scaffold-host.ts'
import {createExecutionPlanHost,installPlanValidation} from './execution-plan-host.ts'
import {installTestingScope} from './testing-scope-host.ts'
import {createScaffoldTransaction} from '../workspace/scaffold-transaction.ts'
import { createCheckEvidence } from '../evidence/check-evidence.ts'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {realpathSync,existsSync,readFileSync,lstatSync} from 'node:fs'
import { resolve, relative, isAbsolute, sep } from 'node:path'
import {runEngineering} from './lifecycle.ts'
import {EvidenceBook} from '../evidence/evidence-book.ts'

import {recordTestingAudit} from '../testing/testing-author-policy.ts'
import {safePath,discoverProjects,hashFiles,controlFiles,isControlFile,productionProjectsForTask} from '../../dotnet/index.ts'
import {tddController} from '../testing/tdd.ts'
import {preservesTestInventory} from '../testing/test-result-inventory.ts'

import {redCauseIssues} from '../testing/red-cause-policy.ts'
import { acquireWorkspaceLock } from '../workspace/workspace-lock.ts'

import {handoffJournal} from '../ui/handoff-state.ts'

import {isResumeRequest,recoverOriginalRequest} from './resume-contract.ts'
import {continuation,planApprovalResponse} from '../planning/planning-boundary.ts'
import { blockedResult } from '../recovery/run-failure.ts'
import {createRecoveryPolicy} from '../recovery/recovery-policy.ts'

import {userBasis,object,resultForCapture,diagnostic} from './host-protocol.ts'
export {knowledgeTimeout} from './host-protocol.ts'
export function mountEngineeringCore(runtime:EngineeringRuntime,config,libs,xml){
  assertEngineeringRuntime(runtime)
  const sessionId=agent=>runtime.sessionId(agent)
  const basisFor=agent=>userBasis(runtime.sessionEvents(agent),sessionId(agent))
  for(const role of roles)rolePrompt(role)
  const {root,checkEvidenceBase,semanticAnalyzer,nativeTaskAssembly,recoveryConfig,maxAttempts,fingerprintStrategy,budgetMs,recoveryBudgetMs,timeoutMs,knowledgeReadTimeoutMs,knowledgeDiscoveryPython,knowledgeWriter,outputLimits,agentTextLimit,trustedReads,presets,subagentReasoningEffort,approval,tddMode}=resolveEngineeringConfig(config)
  const s=libs.s
  const runs=new Map(),assignments=new Map(),seenTurns=new Map(),pendingPlans=new Map(),blockedTurns=new Map()
  const fingerprints=createRunFingerprintService({root,s,runs,budgetMs,recoveryBudgetMs,fingerprintStrategy,config})
  const {fresh,fingerprintDiagnostic,assertUnchanged,reconcilePlanWorkspace}=fingerprints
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
  const log=(run,p)=>console.error('[harness-dsh] '+JSON.stringify({runId:run.id,taskId:p.taskId,phase:p.phase,detail:p.detail?.slice(0,1000)}))
  const deny=reason=>'harness-dsh: '+reason
  const {controlledCheck,failProcessCleanup}=createControlledCheckService({runtime,root,fresh,s,xml,timeoutMs})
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
  registerEngineeringTools({runtime,assignment,stopAuthor,referenceIssues,autoRegisterShared,checkMembership,root,controlledCheck})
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
    run={id:runId,parent,abort,signal,lock,checks:new Set(),checkReceipts:new Map(),failedCodingChecks:new Set(),scaffoldTransactions:new Map(),codingTransactions:new Map(),teardownFailed:false,fingerprintCount:0,fingerprintMs:0,phase:'setup',planValidationCalls:0,planValidationRejected:0,planValidationCodes:Object.create(null),book:new EvidenceBook(libs,()=>fresh()),retainedEvidence,projectPaths,testProjects:projectPaths.filter(p=>/Tests\.csproj$/i.test(p)),approvedControls:new Set(approved?pending.controlFiles??[]:resumed?.plan?controlFiles(resumed.plan):[])}
    if(runtime.confirmWorkspaceChange)run.confirmWorkspaceChange=reason=>runtime.confirmWorkspaceChange(exec,reason,signal)
    const recoveryRuntime={signal,onEvent:event=>{console.error('[harness-dsh-recovery] '+JSON.stringify({runId:run.id,...event}));handoffJournal.diagnostic(run.id,{kind:'recovery',taskId:event.taskId,phase:event.phase,type:event.event??event.type,role:event.role,status:event.outcome,detail:[event.type,event.kind,event.stage,event.reason].filter(v=>typeof v==='string').join(' · ')})}}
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
    const {existingTestHints,extensionFindings,rememberConventions,controlConventions,confirmedConventions,refreshTestSourceInventory}=createDiscoveryService({root,run,readReviewSource:path=>host.readReviewSource(path)})
    run.phase='sandbox-preflight'
    const preflight=await runtime.preflight(parent,root,signal)
    log(run,{phase:'sandbox-preflight',detail:JSON.stringify(preflight)})
    const nativeKnowledge=runtime.knowledgeNative?.(parent)===true
    if(nativeKnowledge&&knowledgeWriter==='harness')log(run,{phase:'knowledge-owner-conflict',detail:'Native Knowledge is mounted; suppressing Harness Discovery/Learning to prevent duplicate writes. Configure knowledgeWriter: standalone.'})
    const harnessKnowledge=knowledgeWriteOwner(knowledgeWriter,nativeKnowledge,knowledgeDiscoveryPython)==='harness'
    const knowledgeStep=harnessKnowledge?async(when,payload,record=when)=>{
      lock.assertOwned()
      const {instructions,...result}=await runKnowledgeDiscovery({run,runtime,parent,root,python:knowledgeDiscoveryPython,timeoutMs,journal:handoffJournal,when,payload,log,failProcessCleanup})
      ;(run.knowledgeDiscovery??={})[record]=result
      if(when==='before')run.knowledgeRules=instructions??{}
      lock.assertOwned()
    }:undefined
    if(knowledgeStep){
      // Checkout identity is diagnostic/routing information, never a
      // substitute for content freshness. Discovery still scans origin/HEAD.
      const checkout=()=>{
        const git=args=>{try{return execFileSync('git',args,{cwd:root,encoding:'utf8',timeout:5000,windowsHide:true,stdio:['ignore','pipe','ignore']}).trim()}catch{return null}}
        return JSON.stringify([git(['symbolic-ref','--quiet','HEAD']),git(['rev-parse','--verify','HEAD'])])
      }
      let scannedCheckout
      run.refreshKnowledgeCheckout=async()=>{
        const current=checkout()
        if(current===scannedCheckout)return
        const previousPhase=run.phase
        try{
          await knowledgeStep('before',{task:request.slice(0,10000)},scannedCheckout===undefined?'before':'checkoutRefresh')
          scannedCheckout=current
          run.knowledgeCheckout=current
          log(run,{phase:'knowledge-checkout',detail:current})
        }finally{run.phase=previousPhase}
      }
      await run.refreshKnowledgeCheckout()
    }
    const observedHostCheck=async(state,c,checkSignal,reuse)=>{
      const value=await controlledCheck(run,parent,state,c,checkSignal,reuse)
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
      const refactorSnapshot=run.refactorPermit?.state===state?run.refactorPermit.verificationSnapshot:undefined
      const expectedSnapshot=refactorSnapshot??state.codingHandoffSnapshot
      let g=await tdd.green(state,red,checkSignal,runner)
      if(refactorSnapshot){
        if(g.status!=='blocked'&&(!g.run?.fingerprint?.available||!g.run.fingerprint.tree||s.compareFingerprints(expectedSnapshot,g.run.fingerprint)!=='same'))g={status:'blocked',reason:'workspace changed during Refactoring verification; GREEN must be requalified',run:g.run}
      }else if(!state.greenPassed&&expectedSnapshot&&g.run?.fingerprint?.available&&s.compareFingerprints(expectedSnapshot,g.run.fingerprint)!=='same')g={status:'blocked',reason:'workspace changed after Coding handoff; GREEN must be requalified',run:g.run}
      // A raw test pass is not acceptance if the frozen TDD inventory or
      // command changed. Never capture that raw pass as usable evidence.
      if(g.run||g.status==='blocked')await captureTrusted(state,state.task.criteria.find(c=>c.kind==='test'),g.status==='blocked'?{kind:'test',exitCode:null,fingerprint:{available:false,tree:null},...g.run,outcome:'unverified',summary:g.reason}:g.run)
      if(g.failure)console.error('[harness-dsh-green-failure] '+JSON.stringify({runId:run.id,taskId:state.task.id,...g.failure}))
      if(g.status!=='pass')handoffJournal.diagnostic(run.id,{kind:'green-verdict',taskId:state.task.id,phase:run.phase,status:g.status,detail:g.reason,check:g.failure??g.run})
      return g
    }
    const host={
      ...createExecutionPlanHost({run,signal,pendingPlans,sid,request,basis,requireApproval,approved,approval,lock,fresh,assertUnchanged,reconcilePlanWorkspace,log,resumed,pending,root,baseline,readShared,readReviewSource:path=>host.readReviewSource(path),existingTestHints,extensionFindings,refreshTestSourceInventory,checkFrozenTdd:(state,red,pending)=>tdd.checkTdd(state,red,pending),qualifyExecutionContracts:createExecutionContractQualification({run,fresh,assertUnchanged,qualifiedProjectFacts,evaluateProjectFact,s})}),
      recordCompileRepairOutcome:(state,result,outcome)=>handoffJournal.verifyCompileRepair(run.id,result.producer?.agentId,state.task.id,outcome),
      assertSupportedJsonSchema:libs.schemaValidator,
      planReady:(plan,replacement)=>handoffJournal.planReady(run.id,plan,replacement),
      settleReview:(result,status,detail)=>handoffJournal.settleReview(run.id,result?.producer?.agentId,{status,detail}),
      recoveryPolicy:run.recovery,
      ...(knowledgeStep?{knowledgeTeaching:basis.filter(b=>b.kind==='user-message').slice(-6).map(b=>({eventRef:b.eventRef,text:b.text.slice(0,4000)})),
        afterKnowledgeDiscovery:async(snapshot,suggestions,observedPaths)=>{
          await run.refreshKnowledgeCheckout?.()
          assertUnchanged(run,snapshot,fresh(),'Knowledge learning before final review observations')
          await knowledgeStep('after',knowledgeLearningPayload(basis,suggestions,observedPaths,root))
          assertUnchanged(run,snapshot,fresh(),'Knowledge learning after final review')
        }}:{}),
      progress:p=>{run.phase=p.phase;handoffJournal.phase(run.id,p);if(p.detail&&/repair|failure|blocked|correction|diagnos|rollback|rejected|validation|no-change/i.test(p.phase))handoffJournal.diagnostic(run.id,{kind:'host-phase',...p});log(run,p)},
      async preflightPlan(plan){
        const result=await runtime.preflight(parent,root,signal,plan)
        log(run,{phase:'sandbox-plan-preflight',detail:JSON.stringify(result)})
      },
      async check(state,c,checkSignal){
        const seal=frozenTestEvidence(state)
        if(seal&&c.kind==='test'){
          const g=await greenCheck(state,seal,checkSignal)
          return {...g.run,outcome:g.status==='blocked'?'unverified':g.status,reason:g.reason,...(g.failure?{failure:g.failure}:{})}
        }
        return captureTrusted(state,c,await checkCurrent(state,c,checkSignal))
      },
      ...createScaffoldHost({root,lock,run,tdd,readReviewSource:path=>host.readReviewSource(path),sharedText,checkMembership,controlledCheck,parent,log}),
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
      async beginCoding(state,red,checkSignal){
        const existing=run.codingTransactions.get(state),repairOnly=!!state.lastAcceptedSnapshot
        if(existing&&existing.red===red&&existing.acceptedSnapshot===state.lastAcceptedSnapshot&&(!state.scaffoldOwnerRepair||existing.scaffoldOwnerRepair===state.scaffoldOwnerRepair))return
        lock.assertOwned();checkSignal.throwIfAborted()
        const paths=(state.regressionCodingPaths??state.task.codingFiles).filter(p=>!isControlFile(p))
        const current=fresh([],state.task.id)
        if(state.scaffoldOwnerRepair)assertUnchanged(run,state.scaffoldOwnerRepair,current,'before scaffold dependency owner repair')
        if(!paths.length||!red.workspaceFingerprint?.available||!current.available||!current.tree)throw Error('pre-Coding RED snapshot unavailable')
        if(repairOnly&&!tdd.checkTdd(state,red))throw Error('frozen TDD inputs changed before accepted-task repair')
        if(!repairOnly&&s.compareFingerprints(red.workspaceFingerprint,current)!=='same'){
          if(state.workspaceRecoveryUsed||state.regressionCodingPaths||!tdd.checkTdd(state,red))throw Error('pre-Coding workspace changed; frozen RED cannot be requalified')
          const accepted=await reconcilePlanWorkspace(run,red.workspaceFingerprint,current,'before Coding',{plan:run.architectureTasks,queries:[]},{execution:true})
          await run.refreshKnowledgeCheckout?.()
          assertUnchanged(run,accepted,fresh([],state.task.id),'before RED requalification')
          const qualified=await tdd.requalifyRed(state,red,state.redBaseline,checkSignal,host.red)
          state.workspaceRecoveryUsed=true;state.red=red=qualified.red;state.redBaseline=qualified.baseline
          await run.book.invalidateAfterTestRepair();run.checkReceipts.clear();run.failedCodingChecks.clear()
        }
        const workspace=repairOnly?current:red.workspaceFingerprint
        const outside=fresh(paths.map(p=>'./'+p),state.task.id)
        if(!outside.available||!outside.tree)throw Error('task-local outside seal unavailable')
        let transaction,reason
        try{transaction=createScaffoldTransaction(root,paths,lock.assertOwned,{captureAll:true})}catch(error){reason=String(error);log(run,{taskId:state.task.id,phase:'testing-restart-unavailable',detail:reason})}
        if(state.scaffoldOwnerRepair&&!transaction)throw Error('Scaffold dependency repair requires a restorable owner transaction: '+reason)
        assertUnchanged(run,workspace,fresh([],state.task.id),'pre-Coding snapshot')
        run.codingTransactions.set(state,{transaction,outside,paths,red,workspace,reason,repairOnly,acceptedSnapshot:state.lastAcceptedSnapshot,scaffoldOwnerRepair:state.scaffoldOwnerRepair})
      },
      async scaffoldRecoveryGuard(state,snapshot,checkSignal,owner){
        await Promise.allSettled([...run.checks]);await run.book.drain();lock.assertOwned();checkSignal.throwIfAborted()
        if(run.teardownFailed||[...run.book.tasks.values()].some(t=>frozenTestEvidence(t)&&!tdd.checkTdd(t,frozenTestEvidence(t))))throw Error('Scaffold dependency repair requires settled processes and frozen tests')
        const tx=run.scaffoldTransactions.get(state)
        if(!tx)throw Error('Scaffold dependency repair requires an active transaction')
        tx.assertRestorable();run.assertShared()
        if(owner){
          const record=run.codingTransactions.get(owner)
          if(!record?.transaction||record.scaffoldOwnerRepair!==owner.scaffoldOwnerRepair)throw Error('Scaffold dependency owner transaction unavailable')
          record.transaction.assertRestorable()
          assertUnchanged(run,record.outside,fresh(record.paths.map(p=>'./'+p),owner.task.id),'scaffold owner repair outside scope')
        }
        assertUnchanged(run,snapshot,fresh([],state.task.id),'scaffold dependency diagnosis')
      },
      async rollbackScaffoldOwner(state){
        await Promise.allSettled([...run.checks]);await run.book.drain();lock.assertOwned()
        const record=run.codingTransactions.get(state)
        if(!record?.scaffoldOwnerRepair||record.scaffoldOwnerRepair!==state.scaffoldOwnerRepair)return
        if(run.teardownFailed)throw Error('Scaffold dependency owner rollback unavailable: cleanup unconfirmed')
        const rolled=record.transaction.rollback()
        run.codingTransactions.delete(state);run.checkReceipts.clear();run.scaffoldReceipts?.clear()
        if(rolled.status!=='restored')throw Error('Scaffold dependency owner rollback conflict: '+JSON.stringify(rolled.conflicts))
      },
      async reconcileCodingWorkspace(state,checkSignal,canRetry){
        const record=run.codingTransactions.get(state)
        if(!record?.workspace||record.red!==state.red)return false
        await Promise.allSettled([...run.checks]);await run.book.drain()
        lock.assertOwned();checkSignal.throwIfAborted()
        if(run.teardownFailed)throw Error('Coding cleanup unconfirmed')
        const candidate=fresh([],state.task.id)
        const external=workspaceChangedPaths(record.workspace,candidate,record.paths)
        if(!external)throw Error('Coding workspace changed or fingerprint unavailable: cannot distinguish owned and external changes')
        record.transaction?.assertRestorable()
        if(!external.length){state.codingHandoffSnapshot=candidate;return false}
        if(!canRetry||record.repairOnly||state.workspaceRecoveryUsed||!record.transaction||[...run.book.tasks.values()].some(t=>frozenTestEvidence(t)&&!tdd.checkTdd(t,frozenTestEvidence(t))))throw Error('Coding workspace changed; safe frozen RED requalification unavailable: '+JSON.stringify(external))
        const accepted=await reconcilePlanWorkspace(run,record.workspace,candidate,'Coding',{plan:run.architectureTasks,queries:[]},{ownedPaths:record.paths,execution:true})
        await run.refreshKnowledgeCheckout?.()
        const outside=fresh(record.paths.map(p=>'./'+p),state.task.id)
        assertUnchanged(run,accepted,fresh([],state.task.id),'Coding before owned rollback')
        record.transaction.assertRestorable()
        const rolled=record.transaction.rollback()
        if(rolled.status!=='restored')throw Error('task-local Coding rollback conflict: '+JSON.stringify(rolled.conflicts))
        assertUnchanged(run,outside,fresh(record.paths.map(p=>'./'+p),state.task.id),'Coding rollback outside scope')
        const qualified=await tdd.requalifyRed(state,state.red,state.redBaseline,checkSignal,host.red)
        await run.book.invalidateAfterTestRepair()
        run.checkReceipts.clear();run.failedCodingChecks.clear();run.codingTransactions.delete(state)
        state.workspaceRecoveryUsed=true;state.red=qualified.red;state.redBaseline=qualified.baseline;state.greenPassed=false;state.lastGreenFailure=null;state.codingHandoffSnapshot=undefined
        log(run,{taskId:state.task.id,phase:'workspace-recovery',detail:'Reproduced frozen RED after external changes; retry Coding. External paths: '+JSON.stringify(external)})
        return true
      },
      // Only rerun final checks/review; never reinterpret an old pass as
      // current or let user consent change the frozen test contract.
      async refreshFinalWorkspace(before,checkSignal){
        if(!before?.available||!before.tree||run.finalWorkspaceRecoveryUsed||run.teardownFailed)return false
        lock.assertOwned();checkSignal.throwIfAborted()
        const current=fresh()
        if(s.compareFingerprints(before,current)==='same')return false
        if([...run.book.tasks.values()].some(t=>frozenTestEvidence(t)&&!tdd.checkTdd(t,frozenTestEvidence(t))))throw Error('frozen TDD inputs changed during final verification')
        const accepted=await reconcilePlanWorkspace(run,before,current,'final verification/review',{plan:run.architectureTasks,queries:[]},{refreshEvidence:true})
        await run.refreshKnowledgeCheckout?.()
        assertUnchanged(run,accepted,fresh(),'final verification recovery')
        await run.book.invalidateAfterTestRepair()
        run.checkReceipts.clear();run.failedCodingChecks.clear()
        run.finalWorkspaceRecoveryUsed=true
        log(run,{phase:'workspace-recovery',detail:'External change confirmed; refresh all deterministic and semantic acceptance evidence'})
        return true
      },
      async restartTesting(state,repair,checkSignal){
        await Promise.allSettled([...run.checks]);await run.book.drain()
        lock.assertOwned();checkSignal.throwIfAborted()
        const record=run.codingTransactions.get(state),seal=frozenTestEvidence(state)
        if(run.teardownFailed||!seal||(repair.satisfied??repair.red)!==seal||!state.redBaseline?.comparable||!tdd.checkTdd(state,seal)||!repair.regression&&(!state.red?.valid||!record?.transaction||record.red!==state.red))throw Error('controlled test repair unavailable: '+(record?.reason??'safe task-local rollback evidence unavailable'))
        run.assertShared()
        if(!repair.reviewSnapshot?.available||s.compareFingerprints(repair.reviewSnapshot,fresh([],state.task.id))!=='same')throw Error('controlled test repair unavailable: diagnosis snapshot changed')
        let restored=[]
        if(repair.regression){
          if([...run.book.tasks.values()].some(task=>frozenTestEvidence(task)&&(!task.greenPassed||!tdd.checkTdd(task,frozenTestEvidence(task)))))throw Error('regression repair requires all prior frozen GREEN inputs')
          const base=await tdd.baseline(state,checkSignal)
          if(!base.comparable||base.failures.length||!base.baselineInventory?.length||base.baselineInventory.some(r=>r.outcome!=='Passed')||!preservesTestInventory(base.baselineCaseInventory,seal.caseInventory??seal.redCaseInventory??[]))throw Error('regression repair requires current GREEN baseline')
          repair.originalSources=repair.paths.map(path=>({path,source:host.readReviewSource(path)}))
          if(repair.originalSources.reduce((n,r)=>n+r.source.length,0)>64000||!host.confirmReviewSnapshot(repair.reviewSnapshot,state.task.id))throw Error('regression repair source evidence unavailable or stale')
          state.redBaseline=base
        }else{
          if(s.compareFingerprints(record.outside,fresh(record.paths.map(p=>'./'+p),state.task.id))!=='same')throw Error('controlled test repair unavailable: workspace outside Coding scope changed')
          record.transaction.assertRestorable()
          const rolled=record.transaction.rollback()
          restored=rolled.restored
          if(rolled.status!=='restored')throw Error('task-local Coding rollback conflict: '+JSON.stringify(rolled.conflicts))
          if(!sameOwnedRollbackContent(state.red.workspaceFingerprint,fresh([],state.task.id))||s.compareFingerprints(record.outside,fresh(record.paths.map(p=>'./'+p),state.task.id))!=='same'||!tdd.checkTdd(state,state.red))throw Error('task-local Coding rollback did not restore the original RED inputs')
          state.redBaseline=tdd.rebaseAfterOwnedRollback(state,state.redBaseline)
        }
        run.codingTransactions.delete(state)
        run.checkReceipts.clear();run.failedCodingChecks.clear();redDiagnostics.delete(state)
        log(run,{taskId:state.task.id,phase:'testing-restart',detail:JSON.stringify({restored,paths:repair.paths,regression:!!repair.regression})})
      },
      attestRegression:(state,repair,checkSignal)=>{lock.assertOwned();checkSignal.throwIfAborted();tdd.attestRegression(state,repair)},
      reviewProductionPaths:state=>[...new Set([...state.task.codingFiles,...(state.regressionCodingPaths??[])])].filter(p=>/\.cs$/i.test(p)&&existsSync(resolve(root,p))),
      hasFailedCodingCheck:state=>run.failedCodingChecks.has(state),
      coverageReview:state=>state.task.tdd&&state.task.testFiles.some(p=>/\.cs$/i.test(p)),
      recordTestingAudit:(state,outcome)=>{
        run.testingAudits??=new Map()
        const metrics=recordTestingAudit(run.testingAudits.get(state.task.id),outcome)
        run.testingAudits.set(state.task.id,metrics)
        console.error('[harness-dsh-testing-audit] '+JSON.stringify({runId:run.id,taskId:state.task.id,...metrics}))
      },
      async refreshRedBaseline(state,base,checkSignal){
        if(state.workspaceBaselineRecoveryUsed||state.red||run.teardownFailed)return null
        lock.assertOwned();checkSignal.throwIfAborted()
        const next=await tdd.refreshRedBaseline(state,base,checkSignal,(before,current,scopedFresh)=>reconcilePlanWorkspace(run,before,current,'before RED',{plan:run.architectureTasks,queries:[]},{execution:'red',scopedFresh}))
        if(next){
          state.workspaceBaselineRecoveryUsed=true
          await run.book.invalidateAfterTestRepair();run.checkReceipts.clear()
          await run.refreshKnowledgeCheckout?.()
          log(run,{taskId:state.task.id,phase:'workspace-recovery',detail:'External changes confirmed; rerun RED without altering the original expected failures'})
        }
        return next
      },
      async refreshCoverageWorkspace(state,red,base,checkSignal){
        if(state.workspaceCoverageRecoveryUsed||run.teardownFailed||!red?.valid||!tdd.checkTdd(state,red))return null
        lock.assertOwned();checkSignal.throwIfAborted()
        const current=fresh([],state.task.id)
        if(s.compareFingerprints(red.workspaceFingerprint,current)==='same')return null
        const accepted=await reconcilePlanWorkspace(run,red.workspaceFingerprint,current,'RED coverage review',{plan:run.architectureTasks,queries:[]},{execution:'red'})
        await run.refreshKnowledgeCheckout?.()
        assertUnchanged(run,accepted,fresh([],state.task.id),'before coverage RED requalification')
        const qualified=await tdd.requalifyRed(state,red,base,checkSignal,host.red)
        state.workspaceCoverageRecoveryUsed=true
        await run.book.invalidateAfterTestRepair();run.checkReceipts.clear()
        log(run,{taskId:state.task.id,phase:'workspace-recovery',detail:'Reproduced frozen RED; repeat independent coverage review'})
        return qualified
      },
      baseline:tdd.baseline,
      async qualifySatisfiedRegression(state,seal,failed,checkSignal){
        await Promise.allSettled([...run.checks]);await run.book.drain();lock.assertOwned();checkSignal.throwIfAborted();run.assertShared()
        if(run.teardownFailed||!state.regressionCodingPaths?.length||state.regressionCodingPaths.some(p=>frozenTestPath(run.book.tasks.values(),p))||!tdd.checkTdd(state,seal))throw Error('Existing regression cannot qualify settled owned inputs')
        return tdd.qualifySatisfiedRegression(state,seal,failed,checkSignal)
      },
      async qualifySatisfied(state,base,checkSignal){
        run.assertShared();checkMembership(state.task,'coding');checkMembership(state.task,'testing')
        if(run.teardownFailed||checkSignal.aborted)throw Error('Already-satisfied qualification requires settled checks')
        const result=await tdd.red(state,base,null,checkSignal)
        if(result.satisfaction)await captureTrusted(state,state.task.criteria.find(c=>c.kind==='test'),result.run)
        return result
      },
      async red(state,base,expected,signal){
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
        lock.assertOwned();checkSignal.throwIfAborted()
        let transaction
        try{transaction=createScaffoldTransaction(root,paths,lock.assertOwned,{captureAll:true})}catch(error){
          lock.assertOwned();checkSignal.throwIfAborted();run.assertShared()
          if(run.teardownFailed||s.compareFingerprints(snapshot,fresh([],state.task.id))!=='same'||!tdd.checkTdd(state,red))throw error
          return {changed:false,skipped:true,reason:String(error).slice(0,1200)}
        }
        const permit={state,red,paths:[...paths],transaction}
        run.refactorPermit=permit
        try{
          const result=await tdd.runRefactor(state,red,paths,snapshot,action,checkSignal,recovery&&{
            ...recovery,transaction,assertSettled:async()=>{
              await Promise.allSettled([...run.checks]);await run.book.drain()
              lock.assertOwned();checkSignal.throwIfAborted()
              if(run.teardownFailed)throw Error('Refactoring cleanup unconfirmed')
              run.assertShared()
              if([...run.book.tasks.values()].some(t=>frozenTestEvidence(t)&&!tdd.checkTdd(t,frozenTestEvidence(t))))throw Error('Refactoring changed frozen tests')
            },verify:async(expectedSnapshot)=>{
              run.checkReceipts.delete(state)
              permit.verificationSnapshot=expectedSnapshot
              try{return await recovery.verify()}finally{delete permit.verificationSnapshot}
            }
          })
          if(result.changed)run.checkReceipts.delete(state)
          if(result.changed)run.codingTransactions.set(state,{reason:'Independent Refactoring changed the original Coding mutation journal; a new RED is required for subsequent test repair'})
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
    host.spawnOnce=createAgentActivation({runtime,run,host,root,parent,request,fresh,assertUnchanged,reconcilePlanWorkspace,redDiagnostics,agentTextLimit,assignments,outputLimits,presets,subagentReasoningEffort,tdd,confirmedConventions,controlConventions,existingTestHints,extensionFindings,rememberConventions,checkMembership,authorTestingResult,authorCodingIssue})
    host.spawn=createActivationRecovery({run,host,recoveryConfig,lock,tdd,log})
    run.missingScaffoldRoute=(state,errors)=>host.missingScaffoldRoute(state,errors)
    installTestingScope({run,host,tdd,fresh,assertUnchanged,existingTestHints,extensionFindings,lock,sessionId,parent,basis,resumed})
    installPlanValidation({run,lock,root,request,tddMode,preparePlan:host.preparePlan,readReviewSource:path=>host.readReviewSource(path)})
    run.scaffoldSelfCheck=(state,signal)=>host.scaffoldCheck(state,state.task.codingFiles,signal)
    const result=await runEngineering(host,run.book,request,basis,run.id,sessionId(parent),signal,maxAttempts)
    if(knowledgeStep&&!run.knowledgeDiscovery?.after&&!run.signal.aborted&&!run.teardownFailed){
      const explicit=knowledgeLearningPayload(basis,undefined,undefined,root)
      if(explicit.user.length)await knowledgeStep('after',explicit)
    }
    if(['awaiting_clarification','awaiting_plan_approval'].includes(result.status))run.recovery.verified('@root')
    else pendingPlans.delete(sid)
    lock.assertOwned()
    if(result.status==='blocked'){
      blockedTurns.set(sid,seq)
      displayResult={...blockedResult(run.id,result.failedStage??run.phase,result.reason,!run.teardownFailed&&result.failedStage==='planning'),fingerprint:fingerprintDiagnostic(run),...(result.plan?{plan:result.plan}: {}),...(result.lastFailure?{lastFailure:result.lastFailure}:{}),...(result.rollback?{rollback:result.rollback}:{}),...(result.planningDiagnostic?{planningDiagnostic:result.planningDiagnostic}:{})}
    }else displayResult={...result,runId:run.id,fingerprint:fingerprintDiagnostic(run)}
    displayResult={...displayResult,planningMetrics:{...result.planningMetrics,actualActivations:run.planningActivations??0,restarts:run.planningRestarts??0,selfChecks:run.planSelfChecks??0,rejectedSelfChecks:run.planSelfCheckRejected??0,reviewProtocolRejected:run.planReviewProtocolRejected??0,retainedDiscovery:run.planningReads?.length??0,submittedPlans:run.planValidationCalls,rejectedSubmissions:run.planValidationRejected,submissionDiagnosticCodes:run.planValidationCodes,...(result.planningDiagnostics?{diagnostics:result.planningDiagnostics}:{})}}
    if(run.knowledgeDiscovery)displayResult={...displayResult,knowledgeDiscovery:run.knowledgeDiscovery}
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
          console.error('[harness-dsh-run] '+JSON.stringify({runId:run.id,sessionId:sid,status:terminalStatus,elapsedMs:Math.round(performance.now()-runStartedAt),recovery:run.recovery.snapshot()}))
          runs.delete(run.id);maskTerminalRoot(parent)
          console.error('[harness-dsh] '+JSON.stringify({runId:run.id,phase:'fingerprint-summary',...fingerprintDiagnostic(run)}))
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

