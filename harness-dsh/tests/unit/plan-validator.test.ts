import assert from 'node:assert/strict'
import {test} from 'node:test'
import {validateFormalPlan,validatePlan} from '../../src/core/planning/plan-validator.ts'
import {requirementTrace} from '../../src/core/planning/requirement-trace.ts'
import {coverageAuditInput,validateCoverageAudit} from '../../src/core/testing/test-review-policy.ts'
import {plannedFramework,PlanScopeError} from '../../src/core/planning/planning-boundary.ts'

const request='Persist atomically. Reject duplicates.'
const requirements=[{id:'R1',quote:'Persist atomically.',description:'Atomic storage',kind:'behavior'},{id:'R2',quote:'Reject duplicates.',description:'Reject duplicate identifiers',kind:'behavior'}]
const task={id:'storage',objective:'Avoid NUnit; use xUnit. Internal helper and separate public facade.',codingFiles:['App/Store.cs'],testFiles:['Checks/StoreTests.cs'],tdd:true,testFramework:'xunit',requirements,criteria:[{id:'build',kind:'build',desc:'Compile',target:'App/App.csproj'},{id:'test',kind:'test',desc:'Execute cases',target:'Checks/Checks.csproj',covers:['R1','R2']}]}
const audit={verdict:'pass',detail:'Compared original request and plan',requirements:requirements.map(r=>({quote:r.quote,kind:r.kind,criteria:[{taskId:'storage',criterionId:'test'}]}))}
test('one test check can cover independent requirements; no synthetic review criterion',()=>{
  const result=validateFormalPlan({tasks:[task]},{request,requireRequirements:true})
  assert.equal(result.valid,true,JSON.stringify(result.diagnostics))
  const plan=requirementTrace(request,result.plan,audit)
  assert.deepEqual(plan[0].criteria[1].covers,['R1','R2'])
  assert.equal(Object.isFrozen(plan[0].requirements[0]),true)
  assert.equal(plannedFramework(plan[0]),'xunit')
})
test('collect all independent shape/link errors, skip unsafe scope evaluation',()=>{
  let visited=false
  const bad={...task,objective:'',codingFiles:['../escape.cs'],criteria:[{id:'wrong id',kind:'bad',desc:'',target:'../escape.cs',covers:['missing']}]}
  const result=validateFormalPlan({tasks:[bad]},{request,requireRequirements:true,scope:()=>{visited=true}})
  assert.equal(visited,false)
  assert.equal(result.valid,false)
  for(const code of ['PLAN_OBJECTIVE','PLAN_PATH','PLAN_CRITERION_ID','PLAN_CRITERION_KIND','PLAN_CRITERION_DESCRIPTION','PLAN_REQUIREMENT_LINK','PLAN_TDD_CRITERION'])assert.ok(result.diagnostics.some(row=>row.code===code),code)
})
test('reject audit omissions and fabricated links even when verdict is pass',()=>{
  const plan=validateFormalPlan({tasks:[task]},{request,requireRequirements:true}).plan
  assert.throws(()=>requirementTrace(request,plan,{...audit,requirements:[audit.requirements[0]]}),/omitted declared requirement/)
  assert.throws(()=>requirementTrace(request,plan,{...audit,requirements:[{...audit.requirements[0],criteria:[{taskId:'storage',criterionId:'build'}]},audit.requirements[1]]}),/executable test/)
  assert.throws(()=>requirementTrace(request,plan,{...audit,verdict:'rework',detail:'Missing API seam'}),/Missing API seam/)
})
test('language and API prose do not change a formal criterion',()=>{
  for(const desc of ['File contains implementation','Файл содержит реализацию','static void Main(string[] args); separate Main(TextReader input, TextWriter output)']){
    const plan=validatePlan({tasks:[{...task,criteria:[...task.criteria,{id:'file',kind:'file',target:'App/Store.cs',desc}]}]})
    assert.equal(plan[0].criteria.at(-1).kind,'file')
  }
})
test('RED inventory includes every linked behavioral requirement independently of review criteria',()=>{
  const evidence={failureEvidence:{failed:1,groups:[{message:'missing behavior',tests:[{name:'T',method:'Checks.T'}]}]}}
  const input=coverageAuditInput(task,evidence)
  assert.deepEqual(input.criteria.map(c=>c.id),['req:R1','req:R2'])
  assert.deepEqual(input.criteria.map(c=>c.checkIds),[['test'],['test']])
})
test('scope errors remain typed and complete',()=>{
  const first={code:'PLAN_PATH',path:'tasks.0',reason:'first'},second={code:'PLAN_ROLE_SCOPE',path:'tasks.1',reason:'second'}
  const result=validateFormalPlan({tasks:[task]},{request,scope:()=>{const e=new PlanScopeError('scope');e.diagnostics=[first,second];throw e}})
  assert.deepEqual(result.diagnostics,[first,second])
})


test('author check rejects nested duplicate requirements and structural test-only links together',()=>{
 const request='Create a service. Read input. Write output.'
 const candidate={...task,requirements:[{id:'R1',quote:'Create a service.',description:'Create service',kind:'structural'},{id:'R2',quote:'Read input. Write output.',description:'Interact',kind:'behavior'},{id:'R3',quote:'Write output.',description:'Output',kind:'behavior'}],criteria:[task.criteria[0],{...task.criteria[1],covers:['R1','R2','R3']}]}
 const result=validateFormalPlan({tasks:[candidate]},{request,requireRequirements:true})
 assert.equal(result.valid,false)
 assert.ok(result.diagnostics.some(d=>d.code==='PLAN_REQUIREMENT_OVERLAP'))
 assert.ok(result.diagnostics.some(d=>d.code==='PLAN_REQUIREMENT_LINK'&&d.reason.includes('structural requirement')))
 const corrected={...candidate,requirements:candidate.requirements.slice(0,2),criteria:[{...candidate.criteria[0],covers:['R1']},{...candidate.criteria[1],covers:['R2']}]}
 assert.equal(validateFormalPlan({tasks:[corrected]},{request,requireRequirements:true}).valid,true)
})


test('independent audit assesses IDs without duplicating or mutating author links',()=>{
 const plan=validateFormalPlan({tasks:[task]},{request,requireRequirements:true}).plan
 const assessments=task.requirements.map(req=>({taskId:task.id,requirementId:req.id,verdict:'pass',detail:'Reviewed behavior and linked test'}))
 assert.equal(requirementTrace(request,plan,{verdict:'pass',detail:'reviewed',assessments}),plan)
 assert.throws(()=>requirementTrace(request,plan,{verdict:'pass',detail:'reviewed',assessments:[assessments[0]]}),/omitted/)
 assert.throws(()=>requirementTrace(request,plan,{verdict:'pass',detail:'reviewed',assessments:[assessments[0],assessments[0]]}),/duplicate/)
 assert.throws(()=>requirementTrace(request,plan,{verdict:'pass',detail:'reviewed',assessments:[assessments[0],{...assessments[1],verdict:'rework'}]}),/did not pass/)
})
