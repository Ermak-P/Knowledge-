import assert from 'node:assert/strict'
import {test} from 'node:test'
import {compactPlanSchema,planConfirmationSchema,expandCompactPlan,compactDiagnostics} from '../../src/core/planning/compact-plan.ts'
import {validateFormalPlan} from '../../src/core/planning/plan-validator.ts'
import {compactPlanReviewSchema,planReviewProtocolIssue,acceptCompactPlanReview} from '../../src/core/planning/requirement-trace.ts'
import {PlanScopeError} from '../../src/core/planning/planning-boundary.ts'

const request='Create service. Return exact value. Reject invalid input. Follow existing conventions.'
const proposal={tasks:[{objective:'Service',codingFiles:['App/Service.cs','App/App.csproj'],testFiles:['Checks/Checks.csproj','Checks/ServiceTests.cs'],tdd:true,checks:[
 {kind:'build',target:'App/App.csproj',expectations:[{quote:'Create service.',expected:'Build the service'}]},
 {kind:'test',target:'Checks/Checks.csproj',expectations:[{quote:'Return exact value.',expected:'Input 3 returns 6'},{quote:'Reject invalid input.',expected:'Invalid text returns error and no result'}]},
 {kind:'review',target:'App/App.csproj',expectations:[{quote:'Follow existing conventions.',expected:'Match observed framework and package conventions'}]}
]}]}
const compile=p=>{const x=expandCompactPlan(p);return x.valid?validateFormalPlan(x.raw,{request,requireRequirements:true}):x}
test('compact architect proposal has no IDs or covers; host generates complete stable links',()=>{
 const result=compile(proposal)
 assert.equal(result.valid,true,JSON.stringify(result.diagnostics))
 const [task]=result.plan
 assert.equal(task.id,'task-1')
 assert.deepEqual(task.requirements.map(r=>r.id),['R1','R2','R3','R4'])
 assert.deepEqual(task.criteria.map(c=>[c.id,c.covers]),[['build',['R1']],['test',['R2','R3']],['review',['R4']]])
 assert.deepEqual(task.requirements.map(r=>r.kind),['structural','behavior','behavior','structural'])
 assert.equal(task.criteria[1].desc,'Input 3 returns 6; Invalid text returns error and no result')
 assert.deepEqual(compile(proposal).plan,result.plan)
 assert.equal(compactPlanSchema.properties.tasks.items.properties.id,undefined)
 assert.deepEqual(planConfirmationSchema.required,['planId'])
})
test('compact proposal still rejects invalid paths and missing or duplicate requirement evidence',()=>{
 const invalid=structuredClone(proposal)
 invalid.tasks[0].codingFiles[0]='../escape.cs'
 assert.equal(compile(invalid).valid,false)
 const nested=structuredClone(proposal)
 nested.tasks[0].checks[1].expectations.push({quote:'exact value.',expected:'redundant'})
 assert.ok(compile(nested).diagnostics.some(d=>d.code==='PLAN_REQUIREMENT_OVERLAP'))
 const missing=structuredClone(proposal)
 delete missing.tasks[0].checks[1].expectations
 const result=compile(missing)
 assert.equal(result.valid,false)
 assert.deepEqual(result.diagnostics.map(d=>d.code),['PLAN_COMPACT_EXPECTATIONS'])
 const old=structuredClone(proposal)
 old.tasks[0].id='manual'
 assert.equal(compile(old).valid,false)
})
test('structural and behavior mapping remains fail-closed',()=>{
 const invalid=structuredClone(proposal)
 invalid.tasks[0].checks[1].expectations[0].kind='structural'
 assert.ok(compile(invalid).diagnostics.some(d=>d.code==='PLAN_COMPACT_EXPECTATION_KIND'))
 const invalid2=structuredClone(proposal)
 invalid2.tasks[0].checks[0].expectations[0].kind='behavior'
 assert.ok(compile(invalid2).diagnostics.some(d=>d.code==='PLAN_COMPACT_EXPECTATION_KIND'))
 const duplicate=structuredClone(proposal)
 duplicate.tasks[0].checks.push({kind:'test',target:'Other.csproj',expectations:[]})
 assert.ok(compile(duplicate).diagnostics.some(d=>d.code==='PLAN_TDD_CRITERION'))
})
test('only explicit architecture defects go back to Planning; reviewer protocol violations do not',()=>{
 const plan=compile(proposal).plan
 assert.deepEqual(Object.keys(compactPlanReviewSchema.properties).sort(),['findings','verdict'])
 const pass={verdict:'pass',findings:[]}
 assert.equal(acceptCompactPlanReview(plan,pass),plan)
 const mixed={...pass,assessments:[],requirements:[]}
 assert.match(planReviewProtocolIssue(plan,mixed),/only verdict and findings/)
 for(const bad of [mixed,{verdict:'pass',findings:[{detail:'Missing behavior'}]},{verdict:'rework',findings:[]},{verdict:'rework',findings:[{taskId:'unknown',detail:'missing'}]}]){
   assert.throws(()=>acceptCompactPlanReview(plan,bad),e=>!(e instanceof PlanScopeError)&&/protocol failed/.test(e.message))
 }
 const actual={verdict:'rework',findings:[{taskId:'task-1',requirementId:'R3',detail:'Typed API cannot accept invalid text; provide a parsing seam'}]}
 assert.throws(()=>acceptCompactPlanReview(plan,actual),e=>e instanceof PlanScopeError&&/parsing seam/.test(e.message))
 assert.throws(()=>acceptCompactPlanReview(plan,{verdict:'blocked',findings:[{detail:'Missing essential evidence'}]}),/Plan review blocked/)
})
test('legacy internal contract does not produce cascaded link diagnostics for a missing requirement array',()=>{
 const expanded=expandCompactPlan(proposal).raw
 delete expanded.tasks[0].requirements
 const result=validateFormalPlan(expanded,{request,requireRequirements:true})
 assert.equal(result.valid,false)
 assert.deepEqual(result.diagnostics.map(d=>d.code),['PLAN_REQUIREMENTS'])
})
test('questions and tasks are mutually exclusive, and no output is silently invented',()=>{
 assert.equal(expandCompactPlan({tasks:[],questions:['Which endpoint?']}).valid,true)
 assert.equal(expandCompactPlan({...proposal,questions:['Which endpoint?']}).valid,false)
 assert.equal(expandCompactPlan({tasks:[]}).valid,false)
})


test('joined targets from the real failed planning shape have one actionable compact diagnostic each',()=>{
 const draft=structuredClone(proposal)
 draft.tasks[0].checks[0].target='App/App.csproj;Checks/Checks.csproj'
 draft.tasks[0].checks[2].target='App/App.csproj;App/Service.cs'
 const result=expandCompactPlan(draft)
 assert.equal(result.valid,false)
 assert.deepEqual(result.diagnostics.map(d=>[d.code,d.path]),[['PLAN_COMPACT_TARGET','tasks[0].checks[0].target'],['PLAN_COMPACT_TARGET','tasks[0].checks[2].target']])
})
test('formal diagnostics identify actual compact expectation rather than generated requirement IDs',()=>{
 const draft=structuredClone(proposal)
 draft.tasks[0].checks[1].expectations[1].quote='Invented requirement.'
 const expanded=expandCompactPlan(draft)
 const internal=validateFormalPlan(expanded.raw,{request,requireRequirements:true})
 const result=compactDiagnostics(internal,expanded)
 assert.equal(result.valid,false)
 assert.equal(result.diagnostics[0].path,'tasks[0].checks[1].expectations[1].quote')
 assert.match(result.diagnostics[0].reason,/checks\[1\]\.expectations\[1\]\.quote/)
})
