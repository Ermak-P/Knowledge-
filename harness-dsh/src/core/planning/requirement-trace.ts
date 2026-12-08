import {PlanScopeError} from './planning-boundary.ts'

export const compactPlanReviewSchema={type:'object',properties:{verdict:{type:'string',enum:['pass','rework','blocked']},findings:{type:'array',items:{type:'object',properties:{taskId:{type:'string'},requirementId:{type:'string'},detail:{type:'string'}},required:['detail'],additionalProperties:false}}},required:['verdict','findings'],additionalProperties:false}
export function planReviewProtocolIssue(plan,output){
  if(!output||typeof output!=='object'||Array.isArray(output)||Object.keys(output).some(k=>!['verdict','findings'].includes(k))||!['pass','rework','blocked'].includes(output.verdict)||!Array.isArray(output.findings)||output.findings.length>32)return 'Use only verdict and findings in the review response.'
  if(output.verdict==='pass'?output.findings.length!==0:output.findings.length===0)return 'pass requires no findings; rework/blocked require concrete findings.'
  const keys=new Set()
  for(const row of output.findings){
    if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).some(k=>!['taskId','requirementId','detail'].includes(k))||typeof row.detail!=='string'||!row.detail.trim()||row.detail.length>2000)return 'Each finding needs a concrete bounded detail and optional existing task/requirement IDs.'
    const task=row.taskId===undefined?null:plan.find(t=>t.id===row.taskId)
    if(row.taskId!==undefined&&!task||row.requirementId!==undefined&&(!task||!task.requirements?.some(req=>req.id===row.requirementId)))return 'Finding references an unknown task or requirement; use a global finding when a requirement is missing.'
    const key=JSON.stringify([row.taskId??null,row.requirementId??null,row.detail.trim()]);if(keys.has(key))return 'Duplicate review finding.';keys.add(key)
  }
  return null
}
export function acceptCompactPlanReview(plan,output){
  const issue=planReviewProtocolIssue(plan,output)
  if(issue)throw Error('Plan review protocol failed: '+issue)
  const detail=output.findings.map(f=>[f.taskId,f.requirementId,f.detail].filter(Boolean).join(' / ')).join('\n').slice(0,8000)
  if(output.verdict==='blocked')throw Error('Plan review blocked: '+detail)
  if(output.verdict==='rework')throw new PlanScopeError('PLAN_REQUIREMENTS_COVERAGE at tasks: '+detail,'PLAN_REQUIREMENTS_COVERAGE','tasks')
  return plan
}
