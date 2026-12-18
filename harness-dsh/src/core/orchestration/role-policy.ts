export const readTools=new Set(['read','read_image','glob','grep'])
// Read-only discovery must work before a task, even with an empty MCP allowlist.
export const discoveryTools=new Set(['mcp__knowledge__knowledge_capabilities'])
export const roles=['planning','coding','testing','refactoring','verification','reviewing']
export const validCodingMode=mode=>mode===undefined||['scaffold','implementation','repair'].includes(mode)
export const commandTool='harness_run_check'
export const redDiagnosticTool='harness_read_test_diagnostic'
// Authors need tool visibility before their first test check. Only the
// activation's own retained evidence can actually be read.
export const canReadRedDiagnostic=a=>!!a?.state&&(a.role==='testing'&&a.mode!=='RED-contract'||a.role==='coding'&&validCodingMode(a.mode)&&a.mode!=='scaffold'||a.role==='verification'&&['test-coverage','green-diagnosis'].includes(a.mode)&&a.redDiagnostics instanceof Map&&a.redDiagnostics.size>0)
// Expose only executable IDs to authors; the full
// internal contract remains unchanged for the independent host gates.
export function authorCheckCriteria(task,role,mode){
  return (task?.criteria??[]).filter(c=>mode==='scaffold'?c.kind==='build':role==='testing'?['build','test'].includes(c.kind):['build','test','file'].includes(c.kind))
}
export function testingTaskView(task,role='testing',mode=undefined){
  if(!task||!Array.isArray(task.criteria))return task
  const criteria=authorCheckCriteria(task,role,mode)
  return {...task,criteria,nonExecutableCriteria:task.criteria.filter(c=>!criteria.includes(c)).map(({id,...c})=>c)}
}
export const planTool='harness_validate_plan'
export const testingScopeTool='harness_register_testing_scope'
export const canRegisterTesting=a=>a?.role==='testing'&&!!a.state?.architecturePending&&!frozenTestEvidence(a.state)&&['RED','test and assess coverage'].includes(a.mode)
export const canExpandTesting=a=>a?.role==='testing'&&a.mode==='RED'&&!a.focusedRepair&&a.state?.registrationRequired&&!a.state.testingRepair&&!a.state.architecturePending&&!frozenTestEvidence(a.state)&&a.state.registrationBaseline?.comparable===true&&!a.registeringTesting&&!a.greenCheckRunning&&!a.state.testingScopeExpanded&&!a.state.autoTestingScope
export const testingScopeReady=a=>!a?.state?.registrationRequired||!!a.state.registrationBaseline&&(a.state.registrationBaseline.comparable||a.baselineCompileRepair===true)
export const readOnlyRole=(role,mode)=>['planning','verification','reviewing'].includes(role)||role==='testing'&&mode==='RED-contract'||role==='coding'&&!validCodingMode(mode)
export function readOnlyToolNames(definitions,trustedReads,allowCheck=false,allowWrite=false,localOnly=false,allowPlan=false,allowTestingScope=false,allowRedDiagnostic=false){return definitions.map(d=>d.name).filter(n=>readTools.has(n)||!localOnly&&(discoveryTools.has(n)||trustedReads.has(n))||(allowCheck&&n===commandTool)||(allowPlan&&n===planTool)||(allowTestingScope&&n===testingScopeTool)||(allowWrite&&['write','edit'].includes(n))||(allowRedDiagnostic&&n===redDiagnosticTool))}

export const canNavigateLsp=(a,trustedReads)=>trustedReads.has('lsp')&&!!a&&['planning','coding','reviewing','verification'].includes(a.role)&&a.mode!=='scaffold'&&!a.correcting&&!a.focusedRepair&&a.mode!=='plan-coverage'
export const planAuditToolAllowed=name=>['read','grep','glob','structured_output'].includes(name)

// Testing author checks are mandatory; only independent Host verification settles RED/GREEN and freezes inputs.
export const canCheck=a=>!!a?.state&&!(a.role==='testing'&&(a.state.architecturePending||a.registeringTesting||!testingScopeReady(a)))&&['coding','testing'].includes(a.role)&&!(a.role==='testing'&&a.mode==='RED-contract')&&!(a.role==='coding'&&!validCodingMode(a.mode))
// Count requests, including cache hits; mandatory host checks are independent.
export function reserveCodingCheck(assignment,kind){
  const checks=['coding','testing'].includes(assignment.role)&&assignment.state?assignment.state.task.criteria.filter(c=>['build','test'].includes(c.kind)):[]
  const adaptive=assignment.role==='testing'||assignment.role==='coding'&&['implementation','repair'].includes(assignment.mode)
  const totalLimit=assignment.mode==='scaffold'?2:adaptive?Math.max(24,checks.length*8):Math.max(8,checks.length*4)
  const testLimit=adaptive?12:Math.max(4,checks.filter(c=>c.kind==='test').length*4)
  if(assignment.codingProgressStopped||assignment.greenCheckFailed||assignment.greenCheckRunning||assignment.checkCalls>=totalLimit||kind==='test'&&assignment.testCalls>=testLimit)return false
  assignment.checkCalls++;if(kind==='test')assignment.testCalls++
  return true
}


// A later task must not edit an earlier task's frozen assigned or evaluated test inputs.
// Refactoring is a fresh role, never a general Coding write grant.
export function refactorInspectionIssue(paths,observed){
  if(!Array.isArray(paths)||!paths.length)return 'No authorized refactoring scope'
  const missing=paths.filter(p=>!observed?.has(p))
  return missing.length?'Read every assigned production source before declaring refactoring complete: '+JSON.stringify(missing).slice(0,3000):null
}
export function refactorWriteAuthorized(a,path){
  const permit=a?.run?.refactorPermit
  return !!(a?.role==='refactoring'&&a.mode==='refactor'&&a.state?.red?.valid&&permit?.state===a.state&&permit.red===a.state.red&&Array.isArray(a.writablePaths)&&a.writablePaths.includes(path)&&permit.paths.includes(path)&&a.observed?.has(path)&&/\.cs$/i.test(path))
}
// An independently accepted existing-behavior suite freezes its inputs, but
// never becomes a RED receipt or grants permission to implement production.
export const frozenTestEvidence=state=>state?.red?.valid?state.red:state?.satisfied?.kind==='already-satisfied'?state.satisfied:null
export function frozenTestPath(states,path,caseInsensitive=process.platform==='win32'){
  const key=p=>caseInsensitive?p.toLowerCase():p
  return [...states].some(state=>{const evidence=frozenTestEvidence(state);return !!evidence&&[...state.task.testFiles,...(state.task.sharedFiles??[]),...(evidence.testProject?.inputs??[])].some(p=>key(p)===key(path))})
}
export function frozenRegistrationInput(states,path,caseInsensitive=process.platform==='win32'){
  const key=p=>caseInsensitive?p.toLowerCase():p
  return [...states].some(state=>{
    const evidence=frozenTestEvidence(state)
    if(!evidence)return false
    const observed=(evidence.semanticCompilation?.observedInputs?.entries??[]).filter(e=>e.id.startsWith('workspace:')).map(e=>e.id.slice('workspace:'.length))
    return [...state.task.testFiles,...(evidence.testProject?.inputs??[]),...observed].some(p=>key(p)===key(path))
  })
}
export function formatHarnessSummary(result){
  const lines=['Harness: '+String(result.status??'unknown')]
  if(result.failedStage)lines.push('Failed stage: '+result.failedStage)
  if(result.failureClass)lines.push('Failure class: '+result.failureClass)
  if(result.reason)lines.push('Reason: '+result.reason)
  if(result.planningMetrics)lines.push('Planning: '+(result.planningMetrics.actualActivations??result.planningMetrics.activations??0)+' activations; '+(result.planningMetrics.formalRejected??0)+' formal / '+(result.planningMetrics.auditRejected??0)+' semantic rejections')
  if(result.planningDiagnostic?.code)lines.push('Planning diagnostic: '+result.planningDiagnostic.code+(result.planningDiagnostic.path?' at '+result.planningDiagnostic.path:''))
  if(Number.isFinite(result.fingerprint?.attempts))lines.push('Fingerprint checks: '+result.fingerprint.attempts+' (not recovery attempts)')
  if(Array.isArray(result.tasks))for(const task of result.tasks.filter(t=>t.satisfaction==='already-satisfied'))lines.push('Task '+task.id+': already-satisfied; independently verified existing behavior, no RED claimed')
  if(Array.isArray(result.recovery))for(const row of result.recovery)lines.push('Recovery '+row.taskId+': '+row.attempts+' attempts; '+row.restarts+' agent restarts; '+row.tokens+' accounted tokens')
  return lines.join('\n')
}

