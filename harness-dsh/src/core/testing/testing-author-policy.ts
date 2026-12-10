// Author guidance and early deterministic feedback. No extra agent invocation.
export const nunitAuthorGuidance=[
  'Use NUnit/FluentAssertions; confirmed versions. FluentAssertions only in actual tests. Helpers/setup/teardown throw System.Exception for infrastructure faults; return observations.' ,
  'NUnit [TestCase] cannot contain decimal literals (CS0182). Use typed TestCaseSource data or ordinary [Test]; preserve decimal semantics.',
  'Verify ProjectReference relative to test csproj. Use public APIs, global:: for conflicts, required imports.',
  'Wrong: act.Should().Throw<Exception>(); right: act.Should().ThrowExactly<FormatException>() only if the contract requires that type. Otherwise assert the contract-defined error. A scaffold NotImplementedException must not satisfy a test. No invented types or exact messages.',
  'Wrong: output.Should().Contain("5"); parse the result, e.g. actual.Should().Be(5m). Wrong: output.Should().NotBeEmpty() for an error; assert required diagnostic or error signal, not prompts. Exact decimal/integer equality; justified floating tolerance.',
  'Exercise the required user-facing boundary. Pin/restore culture and Console streams; isolate shared state. For process tests use verified dotnet host/apphost, not Assembly.Location directly; drain both streams concurrently, enforce timeout, dispose/terminate safely.',
  'Choose test cases and data from the original user request and required behavior. Compute and verify expected values independently, including signs/rounding; do not treat Planning-generated examples as authoritative. Preserve explicit user-supplied examples and values; report contradictions with the original request rather than changing user requirements. Trace correct/wrong behavior. Input is not echoed; prompts may share result lines. Assert extracted values; avoid unchecked Single/First.'
].join('\n')
export function testingQualityPreflight({role,baselineCompileRepair=false,inspect}){
  if(role!=='testing'||baselineCompileRepair)return null
  const issues=inspect()??[]
  if(!issues.length)return null
  return {outcome:'not-run',classifier:'test_quality_failure',qualityIssues:issues.slice(0,16),omitted:Math.max(0,issues.length-16),nextAction:'Fix listed test-source defects in this activation; rerun the same assigned check. No build or test was executed. Preserve scenarios and requirements.'}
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
