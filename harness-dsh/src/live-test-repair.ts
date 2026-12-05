// Host-only authorization for pragmatic recovery. The original RED remains historical evidence.
export const liveTestRepairMode='GREEN-test-repair'
export const liveTestReviewMode='test-repair-review'
export function diagnosedRepairPaths(state,states,review,caseInsensitive=process.platform==='win32'){
  const d=review?.structured,task=state?.task,red=state?.red
  if(!red?.valid||!task||d?.classification!=='test-defect'||!review.producer?.agentId||!review.producer?.sessionId)return []
  const paths=d.repairPaths??d.paths?.filter(p=>task.testFiles.includes(p))??[]
  if(!Array.isArray(paths)||!paths.length||paths.length>4||paths.some(p=>typeof p!=='string'))return []
  const key=p=>caseInsensitive?p.toLowerCase():p
  if(new Set(paths.map(key)).size!==paths.length)return []
  const all=[...states]
  for(const p of paths){
    if(!task.testFiles.includes(p)||!/\.cs$/i.test(p)||task.codingFiles.some(x=>key(x)===key(p))||!d.paths?.includes(p)||!review.observedPaths?.includes(p))return []
    if(all.some(s=>s!==state&&s.red?.valid&&[...s.task.testFiles,...(s.task.sharedFiles??[]),...(s.red.testProject?.inputs??[])].some(x=>key(x)===key(p))))return []
  }
  return [...paths]
}
export function liveRepairAuthorized(a,path){
  const permit=a?.run?.liveTestRepair
  return !!permit&&permit.active===true&&a.role==='testing'&&a.mode===liveTestRepairMode&&a.state===permit.state&&a.liveRepair===permit&&a.state.red===permit.red&&(path===undefined||permit.paths.includes(path))
}
export function repairedInventoryIssue(before,after,identity){
  const old=before?.results,newRows=after?.results
  if(before?.classifier!=='test_failure'||!Array.isArray(old)||!old.length||!Array.isArray(newRows)||newRows.length!==old.length||after.classifier!=='test_pass'||after.outcome!=='pass'||after.failed!==0||after.passed!==newRows.length||newRows.some(r=>r.outcome!=='Passed'))return 'Repair must execute the complete previous GREEN inventory and pass every case.'
  const a=old.map(identity).sort(),b=newRows.map(identity).sort()
  if(new Set(a).size!==a.length||JSON.stringify(a)!==JSON.stringify(b))return 'Test identities or case counts changed during repair.'
  return null
}
