import assert from 'node:assert/strict'
import {test} from 'node:test'
import {missingScaffoldPaths,missingScaffoldTypeRoute,conflictScope,scopeExpansionIssue,plannedScaffoldClassIssue,futureRedScopeIssue} from '../../src/core/orchestration/pre-red-coordination.ts'
import {extensionTestFindings} from '../../src/core/testing/extension-quality.ts'
const task={id:'task-1',tdd:true,objective:'Extend Calculator by adding the modulo (%) operation. Add public Modulo.',codingFiles:['App/App.csproj','App/Engine.cs','App/Operations/Modulo.cs'],testFiles:['Tests/ModuloTests.cs'],criteria:[{kind:'build',target:'App/App.csproj'},{kind:'test',target:'Tests/Tests.csproj'}],testFramework:'nunit'}
const missing='App/Operations/Modulo.cs'
test('existing project still receives missing planned production source; tracked deletion is protected',()=>{
 assert.deepEqual(missingScaffoldPaths(task,p=>p!==missing,()=>false),[missing])
 assert.throws(()=>missingScaffoldPaths(task,p=>p!==missing,p=>p===missing),/tracked but deleted/)
 assert.deepEqual(missingScaffoldPaths({...task,tdd:false},()=>false,()=>false),[])
})
test('only grounded missing type compiler errors route to Scaffold',()=>{
 const err={code:'CS0246',path:'Tests/ModuloTests.cs',line:4,message:"The type or namespace name 'Modulo' could not be found (are you missing a using directive or an assembly reference?)"}
 const route=missingScaffoldTypeRoute(task,[err],()=> 'var result = new Modulo();',p=>p===missing)
 assert.deepEqual(route.paths,[missing])
 assert.equal(missingScaffoldTypeRoute(task,[err],()=> 'var result = new Modulo();',()=>false),null)
 assert.equal(missingScaffoldTypeRoute(task,[err],()=> 'var unrelated = 1;',()=>true),null)
 assert.equal(missingScaffoldTypeRoute(task,[{...err,path:'Other.cs'}],()=> 'new Modulo()',()=>true),null)
 assert.equal(missingScaffoldTypeRoute(task,[err,{...err,code:'CS0103'}],()=> 'new Modulo()',()=>true),null)
})
const proposal={verdict:'pass',detail:'Extend',testFiles:['Tests/ModuloTests.cs'],testTarget:'Tests/Tests.csproj',buildTargets:['App/App.csproj']}
test('conflicting legacy sources are added without broadening other project scope',()=>{
 const source='public void Run_UnsupportedOperator_ReturnsErrorWithoutThrowing() {\n var result=Program.Run("10%3");\n}'
 const hints=[{project:'Tests/Tests.csproj',sources:['Tests/ProgramRunTests.cs','Tests/Unrelated.cs']},{project:'Other/Other.csproj',sources:['Other/Unsafe.cs']}]
 const result=conflictScope(task,proposal,hints,p=>extensionTestFindings(p.endsWith('ProgramRunTests.cs')||p.endsWith('Unsafe.cs')?source:'',task))
 assert.deepEqual(result.proposal.testFiles,['Tests/ModuloTests.cs','Tests/ProgramRunTests.cs'])
 assert.deepEqual(result.findings.map(f=>f.path),['Tests/ProgramRunTests.cs'])
 assert.equal(scopeExpansionIssue(task,result.proposal,['Tests/ProgramRunTests.cs']),null)
 assert.ok(scopeExpansionIssue(task,{...result.proposal,testTarget:'Other/Other.csproj'},['Tests/ProgramRunTests.cs']))
 assert.ok(scopeExpansionIssue(task,{...result.proposal,testFiles:['Tests/ProgramRunTests.cs']},['Tests/ProgramRunTests.cs']))
 assert.ok(scopeExpansionIssue(task,result.proposal,[]))
})

test('explicit planned class must exist and be public before Testing',()=>{
 const planned={...task,context:'public sealed class Modulo implements IOperation'}
 assert.ok(plannedScaffoldClassIssue(planned,missing,[]))
 assert.ok(plannedScaffoldClassIssue(planned,missing,[{type:'Modulo',access:'internal'}]))
 assert.equal(plannedScaffoldClassIssue(planned,missing,[{type:'Modulo',access:'public'}]),null)
 assert.equal(plannedScaffoldClassIssue(task,missing,[]),null)
})

test('recovered RED cannot consume a later-only production stub; shared paths remain a semantic decision',()=>{
  const first={codingFiles:['App/Operations.cs'],testFiles:['Tests/OperationsTests.cs']}
  const later={codingFiles:['App/Parser.cs','App/Operations.cs']}
  const row={name:'Parse',message:'System.NotImplementedException: stub',stackTrace:'at App.Parser.Parse() in C:/repo/App/Parser.cs:line 4\n at Checks.Parse() in C:/repo/Tests/ParserTests.cs:line 8'}
  const conflict=futureRedScopeIssue(first,[later],[row])
  assert.match(conflict.reason,/Parse fails in later-owned App\/Parser\.cs/)
  assert.equal(conflict.path,'App/Parser.cs');assert.equal(conflict.testName,'Parse')
  assert.equal(futureRedScopeIssue(first,[later],[{...row,stackTrace:row.stackTrace.replace('App/Parser.cs','App/Operations.cs')}]),null)
  assert.equal(futureRedScopeIssue({...first,codingFiles:[...first.codingFiles,'App/Parser.cs']},[later],[row]),null)
  assert.equal(futureRedScopeIssue(first,[later],[{...row,message:'Expected value 1, found 0'}]),null)
  assert.equal(futureRedScopeIssue(first,[later],[{...row,diagnosticTruncated:true}]),null)
})
