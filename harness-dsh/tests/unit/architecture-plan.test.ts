import assert from 'node:assert/strict'
import {test} from 'node:test'
import {architecturePlanSchema,validateArchitecture,materializeExecutionTask,needsTestingScope,selectTdd,provisionalProductionTask} from '../../src/core/planning/architecture-plan.ts'
const request='Create a calculator. Accept invalid input safely. Read two numbers.'
const architecture={objective:'Implement calculator',codingFiles:['App/App.csproj','App/Program.cs'],testRoots:['Tests'],sharedFiles:['Ipm.sln'],requirements:[{quote:'Create a calculator.',expected:'Create console application',kind:'structural'},{quote:'Accept invalid input safely.',expected:'Show useful error',kind:'behavior'},{quote:'Read two numbers.',expected:'Read and use both inputs',kind:'behavior'}]}
const prepare={verdict:'pass',detail:'Use existing convention',testFiles:['Tests/Unit/Unit.csproj','Tests/Unit/CalculatorTests.cs'],testTarget:'Tests/Unit/Unit.csproj',buildTargets:['App/App.csproj'],testFramework:'nunit'}
const validate=(task=architecture)=>validateArchitecture({tasks:[task]},{request})
test('Planning owns only architecture; persisted plan is immutable and idempotently validated',()=>{
 const result=validate();assert.equal(result.valid,true,JSON.stringify(result))
 const [task]=result.plan
 assert.equal(task.architectureOnly,true);assert.equal(task.tdd,true);assert.deepEqual(task.criteria,[]);assert.deepEqual(task.testFiles,[])
 assert.equal(task.testFramework,undefined);assert.equal(Object.isFrozen(task),true)
 assert.deepEqual(validateArchitecture({tasks:result.plan},{request,internal:true}).plan,result.plan)
 for(const extra of [{tdd:false},{tdd:true},{refactor:true},{refactor:false},{checks:[]},{criteria:[]},{testFramework:'mstest'},{testTarget:'Tests.csproj'},{testFiles:[]}])assert.equal(validate({...architecture,...extra}).valid,false)
})
test('Testing selects actual project; Host defaults to NUnit; host binds behavior to executable tests and structural result to review',()=>{
 const task=validate().plan[0];assert.equal(needsTestingScope(task),true)
 const result=materializeExecutionTask(task,prepare)
 assert.equal(result.valid,true,JSON.stringify(result))
 assert.equal(result.task.architectureOnly,undefined)
 assert.deepEqual(result.task.criteria.map(c=>[c.id,c.kind,c.target,c.covers??[]]),[
 ['build','build','App/App.csproj',[]],['test','test','Tests/Unit/Unit.csproj',['R2','R3']],['review','review','App/App.csproj',['R1']]])
 assert.equal(result.task.testFramework,'nunit')
 assert.deepEqual(result.task.sharedFiles,['Ipm.sln'])
 assert.deepEqual(result.task.requirements,task.requirements)
})
test('Testing cannot select C# file as test target, unrelated build, outside-root or production writes',()=>{
 const task=validate().plan[0]
 for(const override of [{testTarget:'Tests/Unit/CalculatorTests.cs'},{testFiles:['App/Program.cs']},{testFiles:['Tests/Other/Other.cs']},{testTarget:'Other/Other.csproj'},{buildTargets:['Ipm.sln']},{buildTargets:['App/App.csproj','Other/Other.csproj']},{testFramework:'invented'},{testFramework:'mstest'},{testFramework:'xunit'},{testFiles:['Tests/Unit/Directory.Build.props']}])
 assert.equal(materializeExecutionTask(task,{...prepare,...override}).valid,false,JSON.stringify(override))
})
test('repeated compatible quotes combine observable requirements without duplicated criterion links',()=>{
 const repeated={...architecture,requirements:[...architecture.requirements,{...architecture.requirements[1],expected:'Return safely'}]}
 const result=validate(repeated)
 assert.equal(result.valid,true);assert.equal(result.plan[0].requirements.length,3)
 assert.match(result.plan[0].requirements[1].description,/Return safely/)
 const selected=materializeExecutionTask(result.plan[0],prepare)
 assert.deepEqual(selected.task.criteria.find(c=>c.kind==='test').covers,['R2','R3'])
})
test('later tasks can share solution registration while exclusive controls must precede RED',()=>{
 assert.equal(validate({...architecture,codingFiles:[...architecture.codingFiles,'Ipm.sln']}).valid,false)
 assert.equal(validate({...architecture,testRoots:['App/Tests']}).valid,false)
 const second={...architecture,codingFiles:['Other/Other.csproj'],testRoots:['OtherTests']}
 assert.equal(validateArchitecture({tasks:[architecture,second]},{request}).valid,true)
 const result=validateArchitecture({tasks:[architecture,{...second,codingFiles:[...second.codingFiles,'Directory.Build.props']}]},{request})
 assert.equal(result.valid,false);assert.ok(result.diagnostics.some(d=>d.code==='PLAN_SHARED_AFTER_FREEZE'))
})
test('non-executable test preparation chooses probe files without fabricated test command',()=>{
 const raw={objective:'Write text',codingFiles:['Src/value.txt'],testRoots:['Tests'],sharedFiles:[],requirements:[{quote:'Write text',expected:'The requested text exists',kind:'behavior'}]}
 const task=validateArchitecture({tasks:[raw]},{request:'Write text'}).plan[0]
 const result=materializeExecutionTask(task,{verdict:'pass',detail:'Choose probe',testFiles:['Tests/probe.txt'],testTarget:'',buildTargets:[]})
 assert.equal(result.valid,true);assert.equal(result.task.criteria.some(c=>c.kind==='test'),false)
 assert.equal(result.task.criteria[0].kind,'review')
})

test('host selects TDD independently of Planning, with explicit opt-out and no fake RED for configuration-only changes',()=>{
 assert.equal(architecturePlanSchema.properties.tasks.items.properties.tdd,undefined)
 assert.equal(selectTdd(['App/Program.cs']),true)
 assert.equal(selectTdd(['App/App.csproj','App/Service.CS']),true)
 assert.equal(selectTdd(['App/App.csproj','Directory.Build.props','Ipm.sln']),false)
 assert.equal(selectTdd(['README.md']),false)
 assert.equal(selectTdd(['App/Program.cs'],{request:'TDD: OFF\nImplement calculator'}),false)
 assert.equal(selectTdd(['App/Program.cs'],{request:'Implement calculator. The old README says TDD: OFF'}),true)
 assert.equal(selectTdd(['App/Program.cs'],{tddMode:'off'}),false)
 assert.throws(()=>selectTdd(['App/Program.cs'],{tddMode:'typo'}),/invalid tddMode/)
 const off=validateArchitecture({tasks:[architecture]},{request,tddMode:'off'})
 assert.equal(off.valid,true);assert.equal(off.plan[0].tdd,false)
 assert.equal(materializeExecutionTask(off.plan[0],prepare).task.tdd,false)
 const auto=validate()
 assert.equal(materializeExecutionTask(auto.plan[0],prepare).task.tdd,true)
 assert.equal(validateArchitecture({tasks:[{...auto.plan[0],tdd:false}]},{request,internal:true}).valid,false)
 assert.equal(validateArchitecture({tasks:auto.plan},{request,internal:true,tddMode:'off'}).valid,false)
})

test('Scaffold has production-only checks before Testing selects its own inputs',()=>{
 const architecture=validate().plan[0]
 const provisional=provisionalProductionTask(architecture,['App/App.csproj'])
 assert.equal(Object.isFrozen(provisional),true)
 assert.deepEqual(provisional.testFiles,[])
 assert.equal(provisional.testFramework,undefined)
 assert.deepEqual(provisional.criteria.map(c=>[c.kind,c.target]),[['build','App/App.csproj']])
 assert.deepEqual(provisional.requirements,architecture.requirements)
 const qualified=materializeExecutionTask(architecture,prepare).task
 assert.equal(qualified.criteria.find(c=>c.kind==='test').target,'Tests/Unit/Unit.csproj')
 assert.throws(()=>provisionalProductionTask(architecture,[]),/No affected production project/)
})

test('console architecture preserves public interaction contract and executable behavior coverage',()=>{
  const req='Create a new C# console application. Read two numbers.'
  const raw={...architecture,objective:'Create a console application',context:'Public Program and public Run method.',requirements:[{quote:'Create a new C# console application.',expected:'Console project',kind:'structural'},{quote:'Read two numbers.',expected:'Read both inputs',kind:'behavior'}]}
  const result=validateArchitecture({tasks:[raw]},{request:req})
  assert.equal(result.valid,true,JSON.stringify(result))
  const selected=materializeExecutionTask(result.plan[0],prepare)
  assert.equal(selected.valid,true,JSON.stringify(selected))
  assert.equal(selected.task.context,raw.context)
  assert.deepEqual(selected.task.criteria.find(c=>c.kind==='test').covers,['R2'])
  assert.deepEqual(selected.task.criteria.find(c=>c.kind==='review').covers,['R1'])
})

test('host includes new test project but does not automatically authorize existing project edits',()=>{
 const task=validate().plan[0],proposal={...prepare,testFiles:['Tests/Unit/CalculatorTests.cs']}
 const created=materializeExecutionTask(task,proposal,{isNewTestTarget:()=>true})
 assert.equal(created.valid,true);assert.ok(created.task.testFiles.includes(prepare.testTarget))
 const existing=materializeExecutionTask(task,proposal)
 assert.equal(existing.valid,true);assert.ok(!existing.task.testFiles.includes(prepare.testTarget))
 assert.equal(materializeExecutionTask(task,{...proposal,testTarget:'Outside/Other.csproj'},{isNewTestTarget:()=>true}).valid,false)
})

test('omitted framework defaults to NUnit but explicit incompatible choices remain rejected',()=>{
 const task=validate().plan[0],{testFramework,...proposal}=prepare
 const result=materializeExecutionTask(task,proposal)
 assert.equal(result.valid,true,JSON.stringify(result));assert.equal(result.task.testFramework,'nunit')
 for(const value of ['xunit','mstest','',null])assert.equal(materializeExecutionTask(task,{...proposal,testFramework:value}).valid,false)
})

test('architecture context above the old limit survives approval and execution materialization',()=>{
 const context='Public API and observed project facts. '.repeat(90)
 const result=validate({...architecture,context})
 assert.equal(result.valid,true,JSON.stringify(result))
 assert.equal(result.plan[0].context,context)
 assert.equal(validateArchitecture({tasks:result.plan},{request,internal:true}).plan[0].context,context)
 assert.equal(materializeExecutionTask(result.plan[0],prepare).task.context,context)
 assert.equal(validate({...architecture,context:'x'.repeat(8001)}).valid,false)
})

test('pure structural setup skips Testing but requires real builds and independent structural review',()=>{
 const raw={...architecture,testRoots:[],requirements:[architecture.requirements[0]]}
 const checked=validate(raw)
 assert.equal(checked.valid,true,JSON.stringify(checked))
 const task=checked.plan[0]
 assert.equal(task.tdd,false)
 assert.equal(needsTestingScope(task),false)
 assert.equal(validateArchitecture({tasks:[task]},{request,internal:true}).valid,true)
 const qualified=materializeExecutionTask(task,null)
 assert.equal(qualified.valid,true,JSON.stringify(qualified))
 assert.deepEqual(qualified.task.criteria.map(c=>[c.kind,c.target,c.covers]),[
  ['build','App/App.csproj',undefined],['review','App/App.csproj',['R1']]])
 // An explicit regression suite keeps the original executable verification.
 const regression=validate({...raw,testRoots:['Tests']}).plan[0]
 assert.equal(needsTestingScope(regression),true)
 assert.equal(regression.tdd,true)
 assert.equal(materializeExecutionTask(regression,prepare).valid,true)
 // Behavioral tasks must never take the structural shortcut.
 assert.equal(validate({...architecture,testRoots:[]}).valid,false)
})

test('registration without a legacy build list derives all mandatory production checks',()=>{
 const task=validate().plan[0],{buildTargets,...proposal}=prepare
 const qualified=materializeExecutionTask(task,proposal,{productionTargets:['App/App.csproj','Core/Core.csproj']})
 assert.equal(qualified.valid,true,JSON.stringify(qualified))
 assert.deepEqual(qualified.task.criteria.map(c=>[c.kind,c.target]),[
  ['build','App/App.csproj'],['build','Core/Core.csproj'],['test',prepare.testTarget],['review','App/App.csproj']])
 assert.equal(materializeExecutionTask(task,{...proposal,buildTargets:[]}).valid,false)
 assert.equal(materializeExecutionTask(task,{...proposal,buildTargets:['Other/Other.csproj']}).valid,false)
})
