// Recover only from immutable direct user events and matching native Host
// tool results in the SAME session. Never reconstruct requirements from a
// model message, a diagnostic string, or a previous agent summary.
export const isResumeRequest=request=>typeof request==='string'&&(/^\s*(?:RESUME|continue|продолжи|продолжить)[.!]?\s*$/iu.test(request)||/^\s*Continue the previously interrupted\b[\s\S]*\bPreserve the original requirements\b/i.test(request))
const userText=e=>e?.type==='user/message'&&e.data?.source?.kind==='user'?e.data.content?.filter(b=>b.type==='text').map(b=>b.text).join('\n'):undefined
export function recoverOriginalRequest(events,currentSeq,sessionId){
  const calls=new Map(),runs=[]
  let user,turn
  for(const e of events){
    if(!Number.isSafeInteger(e.seq)||e.seq>=currentSeq)continue
    if(e.type==='turn/start'){turn=e.data?.turn;user=undefined}
    const request=userText(e)
    if(request?.trim())user={request,seq:e.seq}
    if(e.type==='tool/call'&&e.data?.name==='harness_run'){
      // Retain incomplete and untrusted attempts as barriers. A restored or
      // compacted session must not fall back to an unrelated older blocked run.
      const call={user:e.data.turn===turn?user:undefined,turn:e.data.turn,seq:e.seq,result:undefined}
      runs.push(call)
      if(typeof e.data.callId==='string')calls.set(e.data.callId,call)
    }
    if(e.type!=='tool/result')continue
    const m=e.data?.message,call=calls.get(m?.toolCallId)
    if(!call||!call.user||call.turn!==e.data.turn||call.seq>=e.seq||m?.source?.kind!=='tool'||m.source.callId!==m.toolCallId)continue
    calls.delete(m.toolCallId)
    try{
      const result=JSON.parse(m.content.filter(b=>b.type==='text').map(b=>b.text).join('\n'))
      if(typeof result?.status==='string')call.result=result
    }catch{}
  }
  const latest=runs.at(-1)
  if(latest&&(!latest.user||!latest.result))return {reason:'Latest Harness run has no verified terminal result or direct user request. Submit the full original task instead.'}
  if(!latest||latest.result.status!=='blocked')return {reason:'No previous blocked Harness run in this session. Submit the full original task instead.'}
  let i=runs.length-1
  while(i>0&&isResumeRequest(runs[i].user.request)){
    if(runs[i-1].result?.status!=='blocked')return {reason:'Resume history crosses a non-blocked run; submit the full original task instead.'}
    i--
  }
  const original=runs[i]
  if(isResumeRequest(original.user.request))return {reason:'Original direct user request not available; submit it again in full.'}
  const {request,seq}=original.user
  // A previously accepted architecture is a contract, not evidence of current
  // workspace state. Revalidate it, acquire a new snapshot and rerun all checks.
  // A proven cross-task RED conflict invalidates the saved architecture.
  // On an explicit RESUME replan from the original request and current
  // workspace, never silently mutate a previously approved plan in-place.
  const conflict=runs.slice(i).findLast(r=>r.result?.failureClass==='invalid-plan-scope'&&/^(?:Error: )?TDD baseline unavailable: Existing RED crosses task boundary:/.test(r.result.reason??''))
  const plan=!conflict&&original.result.failedStage!=='planning'&&original.result.runtimeOptions?.requirementAudit===true&&Array.isArray(original.result.plan)&&original.result.plan.length&&original.result.plan.every(t=>t.architectureOnly===true&&t.requirements?.length&&t.requirements.every(r=>typeof r.quote==='string'&&request.includes(r.quote)))?original.result.plan:undefined
  return {request,basis:[{kind:'user-message',eventRef:sessionId+':'+seq,seq,text:request}],plan:plan||undefined,...(conflict?{planConflict:conflict.result.reason}:{}),originalSeq:seq,previousRunId:latest.result.runId}
}
// No guessing across unrelated directories or project boundaries. Candidates
// are hints until the normal host scope validator authorizes them.
export function existingTestSourceHints(task,projectPaths,files,isSafe){
  const lower=p=>p.toLowerCase()
  const within=(p,dir)=>lower(p).startsWith(lower(dir)+'/')
  const dir=p=>p.split('/').slice(0,-1).join('/')
  const result=[]
  for(const project of projectPaths.filter(p=>task.testRoots.some(root=>within(p,root)))){
    const root=dir(project)
    if(!root||projectPaths.some(p=>p!==project&&(within(p,root)||within(project,dir(p))&&dir(p)===root)))continue
    const sources=files.filter(p=>/\.cs$/i.test(p)&&within(p,root)&&!task.codingFiles.some(c=>lower(c)===lower(p))&&isSafe(p)).sort()
    if(sources.length&&sources.length<=100)result.push({project,sources})
  }
  return result.slice(0,16)
}
// Count repeated diagnosed defects even when other fields or calls change.
export function createScopeRejectionTracker({sameLimit=3,totalLimit=8}={}){
  let total=0
  const counts=new Map()
  return {reject(diagnostics){
    total++
    const keys=[...new Set((diagnostics??[]).map(d=>JSON.stringify([d.code,d.path,d.reason])))]
    let repeated=0
    for(const k of keys){const n=(counts.get(k)??0)+1;counts.set(k,n);repeated=Math.max(repeated,n)}
    return {total,repeated,remaining:Math.max(0,totalLimit-total),exhausted:repeated>=sameLimit||total>=totalLimit}
  }}
}
