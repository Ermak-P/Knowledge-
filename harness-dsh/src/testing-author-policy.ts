// Author guidance and early deterministic feedback. No extra agent invocation.
export const nunitAuthorGuidance=[
  'Use NUnit/FluentAssertions; confirmed versions. FluentAssertions only in actual tests. Helpers/setup/teardown throw System.Exception for infrastructure faults; return observations.' ,
  'NUnit [TestCase] cannot contain decimal literals (CS0182). Use typed TestCaseSource data or ordinary [Test]; preserve decimal semantics.',
  'ProjectReference does not expose internal members. Use accessible contracts, global:: for namespace/type conflicts, explicit required imports.',
  'Wrong: act.Should().Throw<Exception>(); right: act.Should().ThrowExactly<FormatException>() only if the contract requires that type. Otherwise assert the contract-defined error. A scaffold NotImplementedException must not satisfy a test. No invented types or exact messages.',
  'Wrong: output.Should().Contain("5"); parse the result, e.g. actual.Should().Be(5m). Wrong: output.Should().NotBeEmpty() for an error; assert required diagnostic or error signal, not prompts. Exact decimal/integer equality; justified floating tolerance.',
  'Exercise the required user-facing boundary. Pin/restore culture and Console streams; isolate shared state. For process tests use verified dotnet host/apphost, not Assembly.Location directly; drain both streams concurrently, enforce timeout, dispose/terminate safely.',
  'Mentally execute correct and violating implementations (constant result, ignored input, missing error/effect). Correct must pass; wrong must fail. Check each case; no extra report.'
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
