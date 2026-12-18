import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {execFileSync} from 'node:child_process'
import {createDiscoveryService} from '../../src/core/orchestration/project-discovery-service.ts'
import {automaticTestingProposal,autoProjectReferenceIssue,resumedInventoryIssue,testingRoleRetry} from '../../src/core/orchestration/pre-red-coordination.ts'
const task={tdd:true,testRoots:['Tests'],codingFiles:['App/Modulo.cs','App/Engine.cs']}
const hints=[{project:'Tests/Tests.csproj',sources:['Tests/ModuloTests.cs','Tests/LegacyTests.cs']}]
const projects=['App/App.csproj','Tests/Tests.csproj']
test('auto selects only exact existing test sources in unique project',()=>{
 assert.equal(automaticTestingProposal(task,projects,hints,['App/App.csproj']),null)
 const p=automaticTestingProposal(task,projects,hints,['App/App.csproj'],{resumed:true})
 const fullHints=[{...hints[0],sources:[...hints[0].sources,'Tests/EngineTests.cs']}]
 assert.deepEqual(automaticTestingProposal(task,projects,fullHints,['App/App.csproj']).testFiles,['Tests/ModuloTests.cs','Tests/EngineTests.cs'])
 assert.deepEqual(p.testFiles,['Tests/ModuloTests.cs']);assert.equal(p.testTarget,'Tests/Tests.csproj')
 assert.equal(automaticTestingProposal(task,[...projects,'Tests/Other.csproj'],hints,['App/App.csproj']),null)
 assert.equal(automaticTestingProposal(task,projects,[{...hints[0],sources:['Tests/OtherTests.cs']}],['App/App.csproj']),null)
 assert.equal(automaticTestingProposal(task,projects,hints,[]),null)
})
test('auto qualification requires actual framework identity and references',()=>{
 const fact={source:'msbuild-evaluation',variants:[{isTestProject:true,testFrameworks:['nunit'],references:['App/App.csproj']}]}
 assert.equal(autoProjectReferenceIssue(fact,['App/App.csproj']),null)
 assert.ok(autoProjectReferenceIssue(fact,['App/Other.csproj']))
 assert.ok(autoProjectReferenceIssue({...fact,variants:[{...fact.variants[0],isTestProject:false}]},['App/App.csproj']))
})
test('resumed authors preserve all executed identities and previous passes',()=>{
 const old=[{key:'A',outcome:'Passed'},{key:'B',outcome:'Failed'}]
 assert.equal(resumedInventoryIssue(old,[...old,{key:'C',outcome:'Failed'}]),null)
 assert.ok(resumedInventoryIssue(old,[old[0]]))
 assert.ok(resumedInventoryIssue(old,[{key:'A',outcome:'Failed'},old[1]]))
 assert.ok(resumedInventoryIssue(old,[...old,old[1]]))
 assert.ok(resumedInventoryIssue(old,[old[0],{key:'B',outcome:'Skipped'}]))
})
test('role violations allow one bounded RED author restart only',()=>{
 const error=Error('Testing repeated forbidden production writes: App/Modulo.cs')
 assert.equal(testingRoleRetry(error,'testing','RED',0,2,false,false),true)
 for(const args of [['testing','RED',1,2,false,false],['testing','RED',0,2,true,false],['testing','RED',0,2,false,true],['testing','RED-repair',0,2,false,false],['coding','RED',0,2,false,false]])assert.equal(testingRoleRetry(error,...args),false)
})


test('test source hints refresh after each accepted increment',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-test-hint-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Tests'));writeFileSync(join(root,'Tests','Tests.csproj'),'<Project/>')
  const state={},run={projectPaths:['Tests/Tests.csproj'],book:{tasks:new Map([['first',state]])}}
  const discovery=createDiscoveryService({root,run})
  assert.deepEqual(discovery.existingTestHints(task),[])
  writeFileSync(join(root,'Tests','ModuloTests.cs'),'first test')
  state.lastAcceptedSnapshot={available:true,tree:'first'}
  assert.deepEqual(discovery.existingTestHints(task),[{project:'Tests/Tests.csproj',sources:['Tests/ModuloTests.cs']}])
  writeFileSync(join(root,'Tests','EngineTests.cs'),'second test')
  run.book.tasks.set('second',{lastAcceptedSnapshot:{available:true,tree:'second'}})
  assert.deepEqual(discovery.existingTestHints(task),[{project:'Tests/Tests.csproj',sources:['Tests/EngineTests.cs','Tests/ModuloTests.cs']}])
})
