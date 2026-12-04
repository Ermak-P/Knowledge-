import assert from 'node:assert/strict'
import {test} from 'node:test'
import {continuation,validateQuestions,planningReadKey,planningReadDenial,planningTestHints,planningPlacementHints,planningSourceRoots,validateConsoleEntryPoints,validateTestableApiContracts,normalizePlanPath,directChangeRequest,planApprovalResponse,scaffoldTask,scaffoldDiscoveryDenial,rememberPlanningRead,cleanPlanningContext,validateFrameworkContinuity,plannedFramework,validateDirectTestApis} from '../src/planning-boundary.ts'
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

test('archive entry-point contract is rejected before authorization while ordinary legal entry points pass',()=>{
  const task={id:'calculator-console',objective:'Create a C# console application',codingFiles:['App/Program.cs'],criteria:[{kind:'build',target:'App/App.csproj'},{kind:'review',target:'App/Program.cs',desc:''}]}
  const check=desc=>validateConsoleEntryPoints([{...task,criteria:[task.criteria[0],{...task.criteria[1],desc}]}])
  for(const desc of [
    'Program.Main accepts optional injected TextReader/TextWriter so console I/O is testable',
    'public static int Main(string[] args, TextReader input = null, TextWriter output = null)',
    'public static string Main(string[] args)',
    'public int Main(string[] args)',
    'public static async void Main()',
    'public static int Main(int value)'
  ])assert.throws(()=>check(desc),/invalid C# console entry-point contract/)
  for(const desc of [
    'public static int Main(string[] args) delegates to Run(TextReader input, TextWriter output)',
    'static async Task<int> Main(string[] args)',
    'static void Main()',
    'Main(string[] args) delegates to Run which accepts TextReader/TextWriter',
    'Main() uses TextReader from Console.In',
    'Use Main(string[] args) as entry point and a separate overload Main(TextReader input, TextWriter output)'
  ])assert.doesNotThrow(()=>check(desc),desc)
  assert.doesNotThrow(()=>validateConsoleEntryPoints([{...task,objective:'Modify library API',criteria:[task.criteria[0],{...task.criteria[1],desc:'Main(TextReader input, TextWriter output)'}]}]))
})
test('utility placement hints contain only actual discovered project paths; short change requests route to Harness',()=>{
  const paths=['IPM/Src/Backend/A.UnitTests/A.UnitTests.csproj','IPM/Src/Tools/B.UnitTests/B.UnitTests.csproj','IPM/Src/Utilities/C.Tests/C.Tests.csproj']
  assert.deepEqual(planningPlacementHints('Create a new console application Calculator',paths),paths.slice(1))
  assert.deepEqual(planningPlacementHints('Create a backend service console worker',paths),[])
  assert.deepEqual(planningPlacementHints('Create a console utility',paths.slice(0,1)),[])
  for(const req of ['Исправь','исправь!','доработай','Fix','Implement.'])assert.equal(directChangeRequest(req),true)
  for(const req of ['Объясни','Fix?','How to fix?'])assert.equal(directChangeRequest(req),false)
})


test('archive internal Program and direct Run contract must be corrected before writes',()=>{
  const program='Tools/Calculator/Program.cs',tests='Tools/Calculator.UnitTests/ProgramTests.cs',project='Tools/Calculator.UnitTests/Calculator.UnitTests.csproj'
  const task={id:'calculator',tdd:true,codingFiles:[program],testFiles:[tests,project],criteria:[
    {kind:'review',target:program,desc:'Program.cs declares namespace Calculator with an internal Program class exposing public static void Main(string[] args) that delegates to a testable Run(TextReader, TextWriter) method (or equivalent) reading two numbers.'},
    {kind:'review',target:tests,desc:'ProgramTests.cs exercises Run(TextReader, TextWriter) with valid input and invalid input, asserting console output.'}]}
  assert.throws(()=>validateTestableApiContracts([task]),/invalid cross-assembly API contract/)
  const update=(a,b)=>({...task,criteria:task.criteria.map(c=>({...c,desc:c.desc.replace(a,b)}))})
  assert.doesNotThrow(()=>validateTestableApiContracts([update('internal Program','public Program')]))
  const facade={...task,criteria:[{...task.criteria[0],desc:'internal Program class delegates to public ConsoleRunner.Run(TextReader, TextWriter)'},{...task.criteria[1],desc:'Exercise ConsoleRunner.Run(TextReader, TextWriter)'}]}
  assert.doesNotThrow(()=>validateTestableApiContracts([facade]))
  const friend={...task,criteria:[...task.criteria,{kind:'review',target:program,desc:'Declare InternalsVisibleTo("Calculator.UnitTests") in Program.cs.'}]}
  assert.doesNotThrow(()=>validateTestableApiContracts([friend]))
  assert.throws(()=>validateTestableApiContracts([{...friend,criteria:friend.criteria.map(c=>({...c,desc:c.desc.replace('Calculator.UnitTests','Other.Tests')}))}]),/invalid cross-assembly/)
  const privateMember={...task,criteria:[{...task.criteria[0],desc:'public Program class exposes private static void Run(TextReader, TextWriter)'},task.criteria[1]]}
  assert.throws(()=>validateTestableApiContracts([privateMember]),/invalid cross-assembly/)
})

test('utility placement derives nested source roots from real project inventory',()=>{
  const paths=['IPM/Src/Backend/A/A.csproj','IPM/Src/Tools/B/B.csproj','IPM/Src/Backend/C.Tests/C.Tests.csproj','Other/Source/D/D.csproj']
  assert.deepEqual(planningPlacementHints('Create console utility',paths),['IPM/Src/Tools/B/B.csproj'])
  assert.deepEqual(planningSourceRoots('Create console utility',paths),['IPM/Src','Other/Source'])
  assert.deepEqual(planningSourceRoots('Fix API',paths),[])
  assert.deepEqual(planningSourceRoots('Create console utility',['A/A.csproj']),[])
})


test('December 4: public Run inside internal static Program is not accessible to a separate test project',()=>{
  const app='Src/Tools/Calculator/Program.cs',tests='Src/Tools/Calculator.UnitTests/RunTests.cs'
  const task={id:'calculator',tdd:true,codingFiles:[app],testFiles:[tests,'Src/Tools/Calculator.UnitTests/Calculator.UnitTests.csproj'],criteria:[
    {kind:'review',target:app,desc:'Program.cs contains internal static class Program with static int Main(string[] args) that delegates to public static int Run(TextReader input, TextWriter output); Run prompts for the first number.'},
    {kind:'review',target:tests,desc:'RunTests.cs drives Run(TextReader, TextWriter) with scripted readers/writers.'}
  ]}
  assert.throws(()=>validateTestableApiContracts([task]),/invalid cross-assembly API contract/)
  assert.doesNotThrow(()=>validateTestableApiContracts([{...task,criteria:task.criteria.map(c=>({...c,desc:c.desc.replace('internal static class Program','public static class Program')}))}]))
})


test('December 4 archive: arbitrary internal Calculator with exposed public methods and behavioral test prose is rejected',()=>{
  const task={id:'calc',tdd:true,codingFiles:['App/Program.cs'],testFiles:['Tests/Tests.csproj','Tests/T.cs'],criteria:[
    {id:'api',kind:'review',target:'App/Program.cs',desc:'Program.cs declares internal static class Calculator with public static string Calculate(decimal left, decimal right, char operation) plus a valid static int Main(string[] args) that delegates to a public static int Run(TextReader input, TextWriter output) in the same class'},
    {id:'behavior',kind:'review',target:'Tests/T.cs',desc:'Tests cover all four operations, invalid input, prompt-before-read ordering and end-of-input'}]}
  assert.throws(()=>validateTestableApiContracts([task]),/invalid cross-assembly API contract/)
  assert.doesNotThrow(()=>validateTestableApiContracts([{...task,criteria:task.criteria.map(c=>({...c,desc:c.desc.replace('internal static class','public static class')}))}]))
})

test('unrelated corrections cannot silently replace the chosen test framework',()=>{
  const old={id:'calc',objective:'Create app (NUnit)',testFramework:'nunit'}
  assert.throws(()=>validateFrameworkContinuity([old],[{...old,objective:'Create app (MSTest)',testFramework:'mstest'}]),/changed test framework/)
  assert.throws(()=>plannedFramework({...old,testFramework:'mstest'}),/conflicts with objective/)
  assert.doesNotThrow(()=>validateFrameworkContinuity([old],[{...old,objective:'Create app in sibling directory (NUnit)'}]))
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
