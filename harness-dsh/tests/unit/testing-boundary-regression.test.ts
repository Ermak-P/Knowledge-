import assert from 'node:assert/strict'
import {test} from 'node:test'
import {assertionOwner,helperAssertionFindings,productionAssertionFindings} from '../../src/core/testing/test-assertion-boundary.ts'
import {newPublicClassIssues} from '../../src/dotnet/compiler/compile-routing.ts'
import {createTestingCheckProgress} from '../../src/core/testing/testing-author-policy.ts'
import {proposeSolutionRegistration,solutionRegistrationIssue,missingSolutionProjects} from '../../src/dotnet/discovery/shared-solution.ts'
import {redFailureCause} from '../../src/core/testing/red-cause-policy.ts'
import {preservesTestInventory,mergeTestInventory} from '../../src/core/testing/test-result-inventory.ts'
import {activationPhase} from '../../src/core/orchestration/activation-phase.ts'
import {frozenProposalMode} from '../../src/core/testing/repair-proposal.ts'
import {canReturnBuildFailureToCoding} from '../../src/core/recovery/compile-repair.ts'

test('helper/setup assertions and ordinary infrastructure exceptions never qualify as RED',()=>{
  const source='[Test]\npublic void Executes() { Read().Should().Be(5); }\nprivate static int Read() { File.Exists(path).Should().BeTrue(); return 5; }\n[SetUp]\npublic void Init() { host.Should().NotBeNull(); }\n'
  assert.deepEqual(helperAssertionFindings(source).map(x=>x.kind),['assertion-in-test-helper','assertion-in-test-helper'])
  assert.equal(assertionOwner(source,2),'test')
  assert.equal(assertionOwner(source,3),'helper')
  const task={codingFiles:['App.cs'],testFiles:['Tests.cs']}
  const row={message:'NUnit.Framework.AssertionException: expected true',stackTrace:'at FluentAssertions.Primitives.BooleanAssertions.BeTrue()\nat Tests.Read() in C:/repo/Tests.cs:line 3\nat Tests.Executes() in C:/repo/Tests.cs:line 2'}
  assert.equal(redFailureCause(row,task,()=>source),'assertion-outside-test-method')
  assert.equal(redFailureCause({...row,stackTrace:'at FluentAssertions.Numeric.NumericAssertions.Be()\nat Tests.Executes() in C:/repo/Tests.cs:line 2'},task,()=>source),'fluent-assertion')
  assert.equal(redFailureCause({...row,message:'System.Exception: missing host'},task,()=>source),'unexpected-exception:System.Exception')
  assert.equal(redFailureCause(row,task,()=>''),'assertion-source-unqualified')
  assert.deepEqual(helperAssertionFindings(source.replace('File.Exists(path).Should().BeTrue();','if (!File.Exists(path)) throw new Exception("missing host");').replace('host.Should().NotBeNull();','if(host==null) throw new Exception("missing host");')),[])
})
test('process read before explicit start is a test helper defect',()=>{
  assert.equal(helperAssertionFindings('private static void Run(){ var output = process.StandardOutput; process.Start(); }')[0].kind,'process-read-before-start')
})

test('Testing prevents repeated failed source states, not distinct repairs',()=>{
  const p=createTestingCheckProgress()
  const value={kind:'test',outcome:'fail',classifier:'compile_failure',compileErrors:[{code:'CS0122',path:'Tests.cs',message:'inaccessible'}]}
  assert.equal(p.before('test','A',false),null)
  assert.equal(p.after('test','A',value),null)
  assert.equal(p.before('test','B',false),null)
  assert.equal(p.after('test','B',value),null)
  assert.equal(p.before('test','A',false).classifier,'unchanged_test_inputs')
  assert.equal(p.after('test','C',value),'Repeated identical runner defects across changed source states: test')
  assert.equal(p.before('build','A',false),null)
  const ok={kind:'test',outcome:'fail',classifier:'test_failure'}
  assert.equal(p.after('test','D',ok,[{name:'test1',cause:'not-implemented'}]),null)
  assert.equal(p.before('test','D',false),null)
  assert.equal(p.before('test','D',true).classifier,'unchanged_test_inputs')
})

test('automatic solution registration copies exact unambiguous sibling conventions',()=>{
  const projectId='{11111111-1111-1111-1111-111111111111}',folderId='{22222222-2222-2222-2222-222222222222}'
  const sln=['Microsoft Visual Studio Solution File, Format Version 12.00','Project("{2150E333-8FDC-42A3-9474-1A3956D46DE8}") = "Tools", "Tools", "'+folderId+'"','EndProject','Project("{9A19103F-16F7-4668-BE54-9A1E7A4F7556}") = "Old", "Tools\\Old\\Old.csproj", "'+projectId+'"','EndProject','Global','\tGlobalSection(SolutionConfigurationPlatforms) = preSolution','\t\tDebug|Any CPU = Debug|Any CPU','\tEndGlobalSection','\tGlobalSection(ProjectConfigurationPlatforms) = postSolution','\t\t'+projectId+'.Debug|Any CPU.ActiveCfg = Debug|Any CPU','\t\t'+projectId+'.Debug|Any CPU.Build.0 = Debug|Any CPU','\tEndGlobalSection','\tGlobalSection(NestedProjects) = preSolution','\t\t'+projectId+' = '+folderId,'\tEndGlobalSection','EndGlobal',''].join('\r\n')
  const target='Src/Tools/New/New.csproj',xml='<Project Sdk="Microsoft.NET.Sdk"></Project>'
  const guid=()=> '33333333-3333-3333-3333-333333333333'
  const next=proposeSolutionRegistration('Src/App.sln',sln,target,xml,guid)
  assert.ok(next)
  assert.equal(solutionRegistrationIssue('Src/App.sln',sln,next,[target]),null)
  assert.deepEqual(missingSolutionProjects({sharedFiles:['Src/App.sln'],criteria:[{kind:'test',target}]},'testing',()=>next),[])
  assert.equal(proposeSolutionRegistration('Src/App.sln',sln,'Src/Other/New/New.csproj',xml,guid),null)
  assert.equal(proposeSolutionRegistration('Src/App.sln',sln,target,'<Project><Platforms>x64</Platforms></Project>',guid),null)
})
test('production explicitly importing FluentAssertions or referencing its package is invalid',()=>{
  assert.equal(productionAssertionFindings('App.cs','using FluentAssertions;\npublic class App {}').length,1)
  assert.equal(productionAssertionFindings('App.csproj','<PackageReference Include="FluentAssertions" />').length,1)
  assert.deepEqual(productionAssertionFindings('App.cs','// using FluentAssertions;\npublic class App {}'),[])
})

test('new classes are public without an explicit API inventory; existing classes stay untouched',()=>{
  const inspect=(source,prior=null)=>newPublicClassIssues('App.cs',source,prior)
  assert.equal(inspect('namespace App; internal class Program { public static void Main() {} }').length,1)
  assert.equal(inspect('namespace App; class Service {}').length,1)
  assert.deepEqual(inspect('namespace App; public static class Program { public static void Main() {} }'),[])
  assert.deepEqual(inspect('namespace App; internal class Old {}','namespace App; internal class Old {}'),[])
  assert.equal(inspect('namespace App; internal class Old {} internal class New {}','namespace App; internal class Old {}')[0].type,'App.New')
  assert.deepEqual(inspect('namespace App; internal struct Value {}'),[])
})


test('new test project can copy a unique referenced sibling rather than guessing across conflicting peers',()=>{
  const a='{11111111-1111-1111-1111-111111111111}',b='{22222222-2222-2222-2222-222222222222}',type='{9A19103F-16F7-4668-BE54-9A1E7A4F7556}'
  const sln=['Microsoft Visual Studio Solution File, Format Version 12.00','Project("'+type+'") = "App", "Tools\\App\\App.csproj", "'+a+'"','EndProject','Project("'+type+'") = "Other", "Tools\\Other\\Other.csproj", "'+b+'"','EndProject','Global','\tGlobalSection(SolutionConfigurationPlatforms) = preSolution','\t\tDebug|Any CPU = Debug|Any CPU','\tEndGlobalSection','\tGlobalSection(ProjectConfigurationPlatforms) = postSolution','\t\t'+a+'.Debug|Any CPU.ActiveCfg = Debug|Any CPU','\t\t'+a+'.Debug|Any CPU.Build.0 = Debug|Any CPU','\t\t'+b+'.Debug|Any CPU.ActiveCfg = Debug|x64','\t\t'+b+'.Debug|Any CPU.Build.0 = Debug|x64','\tEndGlobalSection','EndGlobal',''].join('\r\n')
  const target='Src/Tools/App.Tests/App.Tests.csproj',xml='<Project Sdk="Microsoft.NET.Sdk"></Project>',guid=()=> '33333333-3333-3333-3333-333333333333'
  assert.equal(proposeSolutionRegistration('Src/App.sln',sln,target,xml,guid),null)
  const result=proposeSolutionRegistration('Src/App.sln',sln,target,xml,guid,['Src/Tools/App/App.csproj'])
  assert.ok(result)
  assert.equal(solutionRegistrationIssue('Src/App.sln',sln,result,[target]),null)
  assert.deepEqual(missingSolutionProjects({sharedFiles:['Src/App.sln'],criteria:[{kind:'test',target}]},'testing',()=>result),[])
})


test('non-TDD Testing returns only trusted, scoped production build failures to Coding',()=>{
  const task={tdd:false,codingFiles:['App/Calculator.cs'],testFiles:['Tests/Tests.cs']}
  const error={path:'App/Calculator.cs',code:'CS1002'}
  const receipt={kind:'build',outcome:'fail',classifier:'compile_failure',compileErrors:[error]}
  assert.equal(canReturnBuildFailureToCoding(task,receipt,'rework'),true)
  for(const candidate of [
    {...receipt,outcome:'unverified'}, {...receipt,classifier:'infra_failure'}, {...receipt,kind:'test'},
    {...receipt,compileErrors:[]}, {...receipt,compileErrors:[error,{path:'Other.cs',code:'CS1002'}]},
    {...receipt,compileErrors:[{path:'Tests/Tests.cs',code:'CS1002'}]}, {...receipt,compileErrors:[{...error,code:'MSB1234'}]}
  ])assert.equal(canReturnBuildFailureToCoding(task,candidate,'rework'),false)
  assert.equal(canReturnBuildFailureToCoding({...task,tdd:true},receipt,'rework'),false)
  assert.equal(canReturnBuildFailureToCoding(task,receipt,'blocked'),false)
  assert.equal(canReturnBuildFailureToCoding(task,receipt,'pass'),false)
})


test('test inventory comparison and merge retain duplicate execution identities',()=>{
  assert.equal(preservesTestInventory(['A','B','A'],['A','A']),true)
  assert.equal(preservesTestInventory(['A','B'],['A','A']),false)
  assert.equal(preservesTestInventory(['A','A'],['B']),false)
  assert.deepEqual(mergeTestInventory(['A','A','B'],[{name:'A'},{name:'B'},{name:'B'},{name:'C'}]),['A','A','B','B','C'])
})

test('activation phases preserve role-specific repair precedence',()=>{
  const cases=[['planning',{},'planning'],['verification',{mode:'plan-coverage'},'plan-coverage-review'],['verification',{mode:'green-diagnosis'},'green-diagnosis'],['verification',{mode:'test-coverage'},'test-coverage'],['refactoring',{mode:'refactor'},'refactor'],['refactoring',{mode:'refactor',repairEvidence:{}},'refactor-repair'],['coding',{mode:'scaffold'},'scaffold'],['coding',{mode:'scaffold',scaffoldRepair:true},'scaffold-repair'],['testing',{mode:frozenProposalMode},'frozen-test-proposal'],['testing',{mode:'RED-repair',compileRepair:{},baselineCompileRepair:true,qualityIssues:[]},'baseline-compile-repair'],['testing',{mode:'RED-repair',compileRepair:{},qualityIssues:[]},'red-compile-repair'],['testing',{mode:'RED-repair',qualityIssues:[],coverageIssues:[]},'red-test-quality-repair'],['testing',{mode:'RED-repair',coverageIssues:[],observedRed:{}},'red-test-coverage-repair'],['testing',{mode:'RED-repair',observedRed:{}},'red-test-outcome-repair'],['testing',{mode:'RED-repair'},'testing'],['reviewing',{},'reviewing']]
  for(const [role,extra,expected] of cases)assert.equal(activationPhase(role,extra),expected)
})
