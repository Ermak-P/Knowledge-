// Passive, bounded, display-only diagnostics. Never confer repair authority.
const rows=v=>Array.isArray(v)?v:[]
export function diagnosticText(v,n=2000){
  if(typeof v!=='string')return ''
  const s=v.replace(/\b(authorization|api[-_ ]?key|access[-_ ]?token|password|secret)\s*[:=]\s*(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,'$1=[скрыто]')
    .replace(/(https?:\/\/)[^\/\s@]+:[^\/\s@]+@/gi,'$1[скрыто]@')
  return s.length>n?s.slice(0,n)+' … [сокращено]':s
}
const number=v=>Number.isFinite(v)?v:undefined
const fields=(v,keys)=>Object.fromEntries(keys.flatMap(k=>typeof v?.[k]==='string'?[[k,diagnosticText(v[k],2000)]]:Number.isFinite(v?.[k])||typeof v?.[k]==='boolean'?[[k,v[k]]]:[]))
const list=(v,n,keys)=>rows(v).slice(0,n).map(x=>fields(x,keys))
export function diagnosticCheck(v){
  if(!v||typeof v!=='object')return undefined
  const failures=list(v.failures,12,['name','message','exceptionType','path','line'])
  const compileErrors=list(v.compileErrors,12,['code','path','line','column','message'])
  const sdkDiagnostics=list(v.sdkDiagnostics,6,['code','path','line','message'])
  return {...fields(v,['kind','classifier','outcome','status','summary','reason','source','exitCode','passed','failed','skipped','reused','cleanupIncomplete','repeats','recoveryProgress']),failures,compileErrors,sdkDiagnostics,
    omittedFailures:Math.max(0,(number(v.failed)??rows(v.failures).length)-failures.length,number(v.omitted)??0),
    omittedCompileErrors:Math.max(0,rows(v.compileErrors).length-compileErrors.length),
    ...(v.independentDiagnosis?{independentDiagnosis:fields(v.independentDiagnosis,['classification','detail','reason','repairPath'])}:{}),
    ...(v.buildDiagnosis?{buildDiagnosis:typeof v.buildDiagnosis==='string'?diagnosticText(v.buildDiagnosis):fields(v.buildDiagnosis,['classification','reason','detail','summary','code','kind'])}:{})}
}
export function terminalDiagnostic(result,reason,status){
  const v=result??{}
  return {status,...fields(v,['failedStage','failureClass','retrySafe','retryRequiresNewUserTurn','recommendedAction']),reason:diagnosticText(reason,8000),
    ...(v.lastFailure?{lastFailure:diagnosticCheck(v.lastFailure)}:{}),
    planningDiagnostics:list(v.planningMetrics?.diagnostics??(v.planningDiagnostic?[v.planningDiagnostic]:[]),12,['code','path','reason','detail']),
    planningMetrics:fields(v.planningMetrics,['actualActivations','restarts','selfChecks','rejectedSelfChecks','reviewProtocolRejected','rejectedSubmissions']),
    recovery:rows(v.recovery).slice(0,12).map(x=>({...fields(x,['taskId','attempts','restarts','additionalDiagnoses','transientRetries','tokens','unknownUsage','elapsedMs','recoveryPhase']),history:list(x.history,12,['kind','errors','progress'])})),
    ...(v.fingerprint?{fingerprint:{...fields(v.fingerprint,['strategy','attempts','totalMs','lastWorkspaceDifference']),lastFailure:fields(v.fingerprint.lastFailure,['stage','operation','reason','totalMs','budgetMs','retryableTimeout'])}}:{}),
    ...(v.rollback?{rollback:fields(v.rollback,['status','reason'])}:{})}
}
export function diagnosticEvent(v){
  const event={...fields(v,['kind','phase','taskId','agentId','sessionId','callId','tool','code','criterion','detail','type','status','role'])}
  if(v?.check)event.check=diagnosticCheck(v.check)
  if(Array.isArray(v?.diagnostics))event.diagnostics=list(v.diagnostics,10,['code','path','reason','detail'])
  // Bound the entire record, not just individual fields. Preserve the check
  // identity, counts and explicitly report omissions instead of slicing JSON.
  while(JSON.stringify(event).length>10000){
    const c=event.check
    if(c?.failures.length){c.failures.pop();c.omittedFailures++;continue}
    if(c?.compileErrors.length){c.compileErrors.pop();c.omittedCompileErrors++;continue}
    if(c?.sdkDiagnostics.length){c.sdkDiagnostics.pop();continue}
    if(event.diagnostics?.length){event.diagnostics.pop();event.omittedDiagnostics=(event.omittedDiagnostics??0)+1;continue}
    break
  }
  return event
}
