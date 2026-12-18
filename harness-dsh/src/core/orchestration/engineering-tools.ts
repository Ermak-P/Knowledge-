import {defineTool} from '../../contracts/engineering-runtime.ts'
import {createCheckReceipt} from '../../contracts/execution-contract.ts'
import {object} from './host-protocol.ts'
import {redDiagnosticTool,canReadRedDiagnostic,planTool,testingScopeTool,canRegisterTesting,canExpandTesting,testingTaskView,commandTool,canCheck,authorCheckCriteria,reserveCodingCheck ,frozenTestEvidence} from './role-policy.ts'
import {readRedDiagnostic} from '../evidence/red-evidence.ts'
import {architecturePlanSchema,testingScopeSchema} from '../planning/architecture-plan.ts'
import {handoffJournal} from '../ui/handoff-state.ts'
import {testingQualityPreflight,testingCompilationObservation} from '../testing/testing-author-policy.ts'
import {hashFiles} from '../../dotnet/discovery/workspace-paths.ts'
import {classifyRedFailures} from '../testing/red-cause-policy.ts'
import {scaffoldRepairDecision} from '../workspace/scaffold-transaction.ts'
import {renderAuthorCheck} from './author-check-feedback.ts'

// The controlled tools share one registration and execution contract for DSH
// and OpenCode. Their guards and trusted settlement remain separate.
export function registerEngineeringTools({runtime,assignment,stopAuthor,referenceIssues,autoRegisterShared,checkMembership,root,controlledCheck}){
  runtime.registerTool(defineTool(redDiagnosticTool,'Read retained test diagnostics without executing tests or accessing files. D ids: latest author test check; F ids: assigned independent review. Default detail includes message/stack. Use field=message, stackTrace or cases with returned offset; id=list pages groups. inputsEdited=true means historical. diagnosticTruncated is qualification status; fullDiagnosticAvailable indicates original text is retained.',object({id:{type:'string'},field:{type:'string',enum:['detail','message','stackTrace','cases']},offset:{type:'integer'}},['id']),async(args,exec)=>{
    const a=assignment(exec.agent)
    if(!canReadRedDiagnostic(a)||a.attemptSignal.aborted||a.run.signal.aborted||exec.signal.aborted)throw Error('Test diagnostics unavailable outside active assigned author or review')
    const row=readRedDiagnostic(a.redDiagnostics,args.id,args.field,args.offset)
    if(!row)throw Error('Unknown or superseded test diagnostic id/page: '+String(args.id).slice(0,40))
    return JSON.stringify({...row,...(a.diagnosticCheck?{checkId:a.diagnosticCheck.checkId,criterionId:a.diagnosticCheck.criterionId,inputsEdited:a.diagnosticCheck.authorRevision!==(a.authorRevision??0)}:{})})
  }),{when:({agent})=>canReadRedDiagnostic(assignment(agent))})
  runtime.registerTool(defineTool(planTool,'Submit one compact production architecture plan as soon as sufficient. Harness schedules agents; Testing selects or creates tests within testRoots. Correct only reported defects. On valid:true return only planId via structured_output; no write permission is granted.',architecturePlanSchema,async(args,exec)=>{
    const a=assignment(exec.agent)
    if(a?.role!=='planning'||a.attemptSignal.aborted||a.run.signal.aborted)throw Error('plan validation is Planning-only')
    if(!a.authorPlan)throw Error('Planning self-check receipt store unavailable')
    a.run.planSelfChecks=(a.run.planSelfChecks??0)+1
    const result=await a.authorPlan.validate(args,async raw=>{
      return a.run.validateArchitecture(raw,false)
    })
    if(!result.valid){
      handoffJournal.diagnostic(a.run.id,{kind:'validation',agentId:exec.agent.id,tool:planTool,diagnostics:result.diagnostics,detail:'Plan rejected; remaining checks: '+result.remainingChecks})
      a.run.planSelfCheckRejected=(a.run.planSelfCheckRejected??0)+1
      for(const row of result.diagnostics??[])a.run.planValidationCodes[row.code]=(a.run.planValidationCodes[row.code]??0)+1
    }
    if(result.exhausted)stopAuthor(a,'Planning self-check failed: '+(result.duplicate?'identical rejected architecture repeated without progress; ':'10 correction attempts exhausted; ')+JSON.stringify(result.diagnostics).slice(0,7000))
    return JSON.stringify({valid:result.valid,diagnostics:result.diagnostics,remainingChecks:result.remainingChecks,...(result.clarification?{clarification:true}:{}),...(result.valid?{planId:result.planId,note:'Plan saved. Return only {"planId":"'+result.planId+'"} via structured_output. Independent semantic review remains mandatory.'}:{})})
  }),{when:({agent})=>assignment(agent)?.role==='planning'})
  runtime.registerTool(defineTool(testingScopeTool,'Select exact test files and one test project. Harness derives production builds, adds the test criterion and obtains the pre-edit baseline. Then use the returned task.criteria to write and check tests.',testingScopeSchema,async(args,exec)=>{
    const a=assignment(exec.agent)
    if(!(canRegisterTesting(a)||canExpandTesting(a))||a.registeringTesting||a.attemptSignal.aborted||a.run.signal.aborted)throw Error('Testing scope registration is unavailable')
    const expanding=!a.state.architecturePending
    const signal=AbortSignal.any([exec.signal,a.attemptSignal,a.run.signal])
    a.registeringTesting=true
    let pending
    try{
      pending=expanding?a.run.expandTesting(a.state,args,signal):a.run.registerTesting(a.state,args,signal)
      a.run.checks.add(pending)
      const result=await pending
      if(!result.valid){
        const rejection=a.scopeRejections.reject(result.diagnostics)
        const absent=['verdict','detail','testFiles','testTarget'].filter(k=>!Object.hasOwn(args??{},k))
        const actual={missing:absent,testFramework:args?.testFramework??'host-default:nunit',testTarget:args?.testTarget??null,testFiles:Array.isArray(args?.testFiles)?args.testFiles.length:null,buildTargets:Array.isArray(args?.buildTargets)?args.buildTargets.length:null}
        handoffJournal.diagnostic(a.run.id,{kind:'validation',agentId:exec.agent.id,taskId:a.state.task.id,tool:testingScopeTool,diagnostics:result.diagnostics,detail:'Testing scope rejected; submitted '+JSON.stringify(actual)+'; rejection '+rejection.total+'; remaining '+rejection.remaining})
        if(rejection.exhausted)stopAuthor(a,'Testing scope registration failed without progress: '+JSON.stringify(result.diagnostics).slice(0,4000)+'; submitted '+JSON.stringify(actual))
        return JSON.stringify({...result,remainingChecks:rejection.remaining,submittedFields:actual,nextAction:'Correct the diagnosed fields only. NUnit and mandatory builds are supplied by Host; do not resubmit unchanged defects.'})
      }
      if(result.valid){
        a.authorChecks.clear();a.authorRevision++
        a.baselineFailures=result.baseline?.failures??[]
        a.recoveryFailures=result.baseline?.recoveryFailures??[]
        a.baselineRows=result.baseline?.baselineFailureRows
        // The Host has already proved that the selected baseline cannot be
        // resolved by this Testing increment. Stop this author before any
        // pointless RED repair or repeated scope discovery.
        if(a.state.registrationBaseline?.planConflict)stopAuthor(a,a.state.registrationBaseline.planConflict.reason)
      }
      return JSON.stringify(result.valid?{...result,task:testingTaskView(result.task)}:result)
    }finally{if(pending)a.run.checks.delete(pending);a.registeringTesting=false}
  }),{when:({agent})=>canRegisterTesting(assignment(agent))||canExpandTesting(assignment(agent))})
  runtime.registerTool(defineTool(commandTool,'Execute a build, test or allowed file criterion from task.criteria by ID. Never execute nonExecutableCriteria or semantic review. No arbitrary commands.',object({criterion_id:{type:'string'}},['criterion_id']),async(args,exec)=>{
    const a=assignment(exec.agent)
    if(!canCheck(a))throw Error('checks are not available in this role or phase; the trusted host executes mandatory checks')
    a.run.assertShared?.()
    if(a.sharedPending)throw Error('shared solution mutation not settled')
    const criteria=authorCheckCriteria(a.state.task,a.role,a.mode),c=criteria.find(x=>x.id===args.criterion_id)
    if(!c)throw Error('unknown deterministic criterion; executable IDs: '+(criteria.map(x=>x.id).join(', ')||'(none)')+'. Semantic review is not a runnable check.')
    if(a.role==='testing'&&frozenTestEvidence(a.state))throw Error('frozen tests are not writable or author-checkable')
    const signal=AbortSignal.any([exec.signal,a.run.signal,a.attemptSignal])
    if(signal.aborted)throw Error('check cancelled')
    if(a.role==='testing'){
      const issues=referenceIssues(a)
      if(issues.length){
        a.authorChecks?.delete(c.id);a.testingMetrics.qualityBlocks++
        const rejected=a.qualityPreflightGuard.reject(JSON.stringify(issues),a.authorRevision)
        if(rejected.exhausted)stopAuthor(a,'Testing repeated invalid ProjectReference: '+JSON.stringify(issues).slice(0,2000))
        return JSON.stringify({outcome:'not-run',classifier:'test_quality_failure',qualityIssues:issues,nextAction:'Fix the project reference before build or test.'})
      }
    }
    autoRegisterShared(a,exec.agent)
    if(a.state.task.sharedFiles?.length)checkMembership(a.state.task,a.role)
    if(a.role==='testing'){
      const recovered=a.qualityRecovery
      const currentDigest=recovered?.digest===undefined?undefined:hashFiles(root,a.state.task.testFiles.filter(p=>/\.cs$/i.test(p)))
      const preflight=testingQualityPreflight({role:a.role,baselineCompileRepair:a.baselineCompileRepair,recovered,currentDigest,inspect:()=>a.run.authorTestQuality?.(a.state)??[]})
      if(preflight){
        a.authorChecks?.delete(c.id)
        a.testingMetrics.qualityBlocks++
        const rejected=a.qualityPreflightGuard.reject(JSON.stringify(preflight.qualityIssues),a.authorRevision)
        a.lastQualityCriterion=c.id
        if(rejected.exhausted){a.qualityPreflightExhausted=true;stopAuthor(a,'Testing quality preflight repeated without progress: '+JSON.stringify(preflight.qualityIssues).slice(0,2000))}
        return JSON.stringify(preflight)
      }
      a.lastQualityCriterion=undefined
    }
    const testingDigest=a.role==='testing'?hashFiles(root,[...a.state.task.codingFiles,...a.state.task.testFiles,...(a.state.task.sharedFiles??[])]):null
    if(testingDigest){
      const repeated=a.testingCheckProgress.before(c.id,testingDigest,a.authorChecks.has(c.id))
      if(repeated){
        a.testingMetrics.unchangedChecksPrevented++
        if(repeated.exhausted)stopAuthor(a,'Testing repeated unchanged or previously rejected source states')
        return JSON.stringify(repeated)
      }
    }
    const codingDigest=a.codingCheckProgress?hashFiles(root,[...a.state.task.codingFiles,...a.state.task.testFiles,...(a.state.task.sharedFiles??[])]):null
    if(codingDigest){
      const repeated=a.codingCheckProgress.before(c.id,codingDigest,a.authorChecks.has(c.id))
      if(repeated){if(repeated.exhausted)a.codingProgressStopped=true;return JSON.stringify({...repeated,nextAction:repeated.exhausted?'Return rework; Harness will independently diagnose the last failed GREEN.':'Repair the actual defect or return the result; no repeat build/test.'})}
    }
    if(!reserveCodingCheck(a,c.kind))return JSON.stringify({outcome:'not-run',reason:'Role check budget exhausted; return a grounded blocker or rework, never pass without the required current receipts'})
    if(a.mode==='scaffold'){
      const digest=hashFiles(root,a.writablePaths??a.state.task.codingFiles)
      if(a.lastScaffoldDigest===digest)return JSON.stringify({outcome:'not-run',reason:'Unchanged assigned sources since the last controlled build; do not repeat it. Return the result or repair only authorized source diagnostics.'})
      a.lastScaffoldDigest=digest
    }
    const authorRevision=a.authorRevision
    const previous=a.authorChecks?.get(c.id)
    if(a.authorChecks)a.authorChecks.delete(c.id)
    const reuse=a.role==='coding'?a.run.checkReceipts.get(a.state)?.get(c.id):createCheckReceipt(c,previous)
    const guardedTddTest=a.role==='coding'&&a.state.red?.valid&&c.kind==='test'
    a.greenCheckRunning=true
    let pending,value,causes=[]
    try{
      const scaffold=a.role==='coding'&&a.mode==='scaffold'
      pending=scaffold?a.run.scaffoldSelfCheck(a.state,signal):controlledCheck(a.run,exec.agent,a.state,c,signal,reuse)
      a.run.checks.add(pending)
      value=await pending
      if(value.outcome!=='pass'||value.cleanupIncomplete)handoffJournal.diagnostic(a.run.id,{kind:'check',agentId:exec.agent.id,taskId:a.state.task.id,phase:a.mode,criterion:c.id,check:value,detail:'Agent-controlled check; not a final acceptance verdict'})
      if(a.role==='testing'){
        const route=value.classifier==='compile_failure'&&!frozenTestEvidence(a.state)?a.run.missingScaffoldRoute?.(a.state,value.compileErrors):null
        if(route){a.state.pendingScaffoldRepair={...route,errors:value.compileErrors};a.greenCheckFailed=true;handoffJournal.diagnostic(a.run.id,{kind:'validation',taskId:a.state.task.id,phase:'testing',detail:route.reason});return JSON.stringify({outcome:'fail',classifier:'compile_failure',compileErrors:value.compileErrors,handoffRequired:true,nextAction:'Missing approved production type; return blocked immediately. Harness will route to Scaffold. Do not edit production or change tests to evade the missing type.'})}
        causes=c.kind==='test'?classifyRedFailures(value.failures??[],a.state.task,path=>a.run.readAuthorSource(path)):[]
        const stalled=a.testingCheckProgress.after(c.id,testingDigest,value,causes,a.state.task.tdd&&!a.baselineCompileRepair)
        if(stalled)stopAuthor(a,stalled)
        if(c.kind==='test'){
          const compilation=testingCompilationObservation(value)
          if(a.testingMetrics.firstTestCompilation===null&&compilation!==null)a.testingMetrics.firstTestCompilation=compilation
          if(compilation!==null&&!value.reused)a.testingMetrics.testCompilationAttempts++
        }
        if(value.reused)a.testingMetrics.reusedChecks++
        a.state.lastTestingCheck={criterionId:c.id,kind:c.kind,classifier:value.classifier??(c.kind==='build'&&value.outcome==='fail'?'compile_failure':undefined),outcome:value.outcome,summary:value.summary,compileErrors:value.compileErrors??[],sdkDiagnostics:value.sdkDiagnostics??[],buildDiagnosis:value.buildDiagnosis}
      }
      if(codingDigest){
        const causes=(value.failures??[]).map(f=>({name:f.name,cause:'green-failure:'+String(f.message??'').slice(0,1000)}))
        const stalled=a.codingCheckProgress.after(c.id,codingDigest,value,causes,false)
        if(stalled){a.codingProgressStopped=true;a.run.failedCodingChecks.add(a.state)}
      }
      if(guardedTddTest){
        if(value.classifier==='test_failure'){
          const findings=a.run.suspectedFrozenOracleFindings(a.state)
          if(findings.length){a.codingProgressStopped=true;a.frozenOracleFindings=findings}
        }
        if(value.outcome==='pass')a.run.failedCodingChecks.delete(a.state)
        else a.run.failedCodingChecks.add(a.state)
      }
      if(value.outcome==='unverified'&&value.classifier!=='compile_failure'||value.cleanupIncomplete||(!scaffold&&c.kind==='test'&&value.outcome==='fail'&&!['compile_failure','test_failure'].includes(value.classifier))){
        a.greenCheckFailed=true
        if(a.role==='coding')a.run.failedCodingChecks.add(a.state)
      }
      if(scaffold){
        const decision=scaffoldRepairDecision(value,a.writablePaths??[])
        a.scaffoldRepairPaths=new Set(decision.writablePaths)
        if(decision.handoff||value.outcome!=='pass'&&a.checkCalls>=2)a.greenCheckFailed=true
        return JSON.stringify({kind:'build',outcome:value.outcome,summary:value.summary,compileErrors:value.compileErrors??[],sdkDiagnostics:value.sdkDiagnostics??[],buildDiagnosis:value.buildDiagnosis,...(a.greenCheckFailed?{handoffRequired:true,nextAction:'No authorized source repair; stop edits and return blocked.'}:{})})
      }
    }finally{if(pending)a.run.checks.delete(pending);a.greenCheckRunning=false}
    const rendered=renderAuthorCheck({a,c,value,guardedTddTest,causes})
    a.receipts.set(exec.token??exec.callId,{rendered,value,criterion:c,authorRevision})
    return rendered
  }),{when:({agent})=>{const a=assignment(agent);return canCheck(a)||canRegisterTesting(a)}})
}
