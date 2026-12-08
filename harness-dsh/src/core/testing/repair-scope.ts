// Scope validation for a diagnostic proposal. Never grants write authority.
export function diagnosedRepairPaths(state,states,review,caseInsensitive=process.platform==='win32'){
  const d=review?.structured
  if(d?.classification!=='test-defect')return []
  const paths=d.repairPaths??d.paths?.filter(p=>state?.task?.testFiles.includes(p))??[]
  if(!Array.isArray(paths)||paths.some(p=>!d.paths?.includes(p)))return []
  return observedRepairPaths(state,states,review,paths,caseInsensitive)
}
export function observedRepairPaths(state,states,review,paths,caseInsensitive=process.platform==='win32'){
  const task=state?.task,red=state?.red
  if(!red?.valid||!task||!review?.producer?.agentId||!review.producer?.sessionId)return []
  if(!Array.isArray(paths)||!paths.length||paths.length>4||paths.some(p=>typeof p!=='string'))return []
  const key=p=>caseInsensitive?p.toLowerCase():p
  if(new Set(paths.map(key)).size!==paths.length)return []
  const all=[...states]
  for(const p of paths){
    if(!task.testFiles.includes(p)||!/\.cs$/i.test(p)||task.codingFiles.some(x=>key(x)===key(p))||!review.observedPaths?.includes(p))return []
    if(all.some(s=>s!==state&&s.red?.valid&&[...s.task.testFiles,...(s.task.sharedFiles??[]),...(s.red.testProject?.inputs??[])].some(x=>key(x)===key(p))))return []
  }
  return [...paths]
}
