import assert from 'node:assert/strict'
import {test} from 'node:test'
import {architecturePlanSchema,planConfirmationSchema,validateArchitecture,materializeExecutionTask} from '../../src/core/planning/architecture-plan.ts'
import {validateFormalPlan} from '../../src/core/planning/plan-validator.ts'
import {compactPlanReviewSchema,planReviewProtocolIssue,acceptCompactPlanReview} from '../../src/core/planning/requirement-trace.ts'
import {PlanScopeError} from '../../src/core/planning/planning-boundary.ts'

const request='Create service. Return 6 for input 3. Reject invalid input. Follow existing conventions.'
const proposal={tasks:[{objective:'Service',codingFiles:['App/App.csproj','App/Service.cs'],testRoots:['Checks'],sharedFiles:[],requirements:[
 {quote:'Create service.',expected:'Build the service',kind:'structural'},
 {quote:'Return 6 for input 3.',expected:'Return 6 for input 3.',kind:'behavior'},
 {quote:'Reject invalid input.',expected:'Invalid text returns error and no result',kind:'behavior'},
 {quote:'Follow existing conventions.',expected:'Match observed framework and package conventions',kind:'structural'}
]}]}
const selection={verdict:'pass',detail:'Select actual NUnit project',testFiles:['Checks/Checks.csproj','Checks/ServiceTests.cs'],testTarget:'Checks/Checks.csproj',buildTargets:['App/App.csproj']}
const validate=p=>validateArchitecture(p,{request})
const execution=()=>{
 const plan=validate(proposal);assert.equal(plan.valid,true,JSON.stringify(plan.diagnostics))
 const result=materializeExecutionTask(plan.plan[0],selection);assert.equal(result.valid,true,JSON.stringify(result.diagnostics))
 return structuredClone({tasks:[result.task]})
}
test('architect and Testing use separate contracts; host generates stable requirement links',()=>{
 const result=validate(proposal);assert.equal(result.valid,true)
 assert.deepEqual(result.plan[0].requirements.map(r=>r.id),['R1','R2','R3','R4'])
 assert.equal(result.plan[0].requirements[1].description,'Return 6 for input 3.')
 assert.deepEqual(result.plan[0].criteria,[])
 assert.deepEqual(result.plan[0].testFiles,[])
 const [task]=execution().tasks
 assert.deepEqual(task.criteria.map(c=>[c.id,c.covers??[]]),[['build',[]],['test',['R2','R3']],['review',['R1','R4']]])
 assert.deepEqual(execution().tasks[0],task)
 assert.equal(validateFormalPlan(execution(),{request,requireRequirements:true}).valid,true)
 for(const key of ['id','covers','checks','tdd','refactor','testFiles'])assert.equal(architecturePlanSchema.properties.tasks.items.properties[key],undefined)
 assert.deepEqual(planConfirmationSchema.required,['planId'])
})
test('current architecture rejects unsafe paths, conflicting duplicate requirements and missing evidence',()=>{
 const invalid=structuredClone(proposal);invalid.tasks[0].codingFiles[0]='../escape.cs'
 assert.equal(validate(invalid).valid,false)
 const conflict=structuredClone(proposal);conflict.tasks[0].requirements.push({...conflict.tasks[0].requirements[0],kind:'behavior'})
 assert.ok(validate(conflict).diagnostics.some(d=>d.code==='PLAN_REQUIREMENT_KIND'))
 const missing=structuredClone(proposal);delete missing.tasks[0].requirements
 assert.equal(validate(missing).valid,false)
 const old=structuredClone(proposal);old.tasks[0].id='manual'
 assert.equal(validate(old).valid,false)
 // Internal strict validation still rejects overlapping requirement excerpts.
 const nested=execution();nested.tasks[0].requirements[1].quote='exact value.'
 nested.tasks[0].requirements[2].quote='Return 6 for input 3.'
 assert.ok(validateFormalPlan(nested,{request,requireRequirements:true}).diagnostics.some(d=>d.code==='PLAN_REQUIREMENT_OVERLAP'))
})
test('structural and behavior links remain fail-closed after execution materialization',()=>{
 const first=execution();first.tasks[0].criteria.find(c=>c.kind==='review').covers=['R1','R3','R4']
 first.tasks[0].criteria.find(c=>c.kind==='test').covers=['R2']
 assert.ok(validateFormalPlan(first,{request,requireRequirements:true}).diagnostics.some(d=>d.code==='PLAN_REQUIREMENT_LINK'))
 const second=execution();second.tasks[0].criteria.find(c=>c.kind==='review').covers=['R4']
 second.tasks[0].criteria.find(c=>c.kind==='test').covers=['R1','R2','R3']
 assert.ok(validateFormalPlan(second,{request,requireRequirements:true}).diagnostics.some(d=>d.code==='PLAN_REQUIREMENT_LINK'))
 const duplicate=execution();duplicate.tasks[0].criteria.push({id:'test-2',kind:'test',target:'Checks/Other.csproj',desc:'Second test'})
 assert.ok(validateFormalPlan(duplicate,{request,requireRequirements:true}).diagnostics.some(d=>d.code==='PLAN_TDD_CRITERION'))
})
test('only explicit architecture defects return to Planning; reviewer protocol violations do not',()=>{
 const plan=validate(proposal).plan
 assert.deepEqual(Object.keys(compactPlanReviewSchema.properties).sort(),['findings','verdict'])
 const pass={verdict:'pass',findings:[]}
 assert.equal(acceptCompactPlanReview(plan,pass),plan)
 for(const bad of [{...pass,assessments:[],requirements:[]},{verdict:'pass',findings:[{detail:'Missing behavior'}]},{verdict:'rework',findings:[]},{verdict:'rework',findings:[{taskId:'unknown',detail:'missing'}]}]){
  assert.ok(planReviewProtocolIssue(plan,bad))
  assert.throws(()=>acceptCompactPlanReview(plan,bad),e=>!(e instanceof PlanScopeError)&&/protocol failed/.test(e.message))
 }
 const actual={verdict:'rework',findings:[{taskId:'task-1',requirementId:'R3',detail:'Typed API cannot accept invalid text; provide a parsing seam'}]}
 assert.throws(()=>acceptCompactPlanReview(plan,actual),e=>e instanceof PlanScopeError&&/parsing seam/.test(e.message))
 assert.throws(()=>acceptCompactPlanReview(plan,{verdict:'blocked',findings:[{detail:'Missing essential evidence'}]}),/Plan review blocked/)
})
test('internal contract avoids cascaded link diagnostics for missing requirements',()=>{
 const raw=execution();delete raw.tasks[0].requirements
 const result=validateFormalPlan(raw,{request,requireRequirements:true})
 assert.equal(result.valid,false)
 assert.deepEqual(result.diagnostics.map(d=>d.code),['PLAN_REQUIREMENTS'])
})
test('questions and tasks remain mutually exclusive',()=>{
 assert.equal(validate({tasks:[],questions:['Which endpoint?']}).valid,true)
 assert.equal(validate({...proposal,questions:['Which endpoint?']}).valid,false)
 assert.equal(validate({tasks:[]}).valid,false)
})
test('joined paths are rejected in both architectural scope and Testing execution selection',()=>{
 const draft=structuredClone(proposal)
 draft.tasks[0].codingFiles=['App/App.csproj;Checks/Checks.csproj','App/App.csproj;App/Service.cs']
 const result=validate(draft);assert.equal(result.valid,false)
 assert.deepEqual(result.diagnostics.filter(d=>d.code==='PLAN_PATH').map(d=>d.path),['tasks[0].codingFiles[0]','tasks[0].codingFiles[1]'])
 const selected=materializeExecutionTask(validate(proposal).plan[0],{...selection,buildTargets:['App/App.csproj;Checks/Checks.csproj']})
 assert.equal(selected.valid,false)
 assert.ok(selected.diagnostics.some(d=>d.code==='PLAN_PATH'&&d.path.endsWith('.buildTargets[0]')))
})
test('diagnostics point to the actual architectural requirement rather than generated IDs',()=>{
 const draft=structuredClone(proposal)
 draft.tasks[0].requirements[2].quote='Invented requirement.'
 const result=validate(draft)
 assert.equal(result.valid,false)
 assert.equal(result.diagnostics[0].path,'tasks[0].requirements[2].quote')
 assert.match(result.diagnostics[0].reason,/requirements\[2\]\.quote/)
})
