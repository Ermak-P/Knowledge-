import {classifyRedFailures} from '../testing/red-cause-policy.ts'
import {buildCheckDiagnostics,diagnosticPage} from '../evidence/red-evidence.ts'
import {diagnostic} from './host-protocol.ts'
import {redDiagnosticTool} from './role-policy.ts'

// Present compact runner facts to the current author. The original receipt
// still drives acceptance; the diagnostic map only references retained rows.
export function renderAuthorCheck({a,c,value,guardedTddTest,causes=undefined}){
  let observed
  if(c.kind==='test'){
    const testing=a.role==='testing',rows=value.results??[],failures=value.failures??[]
    const classified=testing?(causes??classifyRedFailures(failures,a.state.task,path=>a.run.readAuthorSource(path))):[]
    const causeCounts=new Map()
    for(const {cause} of classified)causeCounts.set(cause,(causeCounts.get(cause)??0)+1)
    const {raw,nextId}=buildCheckDiagnostics(failures,classified,a.nextDiagnosticId??1)
    // Only the most recent executed test check is readable in this activation.
    // A build or a rejected/unchanged check does not discard its diagnostics.
    a.redDiagnostics=raw;a.nextDiagnosticId=nextId
    a.diagnosticCheck={criterionId:c.id,checkId:(a.diagnosticCheck?.checkId??0)+1,authorRevision:a.authorRevision??0}
    observed={
      checkId:a.diagnosticCheck.checkId,resultCount:rows.length,failureCount:failures.length,
      ...(testing?{causeCounts:Object.fromEntries(causeCounts),repairFailureCount:[...causeCounts].filter(([cause])=>!['not-implemented','fluent-assertion'].includes(cause)).reduce((n,[,count])=>n+count,0)}:{}),
      ...diagnosticPage(raw),
      ...(raw.size?{nextAction:'Use '+redDiagnosticTool+' with a diagnostic id for message/stack/cases; id=list and offset=nextOffset for more groups. No test rerun or TRX search for details.'}:{})
    }
  }
  return JSON.stringify({...diagnostic(value,false),...(guardedTddTest&&value.classifier==='test_failure'?{frozenTestDefectPolicy:'If actual failure and source establish a concrete test or contract defect, return rework immediately for independent diagnosis; do not change frozen tests or distort production.'}:{}),...(value.sdkDiagnostics?.length?{sdkDiagnostics:value.sdkDiagnostics}:{}),...(value.buildDiagnosis?{buildDiagnosis:value.buildDiagnosis}:{}),...(value.compileErrors?.length?{compileErrors:value.compileErrors.slice(0,100)}:{}),...(observed?{observedTests:observed}:{}),...(a.role==='testing'&&a.mode==='RED'&&a.state.task.tdd&&!a.baselineCompileRepair&&c.kind==='test'&&value.classifier==='test_pass'?{redNotDemonstrated:'If assigned coverage is complete, return blocked now: the current suite already passes. Otherwise add only genuinely missing required cases. Never manufacture a RED.'}:{}),...(a.frozenOracleFindings?{suspectedTestOracleDefects:a.frozenOracleFindings}:{}),...(a.greenCheckFailed?{handoffRequired:true,nextAction:'Stop edits and checks; report the infrastructure or evidence failure to Harness.'}:a.codingProgressStopped?{handoffRequired:true,nextAction:'Return rework now; Harness will independently classify actual GREEN failure. Do not change production to match a suspected incorrect test oracle.'}:{})})
}
