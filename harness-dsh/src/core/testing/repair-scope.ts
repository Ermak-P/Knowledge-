import {frozenTestEvidence} from '../orchestration/role-policy.ts'
// Scope validation for a diagnostic proposal. Never grants write authority.
export function diagnosedRepairPaths(state,states,review,caseInsensitive=process.platform==='win32'){
  const d=review?.structured
  if(d?.classification!=='test-defect')return []
  const paths=d.repairPaths??d.paths?.filter(p=>state?.task?.testFiles.includes(p))??[]
  if(!Array.isArray(paths)||paths.some(p=>!d.paths?.includes(p)))return []
  return observedRepairPaths(state,states,review,paths,caseInsensitive)
}
export function observedRepairPaths(state,states,review,paths,caseInsensitive=process.platform==='win32',regression=false){
  const task=state?.task,red=regression?frozenTestEvidence(state):state?.red?.valid?state.red:null
  if(!red||!task||!review?.producer?.agentId||!review.producer?.sessionId)return []
  if(!Array.isArray(paths)||!paths.length||paths.length>4||paths.some(p=>typeof p!=='string'))return []
  const key=p=>caseInsensitive?p.toLowerCase():p
  if(new Set(paths.map(key)).size!==paths.length)return []
  const all=[...states]
  for(const p of paths){
    if(!task.testFiles.includes(p)||!/\.cs$/i.test(p)||task.codingFiles.some(x=>key(x)===key(p))||!review.observedPaths?.includes(p))return []
    if(all.some(s=>s!==state&&frozenTestEvidence(s)&&([...s.task.testFiles,...(s.task.sharedFiles??[])].some(x=>key(x)===key(p))||(!regression||frozenTestEvidence(s).semanticCompilation?.compilerProvenance)&&(frozenTestEvidence(s).testProject?.inputs??[]).some(x=>key(x)===key(p)))))return []
  }
  return [...paths]
}

// A final reviewer may name production files owned by another accepted task.
// This grants no writes itself; the Host binds the exact observed scope to re-RED.
export function observedProductionRepairPaths(tasks,paths,observedPaths,caseInsensitive=process.platform==='win32'){
  const key=p=>caseInsensitive?p.toLowerCase():p
  if(!Array.isArray(paths)||!paths.length||paths.length>16||paths.some(p=>typeof p!=='string'||!/\.cs$/i.test(p))||new Set(paths.map(key)).size!==paths.length)return []
  const all=[...tasks]
  return paths.every(p=>observedPaths?.includes(p)&&all.some(t=>t.codingFiles.includes(p))&&!all.some(t=>[...t.testFiles,...(t.sharedFiles??[])].some(x=>key(x)===key(p))))?[...paths]:[]
}
