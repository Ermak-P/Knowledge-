import * as xstate from 'xstate'
import {createRecoveryCoordinator} from './recovery-coordinator.ts'

// One Host-owned recovery budget and history per run. No authority to edit
// files is granted here. Existing scoped role, freeze and evidence gates
// remain authoritative. Keep actual observations separate from interpretation.
export const recoveryDefaults=Object.freeze({
  maxRepairAttemptsPerDefect:3,maxAgentRestarts:2,maxAdditionalDiagnoses:1,
  maxTaskRecoveryAttempts:5,maxRecoveryWallTimeMs:600000,maxRecoveryTokens:50000,
  maxTransientRetries:1
})
const bounds={maxRepairAttemptsPerDefect:[1,10],maxAgentRestarts:[0,10],maxAdditionalDiagnoses:[0,5],
  maxTaskRecoveryAttempts:[1,50],maxRecoveryWallTimeMs:[1000,3600000],maxRecoveryTokens:[512,10000000],maxTransientRetries:[0,5]}
export function recoveryLimits(overrides={}){
  if(!overrides||typeof overrides!=='object'||Array.isArray(overrides)||Object.keys(overrides).some(k=>!Object.hasOwn(bounds,k)))throw Error('invalid recovery limits')
  const result={...recoveryDefaults,...overrides}
  for(const [k,[min,max]] of Object.entries(bounds))if(!Number.isSafeInteger(result[k])||result[k]<min||result[k]>max)throw Error('invalid recovery limit: '+k)
  return Object.freeze(result)
}
const stable=v=>JSON.stringify(v)
const nonblank=v=>typeof v==='string'&&v.trim().length>0
// Route only a verified corrective phase, never a model's proposed write scope.
// All corrections still pass the existing role, transaction and evidence guards.
const repairOwners=Object.freeze({planning:'planning',scaffold:'coding','scaffold-conflict':'verification','RED-repair':'testing','RED-contract':'testing','test-coverage':'verification','plan-coverage':'verification','green-diagnosis':'verification','semantic-correction':'verification',repair:'coding',refactor:'refactoring'})
// Host-validated observations select the next existing phase. This is a
// policy decision, not a write grant or evidence of successful verification.
const routes=Object.freeze({
  'production-defect':{action:'repair',role:'coding',stage:'repair'},
  'test-defect':{action:'repair',role:'testing',stage:'RED-repair'},
  'plan-conflict':{action:'replan',role:'planning',stage:'planning'},
  'passing-suite':{action:'qualify',role:'verification',stage:'already-satisfied'},
  'optional-refactor-failed':{action:'rollback',role:'host',stage:'refactor'},
  'interrupted-coding':{action:'qualify',role:'host',stage:'green-verification'},
  'coverage-defect':{action:'repair',role:'testing',stage:'RED-repair'},
  'existing-regression':{action:'qualify',role:'host',stage:'green-verification'}
})
export function recoveryRoute(kind,{verified=false,safe=true,available=true}={}){
  return verified&&safe&&available&&Object.hasOwn(routes,kind)?routes[kind]:{action:'terminate',role:'host',stage:'blocked'}
}
const greenRepairMode=Object.freeze({'production-defect':routes['production-defect'].stage,'test-defect':routes['test-defect'].stage})
// Only independently bound, changed source evidence can support a different
// repair strategy with the same responsible role. Rewording is not progress.
function diagnosisAnchors(d){
  return (d?.anchors??d?.analyses?.flatMap(a=>a.anchors??[])??[]).filter(a=>nonblank(a.path)&&nonblank(a.excerpt)&&Number.isSafeInteger(a.line))
}
function newStrategy(previous,current){
  const before=diagnosisAnchors(previous),after=diagnosisAnchors(current)
  return nonblank(current?.detail)&&current.detail!==previous?.detail&&before.length>0&&after.length>0&&after.some(a=>!before.some(b=>a.path===b.path&&(a.line===b.line||a.excerpt===b.excerpt)))
}
const exhausted=(limit,id)=>Object.assign(Error('recovery '+limit+' budget exhausted: '+id),{code:'BUDGET_EXHAUSTED'})
// Retain error codes, exception types and actual values. Strip only known
// volatile locations and final project suffixes, not all numbers or strings.
export function normalizeDiagnostic(value){
  return String(value??'').replace(/\s+\[[^\r\n\]]+\.csproj\]\s*$/i,'')
    .replace(/(\.cs):line \d+\b/gi,'$1:line #').replace(/(\.cs)\(\d+,\d+\)/gi,'$1(#,#)')
    .replace(/\r\n/g,'\n').trim()
}
const testIdentity=r=>stable([r.source??null,r.storage??null,r.adapter??null,r.framework??null,r.method??null,r.name??null])
function counted(values){
  const out=new Map()
  for(const v of values)out.set(v,(out.get(v)??0)+1)
  return [...out].sort(([a],[b])=>a<b?-1:a>b?1:0)
}
function subset(a,b){const counts=new Map(b);return a.every(([key,n])=>(counts.get(key)??0)>=n)}
const size=a=>a.reduce((sum,[,n])=>sum+n,0)
export function greenObservation(g,commandHash=null){
  if(g?.status!=='fail'||!g.run?.fingerprint?.available||!nonblank(g.run.fingerprint.tree))return null
  const kind=g.failure?.classifier
  if(!['compile_failure','test_failure'].includes(kind)||g.run.classifier!==kind)return null
  const rows=kind==='compile_failure'?g.failure.compileErrors:g.run.failures
  if(!Array.isArray(rows)||!rows.length||rows.length>4096||kind==='test_failure'&&rows.length!==g.run.failed)return null
  if(rows.some(r=>!r||r.diagnosticTruncated===true||kind==='compile_failure'&&(!nonblank(r.code)||!nonblank(r.path))||kind==='test_failure'&&(!nonblank(r.name)||!nonblank(r.message))))return null
  const errors=counted(rows.map(r=>kind==='compile_failure'?stable([r.path,r.code,normalizeDiagnostic(r.message)]):stable([testIdentity(r),normalizeDiagnostic(r.message)])))
  // The inventory is supplied by the real runner, not inferred from failed
  // rows; without it a test count reduction cannot prove progress.
  const results=g.run.results
  const inventory=kind==='test_failure'&&Array.isArray(results)&&results.length===g.run.failed+g.run.passed+(g.run.skipped??0)&&results.every(r=>['Passed','Failed','NotExecuted','Skipped'].includes(r.outcome))?counted(results.filter(r=>['Passed','Failed'].includes(r.outcome)).map(testIdentity)):null
  return {kind,input:g.run.fingerprint.tree,commandHash,errors,inventory,signature:stable([kind,errors])}
}
export function compareRecoveryProgress(previous,next){
  if(!previous||!next||previous.commandHash!==next.commandHash)return 'unknown'
  if(previous.input===next.input)return previous.signature===next.signature?'unchanged':'inconsistent'
  if(previous.kind!==next.kind)return 'unknown'
  if(previous.kind==='test_failure'&&(!previous.inventory||!next.inventory||!subset(previous.inventory,next.inventory)))return 'unknown'
  if(subset(next.errors,previous.errors)&&size(next.errors)<size(previous.errors))return 'progress'
  if(subset(previous.errors,next.errors)&&size(next.errors)>size(previous.errors))return 'regression'
  return 'no-progress'
}
export function recoveryCycle(history){
  if(history.length<4)return false
  const [a,b,c,d]=history.slice(-4)
  return a.signature===c.signature&&b.signature===d.signature&&a.signature!==b.signature&&
    [b,c,d].every(x=>x.commandHash===a.commandHash&&x.progress!=='progress')
}
// Host-private attempt reservations. Even rejected or interrupted attempts
// count; unknown token usage is surfaced and never credited as measured zero.
export function createRecoveryPolicy(overrides={}, {clock=Date.now,signal,onEvent=()=>{}}={}){
  const limits=recoveryLimits(overrides),tasks=new Map(),tickets=new Map()
  let sequence=0,failureSequence=0
  const task=id=>{
    if(!nonblank(id))throw Error('invalid recovery task identity')
    if(!tasks.has(id))tasks.set(id,{id,started:null,attempts:0,executionAttempts:0,restarts:0,restartsByRole:new Map(),diagnoses:0,episodeDiagnoses:0,transient:0,tokens:0,cacheReadTokens:0,usageUnknown:0,byDefect:new Map(),history:[],episodeStart:0,reassessed:false,spentMs:0})
    return tasks.get(id)
  }
  const elapsed=s=>s.spentMs+(s.started===null?0:Math.max(0,clock()-s.started))
  const pauseClock=s=>{if(s.started!==null){s.spentMs=elapsed(s);s.started=null}}
  const summary=s=>({taskId:s.id,attempts:s.attempts,executionAttempts:s.executionAttempts,restarts:s.restarts,additionalDiagnoses:s.diagnoses,transientRetries:s.transient,tokens:s.tokens,cacheReadTokens:s.cacheReadTokens,unknownUsage:s.usageUnknown,elapsedMs:elapsed(s),...(s.coordinator?{recoveryPhase:s.coordinator.state}:{}),reassessed:s.reassessed,history:s.history.map(x=>({kind:x.kind,input:x.input,errors:size(x.errors),progress:x.progress}))})
  const step=(s,type,data={})=>{
    const phase=s.coordinator.send({type,...data})
    onEvent({event:'recovery-transition',taskId:s.id,type,phase})
  }
  function beginGreenDiagnosis(id,route){
    const s=task(id)
    finishGreenAttempt(id,false)
    if(s.coordinator?.state!=='classifying')s.coordinator=createRecoveryCoordinator(xstate)
    step(s,'FAILURE_DETECTED',{failure:{failureId:String(++failureSequence),taskId:id}})
    if(route==='production-defect')resolveGreenRepair(id,route,{deterministic:true})
    else step(s,'CLASSIFICATION_AMBIGUOUS',{confidence:'unknown'})
  }
  function classifyGreenRepair(id,role,{deterministic=false}={}){
    const s=task(id),{failure}=s.coordinator.context
    if(!Object.values(greenRepairMode).some(mode=>repairOwners[mode]===role))throw Error('Unsupported GREEN repair owner: '+role)
    const decision={decisionId:failure.failureId+':'+role,failureId:failure.failureId,role}
    if(deterministic)step(s,'CLASSIFICATION_DETERMINISTIC',{confidence:'high',decision})
    else step(s,'VERIFICATION_CLASSIFIED',{decision,evidenceValidated:true})
  }
  function decide(id,classification,conditions,evidence){
    const route=recoveryRoute(classification,conditions)
    onEvent({event:'recovery-route',taskId:id,classification,...route,evidence:String(evidence??'').slice(0,1200)})
    return route
  }
  function resolveGreenRepair(id,classification,{deterministic=false,previousClassification,previousDiagnosis,diagnosis}={}){
    const route=decide(id,classification,{verified:true},diagnosis?.detail??(deterministic?'trusted compiler failure':'independent diagnosis')),mode=greenRepairMode[classification],role=mode?route.role:null
    if(!role)throw Error('No qualified GREEN repair route: '+classification)
    if(previousClassification&&greenRepairMode[previousClassification]===mode&&!newStrategy(previousDiagnosis,diagnosis)){
      endGreen(id,'CYCLE_DETECTED','Independent reassessment confirmed the same failed repair strategy')
      throw Error('repeated GREEN failure: independent reassessment did not establish a different responsible stage or source-grounded repair strategy')
    }
    classifyGreenRepair(id,role,{deterministic})
    onEvent({event:'repair-routed',taskId:id,classification,role,stage:mode,...(previousClassification?{previousClassification,strategyChanged:previousClassification===classification&&newStrategy(previousDiagnosis,diagnosis)}:{})})
    return role
  }
  function finishGreenAttempt(id,verified){
    const s=tasks.get(id)
    if(s?.coordinator?.state!=='repair_in_progress')return
    const {attemptId}=s.coordinator.context
    step(s,'ATTEMPT_APPLIED',{attemptId})
    step(s,verified?'VERIFICATION_PASSED':'VERIFICATION_FAILED',{attemptId,verified})
  }
  function retryUnverifiedGreenRepair(id){
    const s=tasks.get(id)
    if(s?.coordinator?.state==='repair_in_progress')step(s,'ATTEMPT_FAILED',{attemptId:s.coordinator.context.attemptId})
  }
  function endGreen(id,type,reason){
    const s=tasks.get(id)
    if(s?.coordinator&&!['completed','blocked','cancelled'].includes(s.coordinator.state))step(s,type,{reason})
  }
  function assertRemaining(id){
    if(signal?.aborted)throw Error('recovery cancelled')
    const s=task(id)
    if(elapsed(s)>=limits.maxRecoveryWallTimeMs)throw exhausted('time',id)
    if(s.tokens>=limits.maxRecoveryTokens)throw exhausted('token',id)
    return s
  }
  function reserve({taskId,kind,role,stage,signature}){
    if(!['repair','restart','diagnosis','diagnosis-correction','transient'].includes(kind)||!nonblank(role)||!nonblank(stage)||!nonblank(signature))throw Error('invalid recovery attempt')
    if(['repair','diagnosis','diagnosis-correction'].includes(kind)&&Object.hasOwn(repairOwners,stage)&&repairOwners[stage]!==role)throw Error('recovery role differs from responsible stage: '+stage)
    const s=assertRemaining(taskId)
    const execution=kind!=='diagnosis'&&kind!=='diagnosis-correction'
    if(execution&&s.executionAttempts>=limits.maxTaskRecoveryAttempts)throw exhausted('attempt',taskId)
    if(kind==='restart'&&(s.restartsByRole.get(role)??0)>=limits.maxAgentRestarts)throw exhausted('agent restart',taskId)
    if(kind==='diagnosis-correction'&&s.episodeDiagnoses>=limits.maxAdditionalDiagnoses)throw exhausted('diagnosis',taskId)
    if(kind==='transient'&&s.transient>=limits.maxTransientRetries)throw exhausted('transient retry',taskId)
    if(kind==='repair'&&(s.byDefect.get(signature)??0)>=limits.maxRepairAttemptsPerDefect)throw exhausted('defect',taskId)
    const coordinatedRepair=kind==='repair'&&s.coordinator?.state==='repairing'&&(role==='coding'&&stage==='repair'||role==='testing'&&stage==='RED-repair')
    const decision=coordinatedRepair?s.coordinator.context.decision:null
    if(decision&&role!==decision.role)throw Error('recovery role differs from verified route')
    // Charge only active recovery reservations, not ordinary role work.
    if(s.started===null)s.started=clock()
    s.attempts++
    if(execution)s.executionAttempts++
    if(kind==='restart'){s.restarts++;s.restartsByRole.set(role,(s.restartsByRole.get(role)??0)+1)}
    if(kind==='diagnosis-correction'){s.diagnoses++;s.episodeDiagnoses++}
    if(kind==='transient')s.transient++
    if(kind==='repair')s.byDefect.set(signature,(s.byDefect.get(signature)??0)+1)
    const ticket=Object.freeze({id:++sequence,taskId,kind,role,stage})
    tickets.set(ticket,{s,settled:false})
    onEvent({event:'reserved',...ticket,attempt:s.attempts})
    if(kind==='diagnosis-correction'&&stage==='green-diagnosis'&&s.coordinator?.state==='awaiting_verification')step(s,'VERIFICATION_INSUFFICIENT',{budgetReserved:true})
    if(decision)step(s,'ATTEMPT_STARTED',{attemptId:String(ticket.id),decisionId:decision.decisionId,budgetReserved:true})
    return ticket
  }
  function settle(ticket,usage,outcome){
    const item=tickets.get(ticket)
    if(!item||item.settled)throw Error('invalid or already settled recovery reservation')
    item.settled=true
    const s=item.s
    // Cache reads are reported separately; only fresh input, cache writes and output consume the recovery token allowance.
    const input=usage?.inputTokens,write=usage?.cacheWriteTokens??0,read=usage?.cacheReadTokens??0
    const count=n=>Number.isSafeInteger(n)&&n>=0
    const measured=usage&&usage.settledAttempts>0&&[input,write,read,usage.outputTokens].every(count)
    if(measured){s.tokens+=input+write+usage.outputTokens;s.cacheReadTokens+=read}
    if(usage!=='no-model'&&(!measured||usage.unmeasuredAttempts>0))s.usageUnknown++
    if(![...tickets.values()].some(t=>t.s===s&&!t.settled))pauseClock(s)
    onEvent({event:'settled',...ticket,outcome,tokens:s.tokens,cacheReadTokens:s.cacheReadTokens,unknownUsage:s.usageUnknown})
  }
  function observeGreen(taskId,g,commandHash,canReassess=false){
    const next=greenObservation(g,commandHash)
    if(!next)return {stop:false,progress:'unknown'}
    const s=task(taskId),prev=s.history.at(-1)
    const progress=compareRecoveryProgress(s.history.length>s.episodeStart?prev:null,next)
    const entry={...next,progress}
    s.history.push(entry)
    // Same input with a different result is flaky or incomplete evidence;
    // never treat it as a fresh success. Alternating errors are evaluated
    // before admitting another repair, not after starting a writable child.
    const cycle=recoveryCycle(s.history.slice(s.episodeStart))
    // A complete, consistent repeated test failure after a real repair can
    // justify one read-only reassessment, not another blind writable attempt.
    const repeated=prev&&prev.commandHash===next.commandHash&&prev.kind==='test_failure'&&next.kind==='test_failure'&&prev.signature===next.signature&&prev.inventory&&next.inventory&&subset(prev.inventory,next.inventory)&&subset(next.inventory,prev.inventory)&&['unchanged','no-progress'].includes(progress)
    const reassess=!!(canReassess&&repeated&&!s.reassessed&&!cycle)
    if(reassess)s.reassessed=true
    const stop=progress==='inconsistent'||cycle||!reassess&&(progress==='unchanged'||canReassess&&repeated&&s.reassessed)
    if(stop)endGreen(taskId,progress==='inconsistent'?'INFRASTRUCTURE_FAILURE':'CYCLE_DETECTED','Repeated or inconsistent GREEN observation')
    else finishGreenAttempt(taskId,false)
    onEvent({event:'green-observed',taskId,progress,stop,reassess,signature:next.signature.slice(0,1000)})
    return {stop,progress,reassess,signature:next.signature,reason:stop?'repeated GREEN failure on unchanged inputs or recovery cycle':null}
  }
  // Retain the conservative same-signature stop when runner inventory cannot
  // establish progress. This is not evidence of a test or production defect.
  function canReassessGreen(taskId,previous){
    const s=tasks.get(taskId),last=s?.history.at(-1)
    return !!(s?.coordinator?.state==='repair_in_progress'&&!s.reassessed&&last?.kind==='test_failure'&&last.inventory&&Object.hasOwn(greenRepairMode,previous?.independentDiagnosis?.classification??''))
  }
  function recordGreenFailure(taskId,g,commandHash,previous){
    const repeats=g.failure.signature&&previous?.source==='GREEN'&&previous.signature===g.failure.signature?(previous.repeats??1)+1:1
    const classification=previous?.independentDiagnosis?.classification
    const canReassess=Object.hasOwn(greenRepairMode,classification??'')&&tasks.get(taskId)?.coordinator?.state==='repair_in_progress'
    const observation=observeGreen(taskId,g.run?g:{status:g.outcome==='fail'?'fail':'blocked',run:g,failure:g.failure,reason:g.reason},commandHash,canReassess)
    const failure={...g.failure,repeats,reason:g.reason,source:'GREEN',recoveryProgress:observation.progress,...(observation.signature?{recoverySignature:observation.signature}:{}),...(observation.reassess?{reassessment:{previousClassification:classification,previousDiagnosis:previous.independentDiagnosis}}:{})}
    const stop=observation.stop||shouldStopUnprovenGreen(failure)
    if(stop&&!observation.stop)endGreen(taskId,'CYCLE_DETECTED','Repeated GREEN without complete diagnostic evidence')
    return {failure,stop,reason:observation.reason??(stop?'repeated GREEN without complete diagnostic evidence':null)}
  }
  function shouldStopUnprovenGreen(failure){
    return failure?.repeats>=2&&failure.recoveryProgress==='unknown'
  }
  function verified(taskId){
    const s=tasks.get(taskId);if(!s)return
    s.episodeStart=s.history.length
    s.reassessed=false
    // Acceptance ends the defect episode; a later independently found defect
    // must not inherit its per-defect repair counter. Global limits stay intact.
    s.byDefect.clear();s.episodeDiagnoses=0
    pauseClock(s)
  }
  function bindRuntime(runtime){
    signal=runtime.signal
    onEvent=runtime.onEvent
  }
  function operationSignal(id,parent){
    if(parent.aborted)return parent
    const remaining=boundedMs(id,Infinity)
    return remaining===Infinity?parent:AbortSignal.any([parent,AbortSignal.timeout(remaining)])
  }
  function boundedMs(id,maxMs){
    const s=tasks.get(id)
    if(!s||s.started===null)return maxMs
    assertRemaining(id)
    return Math.min(maxMs,Math.max(1,Math.floor(limits.maxRecoveryWallTimeMs-elapsed(s))))
  }
  return {limits,decide,reserve,settle,assertRemaining,observeGreen,recordGreenFailure,canReassessGreen,shouldStopUnprovenGreen,verified,bindRuntime,beginGreenDiagnosis,classifyGreenRepair,resolveGreenRepair,finishGreenAttempt,retryUnverifiedGreenRepair,endGreen,
    operationSignal,boundedMs,snapshot:()=>[...tasks.values()].filter(s=>s.attempts||s.history.length).map(summary)}
}
// Map only explicit corrective activations. Normal first-pass roles do not
// spend the recovery budget. Existing permissions are applied independently.
export function recoveryActivation(role,extra,state){
  const mode=extra.mode??role
  if(Object.hasOwn(repairOwners,mode)&&repairOwners[mode]!==role)throw Error('recovery role differs from responsible stage: '+mode)
  if(mode==='plan-coverage'&&extra.replan)return {kind:'diagnosis',signature:'PLAN_CROSS_TASK_RED'}
  if(mode==='scaffold-conflict')return {kind:'diagnosis',signature:'scaffold compilation ownership'}
  if(mode==='green-diagnosis')return {kind:extra.reviewCorrection?'diagnosis-correction':'diagnosis',signature:extra.executionContext?.commandHash??'green'}
  if(mode==='test-coverage'&&extra.reviewCorrection)return {kind:'diagnosis-correction',signature:'RED coverage evidence'}
  if(mode==='semantic-correction'||mode==='RED-contract')return {kind:'repair',signature:mode}
  if(role==='planning'&&extra.correction)return {kind:'repair',signature:'plan validation:'+String(extra.correction.diagnostic?.code??'scope')}
  if(mode==='scaffold'&&extra.scaffoldRepair)return {kind:'repair',signature:'scaffold compilation or API'}
  if(role==='testing'&&mode==='RED'&&extra.coverageIssues)return {kind:'repair',signature:'already-satisfied coverage'}
  if(mode==='RED-repair')return {kind:'repair',signature:extra.compileRepair?'test compilation:'+JSON.stringify([...new Set(extra.compileRepair.errors.map(e=>e.code))].sort()):extra.qualityIssues?'test quality:'+JSON.stringify([...new Set(extra.qualityIssues.map(e=>e.kind))].sort()):extra.coverageIssues?'coverage':'RED outcome'}
  if(mode==='refactor'&&extra.repairEvidence)return {kind:'repair',signature:'refactor regression'}
  if(role==='coding'&&mode==='repair'&&(state?.attempts>1||state?.lastGreenFailure?.source==='GREEN'||state?.red?.recovered===true))return {kind:'repair',signature:state.lastGreenFailure?.recoverySignature??state.lastGreenFailure?.signature??'implementation or review'}
  if(role==='coding'&&mode==='scaffold'&&extra.repairEvidence)return {kind:'repair',signature:'scaffold recovery'}
  return null
}
