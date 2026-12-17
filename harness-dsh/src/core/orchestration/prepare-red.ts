import {compactCompileDiagnostics,createCompileRepairHistory,compilerRepairGuidance} from '../recovery/compile-repair.ts'
import {resultSchema,testingSchema} from './role-schemas.ts'
import {compactReviewSchema,compactReviewIssue} from '../testing/compact-review.ts'
import {scaffoldTask,plannedFramework} from '../planning/planning-boundary.ts'
import {redExpectationError} from '../../reprolab/red-verifier.ts'
import {coverageAuditInput} from '../testing/test-review-policy.ts'
import {preservesTestInventory,mergeTestInventory} from '../testing/test-result-inventory.ts'

// Establish and freeze a qualified RED before Coding can implement behavior.
export async function prepareRed(s,{host,book,request,signal,progress,check,child,settleReview,taskPrompt,recoverScaffold}){
  const restart=s.testingRepair
  const scaffoldPaths=restart?[]:host.scaffoldPaths?.(s)??[]
  const apiRequirements=s.task.criteria.filter(c=>['review','file'].includes(c.kind)&&scaffoldPaths.includes(c.target))
  if(scaffoldPaths.length){
    await host.beginScaffold?.(s,scaffoldPaths)
    let scaffoldRepair='Create only compile-ready project/API stubs and explicitly assigned approved controls. Build/test criteria describe future behavior, not scaffold completion. Do not implement behavior or create tests. Run the controlled production build and fix compilation errors before returning; do not satisfy final behavior criteria now.'
    let writable=scaffoldPaths,accessRepair=false
    for(let attempt=0;attempt<2;attempt++){
      const beforeRepair=attempt>0?(host.scaffoldRepairDigest?.(s,writable)??host.codingInputDigest?.(s)):undefined
      const friendsBefore=accessRepair?host.friendGrantDigest?.(s):undefined
      const scaffold=await child('coding',s,{task:scaffoldTask(s.task,writable),apiRequirements,mode:'scaffold',scaffoldRepair:attempt>0,writablePaths:writable,repair:scaffoldRepair},resultSchema)
      if(scaffold.structured.verdict!=='pass'){
        if(s.lastScaffoldFailure?.classifier==='compile_failure'&&await recoverScaffold?.(s,scaffoldPaths))break
        throw Error(s.lastScaffoldFailure?'Scaffold check '+s.lastScaffoldFailure.classifier+': '+s.lastScaffoldFailure.summary:'TDD scaffold failed: '+scaffold.structured.detail)
      }
      if(friendsBefore!==undefined&&host.friendGrantDigest(s)!==friendsBefore)throw Error('scaffold API repair changed friend-assembly declarations')
      if(beforeRepair!==undefined&&beforeRepair===(host.scaffoldRepairDigest?.(s,writable)??host.codingInputDigest?.(s)))throw Error('scaffold compilation repair made no changes; compilation not repeated; '+scaffoldRepair)
      progress('scaffold-build',s.task)
      const built=await host.scaffoldCheck?.(s,scaffoldPaths,signal)
      if(!built||built.outcome==='pass'){
        const issues=[...(host.scaffoldApiIssues?.(s)??[]),...(host.scaffoldStubIssues?.(s,scaffoldPaths)??[])]
        if(!issues.length){await host.commitScaffold?.(s);break}
        progress('scaffold-api-validation',s.task,JSON.stringify(issues))
        const paths=[...new Set(issues.map(i=>i.path))]
        if(attempt!==0||issues.some(i=>!i.repairable)||paths.some(p=>!scaffoldPaths.includes(p)||!/\.cs$/i.test(p)))throw Error('inaccessible scaffold test API: '+JSON.stringify(issues))
        writable=paths;accessRepair=true
        scaffoldRepair='Repair only the proven accessibility, explicit API signature/modifier or default-success scaffold stub defects in these assigned scaffold files. For an explicitly identified new placeholder replace its body with throw new System.NotImplementedException(); preserve Main delegation. Keep the frozen API contract, no new files or friend grants, no implementation, no test edits. '+JSON.stringify(issues)
        continue
      }
      if(attempt!==0||!built.compileErrors?.length){
        if(await recoverScaffold?.(s,scaffoldPaths,built))break
        throw Error('TDD scaffold build failed: '+built.summary)
      }
      writable=[...new Set(built.compileErrors.map(e=>e.path))]
      if(!writable.length||writable.some(p=>!scaffoldPaths.includes(p)||!/\.cs$/i.test(p))){
        if(await recoverScaffold?.(s,scaffoldPaths,built))break
        throw Error('TDD scaffold build failed: unlocated or out-of-scope compilation repair; '+built.summary)
      }
      scaffoldRepair='Fix only the reported C# compilation defects in these exact assigned source files; keep requested behavior unimplemented. CS5001 with related CS0028 means restore a legal static Main and keep injected I/O in a separate testable method. Do not change project files or invent API requirements. '+JSON.stringify(built.compileErrors)
    }
  }
  const recoverMissingScaffold=async(base,route)=>{
    if(s.missingScaffoldRecoveryUsed||!host.repairMissingScaffold||!route?.paths?.length)throw Error('Missing production scaffold repair not eligible: '+(route?.reason??'no trusted route'))
    s.missingScaffoldRecoveryUsed=true
    progress('scaffold-repair',s.task,route.reason)
    const repaired=await host.repairMissingScaffold(s,base,route,async()=>{
      const result=await child('coding',s,{task:scaffoldTask(s.task,route.paths),mode:'scaffold',scaffoldRepair:true,writablePaths:route.paths,repair:'Create ONLY the confirmed missing planned public type declarations and behavior-free NotImplementedException stubs. Preserve existing code, tests and API contracts. Do not register/implement requested behavior yet. '+JSON.stringify(route.errors??[])},resultSchema)
      if(result.structured.verdict!=='pass')throw Error('Missing production scaffold repair failed: '+result.structured.detail)
    },signal)
    s.pendingScaffoldRepair=undefined
    const next=base.comparable?repaired:await host.baseline(s,signal)
    if(s.registrationRequired)s.registrationBaseline=next
    return next
  }
  let initialTesting=null,baseline=restart?s.redBaseline:undefined
  if(restart&&(!baseline?.comparable||!host.coverageReview?.(s)))throw Error('Testing restart requires an original comparable RED baseline and independent coverage review')
  if(s.architecturePending&&host.autoRegisterTesting){
    const automatic=await host.autoRegisterTesting(s,signal)
    if(automatic)baseline=s.registrationBaseline
  }
  if(s.architecturePending){
    // Testing registers its execution scope and obtains a host baseline
    // inside the same activation, before any test mutation.
    initialTesting=await child('testing',s,{...taskPrompt(s),mode:'RED',registerTesting:true},testingSchema)
    baseline=s.registrationBaseline
    if(s.architecturePending||!baseline)throw Error('Testing did not register a qualified execution contract: '+initialTesting.structured.detail)
    const baselineRoute=!baseline.comparable?host.missingScaffoldRoute?.(s,baseline.compileErrors):null
    const missingRoute=s.pendingScaffoldRepair??(baselineRoute?{...baselineRoute,errors:baseline.compileErrors}:null)
    if(s.testingScopeExpanded)s.expandedBaselineConsumed=true
    if(missingRoute){baseline=await recoverMissingScaffold(baseline,missingRoute);initialTesting=null}
    if(baseline.comparable&&initialTesting&&initialTesting.structured.verdict!=='pass'&&!initialTesting.noRedCandidate)throw Error('Testing did not prepare RED: '+initialTesting.structured.detail)
    if(initialTesting&&!initialTesting.noRedCandidate&&baseline.comparable&&host.rebaselineExtensionRecovery){baseline=await host.rebaselineExtensionRecovery(s,baseline,signal);s.registrationBaseline=baseline}
    if(!baseline.comparable)initialTesting=null // existing baseline repair route below
  }else if(!baseline){
    progress('tdd-baseline',s.task)
    baseline=await host.baseline(s,signal)
  }
  if(!baseline.comparable&&s.autoTestingScope){
    const route=host.missingScaffoldRoute?.(s,baseline.compileErrors)
    if(route)baseline=await recoverMissingScaffold(baseline,{...route,errors:baseline.compileErrors})
  }
  let contractCorrectionUsed=false,qualityRepairCount=0,lastQuality=null,outcomeRepairUsed=false,scaffoldRecoveryUsed=false,lastCompileOwner=null,expectedAfterScaffold,requiredInventory=[...(restart?.red?.redResults??restart?.satisfied?.results??[])],requiredExpected=[],coverageRepairUsed=false,coverageCheckedDigest,selectorCorrectionUsed=false,requiredCaseInventory=[...(restart?.red?.redCaseInventory??restart?.satisfied?.caseInventory??[])]
  if(initialTesting)expectedAfterScaffold=initialTesting.noRedCandidate?null:initialTesting.structured.expectedFailures
  let compileRepairs=0,pendingCompileRepair
  const compileHistory=createCompileRepairHistory()
  const registerCompile=errors=>{
    if(compileRepairs>=3)throw Error('RED compilation repair limit reached: '+JSON.stringify(compactCompileDiagnostics(errors)).slice(0,3000))
    compileHistory.observe(errors,host.testSourceDigest?.(s))
    compileRepairs++
  }
  const compileRepairPayload=(errors,routeReason)=>{
    const exactEdits=host.compileRepairSuggestions?.(s,errors)??[]
    const exactEditsComplete=errors.length>0&&errors.every(e=>e.code==='CS0182'&&exactEdits.some(edit=>edit.path===e.path&&e.line>=edit.firstLine&&e.line<=edit.lastLine))
    return {errors:compactCompileDiagnostics(errors),totalDiagnostics:errors.length,attempt:compileRepairs,routeReason,previousRejectedDiagnostics:compileHistory.previous(),strategyHints:compilerRepairGuidance(errors,plannedFramework(s.task)),exactEdits,exactEditsComplete,instruction:'Fix all occurrences of each observed compiler error in the listed files, not just sample locations. Read affected source and confirm framework and overloads. Apply supplied exactEdits when the before excerpt matches current source; do not substitute invented APIs. They are bounded source-derived candidates, not proof of success. When exactEditsComplete is true, apply only these edits, preserving every other byte where possible. Previous rejected diagnostics are real compiler observations; do not reintroduce them. Treat strategy hints as applicable only to matching source. Preserve every test case, exact data, identities and assertion intentions. Use framework-supported runtime case sources when attribute argument types are invalid. Do not change production or project controls or bypass accessibility. Host compiler verification alone establishes success.'}
  }
  const preserveInventory=rows=>{requiredInventory=mergeTestInventory(requiredInventory,rows)}
  const selectorKey=e=>JSON.stringify([e.name,e.caseCount??null])
  const preserveExpected=rows=>{if(Array.isArray(rows))requiredExpected=[...new Set([...requiredExpected,...rows.filter(e=>e&&typeof e.name==='string'&&e.name.trim()).map(selectorKey)])]}
  const repairTests=async extra=>{
    const requested=(extra.compileRepair?.errors??extra.qualityIssues)?.map(e=>e.path)
    const paths=restart?(requested??restart.paths).filter(p=>restart.paths.includes(p)):requested
    if(restart&&(!paths.length||requested?.some(p=>!restart.paths.includes(p))))throw Error('Testing restart repair exceeds independently diagnosed test scope')
    const repair=()=>child('testing',s,{...taskPrompt(s),mode:'RED-repair',...extra},testingSchema)
    const before=extra.qualityIssues?host.testSourceDigest?.(s):undefined
    const result=await (host.repairTests?host.repairTests(s,repair,signal,paths?[...new Set(paths)]:undefined):repair())
    if(extra.qualityIssues&&(result.structured.verdict==='pass'||result.noRedCandidate)&&before!==undefined&&before===host.testSourceDigest?.(s))throw Error('RED test quality failed: repair made no source changes; tests not repeated')
    return result
  }
  // Do not confuse a broken existing test project with a new project.
  // Restore compilation in assigned test sources, then get real baseline evidence.
  while(!baseline.comparable&&baseline.compileErrors?.length&&baseline.compileRoute?.owner==='testing'){
    registerCompile(baseline.compileErrors)
    progress('baseline-compile-repair',s.task,baseline.reason)
    const before=host.testSourceDigest?.(s)
    const repaired=await repairTests({baselineCompileRepair:true,compileRepair:compileRepairPayload(baseline.compileErrors,baseline.compileRoute.reason),expectedFailures:[],baselineFailures:[]})
    if(repaired.structured.verdict!=='pass'||before!==undefined&&before===host.testSourceDigest?.(s))throw Error('TDD baseline compilation repair failed or made no changes: '+baseline.reason)
    progress('tdd-baseline',s.task)
    baseline=await host.baseline(s,signal)
    if(s.registrationRequired)s.registrationBaseline=baseline
    check()
    host.recordCompileRepairOutcome?.(s,repaired,baseline.comparable?{status:'pass',detail:'Baseline compiler and test execution verified'}:{status:'rework',detail:baseline.reason??'Baseline not verified'})
  }
  if(!baseline.comparable){
    const error=Error('TDD baseline unavailable'+(baseline.reason?': '+baseline.reason:''))
    if(baseline.planConflict&&!s.red?.valid&&!restart){error.code='PLAN_CROSS_TASK_RED';error.planConflict=baseline.planConflict}
    throw error
  }
  compileHistory.reset()
  // A moved line is not a new defect. Permit one further repair only
  // if the earlier findings made measurable progress and new findings
  // remain. Bound the whole pre-RED loop independently.
  const qualityCounts=issues=>{const counts=new Map();for(const q of issues){const k=JSON.stringify([q.path,q.scope??'',q.kind]);counts.set(k,(counts.get(k)??0)+1)}return counts}
  const registerQuality=issues=>{
    const next=qualityCounts(issues)
    if(qualityRepairCount>=2)throw Error('RED test quality failed: correction limit; '+JSON.stringify(issues.slice(0,8)))
    if(lastQuality){
      const persistent=[...next].reduce((n,[k,v])=>n+Math.min(v,lastQuality.get(k)??0),0)
      const previous=[...lastQuality.values()].reduce((a,b)=>a+b,0)
      if(persistent>=previous)throw Error('RED test quality failed: previous findings persist; '+JSON.stringify(issues.slice(0,8)))
    }
    qualityRepairCount++;lastQuality=next
  }
  if(restart){
    const before=host.testSourceDigest?.(s)
    const repaired=await repairTests({coverageIssues:restart.diagnosis.detail,...(restart.regression?{instruction:'Add only new regression cases for the uncovered required behavior through its actual required public boundary; read the diagnosed production dependencies. Preserve existing test source, assertions and passing cases. Obtain a genuine failing test on current unchanged production using FluentAssertions to assert the intended behavior (including expected successful calls which currently throw).'}:{greenDiagnosis:restart.diagnosis,instruction:'Correct only the diagnosed test-defect oracle(s), never assertions classified as production defects. Preserve all original requirements, valid assertions and executed case identities. Do not edit production or fit the test to the prior implementation. Obtain a fresh valid RED.'}),expectedFailures:restart.regression?[]:(restart.red.redExpected??[]).map(name=>({name})),baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]})
    if(repaired.structured.verdict!=='pass'||before!==undefined&&before===host.testSourceDigest?.(s))throw Error('Testing restart made no verified test correction')
    expectedAfterScaffold=repaired.structured.expectedFailures
    if(host.rebaselineAfterQualityRepair)baseline=await host.rebaselineAfterQualityRepair(s,baseline,signal)
  }
  const initialQuality=host.testQuality?.(s)??[]
  // Existing unfinished tests can be repaired directly, without an extra
  // authoring agent or blindly reusing the old failing contract.
  if(!restart&&!initialTesting&&!s.autoTestingScope&&initialQuality.length&&baseline.recoveryFailures?.length){
    registerQuality(initialQuality)
    progress('red-test-quality-repair',s.task,JSON.stringify(initialQuality.slice(0,8)))
    const repaired=await repairTests({qualityIssues:initialQuality,expectedFailures:baseline.recoveryFailures,baselineFailures:baseline.failures,recoveryFailures:baseline.recoveryFailures})
    if(repaired.structured.verdict!=='pass')throw Error('RED test quality failed: '+repaired.structured.detail)
    if(host.rebaselineAfterQualityRepair)baseline=await host.rebaselineAfterQualityRepair(s,baseline,signal)
    expectedAfterScaffold=repaired.structured.expectedFailures
  }
  let requalifiedRed,priorPassingTestSources=[]
  const retainOriginalSources=()=>{
    if(!host.readReviewSource)throw Error('Coverage correction requires original source evidence')
    const sources=s.task.testFiles.filter(p=>/\.cs$/i.test(p)).map(path=>({path,source:host.readReviewSource(path)}))
    if(sources.some(row=>typeof row.source!=='string')||sources.reduce((n,row)=>n+Buffer.byteLength(row.source),0)>64000)throw Error('Coverage correction original source evidence unavailable')
    return sources
  }
  const replanCandidates=()=>[...book.tasks.values()].filter(t=>t!==s&&!t.attempts&&!t.red&&!t.satisfied).map(t=>({id:t.task.id,codingFiles:t.task.codingFiles,requirements:(t.architecturePending??t.task).requirements??[]}))
  const planConflictError=(conflict,fingerprint)=>Object.assign(Error('TDD plan conflict: '+conflict.detail),{code:'PLAN_CROSS_TASK_RED',planConflict:{...conflict,reason:conflict.detail,testTarget:s.task.criteria.find(c=>c.kind==='test')?.target,fingerprint}})
  redAttempts:for(let attempt=0;attempt<10;attempt++){
    check()
    let expected=expectedAfterScaffold
    expectedAfterScaffold=undefined
    if(expected===undefined){
      const tested=await child('testing',s,{...taskPrompt(s),mode:'RED',baseline:{comparable:baseline.comparable,newProject:baseline.newProject===true,failures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]},baselineFailureRows:baseline.baselineFailureRows,},testingSchema)
      if(s.pendingScaffoldRepair){baseline=await recoverMissingScaffold(s.registrationBaseline??baseline,s.pendingScaffoldRepair);continue}
      if(tested.structured.verdict!=='pass'&&!tested.noRedCandidate)throw Error('Testing did not prepare RED: '+tested.structured.detail)
      if(s.testingScopeExpanded&&s.registrationBaseline&&s.registrationBaseline!==baseline&&!s.expandedBaselineConsumed){baseline=s.registrationBaseline;s.expandedBaselineConsumed=true}
      if(!tested.noRedCandidate&&host.rebaselineExtensionRecovery){baseline=await host.rebaselineExtensionRecovery(s,baseline,signal);if(s.registrationRequired)s.registrationBaseline=baseline}
      expected=tested.noRedCandidate?null:tested.structured.expectedFailures
    }
    if(expected===null){
      if(host.recoveryPolicy.decide(s.task.id,'passing-suite',{verified:true,safe:!restart,available:!!host.qualifySatisfied&&!!host.coverageReview?.(s)&&!!host.confirmReviewSnapshot&&!!host.checkTdd},'Current author receipts pass without RED').action!=='qualify')throw Error('Already-satisfied qualification unavailable; actual RED required')
      progress('already-satisfied-check',s.task)
      const candidate=await host.qualifySatisfied(s,baseline,signal)
      check()
      if(candidate.qualityIssues?.length){
        registerQuality(candidate.qualityIssues)
        progress('red-test-quality-repair',s.task,JSON.stringify(candidate.qualityIssues.slice(0,8)))
        const repaired=await repairTests({qualityIssues:candidate.qualityIssues,expectedFailures:[],baselineFailures:baseline.failures??[],allowAlreadySatisfied:true})
        if(repaired.structured.verdict!=='pass'&&!repaired.noRedCandidate)throw Error('Already-satisfied test quality repair failed: '+repaired.structured.detail)
        expectedAfterScaffold=repaired.noRedCandidate?null:repaired.structured.expectedFailures
        continue
      }
      const seal=candidate.satisfaction
      if(!seal||seal.kind!=='already-satisfied'||!seal.workspaceFingerprint?.available||!seal.caseInventory?.length||!host.checkTdd(s,seal))throw Error('Already-satisfied qualification failed: '+candidate.reason)
      if(!preservesTestInventory(seal.results??[],requiredInventory)||!preservesTestInventory(seal.caseInventory,requiredCaseInventory))throw Error('Already-satisfied coverage repair removed previously executed tests')
      const productionReviewPaths=host.reviewProductionPaths?.(s)??s.task.codingFiles.filter(p=>/\.cs$/i.test(p))
      const payload={...taskPrompt(s),mode:'already-satisfied',request,productionReviewPaths,replanCandidates:replanCandidates(),executedCaseInventory:seal.caseInventory,originalSources:candidate.originalSources??[],...(priorPassingTestSources.length?{priorPassingTestSources}:{})}
      const reviewed=await child('verification',s,payload,compactReviewSchema)
      const invalid=compactReviewIssue('coverage',payload,reviewed.structured,reviewed.observedPaths)
      if(invalid||!reviewed.fingerprint?.available||book.lib.s.compareFingerprints(seal.workspaceFingerprint,reviewed.fingerprint)!=='same'||!host.confirmReviewSnapshot(reviewed.fingerprint,s.task.id)||!host.checkTdd(s,seal)){
        settleReview(reviewed,'rejected',invalid??'Already-satisfied evidence stale');throw Error('Already-satisfied review unverified: '+(invalid??'snapshot or test inputs changed'))
      }
      settleReview(reviewed,reviewed.structured.verdict,reviewed.structured.detail)
      if(reviewed.structured.planConflict)throw planConflictError(reviewed.structured.planConflict,reviewed.fingerprint)
      if(reviewed.structured.verdict==='pass'){
        s.satisfied=seal;s.greenPassed=true;s.redBaseline=baseline
        progress('already-satisfied',s.task,'Independent coverage and existing behavior accepted; no production implementation or RED claimed.')
        return
      }
      if(host.recoveryPolicy.decide(s.task.id,'coverage-defect',{verified:reviewed.structured.verdict==='rework',available:!coverageRepairUsed},reviewed.structured.detail).action!=='repair')throw Error('Already-satisfied review blocked: '+reviewed.structured.detail)
      coverageRepairUsed=true
      preserveInventory(seal.results.map(name=>({name})))
      requiredCaseInventory=[...new Set([...requiredCaseInventory,...seal.caseInventory])]
      priorPassingTestSources=retainOriginalSources()
      const digest=host.testSourceDigest?.(s)
      progress('red-test-coverage-repair',s.task,reviewed.structured.detail)
      const repaired=await repairTests({coverageIssues:reviewed.structured.detail,expectedFailures:[],baselineFailures:baseline.failures??[],allowAlreadySatisfied:true})
      if(repaired.structured.verdict!=='pass'&&!repaired.noRedCandidate||digest!==undefined&&digest===host.testSourceDigest?.(s))throw Error('Already-satisfied coverage repair made no valid changes')
      expectedAfterScaffold=repaired.noRedCandidate?null:repaired.structured.expectedFailures
      continue
    }
    const quality=host.testQuality?.(s)??[]
    if(quality.length){
      registerQuality(quality)
      preserveExpected(expected)
      progress('red-test-quality-repair',s.task,JSON.stringify(quality.slice(0,8)))
      const repaired=await repairTests({qualityIssues:quality,expectedFailures:expected,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]})
      if(repaired.structured.verdict!=='pass')throw Error('RED test quality failed: '+repaired.structured.detail)
      if(host.rebaselineAfterQualityRepair)baseline=await host.rebaselineAfterQualityRepair(s,baseline,signal)
      if(s.registrationRequired)s.registrationBaseline=baseline
      expectedAfterScaffold=repaired.structured.expectedFailures
      continue
    }
    let invalid=redExpectationError(expected,baseline.failures,baseline.recoveryFailures)
    if(invalid&&!contractCorrectionUsed){
      contractCorrectionUsed=true
      const corrected=await child('testing',s,{...taskPrompt(s),mode:'RED-contract',reason:invalid,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]},testingSchema)
      if(corrected.structured.verdict!=='pass')throw Error('invalid RED contract: '+corrected.structured.detail)
      expected=corrected.structured.expectedFailures
      invalid=redExpectationError(expected,baseline.failures,baseline.recoveryFailures)
    }
    if(invalid)throw Error('invalid RED contract: '+invalid)
    if(!requiredExpected.every(key=>expected.some(e=>selectorKey(e)===key)))throw Error('invalid RED contract: repair omitted an originally expected failing test')
    progress('red-verification',s.task)
    const red=requalifiedRed??await host.red(s,baseline,expected,signal)
    requalifiedRed=undefined
    if(red.planConflict)throw Object.assign(Error(red.reason),{code:'PLAN_CROSS_TASK_RED',planConflict:red.planConflict})
    if(!red.valid&&host.refreshRedBaseline&&/^(?:production changed before RED:|inputs changed during RED: production\/outside-test scope:)/.test(red.reason??'')){
      const next=await host.refreshRedBaseline(s,baseline,signal)
      if(next){
        baseline=next;if(s.registrationRequired)s.registrationBaseline=next
        expectedAfterScaffold=expected
        progress('workspace-recovery',s.task,'Repeat RED against confirmed production changes')
        continue
      }
    }
    if(pendingCompileRepair){
      host.recordCompileRepairOutcome?.(s,pendingCompileRepair,red.valid?{status:'pass',detail:'RED compiler and test execution verified'}:{status:'rework',detail:red.reason??'RED not verified'})
      pendingCompileRepair=undefined
    }
    if(red.valid){
      if(requiredInventory.length&&(!Array.isArray(red.redResults)||!preservesTestInventory(red.redResults,requiredInventory)))throw Error('RED repair removed previously executed tests')
      if(requiredCaseInventory.length&&(!Array.isArray(red.redCaseInventory)||!preservesTestInventory(red.redCaseInventory,requiredCaseInventory)))throw Error('RED repair removed previously executed test identities')
      // Review only a runnable RED suite. Coding is still blocked until
      // coverage has been independently accepted and the suite frozen.
      if(s.resumedTestReview?.transitions?.length&&(!host.coverageReview?.(s)||typeof host.readReviewSource!=='function'||!host.checkTdd))throw Error('Changed legacy RED expectations require independent source-grounded coverage review')
      if(host.coverageReview?.(s)){
        if(restart?.regression)s.resumedTestReview={originalSources:restart.originalSources,originalCaseCount:baseline.baselineInventory.length,currentCaseCount:red.redCaseInventory.length,transitions:[]}
        const digest=host.testSourceDigest?.(s),apiDigest=host.codingInputDigest?.(s)
        const reviewKey=digest!==undefined&&apiDigest!==undefined?JSON.stringify([digest,apiDigest,red.workspaceFingerprint??null,red.fingerprint??null,red.failureEvidence??null,red.semanticCompilation?.facts??null,s.resumedTestReview??null]):undefined
        if(reviewKey===undefined||reviewKey!==coverageCheckedDigest){
          const auditInventory=coverageAuditInput(s.task,red)
          if(!auditInventory)throw Error('RED test quality failed: incomplete test audit inventory')
          const payload={...taskPrompt(s),mode:'test-coverage',request,replanCandidates:restart?[]:replanCandidates(),...(priorPassingTestSources.length?{priorPassingTestSources}:{}),...(s.resumedTestReview?{resumedTestReview:s.resumedTestReview}:{}),...(host.reviewProductionPaths?{productionReviewPaths:host.reviewProductionPaths(s)}:{}),expectedFailures:expected.map(e=>({name:e.name,...(e.caseCount!==undefined?{caseCount:e.caseCount}:{})})),actualRedFailures:red.failureEvidence??red.redDiagnostic,...(red.semanticCompilation?.facts?{compilerFacts:red.semanticCompilation.facts}:{}),auditInventory ,executedCases:red.redResults??[],executedCaseInventory:red.redCaseInventory??[]}
          const refreshCoverage=async()=>{
            const qualified=await host.refreshCoverageWorkspace?.(s,red,baseline,signal)
            if(!qualified)return false
            baseline=qualified.baseline;if(s.registrationRequired)s.registrationBaseline=baseline
            requalifiedRed=qualified.red;expectedAfterScaffold=expected
            progress('workspace-recovery',s.task,'Repeat independent coverage review on reproduced RED')
            return true
          }
          let reviewed,invalid,auditAttempts=0
          for(let audit=0;audit<2;audit++){
            auditAttempts++
            try{reviewed=await child('verification',s,{...payload,...(invalid?{reviewCorrection:invalid}:{})},compactReviewSchema)}catch(error){
              if(error.workspaceBefore&&await refreshCoverage())continue redAttempts
              throw error
            }
            if(!red.workspaceFingerprint?.available||!reviewed.fingerprint?.available||book.lib.s.compareFingerprints(red.workspaceFingerprint,reviewed.fingerprint)!=='same'||!host.checkTdd?.(s,red)){
              if(await refreshCoverage()){settleReview(reviewed,'rejected','Workspace changed; repeat RED coverage');continue redAttempts}
              throw Error('independent test review evidence stale since RED')
            }
            invalid=compactReviewIssue('coverage',payload,reviewed.structured,reviewed.observedPaths)
            if(invalid)settleReview(reviewed,'rejected',invalid)
            if(!invalid)break
          }
          if(invalid){host.recordTestingAudit?.(s,{accepted:false,attempts:auditAttempts,verdict:'invalid'});throw Error('RED test quality failed: structured coverage audit rejected: '+invalid)}
          if(!host.confirmReviewSnapshot?.(reviewed.fingerprint,s.task.id)){
            if(await refreshCoverage()){settleReview(reviewed,'rejected','Workspace changed; repeat RED coverage');continue redAttempts}
            throw Error('independent test review evidence stale after source binding')
          }
          const required=s.task.testFiles.filter(p=>/\.cs$/i.test(p))
          if(reviewed.structured.verdict==='pass'){
            const production=host.reviewProductionPaths?.(s)??s.task.codingFiles.filter(p=>/\.cs$/i.test(p))
            if(production.some(p=>!reviewed.observedPaths?.includes(p)))throw Error('independent test review did not inspect every assigned production C# source')
            if(!red.failureEvidence?.groups?.length)throw Error('independent test review missing actual RED causes')
            if(book.lib.s.compareFingerprints(red.workspaceFingerprint,reviewed.fingerprint)!=='same')throw Error('independent test review evidence stale since RED')
          }
          if(reviewed.structured.verdict==='pass'&&required.some(p=>!reviewed.observedPaths?.includes(p)))throw Error('test coverage review did not inspect every assigned test source')
          settleReview(reviewed,reviewed.structured.verdict,reviewed.structured.detail)
          host.recordTestingAudit?.(s,{accepted:reviewed.structured.verdict==='pass',attempts:auditAttempts,verdict:reviewed.structured.verdict})
          if(reviewed.structured.planConflict)throw planConflictError(reviewed.structured.planConflict,reviewed.fingerprint)
          if(reviewed.structured.verdict!=='pass'){
            if(host.recoveryPolicy.decide(s.task.id,'coverage-defect',{verified:reviewed.structured.verdict==='rework',available:!coverageRepairUsed},reviewed.structured.detail).action!=='repair')throw Error('RED test quality failed: independent coverage review: '+reviewed.structured.detail)
            coverageRepairUsed=true
            const requalifyChangedContract=!!baseline.resumeAuthorGuard&&typeof host.correctedRedSelectors==='function'
            if(!requalifyChangedContract)preserveExpected(expected)
            if(Array.isArray(red.redResults))preserveInventory(red.redResults.map(name=>({name})))
            if(Array.isArray(red.redCaseInventory))requiredCaseInventory=[...red.redCaseInventory]
            const coverageDetail=reviewed.structured.detail
            progress('red-test-coverage-repair',s.task,coverageDetail)
            const allowAlreadySatisfied=!restart&&!baseline.failures?.length&&!!host.qualifySatisfied&&(baseline.newProject||!!baseline.passingBaseline)
            if(allowAlreadySatisfied)priorPassingTestSources=retainOriginalSources()
            const repaired=await repairTests({coverageIssues:coverageDetail,expectedFailures:expected,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[],allowAlreadySatisfied})
            if(repaired.structured.verdict!=='pass'&&!repaired.noRedCandidate||digest!==undefined&&digest===host.testSourceDigest?.(s))throw Error('RED test quality failed: coverage repair made no valid changes')
            if(host.rebaselineAfterQualityRepair)baseline=await host.rebaselineAfterQualityRepair(s,baseline,signal)
            if(s.registrationRequired)s.registrationBaseline=baseline
            expectedAfterScaffold=repaired.noRedCandidate?null:requalifyChangedContract?host.correctedRedSelectors(baseline,repaired.structured.expectedFailures):repaired.structured.expectedFailures
            // All original executed identities remain mandatory; a
            // reviewed correction can make a prior failed case pass.
            continue
          }
          coverageCheckedDigest=reviewKey
        }
      }
      if(host.coverageReview?.(s)&&host.checkTdd&&!host.checkTdd(s,red))throw Error('RED inputs changed during coverage review')
      s.red=red
      s.redBaseline=baseline
      break
    }
    // Only real complete execution evidence can drive a correction.
    // Selector corrections are read-only. Outcome defects need scoped
    // test repair, never automatic acceptance of observed errors.
    if(red.repairKind==='selector'&&red.correction&&red.evidence&&!selectorCorrectionUsed){
      selectorCorrectionUsed=true
      progress('red-selector-correction',s.task,red.reason)
      const proposed=red.correction.expectedFailures
      const corrected=await child('testing',s,{...taskPrompt(s),mode:'RED-contract',selectorCorrection:true,reason:red.reason,expectedFailures:expected,proposedExpectedFailures:proposed,selectorReplacements:red.correction.replacements,observedRed:red.evidence,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]},testingSchema)
      const canonical=rows=>JSON.stringify(rows.map(e=>JSON.stringify([e.name,e.caseCount??null])).sort())
      const next=corrected.structured.expectedFailures
      if(corrected.structured.verdict!=='pass'||redExpectationError(next,baseline.failures,baseline.recoveryFailures)||canonical(next)!==canonical(proposed)||s.task.testFiles.filter(p=>/\.cs$/i.test(p)).some(p=>!corrected.observedPaths?.includes(p)))throw Error('invalid RED contract: selector correction must independently confirm all exact observed methods and counts in assigned sources; '+red.reason)
      const replaced=new Set(red.correction.replacements.map(r=>selectorKey(r.original)))
      requiredExpected=requiredExpected.filter(key=>!replaced.has(key))
      preserveExpected(next)
      preserveInventory(red.evidence.results)
      requiredCaseInventory=red.evidence.results.map(r=>JSON.stringify([r.source??null,r.storage??null,r.adapter??null,r.framework??null,r.method??null,r.name]))
      expectedAfterScaffold=next
      continue
    }
    if(red.repairKind==='test'&&red.evidence&&!outcomeRepairUsed&&!baseline.recoveryFailures?.length){
      outcomeRepairUsed=true
      preserveExpected(expected)
      progress('red-test-outcome-repair',s.task,red.reason)
      const beforeOutcomeRepair=host.testSourceDigest?.(s)
      const repaired=await repairTests({reason:red.reason,expectedFailures:expected,observedRed:red.evidence,baselineFailures:baseline.failures??[]})
      if(repaired.structured.verdict!=='pass')throw Error('RED test outcome mismatch: '+red.reason+'; '+repaired.structured.detail)
      if(beforeOutcomeRepair!==undefined&&beforeOutcomeRepair===host.testSourceDigest(s))throw Error('RED test outcome mismatch: repair made no source changes; tests not repeated; '+red.reason)
      const next=repaired.structured.expectedFailures
      if(redExpectationError(next,baseline.failures,baseline.recoveryFailures)||!expected.every(e=>next.some(n=>selectorKey(n)===selectorKey(e))))throw Error('invalid RED contract: test repair must preserve every expected failing test; '+red.reason)
      preserveInventory(red.evidence.results)
      expectedAfterScaffold=next
      continue
    }
    if(!red.compileErrors?.length||attempt===9)throw Error('invalid RED: '+red.reason)
    // A missing member in a test can be a missing scaffold API, not a bad assertion.
    // Only a genuinely new test project with source files scaffolded in this run
    // is eligible. Never rebase an existing regression baseline.
    const missingRoute=host.missingScaffoldRoute?.(s,red.compileErrors)
    if(missingRoute){baseline=await recoverMissingScaffold(baseline,{...missingRoute,errors:red.compileErrors});continue}
    if(red.compileRoute?.owner==='blocked')throw Error('inaccessible scaffold test API: '+red.compileRoute.reason+'; '+red.reason)
    const sourcePaths=scaffoldPaths.filter(p=>/\.cs$/i.test(p)&&red.compileRoute?.paths?.includes(p))
    const owner=red.compileRoute?.owner??'testing'
    if(lastCompileOwner&&lastCompileOwner!==owner)progress('red-compile-owner-change',s.task,lastCompileOwner+' -> '+owner+': '+(red.compileRoute?.reason??'located test diagnostic'))
    lastCompileOwner=owner
    if(!scaffoldRecoveryUsed&&baseline.newProject===true&&sourcePaths.length&&host.repairScaffold&&red.compileRoute?.owner==='coding'){
      scaffoldRecoveryUsed=true
      baseline=await host.repairScaffold(s,baseline,red,sourcePaths,async()=>{
        const repaired=await child('coding',s,{task:scaffoldTask(s.task,sourcePaths),apiRequirements,mode:'scaffold',scaffoldRepair:true,writablePaths:sourcePaths,repair:'Inspect the existing assigned test sources and scaffold. Resolve only verified missing or inaccessible planned production API declarations reported by the compiler and compileRoute. Do not change a frozen explicit access modifier, add friend grants, or expand write scope. If the tests refer to the wrong type/member, return blocked rather than creating an unrelated API. Add only compile-ready signatures and behavior-free stubs; preserve existing behavior, test intentions and all expected RED failures. Never edit tests or implement requested behavior. '+JSON.stringify({errors:red.compileErrors,route:red.compileRoute}),expectedFailures:expected},resultSchema)
        if(repaired.structured.verdict!=='pass')throw Error('TDD scaffold API repair failed: '+repaired.structured.detail)
      },signal)
      expectedAfterScaffold=expected
      continue
    }
    if(red.compileRoute?.owner==='coding')throw Error('invalid RED: '+red.reason+'; '+(red.compileRoute?.reason??'test compilation repair not authorized'))
    registerCompile(red.compileErrors)
    progress('red-compile-repair',s.task,red.reason)
    const compileRepair=compileRepairPayload(red.compileErrors,red.compileRoute?.reason??'Inspect test binding; missing production API is not established.')
    preserveExpected(expected)
    const beforeCompileRepair=host.testSourceDigest?.(s)
    const repaired=await repairTests({compileRepair,expectedFailures:expected,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]})
    if(repaired.structured.verdict!=='pass')throw Error('RED compilation repair failed: '+repaired.structured.detail+'; '+red.reason)
    if(beforeCompileRepair!==undefined&&beforeCompileRepair===host.testSourceDigest(s))throw Error('RED compilation repair made no changes; compilation not repeated; '+red.reason)
    pendingCompileRepair=repaired
    expectedAfterScaffold=repaired.structured.expectedFailures
  }
  if(!s.red?.valid)throw Error('invalid RED: pre-RED repair limit reached')
}
