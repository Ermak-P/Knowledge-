// Early deterministic feedback. No extra agent invocation.
export function testingQualityPreflight({role,baselineCompileRepair=false,inspect,recovered,currentDigest}){
  if(role!=='testing'||baselineCompileRepair)return null
  if(recovered?.digest!==undefined&&currentDigest===recovered.digest)return {outcome:'not-run',classifier:'test_quality_failure',qualityIssues:recovered.qualityIssues,omitted:recovered.omitted,nextAction:'These findings were retained for these unchanged sources. Edit the affected test sources before repeating this check; no build or test was executed.'}
  const issues=inspect()??[]
  if(!issues.length)return null
  return {outcome:'not-run',classifier:'test_quality_failure',qualityIssues:issues.slice(0,16),omitted:Math.max(0,issues.length-16),nextAction:'Fix listed test-source defects in this activation; rerun the same assigned check. No build or test was executed. Preserve scenarios and requirements.'}
}
// A stopped author is not a failed test verdict. Re-inspect only its current,
// qualified test sources and prepare the existing focused repair route.
export function testingQualityRecovery({state,mode,baselineCompileRepair=false,criterionId,inspect,digest}){
  if(!state||state.architecturePending||state.red?.valid||state.satisfied?.kind==='already-satisfied'||!['RED','test and assess coverage'].includes(mode)||baselineCompileRepair||state.registrationRequired&&state.registrationBaseline?.comparable!==true)return null
  const issues=inspect()??[]
  if(!issues.length)return null
  const allowed=(state.task.testFiles??[]).filter(p=>/\.cs$/i.test(p)&&(!state.testingRepair||state.testingRepair.paths.includes(p)))
  if(issues.some(q=>!allowed.includes(q.path)))return null
  const criteria=(state.task.criteria??[]).filter(c=>['build','test'].includes(c.kind))
  if(!criteria.length)return null
  return {qualityIssues:issues.slice(0,16),omitted:Math.max(0,issues.length-16),paths:[...new Set(issues.map(q=>q.path))],criterionId:criteria.find(c=>c.id===criterionId)?.id??criteria[0]?.id,digest:digest?.()}
}
export function testingCompilationObservation(value){
  if(value?.classifier==='compile_failure')return false
  if(['test_pass','test_failure'].includes(value?.classifier)&&Array.isArray(value.results)&&value.results.length)return true
  return null
}

// Count host-qualified audit outcomes, not the model's claimed verdict.
export function recordTestingAudit(previous,outcome){
  const accepted=outcome.accepted===true
  const first=previous??{audits:0,protocolAttempts:0,firstAuditAccepted:accepted&&outcome.attempts===1,firstAuditVerdict:outcome.verdict}
  return {...first,audits:first.audits+1,protocolAttempts:first.protocolAttempts+outcome.attempts,lastAuditAccepted:accepted,lastAuditVerdict:outcome.verdict}
}


// This digest is only a cheap progress hint. Never use it as proof of RED,
// current inputs, or sandbox integrity; those still require the host seal.
export function createTestingCheckProgress({maxSameDiagnostic=3,maxRepeatedInput=3}={}){
  const seen=new Map(),streaks=new Map()
  let repeated=0
  return {
    before(id,digest,hasCurrentReceipt){
      const old=seen.get(id)?.get(digest)
      if(!old||!old.bad&&!hasCurrentReceipt)return null
      repeated++
      return {outcome:'not-run',classifier:'unchanged_test_inputs',detail:'This assigned source state has already been checked. Repair the reported cause or use the current receipt; do not return to a rejected approach.',previous:old.summary,exhausted:repeated>=maxRepeatedInput}
    },
    after(id,digest,value,causes=[],expectsRed=true){
      if(!['pass','fail'].includes(value.outcome)||!['compile_failure','test_failure','test_pass',undefined].includes(value.classifier))return null
      const bad=value.kind==='test'?(expectsRed?(value.classifier!=='test_failure'||!causes.length||causes.some(c=>!['not-implemented','fluent-assertion'].includes(c.cause))):value.outcome!=='pass'):value.outcome!=='pass'
      const summary={outcome:value.outcome,classifier:value.classifier,compileErrors:(value.compileErrors??[]).slice(0,16),causes:causes.filter(c=>!['not-implemented','fluent-assertion'].includes(c.cause)).slice(0,16)}
      if(!seen.has(id))seen.set(id,new Map())
      seen.get(id).set(digest,{summary,bad})
      if(!bad){streaks.delete(id);return null}
      const sig=JSON.stringify([value.classifier,(value.compileErrors??[]).map(x=>JSON.stringify([x.code,x.path,x.message??x.detail??x.reason])).sort(),causes.filter(c=>!['not-implemented','fluent-assertion'].includes(c.cause)).map(c=>JSON.stringify([c.name,c.cause])).sort()])
      const old=streaks.get(id),count=old?.sig===sig?old.count+1:1
      streaks.set(id,{sig,count})
      return count>=maxSameDiagnostic?'Repeated identical runner defects across changed source states: '+id:null
    }
  }
}
