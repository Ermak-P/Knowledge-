import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { safePath, discoverProjects, validateTaskPaths, controlFiles, plannedTestProjects } from '../../src/dotnet/index.ts'

test('discovery includes untracked and out-of-solution test projects, and denies escape/test mutation', t=>{
  const root=mkdtempSync(join(tmpdir(),'harness-dsh-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Src'));mkdirSync(join(root,'ExtraTests'))
  writeFileSync(join(root,'Src','App.csproj'),'<Project/>');writeFileSync(join(root,'ExtraTests','ExtraTests.csproj'),'<Project/>')
  const projects=discoverProjects(root)
  assert.deepEqual(projects,['ExtraTests/ExtraTests.csproj','Src/App.csproj'])
  assert.throws(()=>safePath(root,'../outside.cs'));assert.throws(()=>safePath(root,'.git/config'))
  if(process.platform!=='win32'){symlinkSync(tmpdir(),join(root,'link'),'dir');assert.throws(()=>safePath(root,'link/outside.cs'))}
  const task={id:'a',codingFiles:['ExtraTests/Foo.cs'],testFiles:[],criteria:[]}
  assert.throws(()=>validateTaskPaths(root,[task],['ExtraTests/ExtraTests.csproj'],[],projects))
})

test('new project paths are allowed only when planned, and control files require exact approval',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-new-project-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'App.sln'),'solution')
  const task={id:'calculator',codingFiles:['Calculator/Calculator.csproj','Calculator/Program.cs','App.sln'],testFiles:['Calculator.UnitTests/Calculator.UnitTests.csproj','Calculator.UnitTests/CalculatorTests.cs'],criteria:[{kind:'build',target:'Calculator/Calculator.csproj'},{kind:'test',target:'Calculator.UnitTests/Calculator.UnitTests.csproj'}]}
  assert.deepEqual(controlFiles([task]),['App.sln'])
  assert.deepEqual(plannedTestProjects([task]),['Calculator.UnitTests/Calculator.UnitTests.csproj'])
  assert.throws(()=>validateTaskPaths(root,[task],[]),/separate approval/)
  assert.throws(()=>validateTaskPaths(root,[task],[],['Other.sln']),/separate approval/)
  assert.doesNotThrow(()=>validateTaskPaths(root,[task],[],['App.sln']))
  const testBuild={kind:'build',target:'Calculator.UnitTests/Calculator.UnitTests.csproj'}
  assert.doesNotThrow(()=>validateTaskPaths(root,[{...task,criteria:[...task.criteria,testBuild]}],[],['App.sln']))
  assert.throws(()=>validateTaskPaths(root,[{...task,criteria:[...task.criteria,{kind:'build',target:'Missing.Tests/Missing.Tests.csproj'}]}],[],['App.sln']),/Missing\.Tests\/Missing\.Tests\.csproj/)
  assert.throws(()=>validateTaskPaths(root,[{...task,testFiles:[]}],[],['App.sln']),/not a discovered or planned/)
  assert.throws(()=>validateTaskPaths(root,[{...task,codingFiles:['App.sln']}],[],['App.sln']),/build target/)
  // Both missing tracked projects must still be rejected in one plan, and
  // after removing them from the index the same paths are valid new projects.
  const deleted=[task.codingFiles[0],task.testFiles[0]]
  for(const path of deleted){
    mkdirSync(join(root,path.split('/')[0]),{recursive:true})
    writeFileSync(join(root,path),'<Project/>')
  }
  execFileSync('git',['add','--',...deleted],{cwd:root})
  for(const path of deleted)rmSync(join(root,path))
  assert.throws(()=>validateTaskPaths(root,[task],[],['App.sln']),error=>{
    const missing=error.diagnostics.filter(d=>d.code==='PLAN_TRACKED_PROJECT_MISSING').map(d=>d.reason)
    return deleted.every(path=>missing.some(reason=>reason.includes(path)))
  })
  execFileSync('git',['rm','--cached','-f','--',...deleted],{cwd:root})
  assert.doesNotThrow(()=>validateTaskPaths(root,[task],[],['App.sln']))
})

test('archive missing Calculator.cs review target is rejected before scaffold writes',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-missing-review-target-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const app='Calculator/Calculator.csproj',program='Calculator/Program.cs',helper='Calculator/Calculator.cs',tests='Calculator.Tests/Calculator.Tests.csproj'
  const task={id:'calculator-app',codingFiles:[app,program],testFiles:[tests,'Calculator.Tests/CalculatorTests.cs'],tdd:true,criteria:[{id:'build',kind:'build',target:app},{id:'test',kind:'test',target:tests},{id:'api-review',kind:'review',target:helper}]}
  assert.throws(()=>validateTaskPaths(root,[task],[]),/criterion target does not exist or belong to the current or earlier task: Calculator\/Calculator.cs/)
  assert.equal(existsSync(join(root,app)),false)
  assert.doesNotThrow(()=>validateTaskPaths(root,[{...task,codingFiles:[...task.codingFiles,helper]}],[]))
  assert.doesNotThrow(()=>validateTaskPaths(root,[{...task,criteria:task.criteria.map(c=>c.id==='api-review'?{...c,target:program}:c)}],[]))
  assert.throws(()=>validateTaskPaths(root,[task,{...task,id:'future',codingFiles:[helper],testFiles:[],criteria:[{kind:'build',target:app},{kind:'test',target:tests}]}],[]),/criterion target does not exist/)
  const existingBuild='Baseline/Baseline.csproj',existingTests='Baseline.Tests/Baseline.Tests.csproj'
  mkdirSync(join(root,'Baseline'))
  mkdirSync(join(root,'Baseline.Tests'))
  writeFileSync(join(root,existingBuild),'<Project/>')
  writeFileSync(join(root,existingTests),'<Project/>')
  const earlier={id:'earlier',codingFiles:[helper],testFiles:[],tdd:false,criteria:[{id:'build',kind:'build',target:existingBuild},{id:'test',kind:'test',target:existingTests}]}
  assert.doesNotThrow(()=>validateTaskPaths(root,[earlier,task],[existingTests]))
  mkdirSync(join(root,'Calculator'))
  writeFileSync(join(root,helper),'public class Calculator {}')
  assert.doesNotThrow(()=>validateTaskPaths(root,[task],[]))
  const missing={id:'check-file',codingFiles:[],testFiles:[],criteria:[{id:'file',kind:'file',target:'absent.txt'}]}
  assert.throws(()=>validateTaskPaths(root,[missing],[]),/criterion target does not exist/)
})
