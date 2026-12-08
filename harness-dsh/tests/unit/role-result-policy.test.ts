import test from 'node:test'
import assert from 'node:assert/strict'
import {redFailureCause,redCauseIssues} from '../../src/core/testing/red-cause-policy.ts'
import {publicApiFacts} from '../../src/dotnet/compiler/compile-routing.ts'
import {canCheck,rolePrompt} from '../../src/engineering.ts'

const task={codingFiles:['Src/Calculator.cs'],testFiles:['Tests/CalculatorTests.cs'],criteria:[]}
const production='   at App.Calculator.Operate() in C:\\repo\\Src\\Calculator.cs:line 7'
const caller='   at App.CalculatorTests.Add() in C:\\repo\\Tests\\CalculatorTests.cs:line 12'
test('RED accepts only production NotImplementedException or actual FluentAssertions evidence',()=>{
  const stub={name:'Add',message:'System.NotImplementedException: arbitrary wording',stackTrace:production+'\n'+caller}
  const assertion={name:'Add',message:'Expected result to be 4, but found 0.',stackTrace:'   at FluentAssertions.Execution.AssertionScope.FailWith(String message)\n'+caller}
  assert.equal(redFailureCause(stub,task),'not-implemented')
  assert.equal(redFailureCause({...stub,message:'System.NotImplementedException: translated'},task),'not-implemented')
  assert.equal(redFailureCause(assertion,task),'fluent-assertion')
  assert.equal(redFailureCause({...stub,stackTrace:caller},task),'not-implemented-outside-production')
  assert.equal(redFailureCause({...stub,message:'System.NullReferenceException: NotImplementedException'},task),'unexpected-exception:System.NullReferenceException')
  assert.equal(redFailureCause({...assertion,message:'System.InvalidOperationException: FluentAssertions'},task),'unexpected-exception:System.InvalidOperationException')
  assert.equal(redFailureCause({...assertion,stackTrace:caller},task),'unknown-diagnostic')
  assert.equal(redFailureCause({...stub,diagnosticTruncated:true},task),'unknown-diagnostic')
  assert.deepEqual(redCauseIssues([stub,assertion],task),[])
  let reads=0
  const read=()=>{reads++;return undefined}
  const rows=Array.from({length:12},(_,i)=>({...assertion,name:'Case'+i}))
  assert.equal(redCauseIssues(rows,task,read).length,12)
  assert.equal(reads,1,'same diagnostic batch reads a shared source once')
  redCauseIssues(rows,task,read)
  assert.equal(reads,2,'independent batches must reread current source')
  assert.equal(redCauseIssues([stub,{...stub,stackTrace:caller}],task).length,1)
})
test('public tuple-returning API is visible to the scaffold check',()=>{
  const facts=publicApiFacts('Src/Calculator.cs','namespace App; public static class Calculator { public static (bool Success, string Message) Operate(string a) { throw new System.NotImplementedException(); } }')
  assert.deepEqual(facts[0].members,['Operate'])
})
test('role-local checks are enabled without giving Planning, review or frozen proposal access',()=>{
  for(const [role,mode] of [['coding','scaffold'],['coding','implementation'],['coding','repair'],['testing','RED'],['testing','RED-repair']])assert.equal(canCheck({role,mode,state:{}}),true)
  for(const [role,mode] of [['planning'],['verification'],['reviewing'],['testing','RED-contract'],['coding','refactor'],['refactoring','refactor']])assert.equal(canCheck({role,mode,state:{}}),false)
  assert.match(rolePrompt('planning'),/harness_validate_plan/)
  assert.match(rolePrompt('coding','scaffold'),/harness_run_check/)
  assert.match(rolePrompt('testing','RED'),/FluentAssertions/)
})


test('production exception frame with normalized CRLF and NUnit exception header is valid RED',()=>{
 const row={message:'System.NotImplementedException : The method or operation is not implemented.',stackTrace:production+'\r\n'+caller+'\r\n'}
 assert.equal(redFailureCause(row,task),'not-implemented')
 assert.equal(redFailureCause({...row,stackTrace:caller+'\r\n'+production},task),'not-implemented-outside-production')
 assert.equal(redFailureCause({...row,message:'Unexpected failure mentions NotImplementedException',stackTrace:production},task),'unknown-diagnostic')
})
