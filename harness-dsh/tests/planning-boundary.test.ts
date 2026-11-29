import assert from 'node:assert/strict'
import {test} from 'node:test'
import {continuation,validateQuestions,planningReadKey,planningReadDenial,planningTestHints,normalizePlanPath,directChangeRequest,planApprovalResponse,scaffoldTask,scaffoldDiscoveryDenial,rememberPlanningRead,cleanPlanningContext} from '../src/planning-boundary.ts'
const token='12345678-1234-1234-1234-123456789abc'
const other='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const approval={kind:'approval',token}, clarification={kind:'clarification',token}
test('pending approval only accepts matching explicit direct-user command',()=>{
  assert.deepEqual(continuation(approval,'APPROVE '+token),{action:'approve'})
  assert.deepEqual(continuation(approval,'unrelated task'),{action:'waiting'})
  for(const text of ['APPROVE '+other,'APPROVE '+token+' extra','ANSWER '+token+' yes','REVISE '+token])assert.equal(continuation(approval,text).action,'invalid')
  assert.deepEqual(continuation(approval,'REVISE '+token+'\nchange behavior'),{action:'revise',text:'change behavior'})
})
test('clarification and cancellation are bound to pending token',()=>{
  assert.deepEqual(continuation(clarification,'ANSWER '+token+' yes'),{action:'answer',text:'yes'})
  assert.equal(continuation(clarification,'APPROVE '+token).action,'invalid')
  assert.equal(continuation(clarification,'CANCEL '+other).action,'invalid')
  assert.equal(continuation(clarification,'CANCEL '+token).action,'cancel')
  assert.equal(continuation(approval,'REJECT '+token).action,'cancel')
  assert.equal(continuation(approval,'CANCEL '+token+' extra').action,'invalid')
})
test('stale commands never start a new run',()=>{
  for(const command of ['APPROVE','ANSWER','REVISE','CANCEL','REJECT'])assert.equal(continuation(undefined,command+' '+token).action,'invalid')
  assert.equal(continuation(undefined,'APPROVE').action,'invalid')
  assert.equal(continuation(undefined,'Create Calculator').action,'new')
})
test('planning output states are mutually exclusive and bounded',()=>{
  assert.deepEqual(validateQuestions({tasks:[{}]}),[])
  assert.deepEqual(validateQuestions({tasks:[],questions:['Why?']}),['Why?'])
  for(const raw of [null,{}, {tasks:[],questions:null},{tasks:[{}],questions:['Why?']},{tasks:[],questions:['']},{tasks:[],questions:['x'.repeat(2001)]},{tasks:[],questions:Array(11).fill('x')}])assert.throws(()=>validateQuestions(raw))
})

test('planning reuses equivalent recursive glob and successful identical queries',()=>{
  const first=planningReadKey('glob',{pattern:'*.sln'})
  assert.equal(first,planningReadKey('glob',{pattern:'**/*.sln',path:'.'}))
  const seen=new Set([first,planningReadKey('grep',{pattern:'TargetFramework',path:'IPM\\Src\\Ipm.sln'})])
  assert.match(planningReadDenial('glob',{pattern:'**/*.sln'},0,seen),/already succeeded/)
  assert.match(planningReadDenial('grep',{path:'IPM/Src/Ipm.sln',pattern:'TargetFramework'},0,seen),/already succeeded/)
  assert.equal(planningReadDenial('grep',{pattern:'Calculator',path:'App.sln'},0,seen),null)
  assert.match(planningReadDenial('glob',{pattern:'IPM/Src/Tools/**'},0,new Set()),/unfiltered recursive glob/)
  assert.match(planningReadDenial('glob',{pattern:'**/*'},0,new Set()),/unfiltered recursive glob/)
  assert.equal(planningReadDenial('glob',{pattern:'IPM/Src/Tools/**/*.csproj'},0,new Set()),null)
  assert.match(planningReadDenial('read',{file_path:'Directory.Packages.props'},33000,seen),/large file/)
  assert.equal(planningReadDenial('read',{file_path:'Directory.Packages.props',limit:100},33000,seen),null)
})
test('planning hints are bounded without altering authoritative project discovery',()=>{
  const projects=Array.from({length:54},(_,i)=>'Src/Project'+i+'Tests.csproj').concat('Tools/Calculator.UnitTests.csproj')
  const hints=planningTestHints('Create Calculator application',projects)
  assert.equal(hints.length,8);assert.equal(hints[0],'Tools/Calculator.UnitTests.csproj')
  assert.equal(projects.length,55)
})

test('separator-only repair preserves scope and rejects ambiguous paths on every OS',()=>{
  assert.equal(normalizePlanPath('IPM\\Src/Tools\\Calculator.csproj'),'IPM/Src/Tools/Calculator.csproj')
  for(const path of ['../escape.cs','Src\\..\\escape.cs','./App.cs','C:\\Repo\\App.cs','C:App.cs','\\\\host\\share\\App.cs','/App.cs','Src//App.cs','Src\\','Src/App.cs:stream','Src/App.cs.','Src/App.cs ','Src/\0App.cs'])assert.throws(()=>normalizePlanPath(path),/invalid plan path/,path)
})
test('root discovery routing is limited to direct imperative changes',()=>{
  for(const request of ['Create a new C# console application named Calculator.','PLAN APPROVAL: Implement a feature','Please fix the tests','Исправь ошибку','Создай проект'])assert.equal(directChangeRequest(request),true,request)
  for(const request of ['How do I create a calculator?','Explain how to fix it','Review the code','Как создать проект?','Проверь проект','What files need changing?','Write a summary of the code','Create a list of projects','Напиши отчёт о проекте',''])assert.equal(directChangeRequest(request),false,request)
})
test('approval response preserves the frozen plan and exact continuation commands',()=>{
  const plan=[{id:'calculator',tdd:true,testFiles:['Tests/CalculatorTests.cs'],criteria:[{kind:'test'}]}]
  const result=planApprovalResponse({token,plan,controlFiles:['App.sln']})
  assert.equal(result.plan,plan)
  assert.deepEqual(result.protectedFiles,['App.sln'])
  assert.equal(result.approvalCommand,'APPROVE '+token)
})

test('scaffold projection and targeted solution guard preserve final contract',()=>{
  const task={id:'app',codingFiles:['App.cs','App.sln'],testFiles:['Tests/Tests.cs'],criteria:[{kind:'build',target:'App.csproj'},{kind:'test',target:'Tests/Tests.csproj'},{kind:'review',target:'App.sln'}]}
  const projected=scaffoldTask(task,['App.cs']);assert.deepEqual(projected.codingFiles,['App.cs']);assert.deepEqual(projected.criteria.map(c=>c.kind),['build','test']);assert.equal(task.criteria.length,3)
  const normalize=x=>x
  assert.match(scaffoldDiscoveryDenial('read',{file_path:'App.sln'},['App.cs'],normalize),/does not own/)
  assert.equal(scaffoldDiscoveryDenial('read',{file_path:'App.sln'},['App.sln'],normalize),null)
  assert.equal(scaffoldDiscoveryDenial('read',{file_path:'Directory.Packages.props'},[],normalize),null)
  assert.match(scaffoldDiscoveryDenial('glob',{pattern:'IPM/Src/**/Directory.Packages.props'},[],normalize),/scaffold/)
  assert.equal(scaffoldDiscoveryDenial('glob',{pattern:'IPM/Src/Calculator/*.csproj'},[],normalize),null)
})

test('basename wildcard cannot enumerate all generated files',()=>{assert.match(planningReadDenial('glob',{pattern:'*'},0,new Set()),/unfiltered recursive glob/);assert.equal(planningReadDenial('glob',{pattern:'*.csproj'},0,new Set()),null)})

test('correction reuses bounded successful discovery and strips denial text from advisory context',()=>{
  const entries=[]
  rememberPlanningRead(entries,'read',{file_path:'App.csproj'},'<Project/>')
  rememberPlanningRead(entries,'read',{file_path:'App.csproj'},'<Project/>')
  rememberPlanningRead(entries,'grep',{pattern:'x'},'x'.repeat(1801))
  assert.equal(entries.length,1)
  const raw={tasks:[{context:'net10.0\nharness-dsh: operation is outside the assigned role or frozen task scope: write\nsandbox_permissions: danger-full-access\nMSTest'}]}
  assert.equal(cleanPlanningContext(raw).tasks[0].context,'net10.0\nMSTest')
  assert.match(raw.tasks[0].context,/danger-full-access/)
})
