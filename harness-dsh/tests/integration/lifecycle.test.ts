// Test doubles only. These do not validate npm/DSH compatibility or upstream algorithms.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as core from '../../src/core/orchestration/lifecycle.ts'
import {validateFormalPlan} from '../../src/core/planning/plan-validator.ts'
import {planAuditScope} from '../../src/core/planning/requirement-trace.ts'
import {compactReviewHandoff,learningFinalReviewSchema} from '../../src/core/testing/compact-review.ts'

function validatedTasks(raw,options={}){
  const result=validateFormalPlan(raw,options)
  assert.equal(result.valid,true,JSON.stringify(result.diagnostics))
  assert.equal(Array.isArray(result.plan),true,'expected an executable plan')
  return result.plan
}
function assertInvalidTaskPlan(raw,diagnostic){
  const result=validateFormalPlan(raw)
  assert.equal(result.valid,false,JSON.stringify(result))
  assert.ok(result.diagnostics.length>0)
  if(diagnostic)assert.match(result.diagnostics.map(d=>d.reason).join('\n'),diagnostic)
}

import { mockLibraries } from '../support/mock-libraries.ts'
import {createRecoveryPolicy,recoveryActivation} from '../../src/core/recovery/recovery-policy.ts'

function fixture(core){
  let version=1,available=true
  const fingerprint=()=>({available,tree:available?'tree-'+version:null})
  const lib=mockLibraries(),book=new core.EvidenceBook(lib,fingerprint)
  const task=(id,kind='build',tdd=false)=>({id,objective:'implement '+id,codingFiles:[id+'.cs'],testFiles:tdd?['Tests/'+id+'Tests.cs']:[],tdd,criteria:[{id:'ac',desc:'expected result',kind,target:kind==='test'?'Tests/UnitTests.csproj':kind==='review'?id+'.cs':'App.csproj'}]})
  const add=(t)=>book.add(t,'run','root',[{kind:'user-message',eventRef:'root:1',seq:1,text:'request'}])
  const capture=(s,outcome='pass',options={})=>{
    const kind=s.task.criteria[0].kind
    const value={kind,outcome,exitCode:outcome==='pass'?0:1,passed:outcome==='pass'?1:0,failed:outcome==='fail'?1:0,skipped:0,exists:outcome==='pass',summary:outcome,fingerprint:fingerprint(),...options.value}
    return book.capture({role:options.role??'coding',taskId:s.task.id,agentId:options.agent??'coder',sessionId:options.session??'child-A'},{callId:'call-'+(book.seq+1),name:'harness_run_check',arguments:options.args??{criterion_id:'ac'},isError:options.isError??false,value})
  }
  return {book,lib,task,add,capture,fingerprint,edit:()=>version++,unavailable:()=>{available=false},available:()=>{available=true}}
}

async function lifecycleCases(core,check,t){
  const run=(name,fn)=>t.test(name,fn)
  const status=async(f,s,expected)=>check.equal((await f.book.evaluate(s)).status,expected)
  await run('plan rejects duplicates, overlap, empty plan and invalid TDD',()=>{
    const f=fixture(core),t=f.task('one')
    assertInvalidTaskPlan({tasks:[]});assertInvalidTaskPlan({tasks:[t,t]})
    assertInvalidTaskPlan({tasks:[{...t,testFiles:t.codingFiles}]})
    assertInvalidTaskPlan({tasks:[{...t,tdd:true}]})
    check.equal(Object.isFrozen(validatedTasks({tasks:[t]})[0].criteria),true)
  })
  await run('plan repairs Windows separators before freezing and rejects normalized overlap',()=>{
    const f=fixture(core),t=f.task('one','test',true)
    const raw={tasks:[{...t,codingFiles:['Src\\one.cs'],testFiles:['Tests\\oneTests.cs'],criteria:[{...t.criteria[0],target:'Tests\\UnitTests.csproj'}]}]}
    const [plan]=validatedTasks(raw)
    check.deepEqual(plan.codingFiles,['Src/one.cs']);check.deepEqual(plan.testFiles,['Tests/oneTests.cs']);check.equal(plan.criteria[0].target,'Tests/UnitTests.csproj')
    check.equal(raw.tasks[0].codingFiles[0],'Src\\one.cs');check.equal(Object.isFrozen(plan),true)
    assertInvalidTaskPlan({tasks:[{...t,codingFiles:['Src\\one.cs','Src/one.cs']}]},/duplicate normalized/)
    assertInvalidTaskPlan({tasks:[{...t,codingFiles:['Tests\\oneTests.cs']}]},/overlapping/)
    assertInvalidTaskPlan({tasks:[{...t,codingFiles:['Src\\..\\one.cs']}]},/invalid plan path/)
  })
  await run('formal validator preserves explicitly chosen criterion types without interpreting prose',()=>{
    const f=fixture(core),t=f.task('one','test',true)
    const criteria=[...t.criteria,
      {id:'program',kind:'file',target:'one.cs',desc:'Program declares Main and prompts for two numbers'},
      {id:'project',kind:'file',target:'App.csproj',desc:'Project references required SDK'},
      {id:'exists',kind:'file',target:'one.cs',desc:'Source file exists'}]
    const [normalized]=validatedTasks({tasks:[{...t,criteria}]})
    check.deepEqual(normalized.criteria.map(c=>c.kind),['test','file','file','file'])
    check.equal(criteria[1].kind,'file')
    check.equal(normalized.criteria[1].desc,criteria[1].desc)
  })
  await run('independent immutable contracts; missing and cross-task evidence blocked',async()=>{
    const f=fixture(core),a=f.add(f.task('a')),b=f.add(f.task('b'))
    check.notEqual(a.identity.contractId,b.identity.contractId);check.equal(Object.isFrozen(a.contract),true)
    await f.capture(a);await status(f,a,'pass');await status(f,b,'blocked')
    b.refs.push(...a.refs);await status(f,b,'blocked')
  })
  await run('wrong tool args and unauthorised role cannot satisfy selector',async()=>{
    const f=fixture(core),a=f.add(f.task('a'))
    await f.capture(a,'pass',{args:{criterion_id:'ac',extra:'different'}});await status(f,a,'blocked')
    await f.capture(a,'pass',{role:'planning'});await status(f,a,'blocked')
    await f.capture(a,'pass',{role:'verification'});await status(f,a,'blocked')
    await f.capture(a);await status(f,a,'pass')
  })
  await run('later failed result in another session supersedes older pass',async()=>{
    const f=fixture(core),a=f.add(f.task('a'))
    await f.capture(a,'pass',{session:'one',agent:'coder'});await status(f,a,'pass')
    await f.capture(a,'fail',{session:'two',agent:'host',role:'host'});await status(f,a,'fail')
    check.equal(a.refs.at(-1).producerSessionId,'two')
    await f.capture(a,'pass',{session:'three'});await status(f,a,'pass')
  })
  await run('capture failure overrides previous success',async()=>{
    const f=fixture(core),a=f.add(f.task('a'))
    await f.capture(a);await f.capture(a,'pass',{isError:true});await status(f,a,'blocked')
  })
  await run('stale or unavailable fingerprint fails closed',async()=>{
    const f=fixture(core),a=f.add(f.task('a'))
    await f.capture(a);await status(f,a,'pass');f.edit();await status(f,a,'blocked')
    await f.capture(a);await status(f,a,'pass');f.unavailable();await status(f,a,'blocked')
  })
  await run('zero tests, skips and inconsistent exit cannot pass',async()=>{
    const f=fixture(core),a=f.add(f.task('a','test'))
    await f.capture(a,'pass',{value:{passed:0,failed:0}});await status(f,a,'blocked')
    await f.capture(a,'pass',{value:{skipped:1}});await status(f,a,'blocked')
    await f.capture(a,'pass',{value:{exitCode:3}});await status(f,a,'blocked')
    await f.capture(a);await status(f,a,'pass')
  })
  await run('missing blob does not fall back to previous success',async()=>{
    const f=fixture(core),a=f.add(f.task('a'))
    await f.capture(a);await f.capture(a);await f.book.store.delete(a.refs.at(-1).blobHash);await status(f,a,'blocked')
  })
  await run('semantic judgement requires independent observed target and freshness',async()=>{
    const f=fixture(core),a=f.add(f.task('a','review'))
    await status(f,a,'blocked')
    const r={verdict:'pass',criteria:[{id:'ac',verdict:'pass',detail:'actual behavior meets expected',paths:['a.cs']}]}
    check.throws(()=>f.book.recordSemantic(a,r,[],f.fingerprint(),{agentId:'v'}))
    f.book.recordSemantic(a,r,['a.cs'],f.fingerprint(),{agentId:'v'});await status(f,a,'pass')
    f.edit();await status(f,a,'blocked')
  })
  function scenario(opts={}){
    const f=fixture(core),events=[],calls=[],abort=new AbortController(),signal=abort.signal,counts=new Map(),codingCalls=[]
    let fingerprintCalls=0
    f.book.fingerprint=()=>{fingerprintCalls++;return f.fingerprint()}
    const tasks=opts.tasks??[f.task('a'),f.task('b')]
    // Synthetic execution contracts are host fixtures, never Planning outputs.
    // Keep task IDs for the scenario assertions; real architecture validation
    // and scope qualification are exercised by the native/host suites.
    const architecture=tasks.map(t=>({id:t.id,architectureOnly:true,objective:t.objective,codingFiles:t.codingFiles,testRoots:t.testFiles.length?['Tests']:[],sharedFiles:t.sharedFiles??[],requirements:t.requirements??[],tdd:t.tdd,criteria:[],testFiles:[]}))
    let executionPlan
    let reviewedDraft=opts.initialArchitecture??architecture
    const qualify=async state=>{const task=executionPlan.find(t=>t.id===state.task.id);await f.book.qualify(state,task,'r','root',[{kind:'user-message',eventRef:'root:1',seq:1,text:'request'}]);return task}
    let satisfactionChecks=0,satisfactionReviews=0,redChecks=0,scaffoldChecks=0,apiRepairs=0,qualityFixed=false,qualityRepairs=0,compileRepairs=0,testVersion=0,baselineChecks=0,refactorRequested=false
    const host={
      ...(opts.trackCoding?{codingInputDigest:()=>f.fingerprint().tree}:{}),
      hasFailedCodingCheck:s=>opts.failedCodingCheck?.(s,counts.get('coding:'+s.task.id))??false,
      ...(opts.interruptedCoding?{reconcileCodingWorkspace:async()=>{calls.push('reconcile-coding');if(opts.interruptedConflict)throw Error('Coding workspace changed outside owned scope');return false}}:{}),
      ...(opts.testingRestart?{restartTesting:async(s,repair)=>{
        calls.push('restart-testing:'+s.task.id)
        check.equal(repair.red,s.red);check.equal(repair.satisfied,s.satisfied);check.deepEqual(repair.paths,s.task.testFiles)
        if(opts.testingRestart==='rollback-conflict')throw Error('task-local rollback conflict')
        if(repair.regression){check.ok(opts.reviewRegression);s.redBaseline={comparable:true,failures:[],baselineInventory:[{key:'original',outcome:'Passed'}]};repair.originalSources=[{path:repair.paths[0],source:'original tests'}]}
      }}:{}),
      coverageReview:()=>!!opts.coverage||!!opts.satisfaction,
      ...(opts.satisfaction?{qualifySatisfied:async s=>{
        satisfactionChecks++;calls.push('qualify-satisfied:'+s.task.id)
        if(opts.satisfaction==='unverified')return {reason:'No complete current test evidence'}
        await f.capture(s,'pass',{role:'host'})
        return {valid:false,satisfaction:{kind:'already-satisfied',workspaceFingerprint:f.fingerprint(),caseInventory:['actual case'],results:['T']},originalSources:[]}
      }}:{}),
      ...(opts.satisfiedRegression?{qualifySatisfiedRegression:async(s,seal,failed)=>{
        calls.push('qualify-regression:'+s.task.id);check.equal(s.satisfied,seal);check.equal(failed.classifier,'test_failure')
        if(opts.satisfiedRegression==='unverified')return {red:{valid:false}}
        return {red:{valid:true,workspaceFingerprint:f.fingerprint(),redCaseInventory:seal.caseInventory,redResults:seal.results,redExpected:['T']},baseline:{comparable:true,failures:[]}}
      }}:{}),
      apiContractIssues:s=>opts.apiContractIssues?.(s)??[],
      refactorPaths:s=>opts.autoRefactor&&s.task.tdd?s.task.codingFiles.filter(p=>/\.cs$/i.test(p)):[],
      async runRefactor(s,red,paths,snapshot,action,signal,recovery){
        calls.push('refactor-guard:'+s.task.id);check.ok(red.valid&&s.greenPassed)
        check.deepEqual(paths,s.task.codingFiles.filter(p=>/\.cs$/i.test(p)))
        if(opts.skipRefactor)return {changed:false,skipped:true,reason:'checkpoint unavailable before writes'}
        const before=f.fingerprint().tree,result=await action()
        if(opts.refactorScopeViolation)throw Error('inputs outside refactor scope or frozen tests changed')
        const changed=before!==f.fingerprint().tree
        if(opts.rollbackRefactor&&changed){
          calls.push('restore-refactor-checkpoint');f.edit()
          const verified=await recovery.verify()
          if(verified.status!=='pass')throw Error('refactor rollback verification failed: '+verified.reason)
          return {result,changed,rolledBack:true,verifiedGreen:verified,reason:'Optional refactoring failed'}
        }
        if(opts.transaction&&changed){
          const first=await recovery.verify()
          if(first.status==='pass')return {result,changed,verifiedGreen:first}
          const repaired=await recovery.repair({attempt:1,reason:first.reason,compileErrors:first.run?.compileErrors??[]})
          const second=await recovery.verify()
          return {result:repaired,changed,verifiedGreen:second}
        }
        return {result,changed}
      },
      ...(opts.trackTestRepair?{testSourceDigest:()=>String(testVersion)}:{}),
      ...(opts.scaffoldTransaction?{beginScaffold:async()=>{calls.push('scaffold-transaction-begin')},commitScaffold:async()=>{calls.push('scaffold-transaction-commit')},rollbackScaffold:async()=>{calls.push('scaffold-transaction-rollback');return {status:'restored',restored:['App.csproj'],conflicts:[]}}}:{}),
      scaffoldApiIssues:()=>opts.accessIssues?.(scaffoldChecks)??[],
      scaffoldStubIssues:()=>opts.stubIssues?.(scaffoldChecks)??[],
      friendGrantDigest:()=>opts.changedFriend&&scaffoldChecks===1&&codingCalls.length===2?'changed':'same',
      scaffoldCheck:async(s,paths)=>{scaffoldChecks++;calls.push('scaffold-check');check.deepEqual(paths,opts.scaffoldPaths??['a.cs']);return opts.scaffoldCompile&&scaffoldChecks===1?{outcome:'fail',summary:'compiler error',compileErrors:opts.scaffoldErrors??[{path:'a.cs',code:'CS0246'}]}:{outcome:'pass'}},
      ...(opts.planAuditContext?{planAuditContext:opts.planAuditContext}:{}),
      progress:e=>events.push(e),validateDraft:async raw=>{
        if(opts.replan&&JSON.stringify(raw.tasks)===JSON.stringify(opts.replan.architecture))return {valid:true,diagnostics:[],plan:opts.replan.architecture}
        if(opts.initialArchitecture&&JSON.stringify(raw.tasks)===JSON.stringify(opts.initialArchitecture))return {valid:true,diagnostics:[],plan:opts.initialArchitecture}
        if(JSON.stringify(raw.tasks)!==JSON.stringify(architecture))return {valid:false,diagnostics:[{code:'PLAN_ARCH_TASK',path:'tasks',reason:'unexpected architecture'}]}
        const checked=validateFormalPlan({tasks,...(raw.questions?{questions:raw.questions}:{})},{request:'request',requireRequirements:!!opts.planAudit})
        if(!checked.valid||checked.clarification)return checked
        executionPlan=checked.plan
        return {valid:true,diagnostics:[],plan:architecture}
      },
      beginArchitectureExecution:async()=>executionPlan.map(t=>({...t,testFiles:[],criteria:t.criteria.filter(c=>c.kind!=='test').length?t.criteria.filter(c=>c.kind!=='test'):[{id:'provisional-build',kind:'build',desc:'Build production',target:'App.csproj'}]})),
      ...(opts.replan?{prepareReplan:async(previous,i,state,conflict)=>{calls.push('prepare-replan');check.equal(i,opts.replan.prefix);check.equal(state.red,null);return {acceptedArchitecture:previous.slice(0,i),remainingArchitecture:previous.slice(i),conflict,requiredPlanReads:[conflict.path],instruction:'replace suffix'}},acceptReplan:async(plan,fp)=>{calls.push('accept-replan');check.ok(fp?.available);executionPlan=opts.replan.execution;return executionPlan.slice(opts.replan.prefix).map(t=>({...t,testFiles:[],criteria:[{id:'provisional-build',kind:'build',desc:'Build production',target:'App.csproj'}]}))}}:{}),
      autoRegisterTesting:async state=>{await qualify(state);state.registrationBaseline=await host.baseline(state,signal);return {valid:true,task:state.task}},
      changes:async()=>({paths:[],diff:''}),scaffoldPaths:()=>opts.scaffold?opts.scaffoldPaths??['a.cs']:[],
      async check(s,c){calls.push('check:'+s.task.id);if(opts.satisfiedRegression&&s.satisfied&&counts.get('coding:b')){
        const row={name:'T',method:'Tests.T',source:'tests.dll',outcome:'Failed',message:'dependency regression'}
        await f.capture(s,'fail',{role:'host',args:{criterion_id:c.id},value:{kind:c.kind}})
        return {outcome:'fail',classifier:'test_failure',fingerprint:f.fingerprint(),failed:1,passed:0,skipped:0,results:[row],failures:[row],failure:{classifier:'test_failure',signature:'regression'},reason:row.message}
      }const outcome=opts.checkOutcome?.(s)??'pass';await f.capture(s,outcome,{role:'host',args:{criterion_id:c.id},value:{kind:c.kind}});if(opts.checkSnapshot)return {outcome,fingerprint:f.fingerprint()}},
      async spawn(role,s,extra){
        calls.push(role+':'+(s?.task.id??'root'))
        if(extra.mode==='scaffold'){calls.push('scaffold:'+s.task.id);const original=opts.scaffoldPaths??['a.cs'];const expected=opts.scaffoldCompile&&scaffoldChecks===1?[...new Set((opts.scaffoldErrors??[{path:'a.cs'}]).map(e=>e.path))]:opts.accessIssues&&scaffoldChecks===1?[...new Set(opts.accessIssues(1).map(i=>i.path))]:original;check.deepEqual(extra.writablePaths,expected);check.deepEqual(extra.task.codingFiles,expected);check.equal(extra.task.criteria.some(c=>c.kind==='review'),false);check.deepEqual(extra.apiRequirements,s.task.criteria.filter(c=>['file','review'].includes(c.kind)&&original.includes(c.target)))}
        const key=role+':'+(s?.task.id??'root');counts.set(key,(counts.get(key)??0)+1)
        if(role==='testing'&&extra.mode==='RED-repair'){calls.push('red-repair:'+s.task.id);if(opts.testingCheckFailure){s.lastTestingCheck=opts.testingCheckFailure;return {structured:{verdict:'blocked',detail:'quality repair blocked'}}}if(extra.coverageIssues){if(opts.testingRestart!=='unchanged-test')testVersion++;calls.push('coverage-repair:'+s.task.id);if(extra.allowAlreadySatisfied&&opts.satisfaction==='persistent-gap')return {noRedCandidate:true,structured:{verdict:'blocked',detail:'Tests still pass',expectedFailures:[]}};return {structured:{verdict:'pass',detail:'coverage repaired',expectedFailures:[{name:s.testingRepair?.regression?'Regression':'T'}]}}}if(extra.compileRepair){compileRepairs++;if(!opts.noTestChange)testVersion++;calls.push('compile-repair:'+s.task.id);check.ok(extra.compileRepair.errors.length>0);check.ok(extra.baselineCompileRepair||extra.expectedFailures?.length>0)}else{qualityRepairs++;qualityFixed=!opts.persistentQuality}return {structured:{verdict:'pass',detail:'repaired',expectedFailures:[{name:'T'}]}}}
        if(role==='testing'&&extra.mode==='RED-contract'&&extra.selectorCorrection){
          calls.push('selector-correction:'+s.task.id)
          return {structured:{verdict:'pass',detail:'confirmed exact test methods',expectedFailures:opts.dropSelector?extra.proposedExpectedFailures.slice(1):extra.proposedExpectedFailures},observedPaths:opts.missingSelectorReads?[]:s.task.testFiles}
        }
        if(role==='verification'&&extra.mode==='plan-coverage')return {structured:opts.planAudit?.(counts.get(key),extra)??{verdict:'pass',findings:[]},fingerprint:f.fingerprint(),observedPaths:opts.planAuditObserved?.(extra)??[]}
        if(role==='planning'){if(extra.replan)return {structured:{tasks:opts.replan.architecture},fingerprint:f.fingerprint()};if(extra.correction){opts.onPlanCorrection?.(extra.correction);reviewedDraft=architecture}return {structured:{tasks:reviewedDraft,...(opts.mixedPlan?{questions:['Missing requirement?']}: {})}}}
        if(role==='testing'&&s?.architecturePending){await qualify(s);s.registrationBaseline=await host.baseline(s,signal)}
        if(role==='coding'||role==='refactoring'){codingCalls.push(extra);if(extra.mode==='scaffold'&&opts.scaffoldBlocked){s.lastScaffoldFailure=opts.scaffoldBlocked;return {structured:{verdict:'blocked',detail:'agent could not repair project'}}}if(opts.cancel){abort.abort();return {structured:{verdict:'pass',detail:'cancelled'}}}if(!opts.noChange?.(extra,s))f.edit();if(opts.captureCodingBuild&&extra.mode==='implementation')await f.capture(s,'pass',{args:{criterion_id:'build'},value:{kind:'build'}});if(extra.mode==='refactor'&&opts.refactorVerdict)return {structured:{verdict:opts.refactorVerdict,detail:'refactor decision'}};if(role==='coding'&&extra.mode!=='scaffold'&&opts.interruptedCoding&&counts.get(key)===1)return {structured:{verdict:'rework',detail:'interrupted Coding candidate'},interruptedCoding:true};if(extra.mode!=='scaffold'&&extra.mode!=='refactor'&&opts.codingVerdict)return {structured:{verdict:opts.codingVerdict(extra,counts.get(key)),detail:'coding verdict'}}}
        if(role==='verification'&&extra.mode==='green-diagnosis'){
          calls.push('green-diagnosis:'+s.task.id)
          const paths=[...s.task.testFiles,...(opts.satisfiedRegression&&s.satisfied?extra.task.codingFiles.filter(p=>p==='b.cs'):s.task.codingFiles)]
          const fault=opts.strictGreenFault?.(counts.get(key),extra)
          const classification=opts.greenClassification?.(counts.get(key),extra)??opts.independentDiagnosis??'production-defect'
          const structured=extra.compactDiagnosis?{classification,detail:'Independent interpretation',locations:paths.map(path=>({path,line:1})),...(classification==='test-defect'?{repairPath:s.task.testFiles[0]}:{}),...(fault==='message'?{diagnostic:'invented diagnostic'}:{})}:{classification,detail:'Independent interpretation',analyses:extra.diagnosticInventory.map((row,i)=>{const owner=opts.greenOwners?.[i]??classification;return {failureIds:[row.id],diagnostic:row.diagnostic,classification:owner,criterionIds:s.task.criteria.filter(c=>c.kind==='test').map(c=>c.id),anchors:paths.map(path=>({path,line:1,excerpt:'source witness'})),repairPath:owner==='test-defect'?s.task.testFiles[0]:'',detail:'Independent case interpretation'}})}
          return {structured,observedPaths:opts.diagnosisMissingRead?s.task.testFiles:paths,fingerprint:opts.diagnosisStale?{available:true,tree:'old'}:f.fingerprint(),producer:{agentId:'v',sessionId:'v'}}
        }
        if(role==='verification'&&extra.mode==='already-satisfied'){
          satisfactionReviews++;calls.push('already-satisfied-review:'+s.task.id)
          check.deepEqual(extra.executedCaseInventory,['actual case'])
          const verdict=opts.satisfaction==='gap'&&satisfactionReviews===1||opts.satisfaction==='persistent-gap'?'rework':opts.satisfaction==='blocked'?'blocked':'pass'
          return {structured:{verdict,detail:'Independent existing behavior and test coverage review'},observedPaths:opts.satisfaction==='missing-reads'?[]:[...s.task.testFiles,...s.task.codingFiles],fingerprint:opts.satisfaction==='stale'?{available:true,tree:'stale'}:f.fingerprint()}
        }
        if(role==='verification'&&extra.mode==='test-coverage'){
          calls.push('test-coverage:'+s.task.id)
          if(opts.checkActualRed){check.equal(extra.actualRedFailures.groups[0].message,'actual exception');check.equal(Object.hasOwn(extra.expectedFailures[0],'message'),false)}
          if(opts.replan?.coverage&&s.task.id===opts.replan.taskId&&!calls.includes('accept-replan'))return {structured:{verdict:'blocked',detail:'Independent plan conflict',planConflict:{path:opts.replan.conflict.path,testPath:s.task.testFiles[0],laterTaskId:'c',detail:'Current behavior needs later contract'}},observedPaths:[...s.task.testFiles,...s.task.codingFiles,opts.replan.conflict.path],fingerprint:f.fingerprint()}
          const fault=opts.strictCoverageFault?.(counts.get(key),extra),verdict=fault==='gap'?'rework':opts.coverage(s,counts.get(key))
          check.ok(extra.auditInventory.tests.length)
          const observedPaths=opts.coverageMissingReads?[]:fault==='missing'?s.task.codingFiles:[...s.task.testFiles,...s.task.codingFiles]
          return {structured:{verdict,detail:'Reviewed actual positive and negative behavior',...(fault==='anchor'?{anchors:[{path:s.task.testFiles[0],line:1,excerpt:'invented line'}]}:{})},observedPaths,fingerprint:f.fingerprint()}
        }
        if(role==='verification'){
          check.deepEqual(extra.expectedCriterionIds,s.task.criteria.filter(c=>c.kind==='review').map(c=>c.id));check.ok(extra.task.criteria.every(c=>c.kind==='review'));check.ok(extra.missing.every(c=>extra.expectedCriterionIds.includes(c.id)))
          const criteria=extra.task.criteria.map(c=>({id:c.id,verdict:'pass',detail:'expected matches actual',paths:[c.target]}))
          const normal={verdict:'pass',detail:'reviewed',criteria}
          return {structured:opts.semanticResponse?.(normal,counts.get(key),extra)??normal,observedPaths:opts.semanticPaths?.(extra)??extra.task.criteria.map(c=>c.target),fingerprint:f.fingerprint(),producer:{agentId:'verifier'}}
        }
        if(role==='reviewing'){
           let verdict=opts.review?.(counts.get(key),f)??{verdict:'pass',detail:'approved',issues:[]}
           const owner=tasks.find(t=>t.tdd&&t.codingFiles.some(p=>/\.cs$/i.test(p)))
           if(verdict.verdict==='pass'&&opts.autoRefactor&&opts.requestRefactor!==false&&owner&&!refactorRequested){refactorRequested=true;verdict={...verdict,refactor:{taskId:owner.id,detail:'Remove a concrete duplicated production branch',productionPaths:owner.codingFiles.filter(p=>/\.cs$/i.test(p))}}}
           return {structured:verdict,fingerprint:f.fingerprint(),observedPaths:tasks.flatMap(t=>[...t.testFiles,...t.codingFiles]),producer:{agentId:'reviewer',sessionId:'reviewer'}}
         }
        if(role==='testing'&&extra.mode==='RED'&&opts.satisfaction&&s.task.id==='a'&&(opts.satisfaction!=='gap'||!satisfactionReviews))return {noRedCandidate:true,structured:{verdict:'blocked',detail:'Actual complete passing suite; independent review required',expectedFailures:[]}}
        if(role==='testing'&&extra.mode==='RED'&&opts.selectorScenario)return {structured:{verdict:'pass',detail:'incorrect class selector',expectedFailures:opts.selectorScenario.expected}}
        return {structured:{verdict:'pass',detail:'ok',expectedFailures:role==='testing'&&opts.missingContract&&(opts.persistentContract||counts.get(key)===1)?[]:[{name:'T'}]}}
      },
      testQuality:()=>opts.qualitySequence?opts.qualitySequence(qualityRepairs,compileRepairs):opts.quality&&!qualityFixed?[{path:'Tests/aTests.cs',line:1,kind:'broad-exception',detail:'specific exception required'}]:[],
      baseline:async state=>{baselineChecks++;if(opts.replan&&!opts.replan.coverage&&state.task.id===opts.replan.taskId&&(!calls.includes('accept-replan')||opts.replan.persistent))return {comparable:false,reason:opts.replan.conflict.reason,planConflict:{...opts.replan.conflict,fingerprint:f.fingerprint()}};if(opts.baselineCompileSequence&&baselineChecks<=opts.baselineCompileSequence.length)return {comparable:false,reason:'compile_failure',compileErrors:opts.baselineCompileSequence[baselineChecks-1],compileRoute:{owner:'testing',reason:'test-source compiler diagnostic'}};return {comparable:true,newProject:!!(opts.apiCompile||opts.compileRoutes)&&!opts.existingBaseline,...(opts.existingQuality?{failures:['T'],recoveryFailures:[{name:'T',message:'actual exception'}]}:{})}},rebaselineAfterQualityRepair:async(s,base)=>{calls.push('quality-rebaseline:'+s.task.id);return base},repairScaffold:async(s,baseline,red,paths,repair)=>{apiRepairs++;calls.push('api-repair');check.deepEqual(paths,['a.cs']);await repair();return baseline},red:async(s,base,expected)=>{redChecks++;calls.push('actual-red');if(opts.selectorScenario){const {expected:original,corrected,rows}=opts.selectorScenario;if(redChecks===1)return {valid:false,reason:'RED parameterized inventory mismatch',repairKind:'selector',correction:{expectedFailures:corrected,replacements:[{original:original[0],entries:corrected,observedCount:rows.length}]},evidence:{results:rows,failures:rows}};check.deepEqual(expected,corrected);return {valid:true,redResults:rows.map(r=>r.name),redCaseInventory:rows.map(r=>JSON.stringify([r.source??null,r.storage??null,r.adapter??null,r.framework??null,r.method??null,r.name])).slice(opts.dropSelectorIdentity?1:0)}}if(opts.observedMismatch&&opts.outcomeMismatch&&(redChecks===1||opts.persistentMismatch))return {valid:false,reason:'RED test outcome mismatch',repairKind:'test',evidence:{failures:[{name:'T',message:'actual exception'}],results:[{name:'T',outcome:'Failed'},{name:'OtherPassingTest',outcome:'Passed'}]}};if(opts.observedMismatch){return {valid:true,redResults:opts.dropTest?['T']:['T','OtherPassingTest'],failureEvidence:{failed:1,groups:[{message:'actual exception',tests:[{name:'T'}]}]}}};if(opts.compileRoutes&&redChecks<=opts.compileRoutes.length){const owner=opts.compileRoutes[redChecks-1];return {valid:false,reason:'compiler accessibility diagnostic',compileErrors:[{path:'Tests/aTests.cs',code:'CS0122'}],compileRoute:{owner,reason:'fresh diagnostic owner '+owner,...(owner==='coding'?{paths:['a.cs']}: {})}}};if(opts.apiCompile&&(redChecks===1||opts.persistentApiCompile))return {valid:false,reason:'missing scaffold member',compileErrors:[{path:'Tests/aTests.cs',code:'CS0117'}],compileRoute:opts.testBinding||opts.existingBaseline?{owner:'testing',reason:'existing API or test binding unresolved'}:{owner:'coding',reason:'planned qualified API absent',paths:['a.cs']}};if(opts.compilerSequence&&redChecks<=opts.compilerSequence.length)return {valid:false,reason:'compile_failure',compileErrors:opts.compilerSequence[redChecks-1],compileRoute:{owner:'testing',reason:'test-source compiler diagnostic'}};return opts.testCompile&&(opts.persistentCompile||redChecks===1)?{valid:false,reason:'compiler error',compileErrors:[{path:'Tests/aTests.cs',code:'CS0182'}]}:{valid:opts.red!==false,reason:'invalid RED',recovered:opts.recovered===true,redDiagnostic:opts.redDiagnostic}},green:async(s)=>{calls.push('green:'+s.task.id);if(opts.greenResult){
        const result=opts.greenResult(s)
        // Scripted runner observations, not production fallback.
        if(result.status==='fail'&&!result.run&&result.failure?.classifier==='test_failure'&&Array.isArray(result.failure.failures)){
          return {...result,run:{classifier:'test_failure',fingerprint:f.fingerprint(),failed:result.failure.failed,passed:result.failure.passed,failures:result.failure.failures}}
        }
        return result
      }if(opts.captureGreen)await f.capture(s,'pass',{role:'host'});return {status:opts.green?.(s)??'pass',reason:'green',...(opts.exposeSnapshot?{run:{fingerprint:f.fingerprint()}}:{})}},checkTdd:()=>opts.tddCurrent!==false
    }
    if(opts.coverage||opts.strictReview){
      const originalRed=host.red
      host.red=async(...args)=>{
        const result=await originalRed(...args)
        if(opts.testingRestart==='invalid-red'&&redChecks>1)return {valid:false,reason:'invalid fresh RED'}
        if(!result.valid)return result
        if(opts.reviewRegression&&(redChecks>1||opts.satisfaction))return {...result,workspaceFingerprint:f.fingerprint(),failureEvidence:{failed:1,groups:[{message:'actual assertion',tests:[{name:'Regression'}]}]},redResults:['T','Regression'],redCaseInventory:[opts.satisfaction?'actual case':'original','regression']}
        const failures=opts.selectorScenario?.rows??[{name:'T'}]
        return {...result,workspaceFingerprint:f.fingerprint(),failureEvidence:result.failureEvidence??{failed:failures.length,groups:[{message:'actual exception',tests:failures}]},redResults:result.redResults??['T'],redCaseInventory:result.redCaseInventory??[(opts.strictDropIdentity||opts.testingRestart==='lost-inventory')&&redChecks>1?'replacement':opts.satisfaction?'actual case':'original']}
      }
      host.confirmReviewSnapshot=fp=>!opts.strictStaleAfterBinding&&fp.tree===f.fingerprint().tree
    }
    host.readReviewSource=()=> 'source witness'
    host.confirmReviewSnapshot=fp=>!opts.strictStaleAfterBinding&&fp.tree===f.fingerprint().tree
    {
      const policy=createRecoveryPolicy(opts.recoveryLimits??{}),spawn=host.spawn
      host.recoveryPolicy=policy
      host.spawn=async(role,state,extra,...rest)=>{
        const attempt=recoveryActivation(role,extra,state)
        if(!attempt)return spawn(role,state,extra,...rest)
        const ticket=policy.reserve({taskId:state?.task.id??'@root',role,stage:extra.mode??role,...attempt})
        let outcome='failed'
        try{const v=await spawn(role,state,extra,...rest);outcome=v.structured.verdict;return v}
        finally{policy.settle(ticket,null,outcome)}
      }
    }
    const execute=()=>core.runEngineering(host,f.book,'request',[{kind:'user-message',eventRef:'root:1',seq:1,text:'request'}],'r','root',signal,opts.maxAttempts??3)
    return {f,host,signal,events,calls,counts,codingCalls,recoveryPolicy:host.recoveryPolicy,fingerprintCalls:()=>fingerprintCalls,execute}
  }
  await run('scaffold compiler failure remains authoritative and invokes rollback before terminal handoff',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const receipt={source:'Scaffold',classifier:'compile_failure',outcome:'fail',summary:'App/obj/App.AssemblyInfo.cs: error CS0579: Duplicate attribute'}
    const x=scenario({tasks,scaffold:true,scaffoldTransaction:true,scaffoldBlocked:receipt})
    const result=await x.execute()
    check.equal(result.status,'blocked')
    check.equal(result.lastFailure.classifier,'compile_failure')
    check.match(result.reason,/Scaffold check compile_failure:.*CS0579/)
    check.equal(result.rollback.status,'restored')
    check.equal(x.calls.includes('scaffold-transaction-rollback'),true)
    check.equal(x.calls.includes('scaffold-transaction-commit'),false)
    check.equal(x.counts.get('testing:a'),undefined)
  })
  await run('scaffold conflict repairs a proven prior owner within original scope and resumes delivery',async()=>{
    for(const unsafe of [null,'unobserved','wrong-owner','stale','unfixed']){
      const f=fixture(core),tasks=[f.task('a','test',true),f.task('b','test',true)]
      const x=scenario({tasks,captureGreen:true,exposeSnapshot:true,trackCoding:true})
      const spawn=x.host.spawn,events=[],errors=[{path:'b.cs',code:'CS0101',message:'duplicate declaration'}]
      let repaired=false
      x.host.scaffoldPaths=s=>s.task.id==='b'?['b.cs']:[]
      x.host.beginScaffold=async()=>events.push('begin')
      x.host.commitScaffold=async()=>events.push('commit')
      x.host.rollbackScaffold=async()=>{events.push('rollback');return {status:'restored'}}
      x.host.rollbackScaffoldOwner=async()=>events.push('owner-rollback')
      x.host.scaffoldRecoveryGuard=async(_s,fp)=>check.equal(fp.tree,x.f.fingerprint().tree)
      x.host.scaffoldCheck=async s=>{
        if(repaired&&unsafe!=='unfixed'){s.lastScaffoldFailure=undefined;return {outcome:'pass'}}
        s.lastScaffoldFailure={classifier:'compile_failure',outcome:'fail',summary:'duplicate declaration',compileErrors:errors}
        return {outcome:'fail',summary:'duplicate declaration',compileErrors:errors,fingerprint:x.f.fingerprint()}
      }
      x.host.spawn=async(role,s,extra,...rest)=>{
        if(extra.mode==='scaffold'){s.lastScaffoldFailure={classifier:'compile_failure',summary:'duplicate declaration'};return {structured:{verdict:'blocked',detail:'conflict'}}}
        if(extra.mode==='scaffold-conflict'){
          events.push('diagnose')
          return {structured:{verdict:'rework',detail:'prior declaration conflicts',issues:[{taskId:unsafe==='wrong-owner'?'b':'a',detail:'remove conflicting declaration',productionPaths:[unsafe==='wrong-owner'?'b.cs':'a.cs']}]},observedPaths:unsafe==='unobserved'?['b.cs']:['a.cs','b.cs'],fingerprint:unsafe==='stale'?{available:true,tree:'old'}:x.f.fingerprint(),producer:{agentId:'v',sessionId:'v'}}
        }
        if(role==='coding'&&s?.task.id==='a'&&extra.mode==='repair'){check.deepEqual(extra.writablePaths,['a.cs']);events.push('owner-repair');repaired=true}
        return spawn(role,s,extra,...rest)
      }
      const result=await x.execute()
      check.equal(result.status,unsafe?'blocked':'completed',result.reason)
      if(!unsafe)check.deepEqual(events,['begin','diagnose','owner-repair','commit'])
      else if(unsafe==='unfixed')check.deepEqual(events,['begin','diagnose','owner-repair','owner-rollback','rollback'])
      else check.deepEqual(events,['begin','diagnose','rollback'])
    }
  })
  await run('independent plan coverage repair runs before any writable role',async()=>{
    const f=fixture(core),base=f.task('a'),task={...base,requirements:[{id:'R1',quote:'request',description:'request',kind:'structural'}],criteria:base.criteria.map(c=>({...c,covers:['R1']}))}
    const detail='missing requirement '.repeat(500)+'final requirement must survive'
    const x=scenario({tasks:[task],planAudit:n=>compactReviewHandoff('plan',{plan:[task]},n===1?{verdict:'rework',detail}:{verdict:'pass',detail:'accepted'},[]).structured,onPlanCorrection:correction=>{
      check.ok(correction.reason.endsWith(detail))
      check.ok(correction.diagnostic.reason.endsWith(detail))
    }})
    const result=await x.execute()
    check.equal(result.status,'completed')
    check.equal(x.counts.get('planning:root'),2)
    check.equal(x.counts.get('verification:root'),2)
    check.equal(result.plan[0].requirements[0].quote,'request')
    check.ok(x.calls.lastIndexOf('verification:root')<x.calls.indexOf('coding:a'))
    const bad=scenario({tasks:[task],planAudit:()=>({verdict:'rework',findings:[{detail:'missing requirement'}]})})
    check.equal((await bad.execute()).status,'blocked')
    check.equal(bad.counts.get('coding:a'),undefined)
    const normal=scenario()
    check.equal((await normal.execute()).status,'completed')
    check.equal(normal.counts.get('verification:root'),1)
    check.ok(normal.calls.indexOf('verification:root')<normal.calls.indexOf('coding:a'))
  })
  await run('existing full-suite RED with overlapping delivery scopes is corrected before any writable role',async()=>{
    const f=fixture(core),base=f.task('a','test',true)
    const paths=['Operations.cs','Parser.cs','Evaluator.cs','Program.cs'],sources=['Tests/OperationsTests.cs','Tests/ParserTests.cs','Tests/EvaluatorTests.cs','Tests/ConsoleTests.cs']
    const req={id:'R1',quote:'request',description:'All expression behavior',kind:'behavior'}
    const task={...base,codingFiles:paths,requirements:[req],criteria:base.criteria.map(c=>({...c,covers:['R1']}))}
    const initial=paths.map((path,i)=>({id:'task-'+(i+1),architectureOnly:true,tdd:true,objective:i?'Implement '+path:'Scaffold and operations, including full expression results',codingFiles:i?[path]:paths,testRoots:['Tests'],sharedFiles:[],requirements:[req],criteria:[],testFiles:[]}))
    const evidence=[...paths.slice(1),...sources]
    const ctx=plan=>planAuditScope(plan,()=>[{project:'Tests/Tests.csproj',sources}],()=>true)
    const detail='Existing parser, evaluator and console tests require all later behavior in the first GREEN. Merge the inseparable recovery increment.'
    const x=scenario({tasks:[task],initialArchitecture:initial,planAuditContext:ctx,planAuditObserved:extra=>extra.requiredPlanReads??[],planAudit:(n,extra)=>{
      if(n===1){check.deepEqual(new Set(extra.requiredPlanReads),new Set(evidence));check.equal(extra.sharedDeliveryScopes.length,3);return {verdict:'rework',findings:[{detail}]}}
      check.equal(extra.plan.length,1);return {verdict:'pass',findings:[]}
    },onPlanCorrection:correction=>check.match(correction.reason,/inseparable recovery increment/)})
    const result=await x.execute()
    check.equal(result.status,'completed');check.equal(x.counts.get('planning:root'),2);check.equal(x.counts.get('verification:root'),2)
    check.equal(x.counts.get('coding:a'),1);check.ok(x.calls.lastIndexOf('verification:root')<x.calls.indexOf('coding:a'))
    const ungrounded=scenario({tasks:[task],initialArchitecture:initial,planAuditContext:ctx,planAudit:()=>({verdict:'pass',findings:[]})})
    const blocked=await ungrounded.execute();check.equal(blocked.status,'blocked');check.match(blocked.reason,/Plan review evidence unavailable/);check.equal(ungrounded.counts.get('coding:a'),undefined)
  })
  await run('fault injection: already passing tests require independent coverage before skipping Coding',async()=>{
    const f=fixture(core),task=f.task('a','test',true)
    for(const variant of ['complete','gap','persistent-gap','blocked','missing-reads','stale','unverified']){
      const x=scenario({tasks:[task],satisfaction:variant,coverage:()=> 'pass',captureGreen:true,trackCoding:true})
      const result=await x.execute()
      check.equal(result.status,['complete','gap'].includes(variant)?'completed':'blocked',variant+': '+result.reason)
      check.equal(x.calls.filter(c=>c==='coding:a').length,variant==='gap'?1:0,variant)
      check.equal(x.calls.filter(c=>c==='coverage-repair:a').length,['gap','persistent-gap'].includes(variant)?1:0,variant)
      if(variant==='complete'){
        check.equal(x.calls.filter(c=>c==='actual-red').length,0)
        check.equal(result.tasks[0].redVerified,false);check.equal(result.tasks[0].satisfaction,'already-satisfied')
        check.equal(x.f.book.tasks.get('a').red,null);check.equal(x.counts.get('reviewing:root'),1)
      }else if(variant==='gap'){
        check.equal(x.calls.filter(c=>c==='actual-red').length,1);check.equal(result.tasks[0].redVerified,true);check.equal(result.tasks[0].satisfaction,undefined)
        check.ok(x.calls.indexOf('already-satisfied-review:a')<x.calls.lastIndexOf('testing:a'))
      }else check.equal(x.counts.get('reviewing:root'),undefined)
    }
  })
  await run('fault injection: regression of accepted passing suite is diagnosed and re-RED before scoped dependency repair',async()=>{
    const f=fixture(core),tasks=['a','b'].map(id=>({...f.task(id,'test',true),criteria:[{id:'ac',desc:'expected result',kind:'test',target:'Tests/'+id+'/Tests.csproj'}]}))
    for(const variant of ['reproduced','unverified']){
      const x=scenario({tasks,satisfaction:'complete',satisfiedRegression:variant,coverage:()=> 'pass',captureGreen:true,trackCoding:true})
      const result=await x.execute()
      check.equal(result.status,variant==='reproduced'?'completed':'blocked',result.reason)
      check.equal(x.calls.filter(c=>c==='coding:b').length,1)
      check.equal(x.calls.filter(c=>c==='qualify-regression:a').length,1)
      check.equal(x.calls.filter(c=>c==='coding:a').length,variant==='reproduced'?1:0)
      if(variant==='reproduced'){
        check.deepEqual(x.codingCalls.at(-1).writablePaths,['b.cs']);check.equal(result.tasks[0].redVerified,true)
        check.ok(x.calls.indexOf('green-diagnosis:a')<x.calls.indexOf('qualify-regression:a')&&x.calls.indexOf('qualify-regression:a')<x.calls.indexOf('coding:a'))
      }
    }
  })
  await run('fault injection: cross-task RED replans only the unfinished suffix and completes with accepted prefix intact',async()=>{
    const f=fixture(core),tasks=['a','b','c'].map(id=>({...f.task(id,'test',true),criteria:[{id:'ac',desc:'expected result',kind:'test',target:'Tests/'+id+'/Tests.csproj'}]}))
    const arch=t=>({id:t.id,architectureOnly:true,objective:t.objective,codingFiles:t.codingFiles,testRoots:['Tests'],sharedFiles:[],requirements:[],tdd:true,criteria:[],testFiles:[]})
    const merged={...tasks[1],codingFiles:['b.cs','c.cs'],objective:'complete inseparable work'}
    const conflict={path:'c.cs',testTarget:'Tests/b/Tests.csproj',testName:'Parse',reason:'Existing RED crosses task boundary: Parse fails in later-owned c.cs'}
    for(const variant of ['success','coverage','persistent','changed-prefix','missing-reads']){
      const prefix=variant==='changed-prefix'?{...arch(tasks[0]),objective:'rewritten'}:arch(tasks[0])
      const x=scenario({tasks,trackCoding:true,replan:{prefix:1,taskId:'b',architecture:[prefix,arch(merged)],execution:[tasks[0],merged],conflict,persistent:variant==='persistent',coverage:variant==='coverage'},...(variant==='coverage'?{coverage:()=> 'pass'}:{}),planAuditObserved:extra=>variant==='missing-reads'?[]:extra.requiredPlanReads??[],captureGreen:true})
      const result=await x.execute()
      check.equal(result.status,['success','coverage'].includes(variant)?'completed':'blocked',variant+': '+result.reason)
      check.equal(x.calls.filter(c=>c==='coding:a').length,1)
      check.equal(x.calls.filter(c=>c==='prepare-replan').length,1)
      check.equal(x.counts.get('planning:root'),2)
      check.equal(x.f.book.tasks.get('a').red.valid,true)
      if(['success','coverage'].includes(variant)){
        check.equal(x.calls.filter(c=>c==='coding:b').length,1);check.equal(x.calls.includes('coding:c'),false);check.equal(x.f.book.tasks.has('c'),false)
        check.ok(x.calls.indexOf('accept-replan')<x.calls.indexOf('coding:b'));check.equal(result.tasks.length,2);check.equal(x.counts.get('reviewing:root'),1)
      }else check.equal(x.calls.includes('coding:b'),false)
    }
  })
  await run('duplicate tentative criterion IDs are normalized without dropping requirements or stealing original IDs',async()=>{
    const f=fixture(core),task=f.task('a')
    const id='x'.repeat(48)
    const criteria=[{...task.criteria[0],id,desc:'one'},{...task.criteria[0],id,desc:'two'},{...task.criteria[0],id:id.slice(0,46)+'-2',desc:'three'}]
    const events=[]
    const raw={tasks:[{...task,criteria}]}
    const [plan]=validatedTasks(raw,{onRename:e=>events.push(e)})
    check.deepEqual(plan.criteria.map(c=>c.id),[id,id.slice(0,46)+'-3',id.slice(0,46)+'-2'])
    check.deepEqual(plan.criteria.map(c=>c.desc),['one','two','three'])
    check.equal(raw.tasks[0].criteria[1].id,id);check.equal(events.length,1)
    check.ok(Object.isFrozen(plan.criteria))
  })
  await run('invalid internal contract from a supposedly confirmed Planning handoff blocks before writes',async()=>{
    const f=fixture(core),task=f.task('a'),bad={...task,criteria:[{...task.criteria[0],id:'bad id'}]}
    const x=scenario({tasks:[bad]})
    const result=await x.execute()
    check.equal(result.status,'blocked');check.equal(result.planningDiagnostic.code,'PLAN_CRITERION_ID')
    check.equal(result.planningDiagnostic.path,'tasks[0].criteria[0].id')
    check.equal(x.counts.get('planning:root'),1);check.equal(x.counts.get('coding:a'),undefined)
  })
  await run('all formal defects in the confirmed handoff block rather than reopen Planning',async()=>{
    const f=fixture(core),task=f.task('a')
    for(const defect of [{id:'invalid id'},{desc:''},{kind:'bad'},{target:''}]){
      const x=scenario({tasks:[{...task,criteria:[{...task.criteria[0],...defect}]}]})
      check.equal((await x.execute()).status,'blocked');check.equal(x.counts.get('planning:root'),1)
      check.equal(x.counts.get('coding:a'),undefined)
    }
  })
  await run('obsolete testApi is rejected rather than silently normalized into an execution contract',async()=>{
    const f=fixture(core),task=f.task('a')
    const api={path:task.codingFiles[0],type:'N.App',member:'Run'}
    assertInvalidTaskPlan({tasks:[{...task,testApi:[api]}]},/PLAN_TEST_API/)
    const x=scenario({tasks:[{...task,testApi:[api]}]})
    const result=await x.execute()
    check.equal(result.status,'blocked');check.equal(result.planningDiagnostic.code,'PLAN_TEST_API')
    check.equal(x.counts.get('coding:a'),undefined)
  })
  await run('mixed questions and tasks in a confirmed handoff block before implementation',async()=>{
    const bad=scenario({mixedPlan:true});check.equal((await bad.execute()).status,'blocked');check.equal(bad.counts.get('planning:root'),1);check.equal(bad.counts.get('coding:a'),undefined)
  })
  await run('valid plan shape is not rejected based on Main prose; semantic audit owns the decision',async()=>{
    const f=fixture(core),task={...f.task('a','test',true),objective:'Create console application',criteria:[...f.task('a','test',true).criteria,{id:'build',kind:'build',target:'App.csproj',desc:'Build console app'},{id:'api',kind:'review',target:'a.cs',desc:'Main(TextReader input, TextWriter output) is a helper overload'}]}
    check.equal(validatedTasks({tasks:[task]})[0].criteria.at(-1).desc,task.criteria.at(-1).desc)
  })
  await run('correlated scaffold failure repairs only located source and rebuilds original project',async()=>{
    const f=fixture(core),task={...f.task('a','test',true),codingFiles:['a.cs','Other.cs','App.csproj']}
    const opts={tasks:[task],scaffold:true,scaffoldPaths:task.codingFiles,scaffoldCompile:true,scaffoldErrors:[{path:'a.cs',line:8,column:27,code:'CS5001',relatedCode:'CS0028',message:'invalid entry point'}],trackCoding:true}
    const good=scenario(opts);check.equal((await good.execute()).status,'completed');check.deepEqual(good.codingCalls.slice(0,2).map(c=>c.writablePaths),[task.codingFiles,['a.cs']]);check.equal(good.calls.filter(c=>c==='scaffold-check').length,2)
    const unchanged=scenario({...opts,noChange:e=>e.mode==='scaffold'&&e.writablePaths.length===1});const r=await unchanged.execute();check.equal(r.status,'blocked');check.match(r.reason,/made no changes/);check.equal(unchanged.calls.filter(c=>c==='scaffold-check').length,1);check.equal(unchanged.calls.includes('testing:a'),false)
    for(const path of ['Outside.cs','App.csproj']){
      const bad=scenario({...opts,scaffoldErrors:[{path,code:'CS5001'}]});check.equal((await bad.execute()).status,'blocked');check.equal(bad.counts.get('coding:a'),1);check.equal(bad.calls.includes('testing:a'),false)
    }
  })
  await run('cross-assembly API is corrected before Testing or blocked if frozen',async()=>{
    const f=fixture(core),task={...f.task('a','test',true),codingFiles:['a.cs','Other.cs','App.csproj']}
    const issue={path:'a.cs',type:'Calculator.Program',member:'Run',typeAccess:'internal',memberAccess:'public',repairable:true}
    const opts={tasks:[task],scaffold:true,scaffoldPaths:task.codingFiles,trackCoding:true,accessIssues:n=>n===1?[issue]:[]}
    const good=scenario(opts),r=await good.execute()
    check.equal(r.status,'completed');check.deepEqual(good.codingCalls.slice(0,2).map(c=>c.writablePaths),[task.codingFiles,['a.cs']])
    check.equal(good.calls.filter(c=>c==='scaffold-check').length,2);check.ok(good.calls.lastIndexOf('scaffold-check')<good.calls.indexOf('testing:a'))
    for(const extra of [{accessIssues:()=>[{...issue,repairable:false}]},{accessIssues:()=>[{...issue,path:'outside.cs'}]},{accessIssues:()=>[issue]},{changedFriend:true},{noChange:e=>e.mode==='scaffold'&&e.writablePaths.length===1}]){
      const bad=scenario({...opts,...extra});const blocked=await bad.execute()
      check.equal(blocked.status,'blocked');check.equal(bad.calls.includes('testing:a'),false)
    }
  })
  await run('new compiler evidence can change repair owner once each, without weakening frozen tests',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    for(const routes of [['testing','coding'],['coding','testing']]){
      const x=scenario({tasks,scaffold:true,compileRoutes:routes,trackTestRepair:true})
      check.equal((await x.execute()).status,'completed')
      check.equal(x.calls.filter(c=>c==='api-repair').length,1);check.equal(x.calls.filter(c=>c==='compile-repair:a').length,1)
      check.equal(x.calls.filter(c=>c==='actual-red').length,3)
      check.ok(x.events.some(e=>e.phase==='red-compile-owner-change'))
    }
    const x=scenario({tasks,scaffold:true,compileRoutes:['testing','coding','testing'],trackTestRepair:true})
    check.equal((await x.execute()).status,'blocked')
    check.equal(x.calls.filter(c=>c==='compile-repair:a').length,1)
    const blocked=scenario({tasks,scaffold:true,compileRoutes:['blocked']})
    check.equal((await blocked.execute()).status,'blocked');check.equal(blocked.calls.includes('compile-repair:a'),false);check.equal(blocked.calls.includes('api-repair'),false)
  })
  await run('unchanged test outcome repair cannot spend another runner invocation',async()=>{
    const f=fixture(core),x=scenario({tasks:[f.task('a','test',true)],observedMismatch:true,outcomeMismatch:true,trackTestRepair:true})
    const result=await x.execute()
    check.equal(result.status,'blocked');check.match(result.reason,/repair made no source changes/)
    check.equal(x.calls.filter(c=>c==='actual-red').length,1)
    check.equal(x.calls.filter(c=>c==='red-repair:a').length,1)
  })
  await run('two tasks, deterministic checks, stale earlier task refreshed, no redundant verifier LLM',async()=>{
    const x=scenario();const r=await x.execute();check.equal(r.status,'completed')
    check.equal(x.counts.get('coding:a'),1);check.equal(x.counts.get('coding:b'),1)
    check.equal(x.calls.filter(c=>c==='check:a').length,2)
    check.equal(x.counts.get('verification:root'),1)
    check.equal(x.calls.filter(c=>c.startsWith('verification:')&&c!=='verification:root').length,0)
    check.equal(x.counts.get('reviewing:root'),1)
  })
  await run('targeted failed task repair and bounded attempts',async()=>{
    const x=scenario({checkOutcome:s=>s.task.id==='b'&&s.attempts===1?'fail':'pass'});const r=await x.execute()
    check.equal(r.status,'completed');check.equal(x.counts.get('coding:a'),1);check.equal(x.counts.get('coding:b'),2)
  })
  await run('persistent failure stops at repair cap, no false review',async()=>{
    const x=scenario({checkOutcome:()=> 'fail',maxAttempts:2});const r=await x.execute()
    check.equal(r.status,'blocked');check.equal(x.counts.get('coding:a'),2);check.equal(x.counts.get('reviewing:root'),undefined)
  })
  await run('infrastructure failure blocks instead of success or repair loop',async()=>{
    const x=scenario({checkOutcome:()=> 'unverified'});const r=await x.execute()
    check.equal(r.status,'blocked');check.equal(x.counts.get('coding:a'),1);check.equal(x.counts.get('reviewing:root'),undefined)
  })
  await run('final review returns only affected task for repair',async()=>{
    const x=scenario({review:n=>n===1?{verdict:'rework',detail:'defect',issues:[{taskId:'b',detail:'fix issue'}]}:{verdict:'pass',detail:'ok',issues:[]}})
    check.equal((await x.execute()).status,'completed');check.equal(x.counts.get('coding:a'),1);check.equal(x.counts.get('coding:b'),2);check.equal(x.counts.get('reviewing:root'),2)
  })
  await run('first queued repair skips only the discarded pre-repair batch fingerprint pair',async()=>{
    const x=scenario({review:n=>n===1?{verdict:'rework',detail:'fix first task',issues:[{taskId:'a',detail:'repair a'}]}:{verdict:'pass',detail:'approved',issues:[]}})
    const original=x.f.book.evaluateMany.bind(x.f.book),batches=[]
    x.f.book.evaluateMany=async(states,required)=>{if(states.length>1)batches.push({a:x.counts.get('coding:a'),b:x.counts.get('coding:b'),review:x.counts.get('reviewing:root')??0,postReview:!!required});return original(states,required)}
    const result=await x.execute()
    check.equal(result.status,'completed',result.reason)
    check.equal(batches.some(b=>b.a===1&&b.review===1),false,'the discarded pre-repair pair must not run')
    check.equal(batches.some(b=>b.a===2&&b.review===2&&b.postReview),true,'fresh final acceptance remains mandatory')
  })
  await run('five tasks refresh a regressed dependency before the next reversed review finding',async()=>{
    const f=fixture(core),tasks=['a','b','c','d','e'].map(id=>f.task(id))
    const x=scenario({
      tasks,checkOutcome:s=>s.task.id==='b'&&x.counts.get('coding:a')===2&&x.counts.get('coding:b')===1?'fail':'pass',
      review:n=>n===1?{verdict:'rework',detail:'two defects',issues:[{taskId:'e',detail:'fix consumer'},{taskId:'a',detail:'fix dependency'}]}:{verdict:'pass',detail:'ok',issues:[]}
    })
    const result=await x.execute()
    check.equal(result.status,'completed')
    check.deepEqual(x.calls.filter(call=>call.startsWith('coding:')).slice(-3),['coding:a','coding:b','coding:e'])
    for(const id of ['c','d'])check.equal(x.counts.get('coding:'+id),1)
    check.equal(x.counts.get('reviewing:root'),2)
  })
  await run('regression recovery exhausts its budget without activating a queued dependent repair',async()=>{
    const f=fixture(core),tasks=['a','b','c','d','e'].map(id=>f.task(id))
    const x=scenario({
      tasks,recoveryLimits:{maxTaskRecoveryAttempts:1},
      checkOutcome:s=>s.task.id==='b'&&x.counts.get('coding:a')===2?'fail':'pass',
      review:()=>({verdict:'rework',detail:'two defects',issues:[{taskId:'e',detail:'fix consumer'},{taskId:'a',detail:'fix dependency'}]})
    })
    const result=await x.execute()
    check.equal(result.status,'blocked');check.match(result.reason,/recovery .*budget exhausted: b/)
    check.equal(x.counts.get('coding:b'),2)
    for(const id of ['c','d','e'])check.equal(x.counts.get('coding:'+id),1)
    check.equal(x.counts.get('reviewing:root'),1)
  })
  await run('cancellation interrupts before verification',async()=>{
    const x=scenario({cancel:true});check.equal((await x.execute()).status,'cancelled');check.equal(x.calls.filter(c=>c.startsWith('check:')).length,0)
  })
  await run('semantic criterion launches independent verifier',async()=>{
    const f=fixture(core),x=scenario({tasks:[f.task('a','review')]});check.equal((await x.execute()).status,'completed');check.equal(x.counts.get('verification:a'),1)
  })
  await run('invalid RED blocks before Coding; valid RED precedes GREEN',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const invalid=scenario({tasks,red:false});check.equal((await invalid.execute()).status,'blocked');check.equal(invalid.counts.get('coding:a'),undefined)
    const valid=scenario({tasks});const result=await valid.execute();check.equal(result.status,'completed');check.equal(result.plan[0].tdd,true);check.equal(result.tasks[0].redVerified,true);check.equal(result.tasks[0].verification,'pass');check.equal(valid.calls.indexOf('testing:a')<valid.calls.indexOf('coding:a'),true)
  })
  await run('greenfield scaffold happens once before RED, never replaces actual RED',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,scaffold:true});check.equal((await x.execute()).status,'completed')
    check.equal(x.counts.get('coding:a'),2)
    check.equal(x.calls.indexOf('scaffold:a')<x.calls.indexOf('testing:a'),true)
    check.equal(x.calls.indexOf('testing:a')<x.calls.lastIndexOf('coding:a'),true)
    const invalid=scenario({tasks,scaffold:true,red:false})
    check.equal((await invalid.execute()).status,'blocked');check.equal(invalid.counts.get('coding:a'),1)
    check.equal(invalid.calls.includes('green:a'),false)
  })
  await run('compile-only scaffold and RED repair are bounded before implementation',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,scaffold:true,scaffoldCompile:true,testCompile:true});check.equal((await x.execute()).status,'completed');check.equal(x.counts.get('coding:a'),3);check.equal(x.counts.get('testing:a'),2)
    const bad=scenario({tasks,testCompile:true,persistentCompile:true});check.equal((await bad.execute()).status,'blocked');check.equal(bad.counts.get('testing:a'),2);check.equal(bad.counts.get('coding:a'),undefined)
  })
  await run('missing new scaffold API gets one narrowly scoped repair before actual RED',async()=>{
    const f=fixture(core),task=f.task('a','test',true)
    const tasks=[{...task,criteria:[...task.criteria,{id:'api',kind:'review',target:'a.cs',desc:'public int Run(TextReader, TextWriter)'}]}]
    const good=scenario({tasks,scaffold:true,apiCompile:true})
    check.equal((await good.execute()).status,'completed');check.equal(good.counts.get('testing:a'),1);check.equal(good.counts.get('coding:a'),3);check.equal(good.calls.filter(c=>c==='actual-red').length,2)
    check.equal(good.calls.filter(c=>c==='api-repair').length,1)
    const bad=scenario({tasks,scaffold:true,apiCompile:true,persistentApiCompile:true})
    check.equal((await bad.execute()).status,'blocked');check.equal(bad.counts.get('testing:a'),1);check.equal(bad.counts.get('coding:a'),2);check.equal(bad.calls.includes('green:a'),false)
    const old=scenario({tasks,scaffold:true,apiCompile:true,existingBaseline:true})
    check.equal((await old.execute()).status,'completed');check.equal(old.calls.includes('api-repair'),false);check.equal(old.counts.get('testing:a'),2)
  })
  await run('CS0117 binding repair goes to Testing and unchanged repair skips compilation',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const good=scenario({tasks,scaffold:true,apiCompile:true,testBinding:true,trackTestRepair:true})
    check.equal((await good.execute()).status,'completed')
    check.equal(good.calls.includes('api-repair'),false)
    check.equal(good.calls.filter(c=>c==='compile-repair:a').length,1)
    check.equal(good.calls.filter(c=>c==='actual-red').length,2)
    const bad=scenario({tasks,scaffold:true,apiCompile:true,testBinding:true,trackTestRepair:true,noTestChange:true})
    const blocked=await bad.execute();check.equal(blocked.status,'blocked');check.match(blocked.reason,/made no changes/)
    check.equal(bad.calls.filter(c=>c==='actual-red').length,1)
    const noScaffold=scenario({tasks,scaffold:true,scaffoldCompile:true,trackCoding:true,noChange:e=>e.mode==='scaffold'})
    const stopped=await noScaffold.execute();check.equal(stopped.status,'blocked');check.match(stopped.reason,/scaffold compilation repair made no changes/)
    check.equal(noScaffold.calls.includes('actual-red'),false)
  })
  await run('empty RED contract has one read-only correction; no test execution until valid',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,missingContract:true,testCompile:true});check.equal((await x.execute()).status,'completed');check.equal(x.counts.get('testing:a'),3);check.equal(x.calls.filter(c=>c==='actual-red').length,2);check.equal(x.counts.get('coding:a'),1)
    const bad=scenario({tasks,missingContract:true,persistentContract:true});const r=await bad.execute();check.equal(r.status,'blocked');check.match(r.reason,/invalid RED contract/);check.equal(bad.counts.get('testing:a'),2);check.equal(bad.calls.includes('actual-red'),false);check.equal(bad.counts.get('coding:a'),undefined)
  })
  await run('RED does not repair predicted messages; verifier receives actual causes before Coding',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,observedMismatch:true,coverage:()=> 'pass',checkActualRed:true})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.calls.filter(c=>c==='actual-red').length,1)
    check.equal(x.calls.filter(c=>c==='test-coverage:a').length,1)
    check.ok(x.calls.indexOf('test-coverage:a')<x.calls.indexOf('coding:a'))
    const bad=scenario({tasks,observedMismatch:true,coverage:()=> 'blocked',checkActualRed:true})
    check.equal((await bad.execute()).status,'blocked')
    check.equal(bad.calls.includes('coding:a'),false)
  })
  await run('test outcome defects receive scoped repair and must preserve executed inventory',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const good=scenario({tasks,observedMismatch:true,outcomeMismatch:true})
    check.equal((await good.execute()).status,'completed')
    check.equal(good.calls.filter(c=>c==='red-repair:a').length,1)
    check.equal(good.calls.filter(c=>c==='actual-red').length,2)
    const bad=scenario({tasks,observedMismatch:true,outcomeMismatch:true,dropTest:true})
    check.equal((await bad.execute()).status,'blocked');check.equal(bad.counts.get('coding:a'),undefined)
  })
  await run('test quality gate repairs once before executing RED and stops persistent defects',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,quality:true});check.equal((await x.execute()).status,'completed')
    check.equal(x.calls.indexOf('red-repair:a')<x.calls.indexOf('actual-red'),true)
    const bad=scenario({tasks,quality:true,persistentQuality:true})
    check.equal((await bad.execute()).status,'blocked');check.equal(bad.calls.includes('actual-red'),false);check.equal(bad.counts.get('coding:a'),undefined)
  })
  await run('quality repair preserves trusted infrastructure failure and never enters Coding',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,quality:true,testingCheckFailure:{kind:'test',classifier:'infra_failure',outcome:'unverified',summary:'no fresh TRX results; error CS0579'}})
    const result=await x.execute()
    check.equal(result.status,'blocked')
    check.equal(result.lastFailure.classifier,'infra_failure')
    check.match(result.reason,/Testing check infra_failure/)
    check.equal(x.counts.get('coding:a'),undefined)
  })
  await run('unfinished existing tests with quality defects go directly to scoped repair',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,quality:true,existingQuality:true})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.counts.get('testing:a'),1)
    check.equal(x.calls.filter(c=>c==='quality-rebaseline:a').length,1)
    check.equal(x.calls.indexOf('quality-rebaseline:a')<x.calls.indexOf('actual-red'),true)
  })
  const failure=(name='Calculate_InvalidRightOperandReportsError',message='Expected false, actual true',signature='same')=>({classifier:'test_failure',failed:1,passed:11,failures:[{name,message}],signature})
  await run('fault injection: interrupted Coding qualifies real work and continues only through normal acceptance gates',async()=>{
    const task=fixture(core).task('a','test',true)
    for(const variant of ['complete','partial','outside-scope','unverified','api-defect']){
      let checks=0
      const x=scenario({tasks:[task],interruptedCoding:true,interruptedConflict:variant==='outside-scope',trackCoding:true,captureGreen:true,
        apiContractIssues:s=>variant==='api-defect'&&s.attempts===1&&checks===1?[{detail:'public API mismatch'}]:[],
        greenResult:s=>{
          checks++
          if(variant==='unverified')return {status:'blocked',reason:'frozen tests changed'}
          if(variant==='partial'&&checks===1)return {status:'fail',reason:'remaining actual failure',failure:failure('T','remaining assertion','partial')}
          return {status:'pass',reason:'green'}
        }})
      // Use the fixture's normal evidence capture for all successful checks.
      const green=x.host.green
      x.host.green=async(s,...args)=>{const result=await green(s,...args);if(result.status==='pass')await x.f.capture(s,'pass',{role:'host'});return result}
      const result=await x.execute()
      const success=['complete','partial','api-defect'].includes(variant)
      check.equal(result.status,success?'completed':'blocked',variant+': '+result.reason)
      check.equal(x.calls.filter(c=>c==='coding:a').length,['partial','api-defect'].includes(variant)?2:1)
      if(variant==='complete'){check.equal(checks,1);check.equal(x.counts.get('reviewing:root'),1);check.ok(x.calls.indexOf('reconcile-coding')<x.calls.indexOf('green:a'))}
      if(variant==='partial')check.ok(x.calls.indexOf('green-diagnosis:a')<x.calls.lastIndexOf('coding:a'))
      if(variant==='outside-scope')check.equal(checks,0)
      if(!success)check.equal(x.counts.get('reviewing:root'),undefined)
    }
  })
  await run('Coding stage modes and actual GREEN repair evidence',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const detail=failure()
    const x=scenario({tasks,trackCoding:true,scaffold:true,greenResult:s=>s.attempts===1?{status:'fail',reason:'GREEN test_failure: '+detail.failures[0].message,failure:detail}:{status:'pass',reason:'green'}})
    check.equal((await x.execute()).status,'completed')
    check.deepEqual(x.codingCalls.map(c=>c.mode),['scaffold','implementation','repair'])
    check.equal(x.codingCalls[1].redVerified,true)
    check.deepEqual(x.codingCalls[2].repairEvidence.failures,detail.failures)
    check.equal(x.codingCalls[2].repairEvidence.source,'GREEN')
    check.equal(x.calls.filter(c=>c==='green:a').length,2)
  })
  await run('no-op after failed GREEN skips rerun and retains actual failure',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)],detail=failure()
    const x=scenario({tasks,trackCoding:true,noChange:e=>e.mode==='repair',greenResult:()=>({status:'fail',reason:'GREEN test_failure: '+detail.failures[0].name,failure:detail})})
    const r=await x.execute()
    check.equal(r.status,'blocked');check.match(r.reason,/Coding made no changes/)
    check.equal(x.calls.filter(c=>c==='green:a').length,1)
    check.deepEqual(r.lastFailure.failures,detail.failures)
    check.equal(x.counts.get('reviewing:root'),undefined)
  })
  await run('no-op after RED gets bounded concrete repairs, not another test execution',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)],detail=failure('T','NotImplementedException')
    const good=scenario({tasks,trackCoding:true,redDiagnostic:detail,noChange:e=>e.mode==='implementation'})
    check.equal((await good.execute()).status,'completed')
    check.deepEqual(good.codingCalls.map(c=>c.mode),['implementation','repair'])
    check.equal(good.codingCalls[1].repairEvidence.source,'RED')
    check.equal(good.calls.filter(c=>c==='green:a').length,1)
    const bad=scenario({tasks,trackCoding:true,redDiagnostic:detail,noChange:()=>true})
    const r=await bad.execute()
    check.equal(r.status,'blocked');check.equal(bad.calls.filter(c=>c==='green:a').length,0)
    check.equal(bad.codingCalls.length,3)
    check.deepEqual(r.lastFailure.failures,detail.failures)
  })
  await run('same trusted GREEN failures stop repeated repair; changed failures retain final diagnostic',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const repeated=scenario({tasks,trackCoding:true,greenResult:()=>({status:'fail',reason:'GREEN test_failure; same assertion',failure:failure()})})
    const r=await repeated.execute()
    check.equal(r.status,'blocked');check.match(r.reason,/repeated GREEN failure/);check.equal(r.lastFailure.repeats,2)
    check.equal(repeated.calls.filter(c=>c==='green:a').length,2)
    const changed=scenario({tasks,trackCoding:true,greenResult:s=>({status:'fail',reason:'GREEN test_failure; actual '+s.attempts,failure:failure('T','actual '+s.attempts,'sig-'+s.attempts)})})
    const last=await changed.execute()
    check.equal(last.status,'blocked');check.match(last.reason,/last trusted failure: GREEN test_failure; actual 3/)
    check.equal(last.lastFailure.failures[0].message,'actual 3')
    check.equal(changed.calls.filter(c=>c==='green:a').length,3)
  })
  await run('recovered RED starts Coding in repair mode with observed failures',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)],detail=failure()
    const x=scenario({tasks,trackCoding:true,recovered:true,redDiagnostic:detail})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.codingCalls[0].mode,'repair');check.equal(x.codingCalls[0].repairEvidence.source,'recovered-RED')
    check.deepEqual(x.codingCalls[0].repairEvidence.failures,detail.failures)
  })
  await run('unchanged refactor does not rerun GREEN; final acceptance still checks evidence',async()=>{
    const f=fixture(core),tasks=[{...f.task('a','test',true)}]
    const x=scenario({tasks,autoRefactor:true,trackCoding:true,noChange:e=>e.mode==='refactor',captureGreen:true,exposeSnapshot:true})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.calls.filter(c=>c==='green:a').length,1)
    check.equal(x.counts.get('reviewing:root'),2)
  })
  await run('trusted GREEN snapshot schedules missing semantic work without redundant scans',async()=>{
    const f=fixture(core),task=f.task('a','test',true),tasks=[{...task,criteria:[...task.criteria,{id:'semantic',kind:'review',target:'a.cs',desc:'review actual behavior'}]}]
    const normal=scenario({tasks,captureGreen:true}),fast=scenario({tasks,captureGreen:true,exposeSnapshot:true})
    check.equal((await normal.execute()).status,'completed');check.equal((await fast.execute()).status,'completed')
    check.equal(normal.fingerprintCalls()-fast.fingerprintCalls(),2)
    check.equal(fast.counts.get('verification:a'),1);check.equal(fast.counts.get('reviewing:root'),1)
  })
  await run('new quality findings after scoped compile repair get a bounded second correction',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const first={path:'Tests/aTests.cs',scope:'T',line:7,kind:'numeric-substring'}
    const second={path:'Tests/aTests.cs',scope:'T',line:8,kind:'missing-observable-error'}
    const x=scenario({tasks,testCompile:true,qualitySequence:(q,c)=>q===0?[first]:q===1&&c===1?[second]:[]})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.calls.filter(c=>c==='compile-repair:a').length,1)
    check.equal(x.calls.filter(c=>c==='red-repair:a').length,3)
    check.equal(x.calls.filter(c=>c==='actual-red').length,2)
    const stuck=scenario({tasks,qualitySequence:q=>[{...first,line:q+10}]})
    const blocked=await stuck.execute()
    check.equal(blocked.status,'blocked');check.match(blocked.reason,/previous findings persist/)
    check.equal(stuck.calls.filter(c=>c==='red-repair:a').length,1)
    check.equal(stuck.calls.includes('actual-red'),false)
    const endless=scenario({tasks,qualitySequence:q=>[{...first,kind:'new-'+q}]})
    const capped=await endless.execute()
    check.equal(capped.status,'blocked');check.match(capped.reason,/correction limit/)
    check.equal(endless.calls.filter(c=>c==='red-repair:a').length,2)
  })
  await run('semantic projection excludes deterministic criteria and corrects extra verdicts once',async()=>{
    const f=fixture(core),task=f.task('a'),tasks=[{...task,criteria:[...task.criteria,{id:'review-api',kind:'review',target:'a.cs',desc:'actual API'},{id:'review-behavior',kind:'review',target:'a.cs',desc:'actual behavior'}]}]
    const extra=(normal,n,prompt)=>{if(n===1)return {...normal,criteria:[...normal.criteria,{id:'ac',verdict:'pass',detail:'build passed',paths:['a.cs']}]};check.equal(prompt.mode,'semantic-correction');check.match(prompt.correction.reason,/unexpected=\["ac"\]/);return normal}
    const x=scenario({tasks,semanticResponse:extra})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.counts.get('verification:a'),2);check.equal(x.counts.get('coding:a'),1);check.equal(x.calls.filter(c=>c==='check:a').length,1)
    for(const [kind,mutate] of [
      ['unexpected',n=>({...n,criteria:[...n.criteria,{...n.criteria[0],id:'ac'}]})],
      ['missing',n=>({...n,criteria:n.criteria.slice(0,1)})],
      ['duplicate',n=>({...n,criteria:[n.criteria[0],n.criteria[0]]})],
      ['conflicts',n=>({...n,verdict:'rework'})]
    ]){
      const bad=scenario({tasks,semanticResponse:mutate}),r=await bad.execute()
      check.equal(r.status,'blocked');check.match(r.reason,new RegExp(kind));check.equal(bad.counts.get('verification:a'),2);check.equal(bad.counts.get('reviewing:root'),undefined)
    }
    const unseen=scenario({tasks,semanticPaths:()=>[]}),r=await unseen.execute()
    check.equal(r.status,'blocked');check.match(r.reason,/observed file evidence/);check.equal(unseen.counts.get('verification:a'),2)
  })
  await run('fresh deterministic check snapshot schedules semantic work without weakening final gate',async()=>{
    const f=fixture(core),task=f.task('a'),tasks=[{...task,criteria:[...task.criteria,{id:'review-api',kind:'review',target:'a.cs',desc:'actual API'}]}]
    const slow=scenario({tasks}),fast=scenario({tasks,checkSnapshot:true})
    check.equal((await slow.execute()).status,'completed');check.equal((await fast.execute()).status,'completed')
    check.equal(slow.fingerprintCalls()-fast.fingerprintCalls(),2)
    check.equal(fast.calls.filter(c=>c==='check:a').length,1)
  })
  await run('ordered final refresh avoids redundant scheduling scans and still blocks drift',async()=>{
    const f=fixture(core),tasks=['a','b','c','d'].map(id=>f.task(id))
    const x=scenario({tasks})
    const result=await x.execute()
    check.equal(result.status,'completed',result.reason)
    check.deepEqual(x.calls.filter(c=>c.startsWith('check:')),['check:a','check:b','check:c','check:d','check:a','check:b','check:c'])
    // Four initial pairs, an initial batch pair, three refreshed pairs,
    // a refreshed group pair and a post-review pair. The last task's
    // provisional pass is covered by the mandatory group gate.
    check.equal(x.fingerprintCalls(),20)
    const fast=scenario({tasks,checkSnapshot:true})
    const completed=await fast.execute()
    check.equal(completed.status,'completed',completed.reason)
    check.deepEqual(fast.calls,x.calls)
    // With trusted check snapshots, the three refresh pairs are also
    // unnecessary. Both scenarios must preserve checks and verdicts.
    check.equal(fast.fingerprintCalls(),14)
    check.equal(x.fingerprintCalls()-fast.fingerprintCalls(),6)
    let bChecks=0,drift
    drift=scenario({tasks,checkSnapshot:true,checkOutcome:s=>{if(s.task.id==='b'&&++bChecks===2)drift.f.edit();return 'pass'}})
    const blocked=await drift.execute()
    check.equal(blocked.status,'blocked')
    check.match(blocked.reason,/final verification evidence changed during refresh/)
    check.equal(drift.counts.get('reviewing:root'),undefined)
    let failingChecks=0,failed
    failed=scenario({tasks,checkSnapshot:true,checkOutcome:s=>{
      if(s.task.id==='b'&&++failingChecks===2){failed.f.edit();return 'fail'}
      return 'pass'
    }})
    const stopped=await failed.execute()
    check.equal(stopped.status,'blocked')
    check.match(stopped.reason,/final verification evidence changed before ordered repair/)
    check.equal(failed.counts.get('coding:b'),1)
  })
  await run('changed frozen TDD inputs block final acceptance',async()=>{
    const f=fixture(core),x=scenario({tasks:[f.task('a','test',true)],tddCurrent:false});check.equal((await x.execute()).status,'blocked');check.equal(x.counts.get('reviewing:root'),undefined)
  })
  await run('successful GREEN with eligible files skips Refactoring unless Reviewing proposes a concrete improvement',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,autoRefactor:true,requestRefactor:false,trackCoding:true})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.counts.get('refactoring:a'),undefined)
    check.equal(x.calls.filter(c=>c==='green:a').length,1)
    check.equal(x.counts.get('reviewing:root'),1)
  })
  await run('dedicated TDD refactor is bounded and repeats GREEN',async()=>{
    const f=fixture(core),x=scenario({autoRefactor:true,tasks:[{...f.task('a','test',true)}]})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.counts.get('coding:a'),1)
    check.equal(x.counts.get('refactoring:a'),1)
    check.equal(x.calls.filter(c=>c==='green:a').length,2)
  })
  await run('single and multiple eligible production sources trigger independent refactor only on a concrete review suggestion',async()=>{
    const f=fixture(core),task=f.task('a','test',true),multi={...task,codingFiles:['a.cs','Helper.cs','App.csproj']}
    for(const [tasks,expected] of [[[task],1],[[multi],1],[[{...multi,tdd:false,testFiles:[]}],0]]){
      const x=scenario({tasks,autoRefactor:true,trackCoding:true,captureGreen:true,exposeSnapshot:true})
      check.equal((await x.execute()).status,'completed')
      const activations=x.codingCalls.filter(c=>c.mode==='refactor');check.equal(activations.length,expected)
      if(expected){
        check.deepEqual(activations[0].writablePaths,tasks[0].codingFiles.filter(p=>/\.cs$/i.test(p)))
        check.equal(x.counts.get('refactoring:a'),1)
        check.equal(x.calls.filter(c=>c==='green:a').length,2)
        check.ok(x.calls.indexOf('green:a')<x.calls.indexOf('refactor-guard:a'))
        check.ok(x.calls.lastIndexOf('green:a')<x.calls.lastIndexOf('reviewing:root'))
      }
    }
  })
  await run('changed refactor refreshes build and GREEN evidence, no-op keeps current evidence',async()=>{
    const f=fixture(core),task=f.task('a','test',true),tasks=[{...task,criteria:[...task.criteria,{id:'build',kind:'build',desc:'Build production',target:'App.csproj'}]}]
    for(const changed of [true,false]){
      const x=scenario({tasks,autoRefactor:true,captureCodingBuild:true,captureGreen:true,exposeSnapshot:true,trackCoding:true,noChange:e=>!changed&&e.mode==='refactor'})
      check.equal((await x.execute()).status,'completed')
      check.equal(x.calls.filter(c=>c==='green:a').length,changed?2:1)
      check.equal(x.calls.filter(c=>c==='check:a').length,changed?1:0)
      if(changed)check.ok(x.calls.indexOf('check:a')<x.calls.lastIndexOf('reviewing:root'))
    }
  })
  await run('unsafe changed refactor failure or scope violation cannot reach final acceptance',async()=>{
    const f=fixture(core),tasks=[{...f.task('a','test',true)}]
    for(const options of [{refactorVerdict:'blocked'},{refactorVerdict:'rework'},{refactorScopeViolation:true},{green:s=>s.refactored?'fail':'pass'},{green:s=>s.refactored?'blocked':'pass'}]){
      const x=scenario({tasks,autoRefactor:true,trackCoding:true,...options}),result=await x.execute()
      check.equal(result.status,'blocked',JSON.stringify(result))
      check.equal(x.codingCalls.filter(c=>c.mode==='refactor').length,1)
      check.equal(x.counts.get('reviewing:root'),1)
      check.equal(x.codingCalls.length,2)
      check.match(result.failedStage,/refactor/)
    }
  })
  await run('refactor runs once even if independent review requests a correction',async()=>{
    const f=fixture(core),tasks=[{...f.task('a','test',true)}]
    const x=scenario({tasks,autoRefactor:true,trackCoding:true,review:n=>n===1?{verdict:'rework',detail:'fix behavior',issues:[{taskId:'a',detail:'fix behavior'}]}:{verdict:'pass',detail:'approved',issues:[]}})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.codingCalls.filter(c=>c.mode==='refactor').length,1)
    check.equal(x.counts.get('reviewing:root'),3)
  })
  await run('third implementation attempt does not trigger refactor without a concrete finding',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,autoRefactor:true,requestRefactor:false,trackCoding:true,greenResult:state=>state.attempts<3?{status:'fail',reason:'failed attempt '+state.attempts,failure:failure('T','failed attempt '+state.attempts,'failure-'+state.attempts)}:{status:'pass',reason:'green'}})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.codingCalls.filter(c=>c.mode==='refactor').length,0)
    check.equal(x.counts.get('refactoring:a'),undefined)
  })
  await run('independent test coverage repair precedes frozen RED',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,coverage:(_s,n)=>n===1?'rework':'pass',trackTestRepair:true,trackCoding:true})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.calls.filter(c=>c==='test-coverage:a').length,2)
    check.ok(x.calls.indexOf('actual-red')<x.calls.indexOf('coverage-repair:a'))
    check.ok(x.calls.indexOf('coverage-repair:a')<x.calls.lastIndexOf('actual-red'))
    check.ok(x.calls.lastIndexOf('actual-red')<x.calls.indexOf('coding:a'))
    const bad=scenario({tasks,coverage:()=> 'pass',coverageMissingReads:true})
    check.match((await bad.execute()).reason,/missing assigned evidence/)
    check.equal(bad.calls.includes('actual-red'),true);check.equal(bad.calls.includes('coding:a'),false)
  })
  await run('optional refactor with unavailable checkpoint is skipped without writable activation',async()=>{
    const task=fixture(core).task('a','test',true),x=scenario({tasks:[task],autoRefactor:true,skipRefactor:true,captureGreen:true})
    const result=await x.execute();check.equal(result.status,'completed',result.reason);check.equal(result.tasks[0].refactoring,'skipped');check.equal(x.counts.get('refactoring:a'),undefined);check.equal(x.counts.get('reviewing:root'),2)
  })
  await run('fault injection: rejected optional refactor with restored GREEN completes final review',async()=>{
    const task=fixture(core).task('a','test',true)
    for(const verdict of ['blocked','rework']){
      const x=scenario({tasks:[task],autoRefactor:true,rollbackRefactor:true,refactorVerdict:verdict,trackCoding:true,captureGreen:true,exposeSnapshot:true})
      const result=await x.execute()
      check.equal(result.status,'completed',result.reason)
      check.equal(result.tasks[0].refactoring,'rolled-back')
      check.equal(result.tasks[0].redVerified,true)
      check.equal(x.counts.get('coding:a'),1);check.equal(x.counts.get('refactoring:a'),1);check.equal(x.counts.get('reviewing:root'),2)
      check.ok(x.calls.indexOf('restore-refactor-checkpoint')<x.calls.lastIndexOf('green:a')&&x.calls.lastIndexOf('green:a')<x.calls.lastIndexOf('reviewing:root'))
    }
    const bad=scenario({tasks:[task],autoRefactor:true,rollbackRefactor:true,refactorVerdict:'blocked',green:s=>s.refactored?'blocked':'pass'})
    const result=await bad.execute();check.equal(result.status,'blocked');check.match(result.reason,/rollback verification failed/);check.equal(bad.counts.get('reviewing:root'),1)
  })
  await run('transaction repairs trusted post-refactor compiler failure before final review',async()=>{
    const f=fixture(core),tasks=[{...f.task('a','test',true)}]
    let checks=0
    const x=scenario({tasks,autoRefactor:true,transaction:true,trackCoding:true,greenResult:()=>++checks===2?{status:'fail',reason:'CS0177',run:{classifier:'compile_failure',compileErrors:[{path:'a.cs',code:'CS0177'}]}}:{status:'pass',reason:'green'}})
    check.equal((await x.execute()).status,'completed')
    check.deepEqual(x.codingCalls.map(c=>c.mode),['implementation','refactor','refactor'])
    check.equal(x.codingCalls.at(-1).repairEvidence.compileErrors[0].code,'CS0177')
    check.ok(x.calls.lastIndexOf('green:a')<x.calls.lastIndexOf('reviewing:root'))
  })
  await run('progressive compiler repair resolves CS0246 then CS0115 and CS0508 before one coverage review',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)],path='Tests/aTests.cs'
    const err=(code,message,line)=>({path,code,message,line})
    const initial=[err('CS0246','List missing',188),err('CS0246','Task missing',206),err('CS0115','ReadAsync invalid',206)]
    const next=[err('CS0115','ReadAsync invalid',209),err('CS0508','ValueTask required',210)]
    const x=scenario({tasks,trackTestRepair:true,compilerSequence:[initial,next],coverage:()=> 'pass'})
    check.equal((await x.execute()).status,'completed')
    check.equal(x.calls.filter(c=>c==='compile-repair:a').length,2)
    check.equal(x.calls.filter(c=>c==='test-coverage:a').length,1)
    check.ok(x.calls.lastIndexOf('compile-repair:a')<x.calls.indexOf('test-coverage:a'))
    const stalled=scenario({tasks,trackTestRepair:true,compilerSequence:[next,next.map(e=>({...e,line:e.line+10}))]})
    check.match((await stalled.execute()).reason,/no diagnostic progress/)
    check.equal(stalled.calls.filter(c=>c==='compile-repair:a').length,1)
    check.equal(stalled.calls.includes('coding:a'),false)
    const bounded=scenario({tasks,trackTestRepair:true,compilerSequence:['A','B','C','D'].map(m=>[err('CS0246',m,1)])})
    check.match((await bounded.execute()).reason,/repair limit reached/)
    check.equal(bounded.calls.filter(c=>c==='compile-repair:a').length,3)
    const existing=scenario({tasks,trackTestRepair:true,baselineCompileSequence:[initial,next],coverage:()=> 'pass'})
    check.equal((await existing.execute()).status,'completed')
    check.equal(existing.calls.filter(c=>c==='compile-repair:a').length,2)
    check.ok(existing.calls.lastIndexOf('compile-repair:a')<existing.calls.indexOf('actual-red'))
  })
  await run('class selector correction confirms exact methods read-only and retains executed identities',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)],fixtureName='Calculator.UnitTests.CalculatorTests'
    const rows=Array.from({length:17},(_,i)=>({name:'Test'+i,method:fixtureName+'.Test'+i,outcome:'Failed',message:'NotImplementedException'}))
    const selectorScenario={rows,expected:[{name:fixtureName,caseCount:16,message:'NotImplementedException'}],corrected:rows.map(r=>({name:r.method,message:r.message}))}
    const good=scenario({tasks,selectorScenario,coverage:()=> 'pass'})
    check.equal((await good.execute()).status,'completed')
    check.equal(good.calls.filter(c=>c==='selector-correction:a').length,1)
    check.equal(good.calls.filter(c=>c==='actual-red').length,2)
    check.ok(good.calls.indexOf('selector-correction:a')<good.calls.indexOf('coding:a'))
    for(const badOptions of [{dropSelector:true},{missingSelectorReads:true},{dropSelectorIdentity:true}]){
      const bad=scenario({tasks,selectorScenario,...badOptions})
      check.equal((await bad.execute()).status,'blocked');check.equal(bad.calls.includes('coding:a'),false)
    }
  })
  await run('new default-return scaffold is repaired by Coding before Testing',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const x=scenario({tasks,scaffold:true,stubIssues:n=>n===1?[{path:'a.cs',kind:'scaffold-default-success-stub',repairable:true}]:[]})
    check.equal((await x.execute()).status,'completed')
    check.deepEqual(x.codingCalls.map(c=>c.mode),['scaffold','scaffold','implementation'])
    check.match(x.codingCalls[1].repair,/NotImplementedException/)
    check.ok(x.calls.lastIndexOf('scaffold:a')<x.calls.indexOf('testing:a'))
    const bad=scenario({tasks,scaffold:true,stubIssues:()=>[{path:'a.cs',kind:'scaffold-default-success-stub',repairable:true}]})
    check.equal((await bad.execute()).status,'blocked')
    check.equal(bad.calls.includes('testing:a'),false)
  })
  await run('independent GREEN diagnosis stops defective frozen tests before another Coding activation',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const make=(classification,extra={})=>{
      let x,checks=0
      x=scenario({tasks,independentDiagnosis:classification,...extra,greenResult:()=>{checks++;if(checks>1)return {status:'pass',reason:'green'};return {status:'fail',reason:'actual failed assertion',failure:{classifier:'test_failure',signature:'signature'},run:{fingerprint:x.f.fingerprint(),classifier:'test_failure',failed:1,passed:0,failures:[{name:'T',message:'assertion',method:'Tests.T',framework:'net10.0',source:'test.dll',adapter:'xunit'}]}}}})
      return x
    }
    const good=make('production-defect')
    check.equal((await good.execute()).status,'completed')
    check.equal(good.calls.filter(c=>c==='green-diagnosis:a').length,1)
    check.equal(good.codingCalls.length,2)
    const bad=make('test-defect'),r=await bad.execute()
    check.equal(r.status,'blocked');check.match(r.reason,/controlled test repair unavailable/)
    check.equal(r.lastFailure.independentDiagnosis.classification,'test-defect')
    check.equal(bad.codingCalls.length,1)
    for(const extra of [{diagnosisStale:true},{diagnosisMissingRead:true}]){
      const x=make('production-defect',extra);check.equal((await x.execute()).status,'blocked');check.equal(x.codingCalls.length,1)
    }
    const infra=make('infrastructure');check.equal((await infra.execute()).status,'blocked');check.equal(infra.codingCalls.length,1)
    // A child-observed failed check must be independently diagnosed even if
    // the child asks for rework or returns without changing any source.
    for(const extra of [
      {codingVerdict:()=> 'rework'},
      {codingVerdict:()=> 'blocked'},
      {codingVerdict:()=> 'pass',trackCoding:true,noChange:()=>true}
    ]){
      const handoff=make('test-defect',{failedCodingCheck:()=>true,...extra})
      const outcome=await handoff.execute()
      check.equal(outcome.status,'blocked');check.match(outcome.reason,/controlled test repair unavailable/)
      check.match(outcome.reason,/trusted GREEN: actual failed assertion/)
      check.equal(handoff.codingCalls.length,1)
      check.equal(handoff.calls.filter(c=>c==='green-diagnosis:a').length,1)
    }
    const repaired=make('production-defect',{failedCodingCheck:(_s,n)=>n===1,codingVerdict:(_extra,n)=>n===1?'rework':'pass'})
    check.equal((await repaired.execute()).status,'completed')
    check.equal(repaired.calls.filter(c=>c==='green-diagnosis:a').length,1)
    check.equal(repaired.codingCalls.length,2)
  })
  await run('compact RED review corrects missing observations once without rerunning tests or granting write authority',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const base={tasks,strictReview:true,coverage:()=> 'pass',trackTestRepair:true}
    const fixed=scenario({...base,strictCoverageFault:(n,extra)=>{if(n===2)check.match(extra.reviewCorrection,/missing assigned evidence/);return n===1?'missing':null}})
    check.equal((await fixed.execute()).status,'completed')
    check.equal(fixed.calls.filter(c=>c==='actual-red').length,1)
    check.equal(fixed.calls.filter(c=>c==='test-coverage:a').length,2)
    for(const options of [{strictCoverageFault:()=> 'anchor'},{strictStaleAfterBinding:true}]){
      const bad=scenario({...base,...options}),r=await bad.execute()
      check.equal(r.status,'blocked');check.equal(bad.codingCalls.length,0)
      check.equal(bad.calls.filter(c=>c==='actual-red').length,1)
    }
    const repaired=scenario({...base,strictCoverageFault:n=>n===1?'gap':null})
    check.equal((await repaired.execute()).status,'completed')
    check.equal(repaired.calls.filter(c=>c==='actual-red').length,2)
    check.equal(repaired.calls.filter(c=>c==='coverage-repair:a').length,1)
    const lost=scenario({...base,strictCoverageFault:n=>n===1?'gap':null,strictDropIdentity:true}),r=await lost.execute()
    check.equal(r.status,'blocked');check.match(r.reason,/removed previously executed test identities/);check.equal(lost.codingCalls.length,0)
  })
  await run('compact GREEN review rejects injected TRX diagnostics, permits one read-only correction, never writes frozen tests',async()=>{
    const f=fixture(core),tasks=[f.task('a','test',true)]
    const make=options=>{
      let x
      x=scenario({tasks,strictReview:true,independentDiagnosis:'test-defect',...options,greenResult:()=>({status:'fail',reason:'actual failed assertion',failure:{classifier:'test_failure',signature:'signature'},run:{fingerprint:x.f.fingerprint(),classifier:'test_failure',failed:1,passed:0,failures:[{name:'T',message:"The input string '' was not in a correct format.",method:'Tests.T',source:'Tests.dll'}]}})})
      return x
    }
    const bad=make({strictGreenFault:()=> 'message'}),b=await bad.execute()
    check.equal(b.status,'blocked');check.match(b.reason,/do not copy diagnostics/)
    check.equal(bad.codingCalls.length,1);check.equal(bad.calls.filter(c=>c==='green-diagnosis:a').length,2);check.equal(bad.calls.filter(c=>c==='green:a').length,1)
    check.equal(b.lastFailure.independentDiagnosis,undefined)
    const fixed=make({strictGreenFault:(n,extra)=>{if(n===2)check.match(extra.reviewCorrection,/do not copy diagnostics/);return n===1?'message':null}}),r=await fixed.execute()
    check.equal(r.status,'blocked');check.match(r.reason,/controlled test repair unavailable/)
    check.equal(fixed.codingCalls.length,1);check.equal(fixed.calls.filter(c=>c==='green-diagnosis:a').length,2)
    check.deepEqual(r.lastFailure.independentDiagnosis.repairPaths,['Tests/aTests.cs'])
    check.ok(r.lastFailure.independentDiagnosis.anchors.some(a=>a.path==='Tests/aTests.cs'&&a.excerpt==='source witness'))
    check.ok(r.lastFailure.independentDiagnosis.testIdentities.length===1)
  })
  await run('bounded recovery retries inconclusive independent diagnosis and stops before over-budget activation',async()=>{
    const make=limits=>{
      const task=fixture(core).task('a','test',true);let x,greens=0
      x=scenario({tasks:[task],strictReview:true,independentDiagnosis:'production-defect',greenClassification:n=>n===1?'insufficient-evidence':'production-defect',recoveryLimits:limits,greenResult:()=>++greens===1?{status:'fail',reason:'assertion failed',failure:{classifier:'test_failure',signature:'sig'},run:{fingerprint:x.f.fingerprint(),classifier:'test_failure',failed:1,passed:0,failures:[{name:'T',method:'T',source:'test.dll',framework:'net10.0',message:'assertion failed'}]}}:{status:'pass',reason:'green'}})
      return x
    }
    const good=make({maxTaskRecoveryAttempts:3}),r=await good.execute();check.equal(r.status,'completed',r.reason);check.equal(good.codingCalls.length,2);check.equal(good.recoveryPolicy.snapshot()[0].attempts,3)
    check.equal(good.recoveryPolicy.snapshot()[0].recoveryPhase,'completed')
    const bounded=make({maxTaskRecoveryAttempts:1}),completed=await bounded.execute();check.equal(completed.status,'completed',completed.reason);check.equal(bounded.codingCalls.length,2);check.equal(bounded.recoveryPolicy.snapshot()[0].executionAttempts,1)
  })
  await run('fault injection: wrong first GREEN diagnosis is corrected before a third Coding activation',async()=>{
    const task=fixture(core).task('a','test',true)
    for(const variant of ['changed-owner','no-change','same-owner','inconsistent','missing-inventory']){
      let x,greens=0,diagnoses=0
      x=scenario({tasks:[task],strictReview:true,coverage:()=> 'pass',trackTestRepair:true,trackCoding:true,testingRestart:'success',
        greenClassification:(_n,extra)=>{
          diagnoses++
          if(diagnoses===2&&variant!=='missing-inventory')check.equal(extra.reassessment?.previousDiagnosis?.classification,'production-defect')
          return diagnoses===1||variant==='same-owner'?'production-defect':'test-defect'
        },greenResult:()=>{
          greens++
          if(greens>2)return {status:'pass',reason:'green'}
          const row={name:'T',method:'Tests.T',source:'test.dll',message:variant==='inconsistent'&&greens===2?'different assertion':'wrong oracle',outcome:'Failed'}
          return {status:'fail',reason:row.message,failure:{classifier:'test_failure',signature:'same'},run:{fingerprint:variant==='inconsistent'?{available:true,tree:'tree-2'}:x.f.fingerprint(),classifier:'test_failure',failed:1,passed:0,skipped:0,failures:[row],...(variant==='missing-inventory'?{}:{results:[row]})}}
        },...(['inconsistent','no-change'].includes(variant)?{noChange:e=>e.mode==='repair'}: {})})
      const result=await x.execute()
      const recovered=['changed-owner','no-change'].includes(variant)
      check.equal(result.status,recovered?'completed':'blocked',variant+': '+result.reason)
      check.equal(x.calls.filter(c=>c==='restart-testing:a').length,recovered?1:0)
      if(recovered){
        check.equal(diagnoses,2);check.equal(x.calls.filter(c=>c==='actual-red').length,2);check.equal(x.calls.filter(c=>c==='test-coverage:a').length,2)
        check.ok(x.calls.lastIndexOf('green-diagnosis:a')<x.calls.indexOf('restart-testing:a'));check.ok(x.calls.indexOf('restart-testing:a')<x.calls.lastIndexOf('coding:a'))
        check.equal(x.recoveryPolicy.snapshot()[0].recoveryPhase,'completed')
      }else if(variant==='same-owner'){check.equal(diagnoses,2);check.equal(x.codingCalls.length,2);check.match(result.reason,/different responsible stage/)}
      else if(variant==='missing-inventory'){check.equal(diagnoses,1);check.equal(x.codingCalls.length,2);check.match(result.reason,/repeated GREEN failure/)}
    }
  })
  await run('a test defect without qualified re-RED blocks before live Testing writes',async()=>{
    const task=fixture(core).task('a','test',true);let x
    x=scenario({tasks:[task],independentDiagnosis:'test-defect',recoveryLimits:{},greenResult:()=>({status:'fail',reason:'wrong oracle',failure:{classifier:'test_failure',signature:'sig'},run:{fingerprint:x.f.fingerprint(),classifier:'test_failure',failed:1,passed:0,failures:[{name:'T',method:'T',source:'test.dll',framework:'net10.0',message:'wrong oracle'}]}})})
    const r=await x.execute()
    check.equal(r.status,'blocked',r.reason)
    check.match(r.reason,/controlled test repair unavailable.*no safe task-local Testing restart/)
    check.equal(x.codingCalls.length,1)
    check.equal(x.calls.filter(c=>c==='testing:a').length,1) // only the original pre-RED authoring activation
    check.equal(x.f.book.tasks.get('a').red.reviewedTestRepair,undefined)
  })
  await run('late review of already-satisfied task requires new RED before the first Coding activation',async()=>{
    const task=fixture(core).task('a','test',true)
    const x=scenario({tasks:[task],satisfaction:'complete',strictReview:true,coverage:()=> 'pass',trackTestRepair:true,captureGreen:true,trackCoding:true,reviewRegression:true,testingRestart:'success',review:n=>n===1?{verdict:'rework',detail:'uncovered required behavior',issues:[{taskId:'a',detail:'missing case',regressionTestPath:task.testFiles[0]}]}:{verdict:'pass',detail:'approved',issues:[]}})
    const result=await x.execute()
    check.equal(result.status,'completed',result.reason)
    check.equal(x.calls.filter(c=>c==='coding:a').length,1)
    check.equal(x.calls.filter(c=>c==='actual-red').length,1)
    check.ok(x.calls.indexOf('reviewing:root')<x.calls.indexOf('restart-testing:a')&&x.calls.indexOf('actual-red')<x.calls.indexOf('coding:a'))
    check.equal(result.tasks[0].redVerified,true);check.equal(result.tasks[0].satisfaction,undefined)
  })
  await run('review regression requires new RED before Coding and fresh final acceptance',async()=>{
    const task=fixture(core).task('a','test',true)
    for(const variant of ['success','invalid-red','unchanged-test']){
      const x=scenario({tasks:[task],strictReview:true,coverage:()=> 'pass',trackTestRepair:true,reviewRegression:true,testingRestart:variant,
        review:n=>n===1?{verdict:'rework',detail:'uncovered required behavior',issues:[{taskId:'a',detail:'missing case',regressionTestPath:task.testFiles[0]}]}:{verdict:'pass',detail:'approved',issues:[]}})
      const result=await x.execute()
      check.equal(result.status,variant==='success'?'completed':'blocked',variant+': '+result.reason)
      check.equal(x.calls.filter(c=>c==='restart-testing:a').length,1)
      check.equal(x.calls.filter(c=>c==='coding:a').length,variant==='success'?2:1)
      if(variant==='success')check.ok(x.calls.indexOf('restart-testing:a')<x.calls.lastIndexOf('actual-red')&&x.calls.lastIndexOf('actual-red')<x.calls.lastIndexOf('coding:a')&&x.calls.lastIndexOf('coding:a')<x.calls.lastIndexOf('reviewing:root'))
    }
  })
  await run('verified test defect restarts Testing before Coding and accepts only a fresh RED and GREEN',async()=>{
    for(const variant of ['success','rollback-conflict','unchanged-test','lost-inventory','invalid-red']){
      const task=fixture(core).task('a','test',true);let x,greens=0
      x=scenario({tasks:[task],strictReview:true,coverage:()=> 'pass',trackTestRepair:true,testingRestart:variant,
        independentDiagnosis:'test-defect',greenResult:()=>++greens===1?{status:'fail',reason:'wrong oracle',failure:{classifier:'test_failure',signature:'sig'},run:{fingerprint:x.f.fingerprint(),classifier:'test_failure',failed:1,passed:0,failures:[{name:'T',method:'T',source:'test.dll',framework:'net10.0',message:'wrong oracle'}]}}:{status:'pass',reason:'green'}})
      const result=await x.execute()
      check.equal(result.status,variant==='success'?'completed':'blocked',variant+': '+result.reason)
      check.equal(x.calls.filter(c=>c==='restart-testing:a').length,1)
      const first=x.calls.indexOf('coding:a'),restart=x.calls.indexOf('restart-testing:a'),repair=x.calls.lastIndexOf('red-repair:a'),second=x.calls.lastIndexOf('coding:a')
      check.ok(first<restart)
      if(variant==='success'){
        check.ok(restart<repair&&repair<second)
        check.equal(x.calls.filter(c=>c==='actual-red').length,2)
        check.equal(x.calls.filter(c=>c==='test-coverage:a').length,2)
        check.equal(x.codingCalls.length,2)
        check.equal(x.recoveryPolicy.snapshot()[0].recoveryPhase,'completed')
      }else{
        check.equal(x.codingCalls.length,1)
        if(variant==='rollback-conflict')check.equal(repair,-1)
      }
    }
  })
  await run('mixed confirmed GREEN defects repair the frozen oracle before production',async()=>{
    const task=fixture(core).task('a','test',true)
    for(const uncertain of [false,true]){
      let x,greens=0
      const failures=['wrong oracle','production error','wrong oracle again'].map((message,i)=>({name:'T'+i,method:'T'+i,source:'test.dll',framework:'net10.0',message}))
      x=scenario({tasks:[task],strictReview:true,coverage:()=> 'pass',trackTestRepair:true,testingRestart:'success',
        independentDiagnosis:uncertain?'insufficient-evidence':'test-defect',greenOwners:['test-defect','production-defect',uncertain?'insufficient-evidence':'test-defect'],
        greenResult:()=>++greens===1?{status:'fail',reason:'mixed failures',failure:{classifier:'test_failure',signature:'mixed'},run:{fingerprint:x.f.fingerprint(),classifier:'test_failure',failed:3,passed:0,failures}}:{status:'pass',reason:'green'}})
      const result=await x.execute()
      check.equal(result.status,uncertain?'blocked':'completed',result.reason)
      check.equal(x.calls.filter(c=>c==='restart-testing:a').length,uncertain?0:1)
      check.equal(x.codingCalls.length,uncertain?1:2)
      if(!uncertain){
        check.ok(x.calls.indexOf('green-diagnosis:a')<x.calls.indexOf('restart-testing:a'))
        check.ok(x.calls.indexOf('restart-testing:a')<x.calls.lastIndexOf('red-repair:a'))
        check.ok(x.calls.lastIndexOf('actual-red')<x.calls.lastIndexOf('coding:a'))
        check.equal(x.calls.filter(c=>c==='test-coverage:a').length,2)
        check.equal(x.recoveryPolicy.snapshot()[0].recoveryPhase,'completed')
      }
    }
  })
}

test('Lifecycle with isolated host doubles', async t => {
  await lifecycleCases(core, assert, t)
})

test('batch final gate uses two fresh fingerprints and blocks every task on mid-gate mutation',async()=>{
  const f=fixture(core),a=f.add(f.task('a')),b=f.add(f.task('b'))
  await f.capture(a);await f.capture(b)
  const snapshot=f.fingerprint()
  let count=0
  f.book.fingerprint=()=>{count++;return f.fingerprint()}
  assert.deepEqual((await f.book.evaluateMany([a,b],snapshot)).map(g=>g.status),['pass','pass'])
  assert.equal(count,2)
  const original=f.book.evaluateAt.bind(f.book)
  f.book.evaluateAt=async(state,now)=>{const result=await original(state,now);if(state===a)f.edit();return result}
  assert.deepEqual((await f.book.evaluateMany([a,b],snapshot)).map(g=>g.status),['blocked','blocked'])
  assert.deepEqual((await f.book.evaluateMany([a,b],snapshot)).map(g=>g.status),['blocked','blocked'])
})

test('batch gate rejects a new evidence receipt during evaluation',async()=>{
  const f=fixture(core),a=f.add(f.task('a')),b=f.add(f.task('b'))
  await f.capture(a);await f.capture(b)
  const original=f.book.evaluateAt.bind(f.book)
  f.book.evaluateAt=async(state,now)=>{const result=await original(state,now);if(state===a)await f.capture(b,'fail');return result}
  assert.deepEqual((await f.book.evaluateMany([a,b])).map(g=>g.status),['blocked','blocked'])
})

test('missing evidence fast path never accepts and avoids needless fingerprints',async()=>{
  const f=fixture(core),s=f.add(f.task('a'))
  let count=0
  f.book.fingerprint=()=>{count++;return f.fingerprint()}
  assert.equal((await f.book.evaluateInitial(s)).status,'blocked')
  assert.equal(count,0)
  await f.capture(s)
  assert.equal((await f.book.evaluateInitial(s)).status,'pass')
  assert.equal(count,2)
  f.edit()
  assert.equal((await f.book.evaluateInitial(s)).status,'blocked')
  assert.equal(count,4)
  f.book.beginAttempt(s)
  assert.equal((await f.book.evaluateInitial(s)).status,'blocked')
  assert.equal(count,4)
  await f.capture(s,'pass',{isError:true})
  assert.equal((await f.book.evaluateInitial(s)).status,'blocked')
  assert.equal(count,6)
})


test('all child output schemas use only the supported DSH JSON schema subset',()=>{
  const supported=new Set(['type','oneOf','properties','required','additionalProperties','items','enum','const','description','title'])
  function walk(schema,path){
    for(const [key,value] of Object.entries(schema)){
      assert.ok(supported.has(key),path+'.'+key+' is not supported by DSH')
      if(key==='properties')for(const [name,child] of Object.entries(value))walk(child,path+'.properties.'+name)
      if(key==='items')walk(value,path+'.items')
      if(key==='oneOf')value.forEach((child,i)=>walk(child,path+'.oneOf.'+i))
    }
  }
  for(const name of ['architecturePlanSchema','planConfirmationSchema','resultSchema','verificationSchema','testingSchema','reviewSchema'])walk(core[name],name)
  core.assertEngineeringSchemas()
  const caseCount=core.testingSchema.properties.expectedFailures.items.properties.caseCount
  assert.equal(caseCount.type,'integer')
  assert.equal(caseCount.minimum,undefined);assert.equal(caseCount.maximum,undefined)
  const bad=JSON.parse(JSON.stringify(core.testingSchema))
  bad.properties.expectedFailures.items.properties.caseCount.minimum=1
  assert.throws(()=>core.assertDshSchema(bad,'testingSchema'),/testingSchema\.properties\.expectedFailures\.items\.properties\.caseCount\.minimum/)
  assert.throws(()=>core.assertDshSchema({type:'object',additionalProperties:{type:'string',minLength:1}}),/additionalProperties\.minLength/)
  const task=fixture(core).task('context')
  assert.equal(validatedTasks({tasks:[{...task,context:'x'.repeat(8000)}]})[0].context.length,8000)
  const prefix='framework: net10.0; '
  const suffix='; test conventions: MSTest'
  const raw={...task,context:prefix+'x'.repeat(8226-prefix.length-suffix.length)+suffix}
  const bounded=validatedTasks({tasks:[raw]})[0]
  assert.equal(raw.context.length,8226)
  assert.ok(bounded.context.length<=8000)
  assert.ok(bounded.context.startsWith(prefix))
  assert.ok(bounded.context.endsWith(suffix))
  assert.match(bounded.context,/advisory context truncated/)
  assert.equal(bounded.objective,task.objective)
  assert.deepEqual(bounded.codingFiles,task.codingFiles)
  assert.deepEqual(bounded.criteria,task.criteria)
  assert.equal(Object.isFrozen(bounded),true)
  assertInvalidTaskPlan({tasks:[{...task,context:42}]},/invalid planning context type/)
  assertInvalidTaskPlan({tasks:[{...raw,criteria:[]}]},/invalid task criteria/)
  assert.equal(validatedTasks({tasks:[{...task,context:'  '} ]})[0].context,undefined)
  assert.equal(validatedTasks({tasks:[{...task,context:'  net10.0  '} ]})[0].context,'net10.0')
  const unicode=validatedTasks({tasks:[{...task,context:'a'.repeat(5599)+'😀'+'b'.repeat(3000)}]})[0].context
  assert.ok(unicode.length<=8000)
  assert.match(unicode,/advisory context truncated/)
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(unicode))
})

test('schema compatibility regression blocks before Planning and before source writes',async()=>{
  const f=fixture(core)
  const calls=[]
  const count=core.testingSchema.properties.expectedFailures.items.properties.caseCount
  const host={progress:e=>calls.push(e.phase),spawn:async()=>{calls.push('spawn');throw Error('unexpected agent')},validateDraft:async()=>{calls.push('validate')}}
  try{
    count.maximum=1024
    const result=await core.runEngineering(host,f.book,'Create Calculator',[], 'r','root',{aborted:false},3)
    assert.equal(result.status,'blocked')
    assert.match(result.reason,/testingSchema\.properties\.expectedFailures\.items\.properties\.caseCount\.maximum/)
    assert.equal(calls.includes('spawn'),false);assert.equal(calls.includes('validate'),false)
  }finally{delete count.maximum}
  core.assertEngineeringSchemas()
})


test('native DSH validator receives the active role schemas',()=>{
  const seen=[]
  core.assertEngineeringSchemas(schema=>seen.push(schema))
  for(const name of ['architecturePlanSchema','planConfirmationSchema','resultSchema','verificationSchema','testingSchema','reviewSchema'])assert.ok(seen.includes(core[name]),name+' was not validated')
  assert.ok(seen.includes(learningFinalReviewSchema),'learning review schema was not validated')
  assert.equal(new Set(seen).size,seen.length)
})

test('a rejected native schema blocks the contract',()=>{
  assert.throws(()=>core.assertEngineeringSchemas(schema=>{if(schema===learningFinalReviewSchema)throw Error('native unsupported keyword')}),/unsupported DSH output schema: learningFinalReviewSchema:.*native unsupported keyword/)
})


test('test repair invalidates all task receipts before restart, including previously accepted tasks',async()=>{
  const f=fixture(core),a=f.add(f.task('a')),b=f.add(f.task('b'))
  await f.capture(a);await f.capture(b)
  assert.equal((await f.book.evaluate(a)).status,'pass');assert.equal((await f.book.evaluate(b)).status,'pass')
  assert.equal(await f.book.invalidateAfterTestRepair(),2)
  for(const s of [a,b])assert.equal((await f.book.evaluateInitial(s)).status,'blocked')
  await f.capture(a);assert.equal((await f.book.evaluate(a)).status,'pass');assert.equal((await f.book.evaluate(b)).status,'blocked')
})

test('compiler repair payload groups repetitions without losing any affected file',async()=>{
  const {compactCompileDiagnostics}=await import('../../src/core/orchestration/lifecycle.ts')
  const rows=Array.from({length:1000},(_,i)=>({path:i===999?'Tests/Other.cs':'Tests/Parameterized.cs',line:i+1,column:15,code:'CS0182',message:'invalid attribute'}))
  const grouped=compactCompileDiagnostics(rows)
  assert.equal(grouped.length,2)
  assert.equal(grouped[0].count,999);assert.equal(grouped[0].locations.length,8)
  assert.equal(grouped[1].path,'Tests/Other.cs');assert.equal(grouped[1].count,1)
  assert.equal(rows.length,1000)
})


test('pre-RED compiler recovery retains prior failures and rejects A-B-A cycles and repeated source inputs',()=>{
  const error=(code,message='diagnostic',line=1)=>({path:'Tests/ValueTests.cs',code,message,line,column:3})
  const history=core.createCompileRepairHistory()
  history.observe([error('CS0182')],'first')
  history.observe([error('CS0246')],'second')
  assert.equal(history.previous()[0].diagnostics[0].code,'CS0182')
  assert.throws(()=>history.observe([error('CS0182','diagnostic',99)],'third'),/cycle/)
  const unchanged=core.createCompileRepairHistory()
  unchanged.observe([error('CS0182')],'same')
  assert.throws(()=>unchanged.observe([error('CS0246')],'same'),/previously rejected test input/)
  const stalled=core.createCompileRepairHistory()
  stalled.observe([error('CS0182')],'one')
  assert.throws(()=>stalled.observe([error('CS0182','diagnostic',20)],'two'),/no diagnostic progress/)
  assert.match(core.compilerRepairGuidance([error('CS0182')],'nunit').join(' '),/TestCaseSource/)
  assert.match(core.compilerRepairGuidance([error('CS0182')],'xunit').join(' '),/MemberData/)
})
test('normalize exact duplicate planning tasks without accepting conflicting duplicate IDs',()=>{
  const task={id:'value',objective:'preserve behavior',codingFiles:['Value.cs'],testFiles:[],tdd:false,criteria:[{id:'a',kind:'build',target:'Value.csproj',desc:'build'}]}
  const seen=[]
  const raw=core.deduplicateIdenticalTasks({tasks:[task,structuredClone(task)]},x=>seen.push(x))
  assert.equal(raw.tasks.length,1)
  assert.deepEqual(seen,[{id:'value',index:1}])
  assert.equal(validatedTasks(raw).length,1)
  const conflict=core.deduplicateIdenticalTasks({tasks:[task,{...task,objective:'different'}]})
  assertInvalidTaskPlan(conflict,/duplicate task id/)
})

test('qualifying Testing scope keeps activation state but discards provisional evidence',async()=>{
 const f=fixture(core),s=f.add(f.task('a'))
 s.architecturePending={id:'a'};s.registrationRequired=true;s.attempts=1
 await f.capture(s)
 const oldIdentity=s.identity
 const qualified={...s.task,testFiles:['Tests/aTests.cs'],criteria:[...s.task.criteria,{id:'test',desc:'Run tests',kind:'test',target:'Tests/UnitTests.csproj'}]}
 const result=await f.book.qualify(s,qualified,'run','root',[{kind:'user-message',eventRef:'root:1',seq:1,text:'request'}])
 assert.equal(result,s);assert.equal(f.book.tasks.get('a'),s);assert.equal(s.attempts,1)
 assert.equal(s.architecturePending,null);assert.equal(s.registrationRequired,true)
 assert.notDeepEqual(s.identity,oldIdentity);assert.deepEqual(s.refs,[]);assert.deepEqual(s.failures,[])
 assert.equal((await f.book.evaluateInitial(s)).status,'blocked')
 await assert.rejects(()=>f.book.qualify(s,qualified,'run','root',[]),/invalid execution contract transition/)
})


test('required Host draft validator cannot be bypassed by a legacy validate callback',async()=>{
  const f=fixture(core),calls=[]
  const result=await core.runEngineering({progress:()=>{},spawn:async()=>{calls.push('spawn')},validate:async()=>{calls.push('legacy')}},f.book,'request',[],'r','root',new AbortController().signal)
  assert.equal(result.status,'blocked');assert.match(result.reason,/Missing required Host capability: validateDraft/);assert.deepEqual(calls,[])
})

test('missing Recovery controller blocks before any agent activation',async()=>{
  const f=fixture(core),calls=[]
  const result=await core.runEngineering({progress:()=>{},validateDraft:async()=>{calls.push('validate')},spawn:async()=>{calls.push('spawn')}},f.book,'request',[],'r','root',new AbortController().signal)
  assert.equal(result.status,'blocked');assert.match(result.reason,/Missing required Recovery capability/);assert.deepEqual(calls,[])
})
