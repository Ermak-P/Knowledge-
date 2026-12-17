import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {createSharedRegistration} from '../../src/core/orchestration/shared-registration.ts'
import {createScaffoldTransaction} from '../../src/core/workspace/scaffold-transaction.ts'
import {solutionRegistrationIssue,registrationProjects,missingSolutionProjects,proposeSolutionRegistration} from '../../src/dotnet/discovery/shared-solution.ts'
import {fixtureSolutionMembers} from '../fixtures/solution-members.ts'
const solution='IPM/Src/Ipm.sln'
const folder='{11111111-1111-1111-1111-111111111111}',existing='{22222222-2222-2222-2222-222222222222}',app='{33333333-3333-3333-3333-333333333333}',tests='{44444444-4444-4444-4444-444444444444}'
const type='{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}'
const project=(name,path,id)=>'Project("'+type+'") = "'+name+'", "'+path+'", "'+id+'"\nEndProject\n'
const config=id=>'\t\t'+id+'.Debug|Any CPU.ActiveCfg = Debug|Any CPU\n\t\t'+id+'.Debug|Any CPU.Build.0 = Debug|Any CPU\n'
const before='Microsoft Visual Studio Solution File, Format Version 12.00\nProject("{2150E333-8FDC-42A3-9474-1A3956D46DE8}") = "Tools", "Tools", "'+folder+'"\nEndProject\n'+project('Existing','Existing\\Existing.csproj',existing)+'Global\n\tGlobalSection(SolutionConfigurationPlatforms) = preSolution\n\t\tDebug|Any CPU = Debug|Any CPU\n\tEndGlobalSection\n\tGlobalSection(ProjectConfigurationPlatforms) = postSolution\n'+config(existing)+'\tEndGlobalSection\n\tGlobalSection(NestedProjects) = preSolution\n\tEndGlobalSection\nEndGlobal\n'
const prod='IPM/Src/Tools/Calculator/Calculator.csproj',testProject='IPM/Src/Tools/Calculator.UnitTests/Calculator.UnitTests.csproj'
const addBlock=(s,name,path,id)=>s.replace('\nGlobal\n','\n'+project(name,path,id)+'Global\n')
const addMappings=(s,id)=>s.replace('\tGlobalSection(ProjectConfigurationPlatforms) = postSolution\n','\tGlobalSection(ProjectConfigurationPlatforms) = postSolution\n'+config(id)).replace('\tGlobalSection(NestedProjects) = preSolution\n','\tGlobalSection(NestedProjects) = preSolution\n\t\t'+id+' = '+folder+'\n')
const appBlock=addBlock(before,'Calculator','Tools\\Calculator\\Calculator.csproj',app),appDone=addMappings(appBlock,app)
const bothDone=addMappings(addBlock(appDone,'Calculator.UnitTests','Tools\\Calculator.UnitTests\\Calculator.UnitTests.csproj',tests),tests)
const task={sharedFiles:[solution],criteria:[{kind:'build',target:prod},{kind:'build',target:testProject},{kind:'test',target:testProject}]}
test('Coding and Testing register their separate projects sequentially in the same solution',()=>{
 assert.deepEqual(registrationProjects(task,'coding'),[prod]);assert.deepEqual(registrationProjects(task,'testing'),[testProject])
 assert.equal(solutionRegistrationIssue(solution,before,appBlock,[prod]),null)
 assert.equal(solutionRegistrationIssue(solution,appBlock,appDone,[prod]),null)
 assert.equal(solutionRegistrationIssue(solution,appDone,bothDone,[testProject]),null)
 assert.deepEqual(fixtureSolutionMembers(solution,bothDone),['IPM/Src/Existing/Existing.csproj',prod,testProject])
 assert.deepEqual(missingSolutionProjects(task,'testing',()=>bothDone),[])
 assert.equal(missingSolutionProjects(task,'coding',()=>appBlock)[0].reason,'project configuration missing')
 assert.equal(missingSolutionProjects(task,'testing',()=>appDone)[0].reason,'project entry missing')
})
test('shared registration cannot add other role project, remove or rewrite existing solution data',()=>{
 for(const [from,to,allowed] of [[before,bothDone,[prod]],[appDone,bothDone,[prod]],[before,appDone.replace('Existing\\Existing.csproj','Removed\\Removed.csproj'),[prod]],[appDone,bothDone.replace(config(existing),''),[testProject]],[before,addBlock(appDone,'Calculator','Tools\\Calculator\\Calculator.csproj',tests),[prod]]])
 assert.notEqual(solutionRegistrationIssue(solution,from,to,allowed),null)
})

test('automatic registration completes partial mappings without replacing the project GUID or existing bytes',()=>{
  const sibling=before.replace('Existing\\Existing.csproj','Tools\\Existing\\Existing.csproj')
  const partial=addBlock(sibling,'Calculator','Tools\\Calculator\\Calculator.csproj',app)
  const active='\t\t'+app+'.Debug|Any CPU.ActiveCfg = Debug|Any CPU\n'
  const withActive=partial.replace(config(existing),config(existing)+active)
  const xml='<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>'
  for(const text of [partial,withActive]){
    const next=proposeSolutionRegistration(solution,text,prod,xml,()=>{throw Error('must preserve existing GUID')})
    assert.ok(next)
    assert.equal(solutionRegistrationIssue(solution,text,next,[prod]),null)
    assert.deepEqual(missingSolutionProjects(task,'coding',()=>next),[])
    assert.equal(next.split('Project("'+type+'") = "Calculator"').length,2)
    assert.equal(next.split(active).length,2)
    assert.equal(proposeSolutionRegistration(solution,next,prod,xml,()=>{throw Error('already registered')}),null)
  }
  const conflicting=withActive.replace(active,active.replace(' = Debug|Any CPU',' = Release|Any CPU'))
  assert.equal(proposeSolutionRegistration(solution,conflicting,prod,xml,()=>{throw Error('no replacement')}),null)
})

test('host completes a partially registered project inside the existing Scaffold transaction',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-shared-completion-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const siblingPath='IPM/Src/Tools/Existing/Existing.csproj'
  const sibling=before.replace('Existing\\Existing.csproj','Tools\\Existing\\Existing.csproj')
  const partial=addBlock(sibling,'Calculator','Tools\\Calculator\\Calculator.csproj',app)
  const xml='<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>'
  for(const [path,content] of [[solution,partial],[prod,xml],[siblingPath,xml]]){
    const target=join(root,path);mkdirSync(dirname(target),{recursive:true});writeFileSync(target,content)
  }
  const state={task:{...task,codingFiles:[prod],testFiles:[]}},events=[]
  const transaction=createScaffoldTransaction(root,[solution],()=>{})
  const run={assertShared(){assert.deepEqual(readFileSync(join(root,solution)),run.sharedSeals.get(solution))},sharedSeals:new Map([[solution,Buffer.from(partial)]]),scaffoldTransactions:new Map([[state,transaction]]),lock:{assertOwned(){}}}
  const activation={state,run,role:'coding',mode:'scaffold',authorChecks:new Map([['build','old receipt']]),authorRevision:0,stopFocusedRepair:reason=>{throw Error(reason)}}
  let allowed=false
  const host=createSharedRegistration({root,allowedWrite:()=>allowed,log:(_run,event)=>events.push(event)})
  host.autoRegisterShared(activation,{})
  assert.equal(readFileSync(join(root,solution),'utf8'),partial,'unapproved solution must not be changed')
  allowed=true
  host.autoRegisterShared(activation,{})
  host.checkMembership(state.task,'coding')
  const actual=readFileSync(join(root,solution),'utf8')
  assert.equal(solutionRegistrationIssue(solution,partial,actual,[prod]),null)
  assert.deepEqual(run.sharedSeals.get(solution),Buffer.from(actual))
  assert.equal(activation.authorChecks.size,0);assert.equal(activation.authorRevision,1)
  assert.equal(events.length,1)
  host.autoRegisterShared(activation,{})
  assert.equal(events.length,1,'completed registration is idempotent')
  transaction.commit()
})
