import {realpathSync,statSync} from 'node:fs'
import {resolve} from 'node:path'
import {readTools,discoveryTools,commandTool,redDiagnosticTool,canReadRedDiagnostic,planTool,canExpandTesting,readOnlyRole,testingScopeTool,canRegisterTesting,testingScopeReady,planAuditToolAllowed,canCheck,authorCheckCriteria,refactorInspectionIssue} from './role-policy.ts'
import {knowledgeTool,knowledgeUnavailable} from './host-protocol.ts'
import {workspaceDiscoveryIssue} from '../workspace/discovery-scope.ts'
import {safePath} from '../../dotnet/discovery/workspace-paths.ts'
import {planningReadKey,planningReadDenial,directChangeRequest,scaffoldDiscoveryDenial} from '../planning/planning-boundary.ts'
import {isResumeRequest} from './resume-contract.ts'
import {compactGreenDiagnosis} from '../testing/test-review-policy.ts'
import {compactReviewIssue} from '../testing/compact-review.ts'

// The shared authoritative execution guard is installed for either adapter.
// Native visibility restrictions are supplementary; they never grant writes.
export function installEngineeringGuard({runtime,assignment,hideRootAgentTools,trustedReads,scoped,own,deny,isRoot,blockedThisTurn,root,cwdOf,runs,basisFor,seenTurns,sessionId,pendingPlans,stopAuthor,rejectReviewOutput,rejectTestingOutput,authorTestingResult,authorCodingIssue,checkMembership,allowedWrite,proposedSharedWrite}){
  // DSH serial agent/created runs after scoped setup/structured output and
  // before first prompt assembly. Restrict only our reserved local children.
  // The execution guard below remains authoritative even for local tools.
  runtime.onAgentCreated(({agent})=>{
    const a=assignment(agent)
    if(!a){hideRootAgentTools(agent);return}
    const allowWrite=!!a.state&&!readOnlyRole(a.role,a.mode)&&['coding','testing','refactoring'].includes(a.role)&&!(a.role==='testing'&&a.state.red?.valid)
    if(a.mode==='plan-coverage'){
      runtime.restrictPlanAudit(agent)
    }else runtime.restrictReadOnly(agent,trustedReads,canCheck(a)||canRegisterTesting(a),allowWrite,a.focusedRepair,a.correcting,a.role==='planning',canRegisterTesting(a)||canExpandTesting(a),null,canReadRedDiagnostic(a))
    a.visibilityRestricted=true
  })
  runtime.guardTool(exec=>{
    const a=assignment(exec.agent)
    if(!scoped(exec.agent))return undefined
    if(!own(exec.agent))return deny('unknown agent')
    if(a?.attemptSignal?.aborted)return deny('agent activation stopped')
    if(a?.sharedPending&&['write','edit',commandTool,'structured_output'].includes(exec.name))return deny('wait for settled shared solution mutation')
    if(a?.mode==='plan-coverage'&&!planAuditToolAllowed(exec.name))return deny('plan audit: only read, grep, glob and structured_output are allowed')
    if(a?.run.teardownFailed&&['write','edit',commandTool].includes(exec.name))return deny('process cleanup unconfirmed; workspace remains locked')
    if(isRoot(exec.agent)&&blockedThisTurn(exec.agent))return deny('FINAL RESPONSE ONLY. The Harness result is already authoritative. Do not read files, call tools, investigate, or ask questions in this turn. Report failedStage, failureClass and exact reason. Stop.')
    if(a?.focusedRepair){
      const reject=reason=>{a.focusedDenied=(a.focusedDenied??0)+1;if(a.focusedDenied>=3)a.stopFocusedRepair('focused repair repeatedly attempted prohibited discovery');return deny(reason)}
      if(['glob','grep','read_image'].includes(exec.name)||knowledgeTool(exec.name)||trustedReads.has(exec.name))return reject('focused test-source repair: use supplied diagnostics and exact assigned files; repository discovery is disabled')
      if(exec.name==='read'){let path;try{path=safePath(root,resolve(cwdOf(exec.agent),exec.arguments?.file_path))}catch{};if(!a.writablePaths?.includes(path)&&!a.state.task.codingFiles.includes(path)&&!a.state.task.testFiles.includes(path))return reject('focused test-source repair: read only assigned test sources and dependent production contracts')}
    }
    if(a?.correcting&&(knowledgeTool(exec.name)||trustedReads.has(exec.name)||discoveryTools.has(exec.name)))return deny('planning correction uses the previous plan and verified discovery; external MCP discovery is disabled')
    if(a&&knowledgeTool(exec.name)&&a.run.knowledgeUnavailable)return deny(knowledgeUnavailable)
    if(exec.name==='lsp'){
      if(!trustedReads.has('lsp')||!a||!['planning','coding','reviewing','verification'].includes(a.role)||a.mode==='scaffold'||a.correcting||a.focusedRepair||a.mode==='plan-coverage')return deny('LSP is restricted to explicitly enabled repository navigation in eligible roles')
      const issue=workspaceDiscoveryIssue(root,cwdOf(exec.agent),exec.name,exec.arguments,p=>safePath(root,p,'hash'))
      if(issue)return deny(issue)
      if(a.role==='planning'&&(a.discoveryResults>=24||/(?:^|[\\/])(?:bin|obj)(?:[\\/]|$)/i.test(exec.arguments.file_path)))return deny('Planning: use authored repository sources and the existing discovery budget')
      if(a.discovery.has(planningReadKey('lsp',{...exec.arguments,file_path:safePath(root,resolve(cwdOf(exec.agent),exec.arguments.file_path),'hash')})))return deny('identical discovery already succeeded; reuse its result')
    }
    if(a&&readTools.has(exec.name)){
      const issue=workspaceDiscoveryIssue(root,cwdOf(exec.agent),exec.name,exec.arguments,p=>safePath(root,p,'hash'))
      if(issue)return deny(issue+' Use assigned repository evidence; SDK/system discovery is not part of agent review.')
    }
    if(a&&['read','glob','grep'].includes(exec.name)){
      let args=exec.arguments??{}
      let size=0
      if(exec.name==='read'&&typeof args.file_path==='string'){
        try{const p=safePath(root,resolve(cwdOf(exec.agent),args.file_path));size=statSync(resolve(root,p)).size;args={...args,file_path:p}}catch{}
      }
      if(a.deniedDiscovery.has(planningReadKey(exec.name,args)))return deny('this discovery was already denied; use a different targeted query or return the plan')
      if(a.role==='planning'&&a.discoveryResults>=24&&exec.name!=='read')return deny('Planning discovery budget reached; use supplied project inventory and exact targeted file reads, then return the complete plan')
      if(a.role==='planning'&&/(?:^|[\\/])(?:bin|obj)(?:[\\/]|$)/i.test(String(args.file_path??args.path??'')))return deny('Planning: inspect authored project and source files, not generated bin/obj artifacts')
      const reason=planningReadDenial(exec.name,args,size,a.discovery)
      if(reason){a.deniedDiscovery.add(planningReadKey(exec.name,args));return deny(reason)}
      if(a.role==='coding'&&a.mode==='scaffold'){
        const blocked=scaffoldDiscoveryDenial(exec.name,exec.arguments??{},a.writablePaths??[],p=>safePath(root,resolve(cwdOf(exec.agent),p)),a.run.testProjects)
        if(blocked)return deny(blocked)
      }
    }
    if(isRoot(exec.agent)&&!runs.size){
      // Use only a direct user message; never infer mutation intent from tool output.
      let current
      try{current=basisFor(exec.agent)}catch{}
      if(current&&seenTurns.get(sessionId(exec.agent))===current.seq)return deny('FINAL RESPONSE ONLY. Harness already returned a result for this user turn. Report it without calling any tool.')
      if(current&&exec.name!=='harness_run'&&(pendingPlans.has(sessionId(exec.agent))||directChangeRequest(current.request)||isResumeRequest(current.request))){hideRootAgentTools(exec.agent);return deny('Call harness_run now; Planning owns repository discovery. Do not repeat discovery in Main.')}
    }
    if(a?.role==='planning'&&exec.name==='structured_output'){
      if(!a.authorPlan)return deny('Planning self-check receipt store unavailable')
      if(a.authorPlan){
        const issue=a.authorPlan.confirmationIssue(exec.arguments)
        a.run.planValidationCalls++
        if(issue){
          a.run.planValidationRejected++
          a.run.planValidationCodes.PLAN_SELF_CHECK_REQUIRED=(a.run.planValidationCodes.PLAN_SELF_CHECK_REQUIRED??0)+1
          if(a.authorPlan.rejectOutput())stopAuthor(a,'Planning self-check failed: '+issue+'; '+JSON.stringify(a.authorPlan.stats().lastDiagnostics).slice(0,5000))
          return deny(issue+' Correct only the confirmation inside this activation. Do not repeat repository discovery.')
        }
      }
      return undefined
    }
    if(a?.compactDiagnosis&&exec.name==='structured_output'){
      const {error:issue}=compactGreenDiagnosis(a.state.task,a.reviewExtra.actualGreenFailures,{structured:exec.arguments,observedPaths:[...a.observed]},p=>a.run.readAuthorSource(p))
      if(issue){rejectReviewOutput(a,exec,issue);return deny(issue+' Correct here; do not copy runner IDs or diagnostics.')}
    }
    if(a?.reviewKind&&exec.name==='structured_output'){
      const issue=compactReviewIssue(a.reviewKind,a.reviewExtra,exec.arguments,[...a.observed])
      if(issue){rejectReviewOutput(a,exec,issue);return deny(issue+' Correct this result within the same activation; do not reproduce runner inventories or the whole plan.')}
    }
    if(a?.role==='refactoring'&&exec.name==='structured_output'&&exec.arguments?.verdict==='pass'){
      const issue=refactorInspectionIssue(a.writablePaths,a.observed)
      if(issue){rejectReviewOutput(a,exec,issue);return deny(issue)}
    }
    if(a?.role==='testing'&&a.state?.architecturePending&&exec.name==='structured_output'&&exec.arguments?.verdict==='pass')return deny('Register the Testing execution scope before returning pass.')
    if(a?.registeringTesting&&['write','edit',commandTool,'structured_output',testingScopeTool].includes(exec.name))return deny('Wait for the Testing scope and baseline result.')
    if(a?.role==='testing'&&!testingScopeReady(a)&&exec.name==='structured_output'&&exec.arguments?.verdict==='pass')return deny('Baseline unavailable. Return blocked with the observed diagnostic; do not write.')
    if(a?.state?.task.sharedFiles?.length&&['coding','testing'].includes(a.role)&&exec.name==='structured_output'&&exec.arguments?.verdict==='pass'){
      try{a.run.assertShared();checkMembership(a.state.task,a.role)}catch(error){return deny(String(error))}
    }
    if(a?.role==='testing'&&a.authorChecks&&exec.name==='structured_output'){
      const {reason:issue}=authorTestingResult(a,exec.arguments,true)
      if(issue){
        rejectTestingOutput(a,exec,issue)
        return deny('Testing self-check failed: '+issue+' Correct the diagnosed issue only; do not copy runner inventory or repeat unchanged checks. Return blocked if outside your scope.')
      }
    }
    if(a?.role==='coding'&&a.authorChecks&&exec.name==='structured_output'){
      const issue=authorCodingIssue(a,exec.arguments,true)
      if(issue)return deny('Coding self-check failed: '+issue+' Correct implementation and run your assigned build and tests in this activation, or return a grounded blocker.')
    }
    if((a&&exec.name==='structured_output')||readTools.has(exec.name)||discoveryTools.has(exec.name)||trustedReads.has(exec.name))return undefined
    if(isRoot(exec.agent)&&!runs.size&&['harness_run','ask_user_question'].includes(exec.name)){
      if(exec.name==='harness_run'){let current;try{current=basisFor(exec.agent)}catch{};if(current&&seenTurns.get(sessionId(exec.agent))===current.seq)return deny('Harness already returned a result for this user turn. Respond without additional tool calls.')}
      return undefined
    }
    if(a?.codingProgressStopped&&['write','edit',commandTool].includes(exec.name))return deny('Coding has repeated an unchanged or identical failure. Return rework with the observed defect; Harness will independently diagnose GREEN.')
    if(a?.greenCheckFailed&&['write','edit',commandTool].includes(exec.name))return deny(a.state?.pendingScaffoldRepair?'Missing planned production type; return blocked for Scaffold repair. Do not retry edits/checks.':'check infrastructure or evidence failed; return blocked to Harness before further changes')
    if(a?.greenCheckRunning&&['write','edit',commandTool].includes(exec.name))return deny('controlled check in progress; wait for the result before another mutation or check')
    if(exec.name===planTool&&a?.role==='planning')return undefined
    if(exec.name===testingScopeTool&&(canRegisterTesting(a)||canExpandTesting(a)))return undefined
    if(exec.name===redDiagnosticTool)return canReadRedDiagnostic(a)?undefined:deny('Test diagnostic is scoped to the active assigned author or independent test review')
    if(exec.name===commandTool&&canCheck(a)){
      const criteria=authorCheckCriteria(a.state.task,a.role,a.mode)
      if(!criteria.some(c=>c.id===exec.arguments?.criterion_id))return deny('Use only executable criterion IDs: '+(criteria.map(c=>c.id).join(', ')||'(none)')+'. Semantic review is Host-owned; do not run it.')
      return undefined
    }
    if(a&&['write','edit'].includes(exec.name)){
      try{if(allowedWrite(a,exec.agent,exec.arguments)){
        const path=safePath(root,resolve(realpathSync.native(cwdOf(exec.agent)),exec.arguments.file_path))
        const pending=a.state.task.sharedFiles?.includes(path)?proposedSharedWrite(a,path,exec):null
        a.authorChecks?.clear();a.authorRevision=(a.authorRevision??0)+1
        const transaction=a.mode==='scaffold'?a.run.scaffoldTransactions.get(a.state):['coding','refactoring'].includes(a.role)?a.run.codingTransactions?.get(a.state)?.transaction:undefined
        transaction?.begin(path,exec.token??exec.callId,{name:exec.name,args:exec.arguments})
        if(pending)a.sharedPending=pending
        return undefined
      }}catch(error){return deny(String(error).slice(0,500))}
    }
    if(a?.role==='testing'&&['write','edit'].includes(exec.name)){
      let path;try{path=safePath(root,resolve(cwdOf(exec.agent),exec.arguments?.file_path))}catch{}
      if(path&&a.state?.task.codingFiles.includes(path)){
        a.productionWriteDenials=(a.productionWriteDenials??0)+1
        const reason='Testing cannot write production: '+path+'. Run the controlled test check and report missing API via blocked; Harness routes proven missing types to Scaffold. Never retry this write.'
        if(a.productionWriteDenials>=3)stopAuthor(a,'Testing repeated forbidden production writes: '+path)
        return deny(reason)
      }
      if(path&&!a.state?.task.testFiles.includes(path))return deny('Test source not assigned: '+path+'. '+(canExpandTesting(a)?'Before RED, request a host-confirmed scope expansion.':'Scope is fixed; report the missing test scope to Harness as blocked.')+' Do not write outside scope.')
    }
    return deny('operation is outside the assigned role or frozen task scope: '+exec.name)
  })
}
