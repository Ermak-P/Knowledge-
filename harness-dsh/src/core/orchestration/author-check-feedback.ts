import {classifyRedFailures} from '../testing/red-cause-policy.ts'
import {diagnostic} from './host-protocol.ts'

// Present actual runner facts to the current author. This is not a verdict.
export function renderAuthorCheck({a,c,value,guardedTddTest,causes=undefined}){
  // An ordinary compile/test failure is feedback, not a reason to replace the agent.
  // Frozen inputs remain protected and Host independently settles GREEN.
  const testing=a.role==='testing'&&c.kind==='test'
  const rows=testing?(value.results??[]):[]
  const failures=testing?(value.failures??[]):[]
  const diagnostics=[],diagnosticIds=new Map(),causeCounts=new Map()
  const isRedAuthor=testing&&a.state.task.tdd&&!a.baselineCompileRepair
  const needingRepair=[]
  const classified=causes??classifyRedFailures(failures,a.state.task,path=>a.run.readAuthorSource(path))
  for(let i=0;i<failures.length;i++){
    const f=failures[i],cause=classified[i].cause
    causeCounts.set(cause,(causeCounts.get(cause)??0)+1)
    if(!isRedAuthor||cause!=='not-implemented')needingRepair.push({f,cause})
  }
  const compactFailures=needingRepair.sort((a,b)=>Number(['not-implemented','fluent-assertion'].includes(a.cause))-Number(['not-implemented','fluent-assertion'].includes(b.cause))).slice(0,256).map(({f,cause})=>{
    const diagnostic={cause,message:String(f.message??'').slice(0,400),stackTrace:String(f.stackTrace??'').slice(0,600)}
    const key=JSON.stringify(diagnostic)
    if(!diagnosticIds.has(key)){
      const id='D'+(diagnostics.length+1)
      diagnosticIds.set(key,id);diagnostics.push({id,...diagnostic})
    }
    return {name:f.name,method:f.method,diagnosticId:diagnosticIds.get(key)}
  })
  const observed=testing?{
    resultCount:rows.length,failureCount:failures.length,nextAction:'Inspect assertion diagnostics: setup/host/helper faults are not RED. Use Exception for infrastructure; FluentAssertions only in actual tests. Fix defects; return verdict/detail after current checks.',
    causeCounts:Object.fromEntries(causeCounts),
    repairFailureCount:[...causeCounts].filter(([cause])=>!['not-implemented','fluent-assertion'].includes(cause)).reduce((n,[,count])=>n+count,0),failures:compactFailures,diagnostics,
    truncated:needingRepair.length>256
  }:undefined
  const rendered=JSON.stringify({...diagnostic(value,!testing),...(guardedTddTest&&value.classifier==='test_failure'?{frozenTestDefectPolicy:'If actual failure and source establish a concrete test or contract defect, return rework immediately for independent diagnosis; do not change frozen tests or distort production.'}:{}),...(value.sdkDiagnostics?.length?{sdkDiagnostics:value.sdkDiagnostics}:{}),...(value.buildDiagnosis?{buildDiagnosis:value.buildDiagnosis}:{}),...(value.compileErrors?.length?{compileErrors:value.compileErrors.slice(0,100)}:{}),...(observed?{observedTests:observed}:{}),...(a.frozenOracleFindings?{suspectedTestOracleDefects:a.frozenOracleFindings}:{}),...(a.greenCheckFailed?{handoffRequired:true,nextAction:'Stop edits and checks; report the infrastructure or evidence failure to Harness.'}:a.codingProgressStopped?{handoffRequired:true,nextAction:'Return rework now; Harness will independently classify actual GREEN failure. Do not change production to match a suspected incorrect test oracle.'}:{})})
  return rendered
}
