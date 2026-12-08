import assert from 'node:assert/strict'
import {test} from 'node:test'
import {buildRedEvidence,redEvidenceView,readRedDiagnostic,validateRedRows,buildCheckDiagnostics,diagnosticPage} from '../../src/core/evidence/red-evidence.ts'
import {coverageAuditInput,greenDiagnosticInput} from '../../src/core/testing/test-review-policy.ts'
import {summarizeTrx} from '../../src/dotnet/testing/trx.ts'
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
 assert.equal(readRedDiagnostic(raw,'F63','stackTrace').value,rows[62].stackTrace)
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

test('author diagnostic groups keep exact messages and stacks, page all groups and never recycle ids',()=>{
 const failures=Array.from({length:8},(_,i)=>({name:'Case '+i,message:'common prefix '.repeat(100)+'actual '+i,stackTrace:'at '+('long stack\n'.repeat(250))+i}))
 failures.push({...failures[5],name:'Another case'})
 const {raw,nextId}=buildCheckDiagnostics(failures)
 assert.equal(raw.size,8);assert.equal(nextId,9)
 const first=diagnosticPage(raw)
 assert.equal(first.diagnostics.length,6);assert.equal(first.nextOffset,6)
 assert.equal(first.diagnostics[5].id,'D6');assert.equal(first.diagnostics[5].caseCount,2)
 assert.ok(JSON.stringify(first).length<3000);assert.doesNotMatch(JSON.stringify(first),/stackTrace/)
 assert.deepEqual(diagnosticPage(raw,first.nextOffset).diagnostics.map(d=>d.id),['D7','D8'])
 const recover=field=>{
   let offset=0,result=''
   do{const page=readRedDiagnostic(raw,'D6',field,offset);assert.ok(JSON.stringify(page).length<3000);result+=page.value;offset=page.nextOffset}while(offset!==null)
   return result
 }
 assert.equal(recover('message'),failures[5].message)
 assert.equal(recover('stackTrace'),failures[5].stackTrace)
 assert.deepEqual(readRedDiagnostic(raw,'D6','cases').cases,['Case 5','Another case'])
 assert.equal(readRedDiagnostic(raw,'D6').diagnosticTruncated,false)
 const later=buildCheckDiagnostics([{...failures[0],diagnosticTruncated:true}],[],nextId)
 assert.equal(readRedDiagnostic(later.raw,'D6'),null)
 assert.equal(readRedDiagnostic(later.raw,'D9').diagnosticTruncated,true)
 assert.equal(readRedDiagnostic(raw,'D6','message',-1),null)
})

test('long original TRX diagnostics remain available on demand without changing qualification bounds',()=>{
 const message='expected '.repeat(400)+'END-OF-MESSAGE',stackTrace='at Test.Run()\n'.repeat(400)+'END-OF-STACK'
 const doc={TestRun:{ResultSummary:{Counters:{'@_total':'1','@_passed':'0','@_failed':'1'}},Results:{UnitTestResult:{'@_testName':'T','@_outcome':'Failed',Output:{ErrorInfo:{Message:message,StackTrace:stackTrace}}}}}}
 const run=summarizeTrx([doc])
 const row=run.failures[0]
 assert.equal(row.diagnosticTruncated,true)
 assert.equal(row.message.length,2000);assert.equal(row.stackTrace.length,4000)
 assert.doesNotMatch(JSON.stringify(run),/END-OF-MESSAGE|END-OF-STACK/)
 assert.match(validateRedRows(run.failures),/truncated/)
 const {raw}=buildCheckDiagnostics(run.failures)
 const green=greenDiagnosticInput({run:{...run,classifier:'test_failure'},failure:{signature:'s'}})
 for(const [map,id] of [[raw,'D1'],[new Map([['F1',green.failures[0]]]),'F1']]){
   const detail=readRedDiagnostic(map,id)
   assert.equal(detail.fullDiagnosticAvailable,true);assert.equal(detail.diagnosticTruncated,true)
   for(const [field,original] of [['message',message],['stackTrace',stackTrace]]){
     let offset=0,result=''
     do{const page=readRedDiagnostic(map,id,field,offset);result+=page.value;offset=page.nextOffset}while(offset!==null)
     assert.equal(result,original)
   }
 }
})
