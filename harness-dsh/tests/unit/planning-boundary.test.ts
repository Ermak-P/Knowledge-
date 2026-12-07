import assert from 'node:assert/strict'
import {test} from 'node:test'
import {continuation,validateQuestions,planningReadKey,planningReadDenial,planningTestHints,planningPlacementHints,planningSourceRoots,normalizePlanPath,directChangeRequest,planApprovalResponse,scaffoldTask,scaffoldDiscoveryDenial,rememberPlanningRead,rememberPlanningSessionReads,cleanPlanningContext,plannedFramework,validateDirectTestApis} from '../../src/core/planning/planning-boundary.ts'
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
  assert.match(scaffoldDiscoveryDenial('read',{file_path:'Directory.Packages.props'},[],normalize),/central package catalogue/)
  assert.equal(scaffoldDiscoveryDenial('grep',{path:'Directory.Packages.props',pattern:'Newtonsoft.Json'},[],normalize),null)
  assert.match(scaffoldDiscoveryDenial('grep',{path:'Directory.Packages.props',pattern:'MSTest|Test.Sdk'},[],normalize),/test dependencies/)
  assert.match(scaffoldDiscoveryDenial('read',{file_path:'Tools/Ref.UnitTests.csproj'},[],normalize),/test project conventions/)
  assert.equal(scaffoldDiscoveryDenial('read',{file_path:'Tools/Ref.csproj'},[],normalize),null)
  assert.match(scaffoldDiscoveryDenial('glob',{pattern:'IPM/Src/**/Directory.Packages.props'},[],normalize),/scaffold/)
  assert.equal(scaffoldDiscoveryDenial('glob',{pattern:'IPM/Src/Calculator/*.csproj'},[],normalize),null)
})

test('basename wildcard cannot enumerate all generated files',()=>{assert.match(planningReadDenial('glob',{pattern:'*'},0,new Set()),/unfiltered recursive glob/);assert.equal(planningReadDenial('glob',{pattern:'*.csproj'},0,new Set()),null)})

test('correction reuses bounded successful discovery and strips denial text from advisory context',()=>{
  const entries=[]
  rememberPlanningRead(entries,'read',{file_path:'App.csproj'},'<Project/>')
  rememberPlanningRead(entries,'read',{file_path:'App.csproj'},'<Project/>')
  rememberPlanningRead(entries,'grep',{pattern:'x'},'x'.repeat(10001))
  rememberPlanningRead(entries,'read',{file_path:'Tests.cs'},[{type:'text',text:'source'.repeat(700)}])
  rememberPlanningRead(entries,'grep',{pattern:'denied'},'Error: denied')
  assert.equal(entries.length,2)
  assert.equal(entries[1].value,'source'.repeat(700))
  const raw={tasks:[{context:'net10.0\nharness-dsh: operation is outside the assigned role or frozen task scope: write\nsandbox_permissions: danger-full-access\nMSTest'}]}
  assert.equal(cleanPlanningContext(raw).tasks[0].context,'net10.0\nMSTest')
  assert.match(raw.tasks[0].context,/danger-full-access/)
})

test('utility placement hints contain only actual discovered project paths; short change requests route to Harness',()=>{
  const paths=['IPM/Src/Backend/A.UnitTests/A.UnitTests.csproj','IPM/Src/Tools/B.UnitTests/B.UnitTests.csproj','IPM/Src/Utilities/C.Tests/C.Tests.csproj']
  assert.deepEqual(planningPlacementHints('Create a new console application Calculator',paths),paths.slice(1))
  assert.deepEqual(planningPlacementHints('Create a backend service console worker',paths),[])
  assert.deepEqual(planningPlacementHints('Create a console utility',paths.slice(0,1)),[])
  for(const req of ['Исправь','исправь!','доработай','Fix','Implement.'])assert.equal(directChangeRequest(req),true)
  for(const req of ['Объясни','Fix?','How to fix?'])assert.equal(directChangeRequest(req),false)
})


test('utility placement derives nested source roots from real project inventory',()=>{
  const paths=['IPM/Src/Backend/A/A.csproj','IPM/Src/Tools/B/B.csproj','IPM/Src/Backend/C.Tests/C.Tests.csproj','Other/Source/D/D.csproj']
  assert.deepEqual(planningPlacementHints('Create console utility',paths),['IPM/Src/Tools/B/B.csproj'])
  assert.deepEqual(planningSourceRoots('Create console utility',paths),['IPM/Src','Other/Source'])
  assert.deepEqual(planningSourceRoots('Fix API',paths),[])
  assert.deepEqual(planningSourceRoots('Create console utility',['A/A.csproj']),[])
})


test('testApi member is a single name, not a signature or a declaration list',()=>{
  const base={codingFiles:['Src/Service.cs']}
  const api={path:'Src/Service.cs',type:'App.Service',member:'Execute'}
  assert.deepEqual(validateDirectTestApis({...base,testApi:[api]},'tasks[0]'),[api])
  for(const member of ['Execute(decimal a)','public static decimal Execute(decimal a)','Add(); Subtract()','public static decimal Add(decimal a, decimal b); public static decimal Subtract(decimal a, decimal b)']){
    assert.throws(()=>validateDirectTestApis({...base,testApi:[{...api,member}]},'tasks[0]'),/ONE bare member identifier/)
  }
})

test('central package catalogues use bounded reads even below the general byte threshold',()=>{
 const seen=new Set()
 assert.match(planningReadDenial('read',{file_path:'Directory.Packages.props'},12000,seen),/central package catalogue/)
 assert.equal(planningReadDenial('read',{file_path:'Directory.Packages.props',limit:100},12000,seen),null)
 assert.equal(planningReadDenial('read',{file_path:'App.csproj'},12000,seen),null)
})

test('framework selection uses only explicit structured facts',()=>{
  assert.equal(plannedFramework({objective:'Avoid NUnit; use existing test framework',testFramework:'xunit'}),'xunit')
  assert.equal(plannedFramework({objective:'NUnit is obsolete'}),null)
})


test('Planning retains nested successful native text results, not errors, and prioritizes actual source reads',()=>{
  const entries=[]
  for(let i=0;i<20;i++)rememberPlanningRead(entries,'glob',{pattern:'*.csproj',path:'area'+i},{isError:false,content:[{type:'text',text:'A.csproj'}]})
  assert.equal(entries.length,20)
  assert.equal(rememberPlanningRead(entries,'read',{file_path:'App.csproj'},{isError:false,value:{kind:'accept',payload:42},message:{content:[{type:'text',text:'<Project>net10.0</Project>'}]}}),true)
  assert.equal(entries.length,20)
  assert.equal(entries.at(-1).name,'read')
  assert.equal(entries.at(-1).value,'<Project>net10.0</Project>')
  assert.equal(rememberPlanningRead(entries,'read',{file_path:'Denied.cs'},{isError:true,content:[{type:'text',text:'secret error'}]}),false)
  assert.equal(entries.some(x=>x.args.file_path==='Denied.cs'),false)
})

test('native successful tool results restore planning evidence by call identity',()=>{
 const entries=[]
 const events=[
  {type:'tool/call',data:{name:'read',callId:'a',arguments:JSON.stringify({file_path:'App/App.csproj'})}},
  {type:'tool/result',data:{message:{toolCallId:'a',isError:false,content:[{type:'text',text:'<Project>observed</Project>'}]}}},
  {type:'tool/call',data:{name:'read',callId:'b',arguments:{file_path:'missing'}}},
  {type:'tool/result',data:{message:{source:{callId:'b'},isError:true,content:[{type:'text',text:'not found'}]}}}
 ]
 assert.deepEqual(rememberPlanningSessionReads(entries,events),['App/App.csproj'])
 assert.match(JSON.stringify(entries),/observed/)
 assert.doesNotMatch(JSON.stringify(entries),/not found/)
})

test('extension requests route directly to Harness without Main discovery',()=>{
 for(const request of ['Extend the existing Calculator application by adding the modulo (%) operation.','Расширь калькулятор','Complete the implementation'])assert.equal(directChangeRequest(request),true)
 for(const request of ['How can I extend the calculator?','Explain how to extend it'])assert.equal(directChangeRequest(request),false)
})
