// All scope additions derive from the approved architecture and trusted
// observations. These helpers grant no permissions on their own.
export function missingScaffoldPaths(task,exists,tracked){
  if(!task?.tdd)return []
  const result=[]
  for(const p of task.codingFiles){
    if(!/\.(?:cs|csproj)$/i.test(p)||exists(p))continue
    if(tracked(p))throw Error('Planned scaffold file is tracked but deleted; preserve user deletion and request a new plan: '+p)
    result.push(p)
  }
  return result
}
export function missingScaffoldTypeRoute(task,errors,readLine,isMissing){
  if(!task?.tdd||!Array.isArray(errors)||!errors.length)return null
  const planned=[task.objective,task.context,...(task.requirements??[]).flatMap(r=>[r.quote,r.description])].filter(Boolean).join('\n')
  const paths=new Set()
  for(const error of errors){
    if(error.code!=='CS0246'||!task.testFiles.includes(error.path))return null
    const symbol=/'([A-Za-z_]\w*)' could not be found/.exec(error.message??'')?.[1]
    if(!symbol||!new RegExp('\\b'+symbol+'\\b').test(planned)||!new RegExp('\\b'+symbol+'\\b').test(readLine(error.path,error.line)??''))return null
    const candidates=task.codingFiles.filter(p=>p.split('/').at(-1)===symbol+'.cs'&&isMissing(p))
    if(candidates.length!==1)return null
    paths.add(candidates[0])
  }
  return {owner:'coding',paths:[...paths],reason:'Compiler and approved architecture establish missing production type declaration(s): '+[...paths].join(', ')}
}
export function conflictScope(task,proposal,hints,inspect){
  if(!Array.isArray(proposal?.testFiles))return {proposal,findings:[]}
  const selected=hints.find(h=>h.project===proposal.testTarget)
  if(!selected)return {proposal,findings:[]}
  const findings=selected.sources.flatMap(path=>inspect(path).map(f=>({path,...f})))
  const paths=[...new Set(findings.map(f=>f.path))]
  return {proposal:{...proposal,testFiles:[...new Set([...proposal.testFiles,...paths])]},findings}
}
export function scopeExpansionIssue(task,proposal,allowed){
  if(!task||!proposal||proposal.verdict!=='pass'||!Array.isArray(proposal.testFiles)||!Array.isArray(proposal.buildTargets))return 'Submit the complete current scope and additional exact test sources.'
  const target=task.criteria.find(c=>c.kind==='test')?.target
  const builds=task.criteria.filter(c=>c.kind==='build').map(c=>c.target)
  if(proposal.testTarget!==target||JSON.stringify(proposal.buildTargets)!==JSON.stringify(builds)||proposal.testFramework!==undefined&&proposal.testFramework!==task.testFramework)return 'Do not change the selected project, framework or build checks.'
  if(task.testFiles.some(p=>!proposal.testFiles.includes(p)))return 'Existing test sources cannot be removed from scope.'
  const additions=proposal.testFiles.filter(p=>!task.testFiles.includes(p))
  if(!additions.length||additions.some(p=>!allowed.includes(p)))return 'Only host-confirmed conflicting existing test sources may be added.'
  return null
}

export function plannedScaffoldClassIssue(task,path,apis){
  const name=path.split('/').at(-1).replace(/\.cs$/i,'')
  if(!/^[A-Za-z_]\w*$/.test(name))return null
  const text=[task.objective,task.context,...(task.requirements??[]).map(r=>r.description)].filter(Boolean).join('\n')
  if(!new RegExp('\\b(?:class|record)\\s+'+name+'\\b').test(text))return null
  const candidates=apis.filter(a=>a.type===name)
  if(candidates.length===1&&candidates[0].access==='public')return null
  return {path,kind:'planned-scaffold-type',reason:'Explicit planned type '+name+' is missing or not public in its assigned scaffold file',repairable:true}
}
