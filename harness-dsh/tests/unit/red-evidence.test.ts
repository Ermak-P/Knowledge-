import assert from 'node:assert/strict'
import {test} from 'node:test'
import {buildRedEvidence,redEvidenceView,readRedDiagnostic,validateRedRows} from '../../src/core/evidence/red-evidence.ts'
import {coverageAuditInput} from '../../src/core/testing/test-review-policy.ts'
const task={codingFiles:['App/Operation.cs'],testFiles:['Tests/OperationTests.cs'],criteria:[]}
const rows=Array.from({length:63},(_,i)=>({name:'Case('+i+')',method:'Tests.OperationTests.Case',source:'C:/repo/Tests/bin/Debug/net10.0/Tests.dll',adapter:'executor://nunit3testexecutor/',message:'System.NotImplementedException: not implemented',stackTrace:'at App.Operation.Run() in C:/repo/App/Operation.cs:line 15\nat Tests.OperationTests.Case() in C:/repo/Tests/OperationTests.cs:line 42\n'+Array.from({length:30},()=> 'at Microsoft.VisualStudio.TestPlatform.Runner.Invoke()').join('\n')}))
test('63 failures retain every identity and exact raw stack while compacting prompt',()=>{
 const {evidence,raw,reason}=buildRedEvidence(rows,task)
 assert.equal(reason,undefined);assert.equal(evidence.failed,63);assert.equal(raw.size,63)
 assert.equal(evidence.groups.length,1)
 assert.deepEqual(evidence.groups[0].production,{path:'App/Operation.cs',line:15})
 assert.deepEqual(evidence.groups[0].tests[0].test,{path:'Tests/OperationTests.cs',line:42})
 assert.equal(evidence.groups[0].exceptionType,'System.NotImplementedException')
 const view=redEvidenceView(evidence)
 assert.equal(view.groups[0].tests.length,63);assert.equal(view.identities.length,1)
 assert.ok(JSON.stringify(rows).length>64000)
 assert.ok(JSON.stringify(view).length<JSON.stringify(rows).length/5)
 assert.equal(JSON.stringify(view).includes('stackTrace'),false)
 assert.equal(readRedDiagnostic(raw,'F63').stackTrace,rows[62].stackTrace)
 assert.equal(readRedDiagnostic(raw,'F64'),null)
 assert.equal(coverageAuditInput(task,{failureEvidence:evidence}).caseCount,63)
})
test('missing, truncated and duplicate runner diagnostics remain invalid with precise reasons',()=>{
 assert.match(validateRedRows([]),/no failed/)
 assert.match(validateRedRows([{name:'A',message:''}]),/missing diagnostic/)
 assert.match(validateRedRows([{...rows[0],diagnosticTruncated:true}]),/truncated/)
 assert.match(validateRedRows([rows[0],rows[0]]),/duplicate/)
 assert.equal(buildRedEvidence([rows[0],rows[0]],task).evidence,undefined)
})
test('same error text at different production locations is not conflated',()=>{
 const {evidence}=buildRedEvidence([rows[0],{...rows[1],stackTrace:rows[1].stackTrace.replace('Operation.cs:line 15','Operation.cs:line 19')}],task)
 assert.equal(evidence.groups.length,2)
 assert.equal(evidence.groups[1].production.line,19)
})
