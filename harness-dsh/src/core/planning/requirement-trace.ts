import {PlanScopeError} from './planning-boundary.ts'

export const compactPlanReviewSchema={type:'object',properties:{verdict:{type:'string',enum:['pass','rework','blocked']},findings:{type:'array',items:{type:'object',properties:{taskId:{type:'string'},requirementId:{type:'string'},detail:{type:'string'}},required:['detail'],additionalProperties:false}}},required:['verdict','findings'],additionalProperties:false}
export function planReviewProtocolIssue(plan,output){
  if(!output||typeof output!=='object'||Array.isArray(output)||Object.keys(output).some(k=>!['verdict','findings'].includes(k))||!['pass','rework','blocked'].includes(output.verdict)||!Array.isArray(output.findings)||output.findings.length>32)return 'Use only verdict and findings in the review response.'
  if(output.verdict==='pass'?output.findings.length!==0:output.findings.length===0)return 'pass requires no findings; rework/blocked require concrete findings.'
  const keys=new Set()
  for(const row of output.findings){
    if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(k=>!['taskId','requirementId','detail'].includes(k))||typeof row.detail!=='string'||!row.detail.trim())return 'Each finding needs a concrete nonempty detail and optional existing task/requirement IDs.'
    const task=row.taskId===undefined?null:plan.find(t=>t.id===row.taskId)
    if(row.taskId!==undefined&&!task||row.requirementId!==undefined&&(!task||!task.requirements?.some(req=>req.id===row.requirementId)))return 'Finding references an unknown task or requirement; use a global finding when a requirement is missing.'
    const key=JSON.stringify([row.taskId??null,row.requirementId??null,row.detail.trim()]);if(keys.has(key))return 'Duplicate review finding.';keys.add(key)
  }
  return null
}
export function acceptCompactPlanReview(plan,output,requiredPaths=[],observedPaths=[]){
  const issue=planReviewProtocolIssue(plan,output)
  if(issue)throw Error('Plan review protocol failed: '+issue)
  const detail=output.findings.map(f=>[f.taskId,f.requirementId,f.detail].filter(Boolean).join(' / ')).join('\n')
  if(output.verdict==='blocked')throw Error('Plan review blocked: '+detail)
  const missing=planAuditReadIssue(requiredPaths,output.verdict,observedPaths)
  if(missing)throw Error('Plan review evidence unavailable: '+missing)
  if(output.verdict==='rework')throw new PlanScopeError('PLAN_REQUIREMENTS_COVERAGE at tasks: '+detail,'PLAN_REQUIREMENTS_COVERAGE','tasks')
  return plan
}

// Existing sources are advisory until the independent read-only audit.
// In particular, overlapping C# files do not prove duplicate behavior:
// a legitimate later increment can extend an earlier implementation.
export function planAuditScope(plan,existingTestHints,exists){
  const key=p=>p.toLowerCase()
  const hints=plan.map(task=>existingTestHints(task))
  const scopes=[],required=new Set(),projects=new Map()
  for(let i=0;i<plan.length;i++)for(let j=i+1;j<plan.length;j++){
    const earlier=plan[i],later=plan[j]
    if(!earlier.tdd||!later.tdd)continue
    const future=new Set(later.codingFiles.filter(p=>/\.cs$/i.test(p)).map(key))
    const paths=earlier.codingFiles.filter(p=>future.has(key(p)))
    // Target the actual high-risk shape: the earlier increment already owns
    // the entire later C# scope. Do not burden ordinary partial overlaps.
    if(!paths.length||paths.length!==future.size)continue
    const shared=hints[i].filter(h=>hints[j].some(n=>key(n.project)===key(h.project)))
    for(const hint of shared){
      const sources=[...new Set([...hint.sources,...hints[j].filter(n=>key(n.project)===key(hint.project)).flatMap(n=>n.sources)])]
      if(!sources.length)continue
      const existing=paths.filter(exists)
      if(!existing.length)continue
      scopes.push({earlierTask:earlier.id,laterTask:later.id,project:hint.project,sharedProductionPaths:existing})
      projects.set(hint.project,[...new Set([...(projects.get(hint.project)??[]),...sources])])
      for(const path of [...existing,...sources])required.add(path)
    }
  }
  return scopes.length?{sharedDeliveryScopes:scopes,existingTestSources:[...projects].map(([project,sources])=>({project,sources})),requiredPlanReads:[...required]}:{}
}
export function planAuditReadIssue(requiredPaths,verdict,observedPaths){
  if(verdict!=='pass'||!requiredPaths?.length)return null
  const observed=new Set(observedPaths??[])
  const missing=requiredPaths.filter(p=>!observed.has(p))
  return missing.length?'Read existing test and shared production evidence before approving these TDD increments: '+JSON.stringify(missing).slice(0,3000):null
}
