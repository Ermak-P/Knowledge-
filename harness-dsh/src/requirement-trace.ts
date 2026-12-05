import {PlanScopeError} from './planning-boundary.ts'

// Independent semantic audit supplies exact request excerpts. The host checks
// identities and linkage, not the meaning of natural-language requirements.
export const planCoverageSchema={
  type:'object',properties:{
    verdict:{type:'string',enum:['pass','rework','blocked']},detail:{type:'string'},
    requirements:{type:'array',items:{type:'object',properties:{
      quote:{type:'string'},kind:{type:'string',enum:['behavior','structural']},
      criteria:{type:'array',items:{type:'object',properties:{taskId:{type:'string'},criterionId:{type:'string'}},required:['taskId','criterionId'],additionalProperties:false}}
    },required:['quote','kind','criteria'],additionalProperties:false}}
  },required:['verdict','detail','requirements'],additionalProperties:false
}
export function requirementTrace(request,plan,audit){
  const fail=detail=>{throw new PlanScopeError('PLAN_REQUIREMENTS_COVERAGE at tasks: '+String(detail).slice(0,2500),'PLAN_REQUIREMENTS_COVERAGE','tasks')}
  if(!audit||typeof audit.detail!=='string'||!audit.detail.trim()||audit.verdict!=='pass')fail(audit?.detail??'independent plan audit unavailable')
  if(!Array.isArray(audit.requirements)||!audit.requirements.length||audit.requirements.length>128)fail('missing or excessive requirement inventory')
  const tasks=new Map(plan.map(t=>[t.id,t])),mapped=new Map(),seen=new Set()
  for(const row of audit.requirements){
    if(typeof row?.quote!=='string'||!row.quote.trim()||row.quote.length>4000||!request.includes(row.quote)||seen.has(row.quote)||!['behavior','structural'].includes(row.kind))fail('invalid, duplicate or non-verbatim requirement excerpt')
    seen.add(row.quote)
    if(!Array.isArray(row.criteria)||!row.criteria.length||row.criteria.length>128)fail('unmapped requirement: '+row.quote)
    const links=new Set(),perTask=new Map()
    let observable=false
    for(const ref of row.criteria){
      const task=tasks.get(ref?.taskId),criterion=task?.criteria.find(c=>c.id===ref?.criterionId),key=JSON.stringify([ref?.taskId,ref?.criterionId])
      if(!criterion||links.has(key))fail('unknown or duplicate criterion reference for '+row.quote)
      links.add(key)
      if(!perTask.has(task.id))perTask.set(task.id,[])
      perTask.get(task.id).push(criterion.id)
      if(criterion.kind==='review'&&criterion.coverage!=='structural'||!task.tdd&&criterion.kind==='test')observable=true
    }
    if(row.kind==='behavior'&&!observable)fail('behavior has no explicit observable acceptance criterion: '+row.quote)
    for(const [id,criterionIds] of perTask){
      if(!mapped.has(id))mapped.set(id,[])
      mapped.get(id).push({quote:row.quote,kind:row.kind,criterionIds})
    }
  }
  for(const task of plan)if(!mapped.has(task.id))fail('task is not linked to any user requirement: '+task.id)
  return plan.map(task=>({...task,requirements:mapped.get(task.id)}))
}
