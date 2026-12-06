import {PlanScopeError} from '../planning-boundary.ts'

export const planCoverageSchema={
  type:'object',properties:{
    verdict:{type:'string',enum:['pass','rework','blocked']},detail:{type:'string'},
    assessments:{type:'array',items:{type:'object',properties:{taskId:{type:'string'},requirementId:{type:'string'},verdict:{type:'string',enum:['pass','rework','blocked']},detail:{type:'string'}},required:['taskId','requirementId','verdict','detail'],additionalProperties:false}},
    requirements:{type:'array',items:{type:'object',properties:{
      quote:{type:'string'},kind:{type:'string',enum:['behavior','structural']},
      criteria:{type:'array',items:{type:'object',properties:{taskId:{type:'string'},criterionId:{type:'string'}},required:['taskId','criterionId'],additionalProperties:false}}
    },required:['quote','kind','criteria'],additionalProperties:false}}
  },required:['verdict','detail'],additionalProperties:false
}
export function requirementTrace(request,plan,audit){
  const fail=detail=>{throw new PlanScopeError('PLAN_REQUIREMENTS_COVERAGE at tasks: '+String(detail).slice(0,2500),'PLAN_REQUIREMENTS_COVERAGE','tasks')}
  if(!audit||typeof audit.detail!=='string'||!audit.detail.trim()||audit.verdict!=='pass')fail(audit?.detail??'independent plan audit unavailable')
  if(audit.assessments!==undefined){
    if(audit.requirements!==undefined)fail('audit must use one assessment format, not duplicate the plan')
    const expected=new Map(plan.flatMap(task=>(task.requirements??[]).map(req=>[JSON.stringify([task.id,req.id]),req])))
    if(!expected.size||!Array.isArray(audit.assessments)||audit.assessments.length!==expected.size)fail('audit omitted or duplicated declared requirement assessments')
    const seen=new Set()
    for(const row of audit.assessments){
      const key=JSON.stringify([row?.taskId,row?.requirementId]),req=expected.get(key)
      if(!req||seen.has(key))fail('unknown or duplicate requirement assessment: '+key)
      if(row.verdict!=='pass'||typeof row.detail!=='string'||!row.detail.trim()||row.detail.length>2000)fail('requirement assessment did not pass: '+key)
      if(!request.includes(req.quote))fail('requirement quote not present in request: '+key)
      seen.add(key)
    }
    return plan
  }
  // Legacy review shape retained for existing fixtures and clients; the live
  // reviewer uses assessments and does not reconstruct the author plan.
  if(!Array.isArray(audit.requirements)||!audit.requirements.length||audit.requirements.length>128)fail('missing or excessive requirement inventory')
  const tasks=new Map(plan.map(t=>[t.id,t])),observed=new Map(),seen=new Set(),legacy=new Map()
  const declared=plan.every(t=>Array.isArray(t.requirements)&&t.requirements.length)
  for(const row of audit.requirements){
    if(typeof row?.quote!=='string'||!row.quote.trim()||row.quote.length>4000||!request.includes(row.quote)||seen.has(row.quote)||!['behavior','structural'].includes(row.kind))fail('invalid, duplicate or non-verbatim requirement excerpt')
    seen.add(row.quote)
    if(!Array.isArray(row.criteria)||!row.criteria.length||row.criteria.length>128)fail('unmapped requirement: '+row.quote)
    const links=new Set(),perTask=new Map()
    for(const ref of row.criteria){
      const task=tasks.get(ref?.taskId),criterion=task?.criteria.find(c=>c.id===ref?.criterionId),key=JSON.stringify([ref?.taskId,ref?.criterionId])
      if(!criterion||links.has(key))fail('unknown or duplicate criterion reference for '+row.quote)
      links.add(key)
      if(!perTask.has(task.id))perTask.set(task.id,[])
      perTask.get(task.id).push(criterion.id)
    }
    for(const [taskId,criterionIds] of perTask){
      const task=tasks.get(taskId),checks=task.criteria.filter(c=>criterionIds.includes(c.id))
      if(row.kind==='behavior'&&!checks.some(c=>c.kind==='test'||!task.tdd&&c.kind==='review'))fail('behavior requires an executable test check or non-TDD semantic review: '+row.quote)
      if(row.kind==='structural'&&!checks.some(c=>['build','file','review'].includes(c.kind)))fail('structural requirement requires a relevant structural check: '+row.quote)
      if(declared){
        const candidates=task.requirements.filter(req=>req.quote===row.quote&&req.kind===row.kind)
        if(candidates.length!==1)fail('audit found a missing or ambiguous planned requirement: '+row.quote)
        const req=candidates[0],expected=task.criteria.filter(c=>c.covers?.includes(req.id)).map(c=>c.id).sort()
        if(JSON.stringify([...criterionIds].sort())!==JSON.stringify(expected))fail('audit links differ from declared check links: '+taskId+'/'+req.id)
        observed.set(taskId+'\0'+req.id,true)
      }else{
        const rows=legacy.get(taskId)??[]
        rows.push({id:'R'+(rows.length+1),quote:row.quote,description:row.quote,kind:row.kind,criterionIds})
        legacy.set(taskId,rows)
      }
    }
  }
  if(declared){
    for(const task of plan)for(const req of task.requirements)if(!observed.has(task.id+'\0'+req.id))fail('audit omitted declared requirement: '+task.id+'/'+req.id+' '+req.quote)
    return plan
  }
  // Compatibility for direct consumers of the old audit function only.
  // Live Planning is required to declare the inventory before the audit.
  for(const task of plan)if(!legacy.has(task.id))fail('task is not linked to any user requirement: '+task.id)
  return plan.map(task=>{
    const rows=legacy.get(task.id)
    return {...task,requirements:rows.map(({criterionIds,...req})=>req),criteria:task.criteria.map(c=>{const covers=rows.filter(row=>row.criterionIds.includes(c.id)).map(row=>row.id);return covers.length?{...c,covers}:c})}
  })
}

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
