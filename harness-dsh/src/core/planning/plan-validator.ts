import {normalizePlanPath,validateQuestions,PlanScopeError,PlanValidationError,planningDiagnostic,uniqueCriterionIds} from './planning-boundary.ts'

export function freeze(value){if(value&&typeof value==='object'&&!Object.isFrozen(value)){for(const v of Object.values(value))freeze(v);Object.freeze(value)}return value}
const nonblank=(v,max=8000)=>typeof v==='string'&&v.trim().length>0&&v.length<=max
const validId=v=>nonblank(v,48)&&/^[a-zA-Z0-9_-]+$/.test(v)
export function planError(diagnostics){
  const first=diagnostics[0]??{code:'PLAN_SCOPE',path:'tasks',reason:'invalid plan'}
  const error=new PlanScopeError(diagnostics.map(d=>d.reason.startsWith(d.code+' at ')?d.reason:d.code+' at '+(d.path??'tasks')+': '+d.reason).join('\n'),first.code,first.path)
  error.diagnostics=diagnostics
  return error
}
export function collectPlan(raw,{onRename=()=>{},request,requireRequirements=false,allowOverlappingQuotes=false}={}){
  const diagnostics=[],add=(code,path,detail)=>diagnostics.push({code,path,reason:code+' at '+path+': '+detail})
  const capture=fn=>{try{return fn()}catch(e){diagnostics.push(...(e.diagnostics??[planningDiagnostic(e)]));return undefined}}
  const questions=capture(()=>validateQuestions(raw))
  if(questions?.length)return {valid:!diagnostics.length,diagnostics,clarification:true}
  if(!Array.isArray(raw?.tasks)||!raw.tasks.length||raw.tasks.length>32){
    if(!diagnostics.some(d=>d.code==='PLAN_TASKS'))add('PLAN_TASKS','tasks','plan must contain 1–32 tasks')
    return {valid:false,diagnostics}
  }
  const ids=new Set()
  const pathValue=(value,field)=>{try{return normalizePlanPath(value)}catch(e){add('PLAN_PATH',field,e.message);return undefined}}
  const files=(value,field)=>{
    if(!Array.isArray(value)||value.length>100){add('PLAN_FILE_SCOPE',field,'invalid file scope');return []}
    const result=value.map((p,i)=>pathValue(p,field+'['+i+']')).filter(Boolean)
    if(new Set(result).size!==result.length)add('PLAN_FILE_SCOPE',field,'duplicate normalized file scope')
    return result
  }
  const tasks=raw.tasks.map((t,i)=>{
    const path='tasks['+i+']'
    if(!t||typeof t!=='object'||Array.isArray(t)){add('PLAN_TASK_ID',path,'invalid task');return null}
    if(Object.hasOwn(t,'testApi'))add('PLAN_TEST_API',path+'.testApi','obsolete testApi field; public behavior belongs to the architecture requirements')
    if(!validId(t.id)||ids.has(t.id))add('PLAN_TASK_ID',path+'.id','invalid or duplicate task id')
    ids.add(t.id)
    if(!nonblank(t.objective))add('PLAN_OBJECTIVE',path+'.objective','invalid objective')
    if(typeof t.tdd!=='boolean')add('PLAN_TDD',path+'.tdd','invalid TDD flag')
    const codingFiles=files(t.codingFiles,path+'.codingFiles'),testFiles=files(t.testFiles,path+'.testFiles'),sharedFiles=t.sharedFiles===undefined?[]:files(t.sharedFiles,path+'.sharedFiles')
    if(sharedFiles.some(p=>!/\.sln$/i.test(p)||[...codingFiles,...testFiles].some(x=>x.toLowerCase()===p.toLowerCase())))add('PLAN_SHARED_SCOPE',path+'.sharedFiles','shared solution must be separate from production and test files')
    if(codingFiles.some(p=>testFiles.includes(p)))add('PLAN_FILE_SCOPE',path+'.testFiles','overlapping coding/testing scope')
    const requirementIds=new Set(),requirementQuotes=new Set(),requirements=[]
    const missingRequirements=(t.requirements!==undefined||requireRequirements)&&(!Array.isArray(t.requirements)||!t.requirements.length||t.requirements.length>128)
    if(t.requirements!==undefined||requireRequirements){
      if(!Array.isArray(t.requirements)||!t.requirements.length||t.requirements.length>128)add('PLAN_REQUIREMENTS',path+'.requirements','declare 1–128 explicit user requirements separately from executable checks')
      else for(const [j,row] of t.requirements.entries()){
        const field=path+'.requirements['+j+']'
        if(!row||!validId(row.id)||requirementIds.has(row.id)){add('PLAN_REQUIREMENT_ID',field+'.id','invalid or duplicate requirement ID');continue}
        requirementIds.add(row.id)
        if(!nonblank(row.quote,4000)||typeof request==='string'&&!request.includes(row.quote)||requirementQuotes.has(row.quote))add('PLAN_REQUIREMENT_QUOTE',field+'.quote','quote must be an exact, unique, nonempty excerpt of the original request within this task')
        if(!allowOverlappingQuotes&&typeof row.quote==='string'&&row.quote.trim()&&[...requirementQuotes].some(q=>typeof q==='string'&&q!==row.quote&&(q.includes(row.quote)||row.quote.includes(q))))add('PLAN_REQUIREMENT_OVERLAP',field+'.quote','nested duplicate requirement excerpts; split into distinct non-overlapping requirements')
        requirementQuotes.add(row.quote)
        if(!nonblank(row.description,4000))add('PLAN_REQUIREMENT_DESCRIPTION',field+'.description','missing requirement description')
        if(!['behavior','structural'].includes(row.kind))add('PLAN_REQUIREMENT_KIND',field+'.kind','invalid requirement kind')
        requirements.push({id:row.id,quote:row.quote,description:row.description,kind:row.kind})
      }
    }
    const criteria=[],criterionIds=new Set()
    if(!Array.isArray(t.criteria)||!t.criteria.length||t.criteria.length>32)add('PLAN_CRITERIA',path+'.criteria','invalid task criteria')
    else for(const [j,c] of t.criteria.entries()){
      const field=path+'.criteria['+j+']'
      if(!c||typeof c!=='object'){add('PLAN_CRITERION_ID',field+'.id','invalid acceptance criterion');continue}
      if(!validId(c.id)||requirements.length&&criterionIds.has(c.id))add('PLAN_CRITERION_ID',field+'.id','invalid or duplicate acceptance criterion id')
      criterionIds.add(c.id)
      if(!nonblank(c.desc))add('PLAN_CRITERION_DESCRIPTION',field+'.desc','invalid acceptance criterion description')
      if(!['build','test','file','review'].includes(c.kind))add('PLAN_CRITERION_KIND',field+'.kind','invalid acceptance criterion kind')
      const target=pathValue(c.target,field+'.target')
      if(c.coverage!==undefined&&(c.kind!=='review'||!['behavior','structural'].includes(c.coverage)))add('PLAN_COVERAGE',field+'.coverage','coverage is only valid on review criteria: behavior or structural')
      const covers=c.covers
      if(!missingRequirements&&covers!==undefined&&(!Array.isArray(covers)||covers.length>128||new Set(covers).size!==covers.length||covers.some(id=>!requirementIds.has(id))))add('PLAN_REQUIREMENT_LINK',field+'.covers','duplicate or unknown requirement IDs')
      criteria.push({id:c.id,desc:c.desc,kind:c.kind,target,...(c.coverage?{coverage:c.coverage}:{}),...(Array.isArray(covers)?{covers:[...covers]}:{})})
    }
    // This is a structural link policy, never a semantic judgment about a description.
    for(const row of requirements){
      const checks=criteria.filter(c=>c.covers?.includes(row.id))
      if(!checks.length)add('PLAN_REQUIREMENT_LINK',path+'.requirements.'+row.id,'requirement has no check')
      if(row.kind==='behavior'&&!checks.some(c=>c.kind==='test'||!t.tdd&&c.kind==='review'))add('PLAN_REQUIREMENT_LINK',path+'.requirements.'+row.id,'behavior requires a test check (or semantic review for non-TDD work)')
      if(row.kind==='structural'&&!checks.some(c=>['build','file','review'].includes(c.kind)))add('PLAN_REQUIREMENT_LINK',path+'.requirements.'+row.id,'structural requirement needs a relevant build, file or review check; test execution alone does not establish structure')
    }
    const normalizedCriteria=requirements.length||criteria.some(c=>!validId(c.id))?criteria:uniqueCriterionIds(criteria,change=>onRename({...change,taskId:t.id,path:path+'.criteria['+change.index+'].id'}))
    if(t.tdd&&(!testFiles.length||criteria.filter(c=>c.kind==='test').length!==1))add('PLAN_TDD_CRITERION',path+'.criteria','TDD requires test files and exactly one frozen test criterion')
    if(t.context!==undefined&&typeof t.context!=='string')add('PLAN_CONTEXT',path+'.context','invalid planning context type')
    let context=typeof t.context==='string'?t.context.trim():undefined
    if(context&&context.length>2000){
      const marker='\n[advisory context truncated]\n'
      const prefix=context.slice(0,1400).replace(/[\uD800-\uDBFF]$/,'').trimEnd()
      const suffix=context.slice(-(2000-1400-marker.length)).replace(/^[\uDC00-\uDFFF]/,'').trimStart()
      context=prefix+marker+suffix
    }
    if(t.testFramework!==undefined&&!['nunit','mstest','xunit'].includes(t.testFramework))add('PLAN_TEST_FRAMEWORK',path+'.testFramework','invalid test framework')
    return {id:t.id,objective:t.objective,codingFiles,testFiles,...(sharedFiles.length?{sharedFiles}:{}),tdd:t.tdd,criteria:normalizedCriteria,...(requirements.length?{requirements}:{}),...(context?{context}:{}),...(t.testFramework?{testFramework:t.testFramework}:{})}
  })
  return diagnostics.length?{valid:false,diagnostics}:{valid:true,diagnostics,plan:freeze(tasks)}
}
export function validatePlan(raw,onRename=()=>{}){
  const result=collectPlan(raw,{onRename})
  if(!result.valid||!result.plan)throw planError(result.diagnostics.length?result.diagnostics:[{code:'PLAN_TASKS',path:'tasks',reason:'PLAN_TASKS at tasks: plan must contain 1–32 tasks'}])
  return result.plan
}
export function validateFormalPlan(raw,{prepare=x=>x,scope,request,requireRequirements=false,allowOverlappingQuotes=false,onRename}={}){
  // Validate shape before transformations or filesystem use.
  const first=collectPlan(raw,{request,requireRequirements,allowOverlappingQuotes,onRename})
  if(!first.valid||first.clarification)return first
  let prepared
  try{prepared=prepare({tasks:first.plan})}
  catch(error){if(!(error instanceof PlanScopeError))throw error;return {valid:false,diagnostics:error.diagnostics??[planningDiagnostic(error)]}}
  const result=collectPlan(prepared,{request,requireRequirements,allowOverlappingQuotes,onRename})
  if(!result.valid)return result
  try{scope?.(result.plan)}
  catch(error){if(!(error instanceof PlanScopeError))throw error;return {valid:false,diagnostics:error.diagnostics??[planningDiagnostic(error)]}}
  return result
}

// Do not silently combine distinct tasks or relax the frozen-plan validator.
export function deduplicateIdenticalTasks(raw,onDuplicate=()=>{}){
  if(!raw||!Array.isArray(raw.tasks)||raw.tasks.length>32)return raw
  const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v
  const seen=new Map()
  const tasks=raw.tasks.filter((task,index)=>{
    if(!task||typeof task.id!=='string')return true
    const key=JSON.stringify(canonical(task))
    if(seen.get(task.id)?.has(key)){onDuplicate({id:task.id,index});return false}
    if(!seen.has(task.id))seen.set(task.id,new Set())
    seen.get(task.id).add(key);return true
  })
  return {...raw,tasks}
}

