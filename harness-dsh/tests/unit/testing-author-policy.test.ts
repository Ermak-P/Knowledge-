import assert from 'node:assert/strict'
import {test} from 'node:test'
import {testingQualityPreflight,testingCompilationObservation,nunitAuthorGuidance,recordTestingAudit} from '../../src/core/testing/testing-author-policy.ts'
import {inspectTestSource} from '../../src/core/testing/test-quality.ts'
import {authorTestingSchema} from '../../src/core/orchestration/lifecycle.ts'
import {rolePrompt} from '../../src/core/orchestration/role-prompts.ts'

test('Testing output has only disposition and detail',()=>{
  assert.deepEqual(Object.keys(authorTestingSchema.properties),['verdict','detail'])
  assert.deepEqual(authorTestingSchema.required,['verdict','detail'])
  assert.equal(authorTestingSchema.additionalProperties,false)
})
test('early quality blocks invalid tests without spending runner budget',()=>{
  let inspected=0
  const inspect=()=>{inspected++;return [{path:'Tests.cs',line:3,kind:'broad-exception'}]}
  assert.equal(testingQualityPreflight({role:'coding',inspect}),null)
  assert.equal(testingQualityPreflight({role:'testing',baselineCompileRepair:true,inspect}),null)
  assert.equal(inspected,0)
  const result=testingQualityPreflight({role:'testing',inspect})
  assert.equal(result.outcome,'not-run')
  assert.equal(result.qualityIssues[0].kind,'broad-exception')
  assert.equal(testingQualityPreflight({role:'testing',inspect:()=>[]}),null)
})
test('NUnit guidance and compilation observations',()=>{
  for(const expected of ['TestCaseSource','CS0182','global::','Throw<Exception>','Trace correct/wrong behavior','Assembly.Location'])assert.ok(nunitAuthorGuidance.includes(expected))
  assert.match(rolePrompt('verification','test-coverage'),/violating implementation/)
  assert.match(rolePrompt('planning'),/Testing owns test projects, files, framework, scenarios, test data, expected test values and execution/)
  assert.match(rolePrompt('planning'),/preserve explicit user examples and values/)
  assert.match(rolePrompt('verification','plan-coverage'),/Reject invented test cases or oracles presented as requirements/)
  for(const mode of [undefined,'RED','RED-repair']){
    const prompt=rolePrompt('testing',mode)
    assert.match(prompt,/Compute and verify expected values independently/)
    assert.match(prompt,/do not treat Planning-generated examples as authoritative/)
    assert.match(prompt,/Preserve explicit user-supplied examples and values/)
  }
  assert.equal(testingCompilationObservation({classifier:'compile_failure'}),false)
  assert.equal(testingCompilationObservation({classifier:'test_failure',results:[{}]}),true)
  assert.equal(testingCompilationObservation({classifier:'infra_failure'}),null)
})
test('quality catches invalid attributes, broad exception and unsafe console helper',()=>{
  const src='using NUnit.Framework;\n[TestCase(1.5m)]\npublic void Evaluate(decimal x) { act.Should().Throw<Exception>(); }\n'+
    '[Test]\npublic void PrintsErrorMessage() { var result=Run(); result.StandardOutput.Should().NotBeNullOrWhiteSpace(); }\n'+
    'private static (int ExitCode,string StandardOutput) Run(){ var path=typeof(App).Assembly.Location; var info=new ProcessStartInfo { FileName=path }; \n process.WaitForExit(30000);\n return (process.ExitCode, output); }\n'
  const kinds=inspectTestSource('Tests.cs',src,{testFramework:'nunit',objective:'Print an error'}).map(x=>x.kind)
  for(const kind of ['nunit-decimal-attribute','broad-exception','missing-observable-error','managed-assembly-process','ignored-process-timeout'])assert.ok(kinds.includes(kind),kind)
  const correct='using NUnit.Framework;\n[TestCase("1m")]\npublic void Parse(string x) { act.Should().ThrowExactly<FormatException>(); }\n'
  assert.deepEqual(inspectTestSource('Tests.cs',correct,{testFramework:'nunit'}),[])
})

test('first audit metric distinguishes true first-pass acceptance from protocol and quality repair',()=>{
  const first=recordTestingAudit(undefined,{accepted:false,attempts:1,verdict:'rework'})
  const later=recordTestingAudit(first,{accepted:true,attempts:1,verdict:'pass'})
  assert.equal(later.firstAuditAccepted,false)
  assert.equal(later.lastAuditAccepted,true)
  assert.equal(later.audits,2)
  assert.equal(later.protocolAttempts,2)
  assert.equal(recordTestingAudit(undefined,{accepted:true,attempts:2,verdict:'pass'}).firstAuditAccepted,false)
  assert.equal(recordTestingAudit(undefined,{accepted:true,attempts:1,verdict:'pass'}).firstAuditAccepted,true)
})
