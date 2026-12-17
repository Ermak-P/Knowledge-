// Author-owned receipts; independent Host gates remain mandatory.
import {createHash} from 'node:crypto'
import {redExpectationError,observedRedSelectors} from '../../reprolab/red-verifier.ts'
import {redMismatch} from '../testing/tdd.ts'
import {redCauseIssues} from '../testing/red-cause-policy.ts'

export const maxPlanCorrections=10
export const maxPlanChecks=maxPlanCorrections+1
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value
export const authorDigest=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
export function createPlanSelfCheck(){
  let checks=0,rejected=0,denied=0,receipt=null,stored=null,lastDiagnostics=[],checking=false,repeatedInvalid=0
  const invalidDrafts=new Map()
  return {
    async validate(raw,validate){
      if(checking)return {valid:false,diagnostics:[{code:'PLAN_SELF_CHECK_RUNNING',reason:'Wait for the current validation; submit one complete candidate at a time.'}],remainingChecks:maxPlanChecks-checks}
      if(checks>=maxPlanChecks)return {valid:false,exhausted:true,diagnostics:[{code:'PLAN_SELF_CHECK_LIMIT',reason:'Initial validation plus 10 correction attempts exhausted. '+JSON.stringify(lastDiagnostics).slice(0,5000)}]}
      const digest=authorDigest(raw)
      if(invalidDrafts.has(digest)){
        receipt=null;stored=null;lastDiagnostics=invalidDrafts.get(digest);repeatedInvalid++
        return {valid:false,duplicate:true,exhausted:repeatedInvalid>=3,diagnostics:[{code:'PLAN_NO_PROGRESS',reason:'This is the identical rejected architecture. Change the diagnosed field instead of resubmitting.'},...invalidDrafts.get(digest)],remainingChecks:maxPlanChecks-checks}
      }
      receipt=null;stored=null;checks++;checking=true
      try{
        const result=await validate(raw)
        lastDiagnostics=result.diagnostics??[]
        if(result.valid){
          receipt=digest
          const structured=result.clarification?{tasks:[],questions:raw.questions??[]}:result.plan?{tasks:result.plan}:raw
          stored={planId:'p'+checks,structured:JSON.parse(JSON.stringify(structured)),draft:JSON.parse(JSON.stringify(raw))}
          repeatedInvalid=0
        }else{rejected++;invalidDrafts.set(digest,lastDiagnostics);repeatedInvalid=0}
        return {...result,...(stored?{planId:stored.planId}:{}),exhausted:!result.valid&&checks===maxPlanChecks,remainingChecks:maxPlanChecks-checks}
      }finally{checking=false}
    },
    issue(raw){
      if(checking)return 'Planning self-check is still running; wait for its result.'
      if(!receipt)return 'Planning must first obtain valid:true from harness_validate_plan for this complete plan.'
      if(authorDigest(raw)!==receipt)return 'Plan differs from the successfully self-validated version. Validate the changed complete plan again.'
      return null
    },
    confirmationIssue(value){
      if(checking)return 'Wait for the current plan validation.'
      if(!stored)return 'First submit a complete compact plan to harness_validate_plan and obtain valid:true and planId.'
      if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==1||value.planId!==stored.planId)return 'Return only the current validated planId: '+stored.planId+'. Do not regenerate the plan.'
      return null
    },
    confirmed(value){
      const issue=this.confirmationIssue(value);if(issue)throw Error('Planning self-check failed: '+issue)
      return JSON.parse(JSON.stringify(stored))
    },
    rejectOutput(){denied++;return denied>maxPlanCorrections},
    stats(){return {checks,rejected,denied,verified:!!receipt,remainingChecks:maxPlanChecks-checks,repeatedInvalid,lastDiagnostics}}
  }
}

// The host owns the internal RED handoff; the model never copies TRX names.
export function testingHandoff({task,baselineCompileRepair=false,baselineFailures=[],recoveryFailures=[],baselineRows,output,receipts}){
  if(output?.verdict!=='pass'||!task.tdd||baselineCompileRepair)return {structured:{...output,expectedFailures:[]}}
  const checks=task.criteria.filter(c=>c.kind==='test')
  if(!checks.length)return {reason:'TDD requires a controlled test receipt'}
  let expected
  for(const c of checks){
    const run=receipts.get(c.id)
    if(!run)return {reason:'Run harness_run_check for '+c.id+' (test) after the last edit.'}
    const derived=observedRedSelectors(run,baselineFailures,recoveryFailures,baselineRows)
    if(derived.reason)return derived
    if(expected&&authorDigest(expected)!==authorDigest(derived.expectedFailures))return {reason:'RED test criteria disagree on the observed failure inventory'}
    expected=derived.expectedFailures
  }
  return {structured:{...output,expectedFailures:expected}}
}
export function createAuthorOutputGuard({sameLimit=3,totalLimit=5}={}){
  let total=0,revision,lastIssue,consecutive=0
  return {reject(issue,currentRevision){
    total++
    if(revision===currentRevision&&lastIssue===issue)consecutive++
    else{revision=currentRevision;lastIssue=issue;consecutive=1}
    return {total,consecutive,exhausted:consecutive>=sameLimit||total>=totalLimit}
  },stats(){return {total,consecutive}}}
}

export function testingSelfCheckIssue({task,mode,baselineCompileRepair=false,baselineFailures=[],recoveryFailures=[],baselineRows,output,receipts,compare,fresh,quality=()=>[],readSource,deferCurrentWorkspaceCheck=false}){
  if(output?.verdict!=='pass'||['RED-contract','frozen-test-proposal'].includes(mode))return null
  const required=task.criteria.filter(c=>['build','test'].includes(c.kind))
  const issues=baselineCompileRepair?[]:quality()
  if(issues.length)return 'Fix test quality findings before claiming pass: '+JSON.stringify(issues.slice(0,8)).slice(0,3000)
  for(const criterion of required){
    const run=receipts.get(criterion.id)
    if(!run)return 'Run harness_run_check for '+criterion.id+' ('+criterion.kind+') after the last edit.'
    if(!run.fingerprint?.available||!run.fingerprint.tree||run.cleanupIncomplete)return 'Unverified or unsettled check: '+criterion.id
    if(criterion.kind==='build'&&run.outcome!=='pass')return 'Build must pass: '+criterion.id+'; '+String(run.summary??run.classifier).slice(0,1000)
    if(criterion.kind!=='test')continue
    if(!task.tdd){
      if(run.classifier!=='test_pass'||run.outcome!=='pass'||!Array.isArray(run.results)||!run.results.length)return 'Non-TDD test suite must execute and pass: '+criterion.id
      continue
    }
    if(baselineCompileRepair){
      if(!['test_pass','test_failure'].includes(run.classifier)||!Array.isArray(run.results)||!run.results.length)return 'Baseline compilation repair requires actual executed tests: '+criterion.id
      continue
    }
    if(run.classifier!=='test_failure'||run.outcome!=='fail'||!Array.isArray(run.results)||!run.results.length||!Array.isArray(run.failures)||!run.failures.length)return 'RED requires actual executed failing tests after successful compilation: '+criterion.id+'; '+String(run.summary??run.classifier).slice(0,1000)
    const invalid=redExpectationError(output.expectedFailures,baselineFailures,recoveryFailures)
    if(invalid)return invalid
    if(run.results.filter(row=>row.outcome==='Failed').length!==run.failures.length)return 'RED result/failure inventory is incomplete or inconsistent: '+criterion.id
    const causes=redCauseIssues(run.failures,task,readSource)
    if(causes.length)return 'Invalid RED causes: '+JSON.stringify(causes.map(({name,cause})=>({name,cause}))).slice(0,2500)
    const mismatch=redMismatch(output.expectedFailures,baselineFailures,run,baselineRows)
    if(mismatch)return mismatch.reason
  }
  if(task.tdd&&!baselineCompileRepair&&!required.some(c=>c.kind==='test'))return 'TDD requires a controlled test receipt'
  if(required.length){
    // The guard may compare current receipts only; acceptance always uses
    // a fresh authoritative workspace snapshot after the child has settled.
    const snapshot=deferCurrentWorkspaceCheck?receipts.get(required[0].id).fingerprint:fresh()
    if(!snapshot?.available||!snapshot.tree)return 'Current test inputs could not be verified'
    for(const criterion of required)if(compare(receipts.get(criterion.id).fingerprint,snapshot)!=='same')return 'Stale check for '+criterion.id+'; repeat the required checks on current files'
  }
  return null
}

// A completed or generation-interrupted author with a current passing suite
// has not demonstrated RED. Never treat this diagnostic as a coverage pass.
export function completedWithoutRed(options){
  const {task,mode,output,receipts,baselineCompileRepair,interrupted=false,allowAlreadySatisfied=false}=options
  if(mode!=='RED'&&!(mode==='RED-repair'&&allowAlreadySatisfied)||!task.tdd||baselineCompileRepair||(!interrupted&&!['pass','blocked','rework'].includes(output?.verdict)))return null
  const tests=task.criteria.filter(c=>c.kind==='test')
  if(!tests.length)return null
  let count=0
  for(const c of tests){
    const run=receipts.get(c.id)
    if(run?.classifier!=='test_pass'||run.outcome!=='pass'||!Array.isArray(run.results)||!run.results.length||run.results.some(r=>r.outcome!=='Passed')||!Array.isArray(run.failures)||run.failures.length||run.failed>0||run.skipped>0||(run.passed!==undefined&&run.passed!==run.results.length))return null
    count+=run.results.length
  }
  if(testingSelfCheckIssue({...options,task:{...task,tdd:false},output:{verdict:'pass'},quality:()=>[]}))return null
  return {noRedCandidate:true,structured:{verdict:'blocked',detail:'RED requires actual failing tests; test_pass: '+count+' passed, 0 failed. '+(interrupted?'Testing was interrupted after current successful checks; coverage was not accepted.':'The submitted suite already passes on current production.')+' Reassess the task boundary or existing implementation; do not manufacture RED.',expectedFailures:[]}}
}

/** Coding must obtain its own successful receipts on the final implementation.
 * This is not a substitute for the host's independent frozen-input GREEN gate. */
export function codingSelfCheckIssue({task,output,receipts,compare,fresh,deferCurrentWorkspaceCheck=false}){
  return testingSelfCheckIssue({task:{...task,tdd:false},mode:'implementation',output,receipts,compare,fresh,deferCurrentWorkspaceCheck})
}
