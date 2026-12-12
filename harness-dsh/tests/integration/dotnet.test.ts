import {sameOwnedRollbackContent} from '../../src/dotnet/workspace-fingerprint.ts'
import {createScaffoldTransaction} from '../../src/core/workspace/scaffold-transaction.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, statSync, utimesSync, linkSync, realpathSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { gitFiles, testInputFiles, summarizeTrx, classifyTest, evaluatedFrameworks, evaluatedTestProject, bindTrxToProject, newTestLayoutIssues, testOwnershipIssues, productionProjectsForTask, evaluatedCompileInputs, compileInputOverlap, compilerDiagnostics, scopedCompileRepair, testDiagnosticSummary, safePath, hashFiles, discoverProjects, validateTaskPaths, controlFiles, plannedTestProjects, runCheck, reusableCheck, gitContainsPath, createWorkspaceFingerprint, describeSealChanges, describeFingerprintDifference, describeInputChanges } from '../../src/dotnet/index.ts'
import {sealedPathMembership} from '../../src/dotnet/workspace-fingerprint.ts'
import { tddController, redMismatch, greenFailure, greenFailureReason, nunitDecimalCaseEdits } from '../../src/core/testing/tdd.ts'
import {buildRedEvidence} from '../../src/core/evidence/red-evidence.ts'
import { compilerComparison } from '../../src/dotnet/compiler/compiler-provenance.ts'
import { inspectTestSource } from '../../src/core/testing/test-quality.ts'
import { publicApiFacts, compileOwner, friendAssemblyFacts, explicitApiModifierIssues, scaffoldDefaultStubIssues } from '../../src/dotnet/compiler/compile-routing.ts'
import { redExpectationError, redRowKey, proposeClassSelectorCorrection } from '../../src/reprolab/red-verifier.ts'
import * as stalegreen from 'stalegreen'

function mockTestBinary(root){
  const source=join(root,'Fixture.Tests.dll')
  writeFileSync(source,'fixture assembly placeholder')
  return source
}
function mockProjectEvaluation(spec,root){
  if(!spec.command.includes('-getProperty:'))return null
  assert.match(spec.command,/\bmsbuild\b/)
  if(process.platform==='win32'){
    const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1]
    writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),'D')
  }
  const doc={Properties:{TargetFramework:'net10.0',TargetFrameworks:'',TargetFrameworkVersion:'v10.0',TargetPath:join(root,'Fixture.Tests.dll'),IsTestProject:'true',MSBuildProjectFullPath:join(root,'AppTests.csproj')},Items:{Compile:[],EmbeddedResource:[],AdditionalFiles:[],AnalyzerConfigFiles:[]}}
  return {result:async()=>({exitCode:0,timedOut:false,aborted:false,signal:null,stdout:{text:JSON.stringify(doc)},stderr:{text:''}})}
}

function trxCases(api,assert){
  const row=(name,outcome,message='')=>({'@_testName':name,'@_outcome':outcome,Output:{ErrorInfo:{Message:message}}})
  const doc=(rows,counters={})=>({TestRun:{Results:{UnitTestResult:rows},ResultSummary:{Counters:{'@_total':String(rows.length),'@_passed':String(rows.filter(r=>r['@_outcome']==='Passed').length),'@_failed':String(rows.filter(r=>r['@_outcome']==='Failed').length),...counters}}}})
  const ok={exitCode:0,timedOut:false,aborted:false,signal:null}
  const out=[]
  const run=(name,fn)=>{try{fn();out.push({name,pass:true})}catch(e){out.push({name,pass:false,error:String(e)})}}
  run('actual TRX rows and counters, multi-target aggregation',()=>{
    const r=api.summarizeTrx([doc([row('A','Passed')]),doc([row('B','Passed'),row('C','Failed','expected')])])
    assert.equal(r.total,3);assert.equal(r.passed,2);assert.equal(r.failed,1);assert.equal(r.failures[0].name,'C');assert.equal(r.failures[0].message,'expected')
    assert.equal(api.classifyTest({...ok,exitCode:1},r),'test_failure')
  })
  run('zero test results are not pass',()=>assert.equal(api.classifyTest(ok,api.summarizeTrx([doc([])])),'not_discovered'))
  run('skipped required tests are unverified',()=>assert.equal(api.classifyTest(ok,api.summarizeTrx([doc([row('A','Passed'),row('B','NotExecuted')])])),'infra_failure'))
  run('no TRX and invalid counters fail closed',()=>{assert.throws(()=>api.summarizeTrx([]));assert.throws(()=>api.summarizeTrx([doc([row('A','Passed')],{'@_total':'2'})]));assert.throws(()=>api.summarizeTrx([doc([row('A','Passed')],{'@_timeout':'1'})]))})
  run('cancel, timeout, sandbox denial override exit zero',()=>{
    const t=api.summarizeTrx([doc([row('A','Passed')])])
    assert.equal(api.classifyTest({...ok,aborted:true},t),'cancelled')
    assert.equal(api.classifyTest({...ok,timedOut:true},t),'timed_out')
    assert.equal(api.classifyTest({...ok,sandbox:{denied:true}},t),'infra_failure')
    assert.equal(api.classifyTest({...ok,exitCode:1},t),'infra_failure')
    assert.equal(api.classifyTest(ok,t),'test_pass')
  })
  run('failed test with exit zero is inconsistent and blocked',()=>assert.equal(api.classifyTest(ok,api.summarizeTrx([doc([row('A','Failed')])])),'infra_failure'))
  return out
}

test('TRX interpretation and process outcome policy',()=>{for(const r of trxCases({summarizeTrx,classifyTest},assert))assert.equal(r.pass,true,r.name+': '+(r.error??''))})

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

test('native shell interface double: timeout cannot pass; valid TRX succeeds',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'harness-dsh-run-')));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'AppTests.csproj'),'<Project/>')
  const fp=()=>({available:true,tree:'unchanged'}),compare=(a,b)=>a.tree===b.tree?'same':'different'
  let timedOut=true
  const doc={TestRun:{TestDefinitions:{UnitTest:{'@_id':'fixture-a','@_storage':mockTestBinary(root),TestMethod:{'@_className':'Fixture.Tests','@_name':'A','@_adapterTypeName':'executor://fixture'}}},Results:{UnitTestResult:[{'@_testId':'fixture-a','@_testName':'A','@_outcome':'Passed'}]},ResultSummary:{Counters:{'@_total':'1','@_passed':'1','@_failed':'0'}}}}
  const ctx={shell:{resolve:x=>x,async execute(spec){const evaluation=mockProjectEvaluation(spec,root);if(evaluation)return evaluation;const resultDir=spec.command.match(/--results-directory "([^"]+)"/)[1];writeFileSync(join(resultDir,'result.trx'),'mock xml');if(process.platform==='win32'){assert.match(spec.command,/-- \("RunConfiguration\.DotNetHostPath="\+\$dshDotnet\);/);const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1];writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),'D')}else{assert.doesNotMatch(spec.command,/DotNetHostPath/)}return {result:async()=>({exitCode:0,timedOut,aborted:false,signal:null,stdout:{text:''},stderr:{text:''}})}}}}
  const c={kind:'test',target:'AppTests.csproj'},signal=new AbortController().signal
  const check=()=>runCheck(ctx,{session:{}},root,c,fp,compare,()=>doc,signal)
  assert.equal((await check()).outcome,'unverified');timedOut=false;assert.equal((await check()).outcome,'pass')
})

test('targeted Git path selection and combined seal keep ignored and hidden inputs fail-closed',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh seal '));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'.gitignore'),'hidden.cs\nignored.txt\n')
  writeFileSync(join(root,'ignored.txt'),'ignored non-project input')
  writeFileSync(join(root,'tracked.cs'),'initial');execFileSync('git',['add','.'],{cwd:root})
  writeFileSync(join(root,'untracked.cs'),'new')
  assert.equal(gitContainsPath(root,'tracked.cs'),true)
  assert.equal(gitContainsPath(root,'untracked.cs'),true)
  assert.equal(gitContainsPath(root,'missing.cs'),false)
  const literal='[literal].txt'
  writeFileSync(join(root,literal),'literal');writeFileSync(join(root,'l.txt'),'not a match')
  writeFileSync(join(root,'deleted.cs'),'tracked then deleted')
  execFileSync('git',['add','deleted.cs'],{cwd:root});rmSync(join(root,'deleted.cs'))
  const requested=['tracked.cs','untracked.cs','missing.cs','ignored.txt',literal,'deleted.cs']
  const expected=['tracked.cs','untracked.cs',literal,'deleted.cs'].sort()
  assert.deepEqual(gitFiles(root,requested).sort(),expected)
  assert.deepEqual(gitFiles(root,[...requested,...Array.from({length:129},(_,i)=>'absent-'+i+'.txt')]).sort(),expected)
  assert.deepEqual(gitFiles(root,[]),[])
  assert.deepEqual(gitFiles(root,[literal]),[literal])
  let metrics
  const stub={pathIgnorer:ignore=>p=>ignore.includes(p),computeFingerprint:()=>({available:true,tree:'stub'})}
  const fresh=createWorkspaceFingerprint(root,stub,5000,m=>{metrics=m})
  const initial=fresh()
  assert.equal(initial.available,true,initial.reason)
  for(const path of ['tracked.cs','untracked.cs','missing.cs','ignored.txt'])assert.equal(sealedPathMembership(root,initial,path),gitContainsPath(root,path))
  assert.equal(sealedPathMembership(root,structuredClone(initial),'tracked.cs'),undefined)
  assert.equal(sealedPathMembership(tmpdir(),initial,'tracked.cs'),undefined)
  const signal=new AbortController().signal,compare=(a,b)=>a.tree===b.tree?'same':'different'
  const check=target=>runCheck({shell:{}},{session:{}},root,{kind:'file',target},fresh,compare,undefined,signal)
  assert.equal((await check('tracked.cs')).outcome,'pass')
  assert.equal((await check('untracked.cs')).outcome,'pass')
  assert.equal((await check('missing.cs')).outcome,'fail')
  const ignored=await check('ignored.txt')
  assert.equal(ignored.outcome,'unverified')
  assert.match(ignored.summary,/outside the fingerprint scope/)
  assert.ok(metrics.sealGitCommands>0&&metrics.sealGitCommands<=4,'Git command budget: '+metrics.sealGitCommands)
  assert.equal(metrics.sealIndexParseReuses,1,'identical fresh Git records parsed only once per computation')
  assert.equal(metrics.sealIndexHashBatches,1)
  const warm=fresh([],6000)
  assert.equal(warm.available,true,warm.reason)
  assert.equal(metrics.budgetMs,6000)
  assert.ok(metrics.sealInventoryReuses>0,'unchanged membership should be reused')
  assert.equal(warm.tree,initial.tree)
  assert.equal(metrics.sealHiddenWorkers,0)
  assert.ok(metrics.sealGitCommands>0&&metrics.sealGitCommands<=4,'Git command budget: '+metrics.sealGitCommands)
  const scoped=fresh(['untracked.cs'])
  assert.equal(scoped.available,true,scoped.reason);assert.notEqual(scoped.tree,warm.tree)
  assert.equal(sealedPathMembership(root,scoped,'tracked.cs'),undefined)
  assert.equal(fresh().tree,warm.tree)
  assert.ok(metrics.sealInventoryReuses>=2,'returning to a prior scope reuses both inventories after fresh enumeration')
  assert.equal(fresh(['untracked.cs']).tree,scoped.tree)
  assert.ok(metrics.sealInventoryReuses>=2)
  // A fresh check must still detect content changes despite membership reuse.
  writeFileSync(join(root,'untracked.cs'),'changed')
  const changed=fresh()
  assert.equal(changed.available,true,changed.reason)
  assert.notEqual(changed.tree,warm.tree)
  writeFileSync(join(root,'new.cs'),'new input')
  const added=fresh()
  assert.equal(sealedPathMembership(root,added,'new.cs'),true)
  rmSync(join(root,'new.cs'))
  assert.equal(sealedPathMembership(root,fresh(),'new.cs'),false)
  assert.equal(fresh([],0).available,false)
  writeFileSync(join(root,'hidden.cs'),'ignored')
  assert.equal(gitContainsPath(root,'hidden.cs'),false)
  assert.equal(fresh().available,false)
  rmSync(join(root,'hidden.cs'))
  execFileSync('git',['update-index','--assume-unchanged','tracked.cs'],{cwd:root})
  assert.equal(fresh().available,false)
  let calls=0
  const result=await runCheck({shell:{}},{session:{}},root,{kind:'file',target:'tracked.cs'},()=>{calls++;return {available:true,tree:'stub'}},()=> 'same',undefined,AbortSignal.abort())
  assert.equal(result.outcome,'unverified')
  assert.equal(result.fingerprint.available,false)
  assert.equal(calls,1)
})

test('a failed initial seal reports its actual diagnostic before shell execution',async()=>{
  const result=await runCheck({shell:null},{session:{}},'unused',{kind:'test',target:'unused'},
    ()=>({available:false,reason:'workspace seal budget exhausted'}),()=>assert.fail('unexpected comparison'),undefined,new AbortController().signal)
  assert.equal(result.outcome,'unverified')
  assert.equal(result.summary,'check fingerprint unavailable: workspace seal budget exhausted')
  assert.equal(result.exitCode,null)
})

test('fingerprint resolves a root alias without allowing descendant path escapes',t=>{
  const parent=mkdtempSync(join(tmpdir(),'dsh fingerprint alias '))
  t.after(()=>rmSync(parent,{recursive:true,force:true}))
  const root=join(parent,'actual'),alias=join(parent,'alias')
  mkdirSync(root)
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'tracked.cs'),'initial')
  execFileSync('git',['add','.'],{cwd:root})
  symlinkSync(root,alias,process.platform==='win32'?'junction':'dir')
  const stub={pathIgnorer:()=>()=>false,computeFingerprint:()=>({available:true,tree:'stub'})}
  const actual=createWorkspaceFingerprint(root,stub)()
  const viaAlias=createWorkspaceFingerprint(alias,stub)()
  assert.equal(actual.available,true,actual.reason)
  assert.equal(viaAlias.available,true,viaAlias.reason)
  assert.equal(viaAlias.tree,actual.tree)
  if(process.platform!=='win32'){
    symlinkSync(join(root,'tracked.cs'),join(root,'linked.cs'),'file')
    const escaped=createWorkspaceFingerprint(alias,stub)()
    assert.equal(escaped.available,false)
    assert.match(escaped.reason,/not a regular in-tree file/)
  }
})

for(const strategy of ['native','combined','parallel','directory'])test(strategy+' NTFS seal rejects hidden changes, aliases, hardlink writes and concurrent edits', {
  skip:process.platform!=='win32'||process.arch!=='x64'
},t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh native seal '));t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:50}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'.gitignore'),'hidden.cs\n')
  mkdirSync(join(root,'src'));const file=join(root,'src','tracked.cs')
  writeFileSync(file,'aaaa')
  execFileSync('git',['add','.'],{cwd:root})
  const stub={pathIgnorer:()=>()=>false,computeFingerprint:()=>({available:true,tree:'stub'})}
  const fresh=createWorkspaceFingerprint(root,stub,60000,undefined,{strategy})
  const baseline=fresh();assert.equal(baseline.available,true,baseline.reason)
  assert.equal(fresh().tree,baseline.tree)
  const stamp=statSync(file)
  writeFileSync(file,'bbbb');utimesSync(file,stamp.atime,stamp.mtime)
  const changed=fresh();assert.equal(changed.available,true,changed.reason);assert.notEqual(changed.tree,baseline.tree)
  const hard=join(root,'src','hard.cs');linkSync(file,hard)
  const linked=fresh();assert.equal(linked.available,true,linked.reason)
  writeFileSync(hard,'cccc');utimesSync(hard,stamp.atime,stamp.mtime)
  assert.notEqual(fresh().tree,linked.tree)
  const racing={...stub,computeFingerprint:()=>{writeFileSync(file,'dddd');return {available:true,tree:'stub'}}}
  assert.equal(createWorkspaceFingerprint(root,racing,60000,undefined,{strategy})().available,false)
  writeFileSync(join(root,'hidden.cs'),'ignored')
  assert.equal(fresh().available,false);rmSync(join(root,'hidden.cs'))
  execFileSync('git',['update-index','--skip-worktree','src/tracked.cs'],{cwd:root})
  assert.equal(fresh().available,false)
  execFileSync('git',['update-index','--no-skip-worktree','src/tracked.cs'],{cwd:root})
  // A tracked file beneath a directory replaced with a junction must not pass.
  rmSync(join(root,'src'),{recursive:true,force:true})
  mkdirSync(join(root,'outside'));writeFileSync(join(root,'outside','tracked.cs'),'aaaa')
  symlinkSync(join(root,'outside'),join(root,'src'),'junction')
  const escaped=fresh();assert.equal(escaped.available,false);assert.match(escaped.reason,/not a regular in-tree file|index state/)
})

test('directory batching preserves native handle metadata and rejects case and short-name aliases',{
  skip:process.platform!=='win32'||process.arch!=='x64'
},t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh native differential ')));t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'source folder'))
  const a=join(root,'source folder','Long filename.cs'),b=join(root,'source folder','hard.cs')
  writeFileSync(a,'initial');linkSync(a,b)
  const helper=fileURLToPath(new URL('../../src/native/workspace-seal-win-x64-v3.exe',import.meta.url))
  const run=(paths,mode)=>spawnSync(helper,[root,...(mode?[mode]:[])],{input:Buffer.from(paths.join('\0')+'\0'),timeout:30000,windowsHide:true})
  assert.equal(execFileSync(helper,['--version'],{encoding:'utf8',windowsHide:true}).trim(),'dsh-workspace-seal-v3')
  const paths=['source folder/Long filename.cs','source folder/hard.cs','source folder/missing.cs']
  const native=run(paths,undefined),combined=run(paths,'combined'),directory=run(paths,'directory')
  assert.equal(native.status,0,String(native.stderr))
  assert.equal(combined.status,0,String(combined.stderr))
  assert.equal(directory.status,0,String(directory.stderr))
  assert.deepEqual(combined.stdout,native.stdout)
  assert.deepEqual(directory.stdout,native.stdout)
  const alias=run(['source folder/LONG FILENAME.CS'],'directory')
  assert.notEqual(alias.status,0,'existing case alias must fail closed')
})

test('Windows workspace seals reject read-data denial on an otherwise unchanged tracked file',{
  skip:process.platform!=='win32'||process.arch!=='x64'
},t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh unreadable input '));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const path=join(root,'Denied.cs')
  execFileSync('git',['init','-q'],{cwd:root,windowsHide:true})
  writeFileSync(path,'class Denied {}')
  execFileSync('git',['add','Denied.cs'],{cwd:root,windowsHide:true})
  const sid=execFileSync('whoami.exe',['/user','/fo','csv','/nh'],{encoding:'utf8',windowsHide:true}).match(/\bS-1-[\d-]+\b/)?.[0]
  assert(sid,'unable to identify the Windows test principal')
  const acl=(operation,rights='')=>execFileSync('icacls.exe',[path,operation,'*'+sid+rights],{windowsHide:true})
  acl('/deny',':(RD)')
  try{
    assert.throws(()=>readFileSync(path),/EACCES|EPERM/)
    for(const strategy of ['legacy','native','directory']){
      const result=createWorkspaceFingerprint(root,stalegreen,60000,undefined,{strategy})()
      assert.equal(result.available,false,strategy+' accepted an unreadable file')
      assert.match(result.reason,/EACCES|EPERM|open file.*Win32 5|relative open failed/)
    }
  }finally{
    acl('/remove:d')
  }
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

test('new declared test project has no historical baseline, but must produce real RED and GREEN',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-new-tdd-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const target='CalcTests.csproj',testFiles=[target,'CalcTests/Test.cs']
  const state={task:{codingFiles:[],testFiles,criteria:[{kind:'test',target}]}}
  const fp=()=>({available:true,tree:'unchanged'}),compare=(a,b)=>a.tree===b.tree?'same':'different'
  let checks=0,pass=false
  const controller=tddController(root,[target],async()=>{
    checks++
    return pass?{classifier:'test_pass',results:[{name:'T'}],failures:[],summary:'pass'}:{classifier:'test_failure',results:[{name:'T'}],failures:[{name:'T',message:'expected'}],summary:'fail'}
  },fp,compare)
  const signal=new AbortController().signal
  const baseline=await controller.baseline(state,signal)
  assert.equal(baseline.newProject,true);assert.equal(checks,0)
  mkdirSync(join(root,'CalcTests'));writeFileSync(join(root,target),'<Project/>');writeFileSync(join(root,'CalcTests','Test.cs'),'test')
  const red=await controller.red(state,baseline,[{name:'T',message:'expected'}],signal)
  assert.equal(red.valid,true,red.reason);assert.equal(red.newProject,true);assert.equal(checks,1)
  pass=true
  const green=await controller.green(state,red,signal)
  assert.equal(green.status,'pass',green.reason);assert.equal(checks,2);assert.match(green.reason,/no historical/)
  writeFileSync(join(root,'CalcTests','Test.cs'),'changed')
  assert.equal((await controller.green(state,red,signal)).status,'blocked')
})

test('fingerprint metrics identify failed content phase and preserve fail-closed outcome',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh fingerprint diagnostics '));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'tracked.cs'),'value');execFileSync('git',['add','.'],{cwd:root})
  let metrics
  const stub={pathIgnorer:()=>()=>false,computeFingerprint:()=>({available:false,tree:null,reason:'budget'})}
  const result=createWorkspaceFingerprint(root,stub,5000,m=>{metrics=m},{strategy:'legacy'})()
  assert.equal(result.available,false);assert.equal(result.retryableTimeout,true)
  assert.equal(metrics.stage,'content');assert.equal(metrics.operation,'stalegreen')
  assert.equal(metrics.requestedStrategy,'legacy');assert.equal(metrics.sealStrategy,'legacy');assert.equal(metrics.budgetMs,5000)
  assert.equal(metrics.reason,'budget');assert.equal(metrics.available,false)
  assert(metrics.totalMs>=0);assert(metrics.remainingMs>=0)
})

test('TDD hashing permits legal shell-sensitive Git names without relaxing command or escape policy',t=>{
  const root=mkdtempSync(join(tmpdir(),'harness-dsh-hash-names-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'Tests'))
  const p="Tests/Rate 100% & O'Brien.cs"
  writeFileSync(join(root,p),'first')
  assert.throws(()=>safePath(root,p),/unsafe path/)
  const before=hashFiles(root,[p]);writeFileSync(join(root,p),'second')
  assert.notEqual(hashFiles(root,[p]),before)
  assert.throws(()=>hashFiles(root,['../outside']),/cannot hash workspace input/)
  assert.throws(()=>hashFiles(root,['.git/config']),/protected path/)
  if(process.platform!=='win32'){symlinkSync(tmpdir(),join(root,'link'),'dir');assert.throws(()=>hashFiles(root,['link/outside.cs']),/symlink/)}
})

test('RED infrastructure diagnostics never authorize implementation',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-red-infra-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const target='CalcTests.csproj',state={task:{codingFiles:[],testFiles:[target],criteria:[{kind:'test',target}]}}
  const fp=()=>({available:true,tree:'unchanged'}),compare=(a,b)=>a.tree===b.tree?'same':'different'
  const controller=tddController(root,[target],async()=>({outcome:'unverified',summary:'native sandbox grant unavailable',exitCode:null}),fp,compare)
  const signal=new AbortController().signal
  const baseline=await controller.baseline(state,signal)
  writeFileSync(join(root,target),'<Project/>')
  const red=await controller.red(state,baseline,[{name:'T',message:'expected'}],signal)
  assert.equal(red.valid,false);assert.match(red.reason,/native sandbox grant unavailable/)
})

test('Windows workspace-write check uses ignored workspace scratch and unchanged policy',{skip:process.platform!=='win32'},async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-sandbox-workspace-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root});writeFileSync(join(root,'.gitignore'),'TestResults/\n')
  writeFileSync(join(root,'AppTests.csproj'),'<Project/>')
  const fp=()=>({available:true,tree:'unchanged'}),compare=(a,b)=>a.tree===b.tree?'same':'different',policy={mode:'workspace-write'}
  let scratch
  const ctx={sandboxPolicy:{resolve:()=>policy,registerWritableRoot(){throw Error('must not expand the native sandbox')}},
    shell:{sandboxMode:'workspace-write',resolve:spec=>spec,async execute(spec){
      assert.equal(spec.sandboxPolicy,policy)
      const evaluation=mockProjectEvaluation(spec,root);if(evaluation)return evaluation
      const resultDir=spec.command.match(/--results-directory "([^"]+)"/)[1]
      const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1]
      scratch=realpathSync.native(resultDir)
      assert.equal(scratch.startsWith(join(root,'TestResults')+'\\'),true)
      writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),'D')
      writeFileSync(join(resultDir,'result.trx'),'fixture')
      return {result:async()=>({exitCode:0,timedOut:false,aborted:false,signal:null,stdout:{text:''},stderr:{text:''}})}
    }}}
  const doc={TestRun:{TestDefinitions:{UnitTest:{'@_id':'fixture-a','@_storage':mockTestBinary(root),TestMethod:{'@_className':'Fixture.Tests','@_name':'A','@_adapterTypeName':'executor://fixture'}}},Results:{UnitTestResult:[{'@_testId':'fixture-a','@_testName':'A','@_outcome':'Passed'}]},ResultSummary:{Counters:{'@_total':'1','@_passed':'1','@_failed':'0'}}}}
  const result=await runCheck(ctx,{session:{}},root,{kind:'test',target:'AppTests.csproj'},fp,compare,()=>doc,new AbortController().signal)
  assert.equal(result.outcome,'pass',result.summary);assert.ok(scratch);assert.equal(existsSync(scratch),false)
})

test('archive regression: greenfield app and test project each have build criteria',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-calculator-build-scope-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const app='Calculator/Calculator.csproj',tests='Calculator.Tests/Calculator.Tests.csproj'
  const task={id:'calc-1',codingFiles:[app,'Calculator/Program.cs'],testFiles:[tests,'Calculator.Tests/CalculatorTests.cs'],tdd:true,criteria:[
    {id:'c1',kind:'build',target:app},{id:'c2',kind:'build',target:tests},{id:'c3',kind:'test',target:tests},{id:'c4',kind:'review',target:'Calculator/Program.cs'}]}
  assert.doesNotThrow(()=>validateTaskPaths(root,[task],[]))
  assert.throws(()=>validateTaskPaths(root,[{...task,criteria:[...task.criteria,{id:'missing',kind:'build',target:'Future/Future.csproj'}]},{id:'future',codingFiles:['Future/Future.csproj'],testFiles:[],criteria:[]}],[]),/Future\/Future\.csproj/)
  assert.throws(()=>validateTaskPaths(root,[{...task,testFiles:[]}],[]),/Calculator\.Tests\/Calculator\.Tests\.csproj/)
})

test('no TRX keeps compiler diagnostics; only in-scope source errors permit repair',()=>{
  const text='Tests/CalculatorTests.cs(4,8): error CS0182: invalid attribute argument [Tests/Tests.csproj]\n'
  const errors=compilerDiagnostics(text,p=>p)
  assert.equal(errors.length,1);assert.equal(errors[0].code,'CS0182')
  assert.deepEqual(scopedCompileRepair(errors,['Tests/CalculatorTests.cs']),errors)
  assert.deepEqual(scopedCompileRepair(errors,['App/Program.cs']),[])
  assert.deepEqual(compilerDiagnostics(text+'error NU1301: package source unavailable',p=>p),[])
  assert.deepEqual(compilerDiagnostics('CSC : error CS0006: missing metadata',p=>p),[])
  assert.match(testDiagnosticSummary('Error: no fresh TRX results','infra_failure',undefined,1,text),/CS0182/)
  assert.match(testDiagnosticSummary('Error: no fresh TRX results','infra_failure',undefined,1,text),/exitCode=1/)
})

test('archive regression: reject shared SDK project directories and missing test source before writes',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-layout-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const app='IPM/Tools/Calculator/Calculator.csproj',source='IPM/Tools/Calculator/Program.cs',shared='IPM/Tools/Calculator/Calculator.Tests.csproj'
  const task={id:'calc',codingFiles:[app,source],testFiles:[shared],tdd:true,criteria:[{id:'build',kind:'build',target:app},{id:'test',kind:'test',target:shared}]}
  assert.throws(()=>validateTaskPaths(root,[task],[]),e=>e.message.includes('overlaps production project directory')&&e.message.includes('no planned test source file'))
  const tests='IPM/Tools/Calculator.Tests/Calculator.Tests.csproj'
  const good={...task,testFiles:[tests,'IPM/Tools/Calculator.Tests/CalculatorTests.cs'],criteria:[task.criteria[0],{id:'test',kind:'test',target:tests}]}
  assert.doesNotThrow(()=>validateTaskPaths(root,[good],[]))
  assert.throws(()=>validateTaskPaths(root,[{...good,testFiles:[tests]}],[]),/no planned test source file/)
  assert.deepEqual(newTestLayoutIssues([good],()=>true),[])
  for(const [project,testSource] of [['IPM/Tools/Calculator/Tests/Calculator.Tests.csproj','IPM/Tools/Calculator/Tests/T.cs'],['IPM/Tools/Calculator.Tests.csproj','IPM/Tools/T.cs']]){
    const nested={...task,testFiles:[project,testSource],criteria:[task.criteria[0],{id:'test',kind:'test',target:project}]}
    assert.equal(newTestLayoutIssues([nested],()=>true).length,1)
    assert.equal(newTestLayoutIssues([nested],()=>false).length,1)
  }
  assert.equal(newTestLayoutIssues([task],()=>false).length,1)
  // December 5 archive: production csproj exists but is only a build target.
  mkdirSync(join(root,'IPM/Tools/Calculator'),{recursive:true})
  writeFileSync(join(root,app),'<Project Sdk="Microsoft.NET.Sdk"/>')
  const nested={...task,codingFiles:[source],testFiles:[shared,'IPM/Tools/Calculator/T.cs']}
  assert.throws(()=>validateTaskPaths(root,[nested],[],[],[app]),/overlaps production project directory/)
  assert.deepEqual(productionProjectsForTask(nested,[app],[shared]),[app])
  assert.equal(testOwnershipIssues([good,{...good,id:'other'}]).length,2)
  assert.equal(testOwnershipIssues([good,{...good,id:'other',testFiles:[]}]).length,0)
})

test('RED contract rejects empty, malformed, duplicate and pre-existing expectations',()=>{
  const good=[{name:'T'}]
  for(const bad of [[],null,[null],[{name:' ',message:'expected'}],[...good,...good]])assert.ok(redExpectationError(bad))
  assert.ok(redExpectationError(good,['T']))
  assert.equal(redExpectationError(good,[]),null)
})


test('RED diagnostic prioritizes actual SDK errors over long NuGet audit warnings',()=>{
  const warnings=Array.from({length:20},(_,i)=>`App.csproj : warning NU1900: Error occurred while getting package vulnerability data: feed ${i} ${'x'.repeat(200)}`)
  const error='Tests/CalcTests.cs(4,8): error CS0182: invalid attribute argument [Tests/CalcTests.csproj]'
  for(const output of [[...warnings,error],[error,...warnings]]){
    const summary=testDiagnosticSummary('Error: no fresh TRX results','infra_failure',undefined,1,output.join('\n'))
    assert.match(summary,/CS0182/);assert.match(summary,/NU1900=20/);assert.match(summary,/TRX=unavailable/);assert(summary.length<=1500)
  }
  const onlyWarnings=testDiagnosticSummary('','infra_failure',undefined,1,warnings.join('\n'),{stdout:{truncated:true},sandbox:{runnerFailed:true}})
  assert.match(onlyWarnings,/No fatal diagnostic captured/);assert.match(onlyWarnings,/stdout truncated/);assert.match(onlyWarnings,/sandbox runner failed/);assert.match(onlyWarnings,/Example warning/)
})

test('trusted check keeps actual compiler error despite noisy warnings and never repairs from truncated output',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-sdk-diagnostic-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'AppTests.csproj'),'<Project/>');writeFileSync(join(root,'Tests.cs'),'// fixture')
  const output=Array.from({length:20},(_,i)=>`AppTests.csproj : warning NU1900: Error occurred while getting package vulnerability data ${i} ${'x'.repeat(200)}`).join('\n')+'\n'+join(root,'Tests.cs')+'(2,1): error CS0182: invalid attribute'
  let truncated=false
  const ctx={shell:{resolve:x=>x,async execute(spec){assert.equal(spec.stdoutMaxBytes,256*1024);if(process.platform==='win32'){const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1];writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),'D')}return {result:async()=>({exitCode:1,timedOut:false,aborted:false,signal:null,stdout:{text:output,truncated},stderr:{text:''}})}}}}
  const fp=()=>({available:true,tree:'unchanged'}),compare=(a,b)=>a.tree===b.tree?'same':'different',signal=new AbortController().signal
  const check=()=>runCheck(ctx,{session:{}},root,{kind:'test',target:'AppTests.csproj'},fp,compare,()=>{throw Error('unexpected TRX')},signal)
  const result=await check();assert.equal(result.outcome,'unverified');assert.equal(result.classifier,'compile_failure');assert.match(result.summary,/CS0182/);assert.equal(result.compileErrors[0].path,'Tests.cs')
  truncated=true;const incomplete=await check();assert.equal(incomplete.outcome,'unverified');assert.equal(incomplete.classifier,'infra_failure');assert.match(incomplete.summary,/stdout truncated/);assert.equal(incomplete.compileErrors,undefined)
})


test('new scaffold API repair seals tests and unrelated workspace inputs',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-api-repair-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'App'));mkdirSync(join(root,'AppTests'))
  const app='App/Program.cs',project='AppTests/AppTests.csproj',tests='AppTests/Tests.cs',other='Other.cs'
  const write=(p,text)=>writeFileSync(join(root,p),text)
  const stub='namespace App; public static class Api { public static int Existing() => 0; }'
  write(app,stub);write(other,'untouched')
  const state={task:{codingFiles:[app],testFiles:[project,tests],criteria:[{kind:'test',target:project},{kind:'review',target:app,desc:'public static int App.Api.Missing()'}]}}
  const files=[app,project,tests,other]
  const fp=(ignore=[])=>({available:true,tree:hashFiles(root,files.filter(p=>!ignore.includes('./'+p)))})
  const compare=(a,b)=>a.tree===b.tree?'same':'different'
  const signal=new AbortController().signal
  let repaired=false,pass=false
  const controller=tddController(root,[project],async()=>repaired?{classifier:pass?'test_pass':'test_failure',results:[{name:'T'}],failures:pass?[]:[{name:'T',message:'expected'}],summary:'executed'}:{classifier:'infra_failure',summary:'CS0117 missing member',compileErrors:[{path:tests,line:1,column:1,code:'CS0117',message:"'Api' does not contain a definition for 'Missing'"}]},fp,compare)
  const base=await controller.baseline(state,signal)
  assert.equal(base.newProject,true)
  write(project,'<Project/>');write(tests,'global::App.Api.Missing();')
  const expected=[{name:'T',message:'expected'}]
  const failed=await controller.red(state,base,expected,signal)
  assert.equal(failed.valid,false);assert.ok(failed.testPatchHash);assert.equal(failed.compileRoute.owner,'coding')
  await assert.rejects(()=>controller.repairScaffold(state,base,failed,[app],()=>{},signal),/made no changes/)
  await assert.rejects(()=>controller.repairScaffold(state,{...base,newProject:false},failed,[app],()=>{},signal),/not eligible/)
  await assert.rejects(()=>controller.repairScaffold(state,base,failed,[other],()=>{},signal),/not eligible/)
  const rebased=await controller.repairScaffold(state,base,failed,[app],async()=>{write(app,'stub with missing API');repaired=true},signal)
  assert.notEqual(rebased.productionFingerprint.tree,base.productionFingerprint.tree)
  const red=await controller.red(state,rebased,expected,signal);assert.equal(red.valid,true,red.reason)
  assert.equal(red.testPatchHash,failed.testPatchHash)
  pass=true;assert.equal((await controller.green(state,red,signal)).status,'pass')
  write(app,stub);repaired=false
  const failedAgain=await controller.red(state,base,expected,signal)
  await assert.rejects(()=>controller.repairScaffold(state,base,failedAgain,[app],async()=>{write(tests,'weakened')},signal),/outside scaffold API repair changed/)
  write(tests,'global::App.Api.Missing();')
  await assert.rejects(()=>controller.repairScaffold(state,base,failedAgain,[app],async()=>{write(other,'modified')},signal),/outside scaffold API repair changed/)
})

test('user-selected full access uses ordinary temp without grants even when executor advertises workspace-write',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-full-access-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'AppTests.csproj'),'<Project/>')
  const policy={mode:'danger-full-access'},fp=()=>({available:true,tree:'unchanged'})
  const session={},agent={session}
  let scratch,calls=0,providePolicy=true
  const ctx={sandboxPolicy:{resolve(input){assert.equal(input.session,session);assert.equal(input.mode,undefined);return providePolicy?policy:undefined},registerWritableRoot(){throw Error('full access must not register grants')}},
    shell:{sandboxMode:'workspace-write',resolve:spec=>spec,async execute(spec){
      assert.equal(spec.sandboxPolicy,policy)
      const evaluation=mockProjectEvaluation(spec,root);if(evaluation)return evaluation
      calls++
      const resultDir=spec.command.match(/--results-directory "([^"]+)"/)[1]
      scratch=realpathSync.native(resultDir)
      assert.equal(realpathSync.native(join(scratch,'..')),realpathSync.native(tmpdir()))
      if(process.platform==='win32'){
        const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1]
        writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),'D')
      }
      writeFileSync(join(resultDir,'result.trx'),'fixture')
      return {result:async()=>({exitCode:0,timedOut:false,aborted:false,signal:null,stdout:{text:''},stderr:{text:''}})}
    }}}
  const doc={TestRun:{TestDefinitions:{UnitTest:{'@_id':'fixture-a','@_storage':mockTestBinary(root),TestMethod:{'@_className':'Fixture.Tests','@_name':'A','@_adapterTypeName':'executor://fixture'}}},Results:{UnitTestResult:[{'@_testId':'fixture-a','@_testName':'A','@_outcome':'Passed'}]},ResultSummary:{Counters:{'@_total':'1','@_passed':'1','@_failed':'0'}}}}
  const check=()=>runCheck(ctx,agent,root,{kind:'test',target:'AppTests.csproj'},fp,(a,b)=>a.tree===b.tree?'same':'different',()=>doc,new AbortController().signal)
  const result=await check()
  assert.equal(result.outcome,'pass',result.summary);assert.equal(calls,1);assert.ok(scratch);assert.equal(existsSync(scratch),false)
  providePolicy=false
  const missing=await check()
  assert.equal(missing.outcome,'unverified');assert.match(missing.summary,/native sandbox policy missing/);assert.equal(calls,1)
})

test('interrupted TDD reuses only unchanged, reproduced existing RED and requires the same tests at GREEN',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-recover-red-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const project='CalculatorTests.csproj',tests='CalculatorTests.cs'
  writeFileSync(join(root,project),'<Project/>');writeFileSync(join(root,tests),'original tests')
  const state={task:{codingFiles:[],testFiles:[project,tests],criteria:[{kind:'test',target:project}]}}
  const expected=[{name:'Add',message:'NotImplementedException'},{name:'Divide',message:'NotImplementedException'}]
  const failed=expected.map(x=>({name:x.name,outcome:'Failed',message:'System.'+x.message+': stub'}))
  let run={classifier:'test_failure',failures:failed,results:failed},checks=0
  const fp=()=>({available:true,tree:'production'}),compare=(a,b)=>a.tree===b.tree?'same':'different',signal=new AbortController().signal
  const controller=tddController(root,[project],async()=>{checks++;return run},fp,compare)
  const baseline=await controller.baseline(state,signal)
  assert.equal(baseline.comparable,true);assert.equal(baseline.recoveryFailures.length,2)
  assert.ok(redExpectationError(expected,baseline.failures))
  assert.equal(redExpectationError(expected,baseline.failures,baseline.recoveryFailures),null)
  assert.ok(redExpectationError(expected.slice(0,1),baseline.failures,baseline.recoveryFailures))
  assert.equal(redExpectationError([{name:'Add',message:'unrelated assertion'},expected[1]],baseline.failures,baseline.recoveryFailures),null)
  assert.ok(redExpectationError([...expected,{name:'New',message:'failure'}],baseline.failures,baseline.recoveryFailures))
  writeFileSync(join(root,tests),'changed tests')
  assert.match((await controller.red(state,baseline,expected,signal)).reason,/unchanged baseline/);assert.equal(checks,1)
  writeFileSync(join(root,tests),'original tests')
  run={classifier:'test_failure',failures:failed.map(x=>({...x,message:x.message+' changed'})),results:failed}
  assert.match((await controller.red(state,baseline,expected,signal)).reason,/did not reproduce/)
  run={classifier:'infra_failure',summary:'testhost crashed'}
  assert.equal((await controller.red(state,baseline,expected,signal)).valid,false)
  run={classifier:'test_failure',failures:failed,results:failed}
  const red=await controller.red(state,baseline,expected,signal)
  assert.equal(red.valid,true,red.reason);assert.equal(red.recovered,true)
  run={classifier:'test_pass',failures:[],results:[{name:'Add',outcome:'Passed'}]}
  const vanished=await controller.green(state,red,signal)
  assert.equal(vanished.status,'blocked');assert.match(vanished.reason,/did not execute all frozen RED tests/)
  run={classifier:'test_pass',failures:[],results:failed.map(x=>({...x,outcome:'Passed'}))}
  assert.equal((await controller.green(state,red,signal)).status,'pass')
})


test('Calculator archive test quality: broad exceptions, float exactness, numeric substring and ambient culture',()=>{
  const bad=String.raw`act.Should().Throw<Exception>();
engine.Calculate(0.1, 0.2, '+').Should().Be(0.3);
output.ToString().Should().Contain("5");
var input = new StringReader("-12.5\n-1.5\n-\n");`
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',bad).map(x=>x.kind),['broad-exception','floating-equality','numeric-substring','uncontrolled-culture'])
  const good=String.raw`// act.Should().Throw<Exception>();
/* output.Should().Contain("5"); */
act.Should().Throw<DivideByZeroException>();
engine.Calculate(0.1, 0.2, '+').Should().BeApproximately(0.3, 1e-12);
engine.Calculate(9.0, 2.0, '/').Should().Be(4.5);
decimalResult.Should().Be(0.3m);
var previous = CultureInfo.CurrentCulture;
try {
  CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
  var input = new StringReader("-12.5\n-1.5\n-\n");
  resultLine.Should().Be("-11");
} finally { CultureInfo.CurrentCulture = previous; }`
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',good),[])
})

test('RED mismatch ignores predicted messages and retains exact names and outcomes',()=>{
  const rows=[{name:'Calculate_Addition_ReturnsSum',outcome:'Failed',message:'System.NotImplementedException : The method or operation is not implemented.'},{name:'Calculate_DivisionByZero_Throws',outcome:'Passed',message:''}]
  const run={classifier:'test_failure',failures:[rows[0]],results:rows}
  const expected=[{name:rows[0].name,message:'Method not implemented.'}]
  assert.equal(redMismatch(expected,[],run),null)
  assert.equal(redMismatch([{name:rows[0].name}],[],run),null)
  assert.equal(redMismatch([{name:rows[0].name,message:'NotImplementedException'}],[],run),null)
  const outcome=redMismatch([...expected,{name:rows[1].name,message:'NotImplementedException'}],[],run)
  assert.equal(outcome.repairKind,'test');assert.deepEqual(outcome.evidence.passed,[rows[1].name]);assert.deepEqual(outcome.evidence.missing,[])
  const unknown=redMismatch([{name:'Missing',message:'failure'}],[],run)
  assert.equal(unknown.repairKind,'test');assert.deepEqual(unknown.evidence.missing,['Missing']);assert.deepEqual(unknown.evidence.unexpected,[rows[0].name])
  const long={...run,failures:[{...rows[0],message:'x'.repeat(1001)}]}
  assert.equal(redMismatch([{name:'Missing'}],[],long).evidence,undefined)
  const duplicate={...run,failures:[rows[0],{...rows[0],message:'unrelated exception'}]}
  assert.ok(redMismatch([{name:rows[0].name,message:'NotImplementedException'}],[],duplicate))
})


test('actual RED mismatch is repairable only on trusted executed test rows and a corrected rerun',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-red-correct-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const project='Tests/CalculatorTests.csproj',source='Tests/CalculatorTests.cs',app='App/Engine.cs'
  mkdirSync(join(root,'Tests'));mkdirSync(join(root,'App'))
  writeFileSync(join(root,app),'stub')
  const state={task:{codingFiles:[app],testFiles:[project,source],criteria:[{kind:'test',target:project}]}}
  const row={name:'Calculate_Addition',outcome:'Failed',message:'System.NotImplementedException : The method or operation is not implemented.'}
  let run={classifier:'test_failure',results:[row],failures:[row]},checks=0
  const fp=(ignore=[])=>({available:true,tree:hashFiles(root,[project,source,app].filter(p=>!ignore.includes('./'+p)))})
  const compare=(a,b)=>a.tree===b.tree?'same':'different',signal=new AbortController().signal
  const controller=tddController(root,[project],async()=>{checks++;return run},fp,compare)
  const baseline=await controller.baseline(state,signal)
  writeFileSync(join(root,project),'<Project/>');writeFileSync(join(root,source),'engine.Calculate(0.1, 0.2, \'+\').Should().Be(0.3);')
  const bad=[{name:row.name}]
  const quality=await controller.red(state,baseline,bad,signal)
  assert.equal(quality.valid,false);assert.equal(quality.qualityIssues[0].kind,'floating-equality');assert.equal(checks,0)
  await controller.repairTests(state,()=>writeFileSync(join(root,source),'engine.Calculate(0.1, 0.2, \'+\').Should().BeApproximately(0.3, 1e-12);'),signal)
  const red=await controller.red(state,baseline,[{name:row.name}],signal);assert.equal(red.valid,true,red.reason);assert.equal(checks,1)
  assert.equal(red.failureEvidence.groups[0].message,row.message)
  // A review regression starts from the current implementation and passing suite, not Scaffold.
  writeFileSync(join(root,app),'implemented')
  const original=readFileSync(join(root,source),'utf8'),passed={...row,outcome:'Passed'}
  state.testingRepair={regression:true,originalSources:[{path:source,source:original}]}
  run={classifier:'test_pass',results:[passed],failures:[]}
  const current=await controller.baseline(state,signal)
  const regression={name:'CombinedCase',outcome:'Failed',message:'Expected result to be 10, but found 5.'}
  await controller.repairTests(state,()=>writeFileSync(join(root,source),original+'\nengine.Calculate(10, 0, \'+\').Should().Be(10);'),signal)
  run={classifier:'test_failure',results:[passed,regression],failures:[regression]}
  const fresh=await controller.red(state,current,[{name:regression.name}],signal)
  assert.equal(fresh.valid,true,fresh.reason)
  run={classifier:'test_failure',results:[row,regression],failures:[row,regression]}
  assert.match((await controller.red(state,current,[{name:row.name},{name:regression.name}],signal)).reason,/previously passing case regressed/)
  await assert.rejects(()=>controller.repairTests(state,()=>writeFileSync(join(root,source),'replacement'),signal),/changed existing test source/)
  await assert.rejects(()=>controller.repairTests(state,()=>writeFileSync(join(root,app),'unauthorized change'),signal),/outside assigned test-source repair changed/)
})

test('quality recovery may rebaseline existing tests only when original failures and inventory survive',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-existing-quality-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Tests'));mkdirSync(join(root,'App'))
  const project='Tests/CalculatorTests.csproj',source='Tests/CalculatorTests.cs',app='App/Engine.cs'
  writeFileSync(join(root,project),'<Project/>');writeFileSync(join(root,source),'act.Should().Throw<Exception>();');writeFileSync(join(root,app),'stub')
  const state={task:{codingFiles:[app],testFiles:[project,source],criteria:[{kind:'test',target:project}]}}
  const add={name:'Add',outcome:'Failed',message:'System.NotImplementedException'}
  const div={name:'Divide',outcome:'Passed',message:''}
  let run={classifier:'test_failure',results:[add,div],failures:[add]}
  const fp=(ignore=[])=>({available:true,tree:hashFiles(root,[project,source,app].filter(p=>!ignore.includes('./'+p)))})
  const compare=(a,b)=>a.tree===b.tree?'same':'different',signal=new AbortController().signal
  const controller=tddController(root,[project],async()=>run,fp,compare)
  const base=await controller.baseline(state,signal)
  await controller.repairTests(state,()=>writeFileSync(join(root,source),'act.Should().Throw<DivideByZeroException>();'),signal)
  const newDiv={...div,outcome:'Failed',message:'Expected DivideByZeroException but found NotImplementedException'}
  run={classifier:'test_failure',results:[add,newDiv],failures:[add,newDiv]}
  const rebased=await controller.rebaselineAfterQualityRepair(state,base,signal)
  assert.deepEqual(rebased.failures,['Add','Divide'])
  const expected=[{name:'Add',message:'NotImplementedException'},{name:'Divide',message:'Expected DivideByZeroException'}]
  assert.equal((await controller.red(state,rebased,expected,signal)).valid,true)
  run={classifier:'test_failure',results:[newDiv],failures:[newDiv]}
  await assert.rejects(()=>controller.rebaselineAfterQualityRepair(state,base,signal),/did not preserve original baseline/)
})


test('Calculator error assertions must reject empty console output and empty error strings',()=>{
  const bad=[
    '[TestMethod] public void Program_Run_PrintsErrorForInvalidInputAndReturnsNonZero() {',
    'var output = new StringWriter();',
    'var exitCode = Program.Run(input, output);',
    'Assert.AreNotEqual(0, exitCode);',
    'Assert.IsFalse(output.ToString().Contains("abc + 1", StringComparison.Ordinal));',
    '}',
    '[TestMethod] public void Calculate_DivisionByZeroReportsError() {',
    'Assert.IsFalse(result.IsSuccess); Assert.IsNotNull(result.Error);',
    '}'
  ].join('\n')
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',bad).map(x=>x.kind),['missing-observable-error','empty-error-message'])
  const good=bad.replace('Assert.AreNotEqual(0, exitCode);','Assert.AreNotEqual(0, exitCode); StringAssert.Contains(output.ToString(), "Invalid input");').replace('Assert.IsNotNull(result.Error);','Assert.IsFalse(string.IsNullOrWhiteSpace(result.Error));')
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',good),[])
  const stillWeak=bad.replace('Assert.AreNotEqual(0, exitCode);','Assert.AreNotEqual(0, exitCode); Assert.IsTrue(string.IsNullOrWhiteSpace(output.ToString()));')
  assert.ok(inspectTestSource('Tests/CalculatorTests.cs',stillWeak).some(x=>x.kind==='missing-observable-error'))
})

test('GREEN diagnostic uses actual TRX rows, bounded previews and stable failure signature',()=>{
  const doc={TestRun:{Results:{UnitTestResult:[
    {'@_testName':'Calculate_InvalidRightOperandReportsError','@_outcome':'Failed',Output:{ErrorInfo:{Message:'Assert.IsFalse failed. Expected false, actual true'}}},
    {'@_testName':'Program_Run_PrintsResult','@_outcome':'Passed'}
  ]},ResultSummary:{Counters:{'@_total':'2','@_passed':'1','@_failed':'1'}}}}
  const run={...summarizeTrx([doc]),classifier:'test_failure',exitCode:1}
  const diagnostic=greenFailure(run)
  assert.equal(diagnostic.failed,1);assert.equal(diagnostic.passed,1)
  assert.deepEqual(diagnostic.failures,[{name:'Calculate_InvalidRightOperandReportsError',message:'Assert.IsFalse failed. Expected false, actual true'}])
  assert.match(greenFailureReason(diagnostic),/Calculate_InvalidRightOperandReportsError.*Expected false, actual true/)
  assert.equal(greenFailure({...run,failures:run.failures.slice().reverse()}).signature,diagnostic.signature)
  const many=Array.from({length:50},(_,i)=>({name:'Test'+i,message:'failure '+i}))
  const bounded=greenFailure({classifier:'test_failure',failed:50,failures:many})
  assert.equal(bounded.failures.length,40);assert.equal(bounded.omitted,10)
  assert.notEqual(greenFailure({classifier:'test_failure',failed:50,failures:many.map((f,i)=>i===49?{...f,message:'changed outside preview'}:f)}).signature,bounded.signature)
})

test('GREEN failed assertions carry observed messages, but altered frozen input cannot authorize a repair',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-green-repair-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Tests'));mkdirSync(join(root,'App'))
  const project='Tests/CalculatorTests.csproj',source='Tests/CalculatorTests.cs',app='App/Engine.cs'
  writeFileSync(join(root,app),'stub')
  const state={task:{codingFiles:[app],testFiles:[project,source],criteria:[{kind:'test',target:project}]}}
  const row={name:'Calculate_InvalidRightOperandReportsError',outcome:'Failed',message:'System.NotImplementedException'}
  let run={classifier:'test_failure',results:[row],failures:[row],failed:1,passed:0}
  const fp=(ignore=[])=>({available:true,tree:hashFiles(root,[project,source,app].filter(p=>!ignore.includes('./'+p)))})
  const compare=(a,b)=>a.tree===b.tree?'same':'different',signal=new AbortController().signal
  const controller=tddController(root,[project],async()=>run,fp,compare)
  const base=await controller.baseline(state,signal)
  writeFileSync(join(root,project),'<Project/>');writeFileSync(join(root,source),'frozen tests')
  const red=await controller.red(state,base,[{name:row.name,message:'NotImplementedException'}],signal)
  assert.equal(red.valid,true,red.reason)
  const before=controller.codingInputDigest(state)
  writeFileSync(join(root,app),'partial implementation')
  assert.notEqual(controller.codingInputDigest(state),before)
  const failed={...row,message:'Expected false, actual true'}
  run={classifier:'test_failure',results:[failed],failures:[failed],passed:0,failed:1}
  const green=await controller.green(state,red,signal)
  assert.equal(green.status,'fail');assert.deepEqual(green.failure.failures,[{name:failed.name,message:failed.message}])
  assert.match(green.reason,/Expected false, actual true/)
  writeFileSync(join(root,source),'changed tests')
  assert.equal((await controller.green(state,red,signal)).status,'blocked')
})


test('numeric string containment distinguishes exact collection membership and unknown receiver types',()=>{
  const bad=[
    'var output = new StringWriter();',
    'output.ToString().Should().Contain("4");',
    'string text = output.ToString();',
    'text.Should().Contain("-43.75");',
    'var alias = output.ToString();',
    'alias.Should().Contain("4");'
  ].join('\n')
  assert.equal(inspectTestSource('Tests/Calc.cs',bad).filter(x=>x.kind==='numeric-substring').length,3)
  const good=[
    'var output = new StringWriter();',
    'output.ToString().Split(new[] { "\\r\\n", "\\n" }, StringSplitOptions.None).Should().Contain("4");',
    'var lines = output.ToString().Split(\'\\n\');',
    'lines.Should().Contain("-43.75");',
    'string[] other = GetLines();',
    'other.Should().Contain("4");',
    'output.ToString().SplitLines().Should().Contain("4");'
  ].join('\n')
  assert.deepEqual(inspectTestSource('Tests/Calc.cs',good),[])
})

test('archive console errors cannot be validated by nonempty prompts and unrelated culture fixture',()=>{
  const source=[
    '[Test]',
    'public void Evaluate_UsesInvariantCulture() {',
    'CultureFixture culture = new();',
    'try { Evaluate(); } finally { culture.Dispose(); }',
    '}',
    '[Test]',
    'public void Run_NegativeAndDecimalInput_WritesResultToOutput() {',
    'using var input = new StringReader("-12.5\\n3.5\\n*\\n");',
    'using var output = new StringWriter();',
    'CalculatorService.Run(input, output);',
    'output.ToString().Split(new[] { "\\r\\n", "\\n" }, StringSplitOptions.None).Should().Contain("-43.75");',
    '}',
    '[Test]',
    'public void Run_InvalidNumber_WritesErrorMessage() {',
    'using var input = new StringReader("abc\\n2\\n+\\n");',
    'using var output = new StringWriter();',
    'CalculatorService.Run(input, output);',
    'string text = output.ToString();',
    'text.Should().NotBeEmpty();',
    'text.Should().NotContain("4");',
    '}',
    'private sealed class CultureFixture : IDisposable {',
    'public CultureFixture() { CultureInfo.CurrentCulture = new CultureInfo("de-DE"); }',
    'public void Dispose() { }',
    '}'
  ].join('\n')
  const issues=inspectTestSource('Tests/CalculatorServiceTests.cs',source)
  assert.deepEqual(issues.map(x=>x.kind),['uncontrolled-culture','missing-observable-error'])
  assert.deepEqual(issues.map(x=>x.scope),['Run_NegativeAndDecimalInput_WritesResultToOutput','Run_InvalidNumber_WritesErrorMessage'])
  const fixed=source.replace('using var input = new StringReader("-12.5','using var culture = new CultureFixture();\nusing var input = new StringReader("-12.5').replace('text.Should().NotBeEmpty();','text.Should().Contain("Invalid number");')
  assert.deepEqual(inspectTestSource('Tests/CalculatorServiceTests.cs',fixed),[])
  const variable=fixed.replace('text.Should().Contain("Invalid number");','const string expectedError = "Invalid number"; text.Should().Contain(expectedError);')
  assert.deepEqual(inspectTestSource('Tests/CalculatorServiceTests.cs',variable),[])
  const collection=fixed.replace('text.Should().Contain("Invalid number");','var lines = output.ToString().Split(\'\\n\'); Assert.That(lines, Does.Contain("Invalid number"));')
  assert.deepEqual(inspectTestSource('Tests/CalculatorServiceTests.cs',collection),[])
  assert.deepEqual(inspectTestSource('Tests/CalculatorServiceTests.cs','\n\n'+source).map(x=>[x.kind,x.scope]),issues.map(x=>[x.kind,x.scope]))
})

test('trusted SDK receipt reuse rejects stale, different, cancelled and inconsistent evidence',()=>{
  const criterion={id:'test',kind:'test',target:'Tests/UnitTests.csproj'},fp={available:true,tree:'one'}
  const compare=(a,b)=>a.tree===b.tree?'same':'different',signal={aborted:false}
  const value={kind:'test',outcome:'pass',classifier:'test_pass',fingerprint:fp,results:[{name:'Add',outcome:'Passed'}]}
  const receipt={criterion:JSON.stringify(criterion),policyMode:'danger-full-access',value}
  const reuse=(r=receipt,c=criterion,mode='danger-full-access',before=fp,s=signal)=>reusableCheck(r,c,mode,before,compare,s)
  assert.equal(reuse().reused,true);assert.deepEqual(reuse().results,value.results)
  assert.equal(reuse(receipt,criterion,'workspace-write'),undefined)
  assert.equal(reuse(receipt,{...criterion,target:'Other.csproj'}),undefined)
  assert.equal(reuse(receipt,criterion,'danger-full-access',{...fp,tree:'changed'}),undefined)
  assert.equal(reuse(receipt,criterion,'danger-full-access',{available:false,tree:null}),undefined)
  assert.equal(reuse(receipt,criterion,'danger-full-access',fp,{aborted:true}),undefined)
  assert.equal(reuse({...receipt,value:{...value,classifier:'infra_failure'}}),undefined)
  assert.equal(reuse({...receipt,value:{...value,outcome:'unverified'}}),undefined)
  assert.equal(reuse({...receipt,value:{...value,cleanupIncomplete:true}}),undefined)
  assert.equal(reuse({...receipt,value:{...value,fingerprint:{available:true,tree:123}}}),undefined)
  assert.equal(reuse({...receipt,value:{...value,fingerprint:{available:'true',tree:'one'}}}),undefined)
  assert.equal(reuse({...receipt,value:{...value,outcome:'fail',classifier:'test_failure'}}).reused,true)
})


test('archive CS0117 is a test binding defect, not a missing public API',()=>{
  const source='namespace Calculator; public static class Calculator { public static int Run(TextReader input, TextWriter output) { throw new NotImplementedException(); } } public static class Program { public static void Main() {} }'
  const facts=publicApiFacts('Calculator/Program.cs',source)
  assert.equal(facts.length,2)
  assert.equal(facts[0].qualifiedName,'Calculator.Calculator')
  assert.deepEqual(facts[0].members,['Run'])
  const e=compilerDiagnostics("Calculator.UnitTests/CalculatorTests.cs(13,35): error CS0117: 'Calculator' does not contain a definition for 'Calculator'",p=>p)
  assert.equal(e[0].line,13);assert.equal(e[0].column,35)
  const route=compileOwner(e,facts,[{desc:'Calculator.Calculator.Run(TextReader, TextWriter)'}],()=> 'var exitCode = Calculator.Calculator.Run(reader, writer);')
  assert.equal(route.owner,'testing');assert.match(route.reason,/global::/)
  const absent=[{...e[0],message:"'Calculator' does not contain a definition for 'Missing'"}]
  assert.equal(compileOwner(absent,facts,[],()=> 'global::Calculator.Calculator.Missing();').owner,'testing')
  assert.deepEqual(compileOwner(absent,facts,[{desc:'Calculator.Calculator.Missing()'}],()=> 'global::Calculator.Calculator.Missing();').paths,['Calculator/Program.cs'])
})

test('parameterized RED requires exact TRX identity and all expected rows, not predicted messages',()=>{
  const method='Calculator.UnitTests.CalculatorTests.Run_ValidOperations'
  const mk=(names)=>summarizeTrx([{TestRun:{TestDefinitions:{UnitTest:names.map((name,i)=>({'@_id':'id'+i,TestMethod:{'@_className':'Calculator.UnitTests.CalculatorTests','@_name':'Run_ValidOperations'}}))},Results:{UnitTestResult:names.map((name,i)=>({'@_testId':'id'+i,'@_testName':name,'@_outcome':'Failed',Output:{ErrorInfo:{Message:'System.NotImplementedException'}}}))},ResultSummary:{Counters:{'@_total':names.length,'@_passed':0,'@_failed':names.length}}}}])
  const run=mk(['Run_ValidOperations (+,1,2)','Run_ValidOperations (-,5,2)'])
  const expected=[{name:method,caseCount:2,message:'NotImplementedException'}]
  assert.equal(redExpectationError(expected,[]),null)
  assert.equal(redMismatch(expected,[],run),null)
  assert.match(redMismatch([{...expected[0],caseCount:3}],[],run).reason,/inventory mismatch/)
  assert.match(redMismatch(expected,[],{...run,results:run.results.map(({method,...r})=>r)}).reason,/inventory mismatch/)
  assert.match(redMismatch(expected,[],{...run,results:run.results.map((r,i)=>i===0?{...r,outcome:'Passed'}:r)}).reason,/unexpectedly did not fail/)
  assert.equal(redMismatch([{...expected[0],message:'wrong message'}],[],run),null)
  assert.match(redMismatch([...expected,{name:run.results[0].name,message:'NotImplementedException'}],[],run).reason,/overlapping/)
  assert.match(redExpectationError([{...expected[0],caseCount:0}],[]),/caseCount/)
  assert.match(redExpectationError(expected,['existing failure']),/clean baseline/)
})

test('archive console tuple helpers cannot substitute nonempty output or parse failure for intended behavior',()=>{
  const source=[
    'private static (int ExitCode, string Output) RunCalculator(string input) { var writer = new StringWriter(); var code = Run(input, writer); return (code, writer.ToString()); }',
    '[TestMethod]',
    'public void Run_InvalidInput_ReturnsError() { var (exitCode, output) = RunCalculator("abc + 2"); Assert.AreNotEqual(0, exitCode); Assert.IsFalse(string.IsNullOrWhiteSpace(output)); }',
    '[TestMethod]',
    'public void Run_Overflow_ReturnsError() { var (exitCode, output) = RunCalculator("999999999999999999999999999999999 * 2"); Assert.AreNotEqual(0, exitCode, "Expected decimal overflow"); Assert.IsFalse(string.IsNullOrWhiteSpace(output)); }'
  ].join('\n')
  const findings=inspectTestSource('Tests/CalculatorTests.cs',source)
  assert.equal(findings.filter(x=>x.kind==='missing-observable-error').length,2)
  assert.equal(findings.filter(x=>x.kind==='overflow-tests-parsing').length,1)
  const fixed=source.replaceAll('Assert.IsFalse(string.IsNullOrWhiteSpace(output));','StringAssert.Contains(output, "Error");').replace('999999999999999999999999999999999','79228162514264337593543950335')
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',fixed),[])
})

test('archive CS5001 is repairable only through its unique located CS0028 in the same project',()=>{
  const file='IPM/Src/Backend/Calculator/Program.cs',project='IPM/Src/Backend/Calculator/Calculator.csproj'
  const warning=file+"(8,27): warning CS0028: 'Program.Main(string[], TextReader, TextWriter)' has the wrong signature to be an entry point ["+project+"]"
  const error="CSC : error CS5001: Program does not contain a static 'Main' method suitable for an entry point ["+project+"]"
  const parse=lines=>compilerDiagnostics(lines.join('\r\n'),p=>p)
  const rows=parse([warning,error,'Build FAILED.',warning,error])
  assert.equal(rows.length,1);assert.equal(rows[0].code,'CS5001');assert.equal(rows[0].relatedCode,'CS0028');assert.equal(rows[0].path,file);assert.equal(rows[0].line,8);assert.equal(rows[0].column,27)
  assert.deepEqual(scopedCompileRepair(rows,[file]),rows)
  assert.deepEqual(scopedCompileRepair(rows,['Other.cs']),[])
  assert.deepEqual(parse([error]),[])
  assert.deepEqual(parse([warning]),[])
  assert.deepEqual(parse([warning.replace('['+project+']','[Other.csproj]'),error]),[])
  assert.deepEqual(parse([warning,warning.replace(file,'Other.cs'),error]),[])
  assert.deepEqual(parse([warning,error,'error NU1301: unavailable']),[])
  assert.deepEqual(parse(['CSC : error CS0006: missing metadata']),[])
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

test('parameterized caseCount bounds stay strict in the host without unsupported schema keywords',()=>{
  const entry={name:'Calculator.Tests.CalculatorTests.Operation',message:'NotImplementedException'}
  for(const caseCount of [1,2,1024])assert.equal(redExpectationError([{...entry,caseCount}],[]),null)
  for(const caseCount of [0,-1,1025,1.5,'14',null])assert.match(redExpectationError([{...entry,caseCount}],[]),/caseCount/)
})


test('CS0122 archive identifies containing type accessibility and never fixes access by namespace qualification',()=>{
  const path='Calculator/Program.cs',test='Calculator.UnitTests/ProgramTests.cs',project='Calculator.UnitTests/Calculator.UnitTests.csproj'
  const source='namespace Calculator; internal class Program { public static void Main(string[] args) {} public static void Run(TextReader input, TextWriter output) { throw new NotImplementedException(); } }'
  const facts=publicApiFacts(path,source)
  assert.equal(facts[0].qualifiedName,'Calculator.Program')
  assert.equal(facts[0].access,'internal')
  assert.deepEqual(facts[0].methods,[{name:'Main',access:'public'},{name:'Run',access:'public'}])
  const requirements=[{kind:'review',target:path,desc:'public Program class exposes public static void Run(TextReader, TextWriter)'},{kind:'review',target:test,desc:'Exercise Run(TextReader, TextWriter) with valid input'}]
  const errors=[{path:test,line:32,code:'CS0122',message:"'Program' is inaccessible due to its protection level"}]
  const call=()=> 'global::Calculator.Program.Run(reader, writer);'
  assert.deepEqual(compileOwner(errors,facts,requirements,call).paths,[path])
  const frozen=requirements.map(c=>({...c,desc:c.desc.replace('public Program','internal Program')}))
  assert.equal(compileOwner(errors,facts,frozen,call).owner,'blocked')
  const member=publicApiFacts(path,source.replace('internal class','public class').replace('public static void Run','private static void Run'))
  assert.equal(member[0].methods.find(m=>m.name==='Run').access,'private')
  assert.equal(compileOwner(errors,member,requirements,call).owner,'coding')
  assert.equal(compileOwner(errors,facts,requirements,()=> 'Other.Program.Run(reader, writer);').owner,'testing')
  const wrong=[{path,source:'[assembly: InternalsVisibleTo("Other.Tests")]'}]
  assert.deepEqual(friendAssemblyFacts(wrong,'Calculator.UnitTests'),[])
  const candidates=friendAssemblyFacts([{path,source:'[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Calculator.UnitTests")]'}],'Calculator.UnitTests')
  assert.equal(candidates.length,1);assert.equal(candidates[0].kind,'attribute-candidate')
  assert.equal(compileOwner(errors,facts,requirements,call,candidates).owner,'blocked')
  assert.deepEqual(friendAssemblyFacts([{path:'Calculator/Calculator.csproj',source:'<Project><ItemGroup Condition="false"><InternalsVisibleTo Include="Calculator.UnitTests"/></ItemGroup></Project>'}],'Calculator.UnitTests'),[])
  assert.equal(friendAssemblyFacts([{path:'Calculator/Calculator.csproj',source:'<Project><ItemGroup><InternalsVisibleTo Include="Calculator.UnitTests"/></ItemGroup></Project>'}],'Calculator.UnitTests').length,1)
})


test('archive 4eabebf1: five qualified singleton selectors and eight parameterized rows all match one actual RED',()=>{
  const prefix='KasperskyLab.Ipm.Backend.Calculator.UnitTests.CalculatorTests.'
  const groups=[
    ['Run_FourOperations_WithIntegerOperands',[' (4 * 6,24,0)',' (5 - 3,2,0)',' (10 / 4,2.5,0)',' (1 + 2,3,0)']],
    ['Run_DecimalAndNegativeOperands_ParsedInvariantly',[' (-12.5 * 2,-25,0)',' (-12.5 + 1,-11.5,0)',' (3.14 + 0.86,4,0)',' (1 - -2,3,0)']],
    ...['Run_NonNumericToken_ReturnsNonZero','Run_UnsupportedOperator_ReturnsNonZero','Run_DivisionByZero_ReturnsNonZero','Run_EndOfInput_ReturnsNonZero','Run_DecimalOperands_UnderContrastingCulture_ParseInvariantly'].map(n=>[n,['']])
  ]
  const rows=groups.flatMap(([method,cases])=>cases.map(suffix=>({name:method+suffix,method:prefix+method,outcome:'Failed',message:'Test method '+prefix+method+' threw exception: System.NotImplementedException: The method or operation is not implemented.'})))
  const expected=groups.map(([method,cases])=>({name:prefix+method,...(cases.length>1?{caseCount:cases.length}:{}),message:'NotImplementedException'}))
  const run={classifier:'test_failure',results:rows,failures:rows}
  assert.equal(rows.length,13);assert.equal(redMismatch(expected,[],run),null)
  const single=rows.at(-1)
  assert.equal(redMismatch([{name:single.name,message:'NotImplementedException'}],[],{results:[single],failures:[single]}),null)
  assert.match(redMismatch([...expected,{name:single.name,message:'NotImplementedException'}],[],run).reason,/overlapping/)
  const sameShort={...single,method:'Another.Class.'+single.name}
  assert.match(redMismatch([{name:single.name,message:'NotImplementedException'}],[],{results:[single,sameShort],failures:[single,sameShort]}).reason,/ambiguous/)
  assert.equal(redMismatch([{name:single.method,message:'NotImplementedException'},{name:sameShort.method,message:'NotImplementedException'}],[],{results:[single,sameShort],failures:[single,sameShort]}),null)
  const collision={...sameShort,name:single.method}
  assert.match(redMismatch([{name:single.method,message:'NotImplementedException'}],[],{results:[single,collision],failures:[single,collision]}).reason,/ambiguous/)
  assert.match(redMismatch([{name:expected[0].name,message:'NotImplementedException'}],[],run).reason,/ambiguous/)
  assert.ok(redMismatch(expected,[],{...run,results:rows.map(({method,...r})=>r)}))
  assert.match(redMismatch([{name:single.method,message:'NotImplementedException'}],[single.name],{results:[single],failures:[single]}).reason,/exact observed display names/)
})

test('qualified singleton RED runs once and GREEN rejects a replacement method with the same display name',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-singleton-identity-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Tests'));mkdirSync(join(root,'App'))
  const project='Tests/CalculatorTests.csproj',source='Tests/CalculatorTests.cs',app='App/Engine.cs'
  writeFileSync(join(root,app),'stub')
  const state={task:{codingFiles:[app],testFiles:[project,source],criteria:[{kind:'test',target:project}]}}
  const row={name:'Run_DivisionByZero_ReturnsNonZero',method:'Calculator.Tests.CalculatorTests.Run_DivisionByZero_ReturnsNonZero',source:'/workspace/A/bin/Debug/net8.0/Tests.dll',adapter:'executor://fixture',outcome:'Failed',message:'System.NotImplementedException'}
  let run={classifier:'test_failure',results:[row],failures:[row]},checks=0
  const fp=(ignore=[])=>({available:true,tree:hashFiles(root,[project,source,app].filter(p=>!ignore.includes('./'+p)))})
  const compare=(a,b)=>a.tree===b.tree?'same':'different',signal=new AbortController().signal
  const controller=tddController(root,[project],async()=>{checks++;return run},fp,compare)
  const base=await controller.baseline(state,signal)
  writeFileSync(join(root,project),'<Project/>');writeFileSync(join(root,source),'// test')
  const red=await controller.red(state,base,[{name:row.method,message:'NotImplementedException'}],signal)
  assert.equal(red.valid,true,red.reason);assert.equal(checks,1)
  assert.deepEqual(red.redExpected,[row.name])
  run={classifier:'test_pass',results:[{...row,method:'Other.Class.Method',outcome:'Passed'}],failures:[]}
  assert.equal((await controller.green(state,red,signal)).status,'blocked')
  for(const replacement of [{source:'/workspace/B/bin/Debug/net8.0/Tests.dll'},{source:'/workspace/A/bin/Debug/net10.0/Tests.dll'},{adapter:'executor://other'},{storage:'/workspace/B/Tests.dll'}]){
    run={classifier:'test_pass',results:[{...row,...replacement,outcome:'Passed'}],failures:[]}
    assert.equal((await controller.green(state,red,signal)).status,'blocked')
  }
  run={classifier:'test_pass',results:[{...row,outcome:'Passed'}],failures:[]}
  assert.equal((await controller.green(state,red,signal)).status,'pass')
})

test('archive console captured line tuple cannot discard diagnostics and assert only an exit code',()=>{
  const source=[
    '[TestMethod] public void Run_NonNumericToken_ReturnsNonZero() { var (exitCode, _) = RunAndCapture("abc + 2"); Assert.AreNotEqual(0, exitCode); }',
    '[TestMethod] public void Run_EndOfInput_ReturnsNonZero() { var (exitCode, lines) = RunAndCapture("1 +"); Assert.AreNotEqual(0, exitCode); }',
    'private static (int ExitCode, string[] Lines) RunAndCapture(string input) { var writer = new StringWriter(); var exitCode = Calculator.Run(new StringReader(input), writer); var lines = writer.ToString().Split(new[] { "\r\n", "\n" }, StringSplitOptions.None); return (exitCode, lines); }'
  ].join('\n')
  assert.equal(inspectTestSource('Tests/CalculatorTests.cs',source).filter(x=>x.kind==='exit-code-only-error').length,2)
  const fixed=source.replace('exitCode, _','exitCode, lines').replaceAll('Assert.AreNotEqual(0, exitCode);','Assert.AreNotEqual(0, exitCode); CollectionAssert.Contains(lines, "Error");')
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',fixed),[])
})


test('strict TRX identity distinguishes assembly, target output path and adapter; ambiguity and skips fail closed',()=>{
  const doc=(source,outcome='Passed',adapter='executor://fixture',id='one')=>({TestRun:{
    TestDefinitions:{UnitTest:{'@_id':id,'@_storage':source,TestMethod:{'@_className':'Example.Tests','@_name':'Case','@_codeBase':source,'@_adapterTypeName':adapter}}},
    Results:{UnitTestResult:{'@_testId':id,'@_testName':'Case','@_outcome':outcome,Output:{ErrorInfo:{Message:'NotImplementedException'}}}},
    ResultSummary:{Counters:{'@_total':1,'@_passed':outcome==='Passed'?1:0,'@_failed':outcome==='Failed'?1:0}}
  }})
  const parse=docs=>summarizeTrx(docs,{requireIdentity:true})
  const a='/workspace/A/bin/Debug/net8.0/Tests.dll',b='/workspace/B/bin/Debug/net10.0/Tests.dll'
  const first=parse([doc(a,'Failed')]).results[0]
  assert.equal(first.source,a);assert.equal(first.method,'Example.Tests.Case')
  assert.equal(parse([doc(b)]).results[0].source,b)
  assert.equal(parse([doc(a),doc(b)]).results.length,2)
  assert.throws(()=>parse([doc(a),doc(a,'Passed','executor://fixture','two')]),/ambiguous duplicate/)
  assert.throws(()=>parse([doc('Tests.dll')]),/binary source/)
  const windows=parse([doc('C:\\Workspace\\Tests\\BIN\\net8.0\\Tests.dll')]).results[0]
  assert.equal(windows.source,'c:/Workspace/Tests/BIN/net8.0/Tests.dll')
  const mixed=parse([doc(a),doc(b,'Skipped')])
  assert.equal(classifyTest({exitCode:0},mixed),'infra_failure')
  const aborted=doc(a);aborted.TestRun.ResultSummary.Counters['@_passedButRunAborted']=1
  assert.throws(()=>parse([aborted]),/passedButRunAborted/)
  const conflict=doc(a);conflict.TestRun.TestDefinitions.UnitTest=[conflict.TestRun.TestDefinitions.UnitTest,doc(b).TestRun.TestDefinitions.UnitTest]
  assert.throws(()=>parse([conflict]),/conflicting TRX/)
})


test('TRX run-level failures, empty constituent TFM and inconsistent counters cannot be masked by passing rows',()=>{
  const doc=(source='C:\\Fixture\\Tests.dll')=>({TestRun:{
    TestDefinitions:{UnitTest:{'@_id':'one','@_storage':source,TestMethod:{'@_className':'Fixture.Tests','@_name':'Case','@_codeBase':source,'@_adapterTypeName':'executor://fixture'}}},
    Results:{UnitTestResult:{'@_testId':'one','@_testName':'Case','@_outcome':'Passed'}},
    ResultSummary:{'@_outcome':'Completed',Counters:{'@_total':1,'@_executed':1,'@_passed':1,'@_failed':0,'@_notExecuted':0}}
  }})
  const parse=docs=>summarizeTrx(docs,{requireIdentity:true})
  const good=parse([doc()])
  assert.equal(classifyTest({exitCode:0},good),'test_pass')
  const cases=[
    [x=>x.TestRun.ResultSummary['@_outcome']='Aborted',/incomplete run summary/],
    [x=>x.TestRun.ResultSummary['@_outcome']='Failed',/failed summary/],
    [x=>{x.TestRun.ResultSummary['@_outcome']='Passed';x.TestRun.Results.UnitTestResult['@_outcome']='Failed';x.TestRun.ResultSummary.Counters['@_failed']=1;x.TestRun.ResultSummary.Counters['@_passed']=0},/passed summary contradicts/],
    [x=>x.TestRun.ResultSummary.RunInfos={RunInfo:{'@_outcome':'Error'}},/run-level infrastructure/],
    [x=>x.TestRun.ResultSummary.Counters['@_executed']=0,/executed counter/],
    [x=>x.TestRun.ResultSummary.Counters['@_notExecuted']=1,/notExecuted counter/],
    [x=>x.TestRun.TestDefinitions.UnitTest.TestMethod['@_className']='',/lacks exact method/]
  ]
  for(const [mutate,error] of cases){const bad=doc();mutate(bad);assert.throws(()=>parse([bad]),error)}
  const empty=doc();empty.TestRun.Results={};empty.TestRun.ResultSummary.Counters={'@_total':0,'@_passed':0,'@_failed':0,'@_executed':0}
  assert.throws(()=>parse([doc(),empty]),/empty TRX constituent/)
  const differentStorage=doc();differentStorage.TestRun.TestDefinitions.UnitTest['@_storage']='C:\\Other\\Tests.dll'
  assert.notEqual(redRowKey(good.results[0]),redRowKey(parse([differentStorage]).results[0]))
  const caseSensitive=doc('C:\\Fixture\\TESTS.dll')
  assert.notEqual(redRowKey(good.results[0]),redRowKey(parse([caseSensitive]).results[0]))
  assert.equal(parse([doc(),caseSensitive]).total,2)
})


test('targeted test inventory equals the full Git inventory for tracked, deleted, renamed, ignored and untracked inputs',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-test-inventory-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true})
  git('init','-q')
  const files=['Root.cs','Tests/A.cs','src/SomeTest/Case.cs','src/MoreTESTS/More.cs','src/Other/Check.cs','src/Other/ProjectTests.csproj','src/Other/Sibling.data','src/Another/Case.cs','src/Arbitrary/Directory.Build.custom','Directory.Packages.props','src/global.json','src/Settings.RUNSETTINGS','.gitignore','src/Tools/CandidateTests.csproj','src/Tools/Notes.txt','src/Ünit/Check.cs']
  for(const p of files){mkdirSync(join(root,...p.split('/').slice(0,-1)),{recursive:true});writeFileSync(join(root,p),p==='.gitignore'?'ignored/\n':'input')}
  git('add','--all')
  rmSync(join(root,'Tests','A.cs'))
  mkdirSync(join(root,'src','FreshTests'),{recursive:true});writeFileSync(join(root,'src','FreshTests','New.cs'),'new')
  mkdirSync(join(root,'ignored','Tests'),{recursive:true});writeFileSync(join(root,'ignored','Tests','No.cs'),'ignored')
  writeFileSync(join(root,'src','Other','New.data'),'new')
  git('mv','src/MoreTESTS/More.cs','src/MoreTESTS/Renamed.cs')
  for(const projects of [['src/Other/ProjectTests.csproj'],['RootTests.csproj'],['src/Ünit/ProjectTests.csproj'],[]]){
    assert.deepEqual(testInputFiles(root,projects).sort(),testInputFiles(root,projects,{full:true}).sort())
  }
  const inventory=testInputFiles(root,['src/Other/ProjectTests.csproj'])
  assert.ok(inventory.includes('Tests/A.cs'));assert.ok(inventory.includes('src/FreshTests/New.cs'));assert.ok(inventory.includes('src/Other/New.data'));assert.ok(!inventory.includes('ignored/Tests/No.cs'))
  for(const roots of [['src/Another'],['src/Ünit']]){
    const beforeRegistration=testInputFiles(root,[],{roots}).sort()
    assert.ok(beforeRegistration.includes(roots[0]+'/'+(roots[0]==='src/Another'?'Case.cs':'Check.cs')))
    assert.deepEqual(testInputFiles(root,[roots[0]+'/PendingTests.csproj'],{roots}).sort(),beforeRegistration)
    assert.deepEqual(beforeRegistration,testInputFiles(root,[],{roots,full:true}).sort())
  }
})


test('evaluated framework and assembly inventory blocks missing targets, foreign results and case aliases',()=>{
  const a='/workspace/Tests/bin/net8.0/Tests.dll',b='/workspace/Tests/bin/net10.0/Tests.dll'
  const project={targets:[{framework:'net8.0',source:a},{framework:'net10.0',source:b}],inputs:['Shared/Assertions.cs']}
  const row=source=>({source,name:'Case',method:'Fixture.Tests.Case',adapter:'executor://fixture',outcome:'Passed',message:''})
  const run=results=>({total:results.length,passed:results.length,failed:0,skipped:0,results,failures:[]})
  const canonical=x=>x
  assert.throws(()=>bindTrxToProject(run([row(a)]),project,canonical),/missing executed tests/)
  assert.throws(()=>bindTrxToProject(run([row(a),row('/unrelated/OtherTests.dll')]),project,canonical),/does not belong/)
  const bound=bindTrxToProject(run([row(a),row(b)]),project,canonical)
  assert.deepEqual(bound.results.map(r=>r.framework),['net8.0','net10.0'])
  assert.notEqual(redRowKey(bound.results[0]),redRowKey(bound.results[1]))
  assert.throws(()=>bindTrxToProject(run([row(a),row(a.toUpperCase()),row(b)]),project,x=>x===a.toUpperCase()?a:x),/duplicate canonical/)
  assert.throws(()=>bindTrxToProject(run([{...row(a),storage:b},row(b)]),project,canonical),/conflicting TRX storage/)
  const storage=a.toLowerCase(),rows=run([{...row(a),storage},row(b)])
  const withMissingStorage=bindTrxToProject(rows,project,x=>{if(x===storage)throw Object.assign(Error('missing'),{code:'ENOENT'});return x})
  assert.deepEqual(withMissingStorage.results,bound.results)
  const aliases=new Map(withMissingStorage.testAliases)
  assert.equal(aliases.get(storage),null)
  assert.deepEqual(bindTrxToProject(rows,project,x=>aliases.get(x)).results,bound.results)
  assert.throws(()=>bindTrxToProject(run([...rows.results,row(storage)]),project,x=>aliases.get(x)),/does not belong/)
  assert.throws(()=>bindTrxToProject(rows,project,canonical),/conflicting TRX storage/)
  assert.deepEqual(evaluatedFrameworks({Properties:{TargetFramework:'',TargetFrameworks:'net8.0;net10.0'}}),['net8.0','net10.0'])
  assert.deepEqual(evaluatedFrameworks({Properties:{TargetFramework:'',TargetFrameworks:'',TargetFrameworkVersion:'v4.7.1'}}),['legacy:v4.7.1'])
  assert.throws(()=>evaluatedFrameworks({Properties:{TargetFramework:'',TargetFrameworks:'net10.0;net10.0'}}),/ambiguous/)
})

test('actual filesystem: evaluated MSBuild Compile inputs include linked files and reject unknown or shared outputs',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-evaluated-inputs-')));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Tests'));mkdirSync(join(root,'Shared'))
  for(const p of ['Tests/Tests.csproj','Tests/Tests.cs','Shared/Assertions.cs','a.dll','b.dll'])writeFileSync(join(root,p),'fixture')
  const project='Tests/Tests.csproj',inputs=['Shared/Assertions.cs','Tests/Tests.cs']
  const doc=(framework,binary)=>({Properties:{TargetFramework:framework,TargetPath:join(root,binary),IsTestProject:'True',MSBuildProjectFullPath:join(root,project)},Items:{Compile:inputs.map(p=>({FullPath:join(root,p)})),EmbeddedResource:[],AdditionalFiles:[],AnalyzerConfigFiles:[]}})
  const frameworks=['net8.0','net10.0']
  const good=evaluatedTestProject(root,frameworks,[doc(frameworks[0],'a.dll'),doc(frameworks[1],'b.dll')],undefined,project)
  assert.deepEqual(good.inputs,inputs)
  assert.equal(good.targets.length,2)
  assert.throws(()=>evaluatedTestProject(root,frameworks,[doc(frameworks[0],'a.dll'),doc(frameworks[1],'a.dll')]),/shared test assembly/)
  const unknown=doc(frameworks[0],'a.dll')
  unknown.Items.Compile.push({FullPath:join(root,'missing.cs')})
  assert.throws(()=>evaluatedTestProject(root,[frameworks[0]],[unknown]))
  const unrelated=doc(frameworks[0],'a.dll');unrelated.Properties.MSBuildProjectFullPath=join(root,'Shared','Assertions.cs')
  assert.throws(()=>evaluatedTestProject(root,[frameworks[0]],[unrelated],undefined,project),/another project/)
})

test('exact other-task RED inputs and sealed registrations preserve earlier RED',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-separated-red-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const write=(path,text)=>{
    mkdirSync(join(root,...path.split('/').slice(0,-1)),{recursive:true})
    writeFileSync(join(root,path),text)
  }
  const project='CatalogTests/CatalogTests.csproj',source='CatalogTests/Test.cs'
  const linked='PricingTests/Shared.cs',later='PricingTests/PriceTests.cs',solution='Application.sln'
  const control='Directory.Build.props',other='OtherTests/Unassigned.cs',app='Catalog/Order.cs'
  const state={task:{codingFiles:[app],testFiles:[project,source],sharedFiles:[solution],criteria:[{kind:'test',target:project}]}}
  const laterProject='PricingTests/PricingTests.csproj'
  const laterState={task:{codingFiles:['Pricing/Price.cs'],testFiles:[laterProject,later],sharedFiles:[solution],criteria:[{kind:'test',target:laterProject}]}}
  const row={name:'Case',method:'Fixture.Tests.Case',source:'/workspace/Tests.dll',framework:'net10.0',adapter:'executor://fixture',outcome:'Failed',message:'NotImplementedException'}
  const testProject={targets:[{source:row.source,framework:row.framework}],inputs:[linked,source]}
  const failure={classifier:'test_failure',results:[row],failures:[row],testProject}
  const fingerprint=(ignore=[])=>({available:true,tree:hashFiles(root,gitFiles(root).filter(p=>!ignore.includes('./'+p)))})
  const signal=new AbortController().signal
  let approvedSolution='original solution'
  write(solution,approvedSolution)
  write(app,'stub')
  write(linked,'linked assertions')
  write(control,'<Project/>')
  write(other,'unchanged tests outside the authorized task directories')
  const controller=tddController(root,[project,laterProject],async s=>s===state?failure:{...failure,testProject:{...testProject,inputs:[later]}},fingerprint,(a,b)=>a.tree===b.tree?'same':'different',undefined,{
    otherTasks:s=>[s===state?laterState:state],additiveSolutions:()=>[solution],
    verifyShared:()=>assert.equal(readFileSync(join(root,solution),'utf8'),approvedSolution,'foreign solution edit')
  })
  const baseline=await controller.baseline(state,signal)
  write(project,'<Project/>')
  write(source,'// test')
  const red=await controller.red(state,baseline,[{name:row.method}],signal)
  assert.equal(red.valid,true,red.reason)
  state.red=red
  const laterBaseline=await controller.baseline(laterState,signal)
  write(laterProject,'<Project/>')
  write(later,'first test for the later task')
  approvedSolution='verified additive registration'
  write(solution,approvedSolution)
  assert.equal(controller.checkTdd(state,red),false,'new test files need their own RED')
  laterState.red=await controller.red(laterState,laterBaseline,[{name:row.method}],signal)
  assert.equal(laterState.red.valid,true,laterState.red.reason)
  assert.equal(controller.checkTdd(state,red),true)
  write(later,'external edit to an assigned later test')
  assert.equal(controller.checkTdd(state,red),false)
  write(later,'first test for the later task')
  const unknown='PricingTests/Unassigned.cs'
  write(unknown,'unknown test file inside a later task directory')
  assert.equal(controller.checkTdd(state,red),false)
  rmSync(join(root,unknown))
  write(linked,'changed linked assertion')
  assert.equal(controller.checkTdd(state,red),false)
  write(linked,'linked assertions')
  write(other,'unexpected unrelated test edit')
  assert.equal(controller.checkTdd(state,red),false)
  write(other,'unchanged tests outside the authorized task directories')
  write(control,'<Project><Import Project="other.targets" /></Project>')
  assert.equal(controller.checkTdd(state,red),false)
  write(control,'<Project/>')
  const laterRedHash=laterState.red.testPatchHash
  write(later,'verified replacement test source')
  assert.equal(controller.checkTdd(state,red),false)
  // A changed hash alone must not replace the independently observed RED
  // inventory of an earlier task. Production no longer has a publication hook.
  const repairedHash=hashFiles(root,testInputFiles(root,[project,laterProject]).filter(path=>path!==solution))
  const replacement={...laterState.red,testPatchHash:repairedHash}
  laterState.red=replacement
  assert.equal(controller.checkTdd(state,red),false,'unpublished replacement is not a trusted RED')
  // Restore exactly the independently recorded source before continuing.
  write(later,'first test for the later task')
  laterState.red={...replacement,testPatchHash:laterRedHash}
  assert.equal(controller.checkTdd(state,red),true)
  write(solution,'unexpected solution edit')
  assert.throws(()=>controller.checkTdd(state,red),/foreign solution edit/)
})

test('frozen evaluated test inputs cannot be changed by Coding or substituted at GREEN',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-linked-red-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  for(const dir of ['Tests','App','Shared'])mkdirSync(join(root,dir))
  const project='Tests/Tests.csproj',source='Tests/Tests.cs',linked='Shared/Assertions.cs',app='App/Engine.cs'
  writeFileSync(join(root,app),'stub');writeFileSync(join(root,linked),'shared assertions')
  const state={task:{codingFiles:[app],testFiles:[project,source],criteria:[{kind:'test',target:project}]}}
  const row={name:'Case',method:'Fixture.Tests.Case',source:'/workspace/Tests.dll',framework:'net10.0',adapter:'executor://fixture',outcome:'Failed',message:'NotImplementedException'}
  const testProject={targets:[{source:row.source,framework:row.framework}],inputs:[linked,source]}
  let run={classifier:'test_failure',results:[row],failures:[row],testProject},checks=0
  const fp=(ignore=[])=>({available:true,tree:hashFiles(root,[project,source,linked,app].filter(p=>!ignore.includes('./'+p)))})
  const compare=(a,b)=>a.tree===b.tree?'same':'different',signal=new AbortController().signal
  const controller=tddController(root,[project],async()=>{checks++;return run},fp,compare)
  const base=await controller.baseline(state,signal)
  writeFileSync(join(root,project),'<Project/>');writeFileSync(join(root,source),'// test')
  const expected=[{name:row.method,message:'NotImplementedException'}]
  const red=await controller.red(state,base,expected,signal)
  assert.equal(red.valid,true,red.reason)
  writeFileSync(join(root,linked),'changed assertion')
  assert.equal(controller.checkTdd(state,red),false)
  assert.equal((await controller.green(state,red,signal)).status,'blocked');assert.equal(checks,1)
  writeFileSync(join(root,linked),'shared assertions')
  run={classifier:'test_pass',results:[{...row,outcome:'Passed'}],failures:[],testProject:{...testProject,inputs:[source]}}
  assert.match((await controller.green(state,red,signal)).reason,/evaluated test project/)
  run={...run,testProject}
  assert.equal((await controller.green(state,red,signal)).status,'pass')
  const externalRoot=mkdtempSync(join(tmpdir(),'dsh-external-red-'))
  t.after(()=>rmSync(externalRoot,{recursive:true,force:true}))
  const external=join(realpathSync.native(externalRoot),'External.props')
  writeFileSync(external,'sealed')
  const entries=[{id:'external:'+external,sha256:createHash('sha256').update('sealed').digest('hex')}]
  const semanticCompilation={compilerProvenance:{status:'observed'},observedInputs:{version:1,status:'observed',replayEligible:false,entries},
    [compilerComparison]:{nodes:[],graphEntries:[],invocations:[],entries,transient:new Set(),generated:[],environmentIdentity:entries[0].sha256}}
  const observedRed={...red,semanticCompilation}
  assert.match((await controller.green(state,observedRed,signal)).reason,/GREEN compiler observation unavailable/)
  const observing=tddController(root,[project],async(_s,criterion)=>{
    assert.ok(criterion.preparedCompilation)
    return run
  },fp,compare,async(_s,_criterion,_signal,phase)=>{
    assert.equal(phase,'green')
    return {outcome:'pass',semanticCompilation}
  })
  assert.equal((await observing.green(state,observedRed,signal)).status,'pass')
  const staleDuring=await observing.green(state,observedRed,signal,async()=>{
    writeFileSync(external,'concurrent edit')
    return run
  })
  assert.equal(staleDuring.status,'blocked')
  assert.match(staleDuring.reason,/observed external RED inputs changed/)
  assert.match((await observing.green(state,observedRed,signal,()=>assert.fail('external drift must precede SDK execution'))).reason,/observed external RED inputs changed/)
  run={classifier:'test_failure',results:[row],failures:[row],testProject:{...testProject,inputs:[app,linked,source]}}
  assert.match((await controller.red(state,base,expected,signal)).reason,/overlaps Coding scope/)
})


test('post-GREEN refactor guard seals real Git inputs and admits only existing production sources',async t=>{
  const scenarios=[
    {name:'unchanged',changed:false},
    {name:'scoped source edit',changed:true,edit:({write})=>write('App/Engine.cs','public class Engine { public int Add(int x) { return x; } }')},
    {name:'stale GREEN',before:({write})=>write('App/Engine.cs','changed before entry'),error:/current trusted GREEN/,notCalled:true},
    {name:'invalid RED',prepare:({red})=>{red.valid=false},error:/not eligible/,notCalled:true},
    {name:'missing GREEN',prepare:({state})=>{state.greenPassed=false},error:/not eligible/,notCalled:true},
    {name:'unsafe paths',prepare:({paths})=>paths.push('Tests/Unit.cs'),error:/not eligible/,notCalled:true},
    {name:'frozen linked source overlap',prepare:({red})=>red.testProject.inputs.push('App/Engine.cs'),error:/not eligible/,notCalled:true},
    {name:'unavailable outside snapshot',prepare:({controls})=>{controls.unavailable=true},error:/scope fingerprint unavailable/,notCalled:true},
    {name:'linked test edit',edit:({write})=>write('Shared/Assertions.cs','changed assertions'),error:/frozen tests changed/},
    {name:'unrelated source edit',edit:({write})=>write('Other/Unrelated.cs','changed'),error:/outside refactor scope/},
    {name:'new out of scope source',edit:({write})=>write('App/New.cs','new file'),error:/outside refactor scope/},
    {name:'project edit',edit:({write})=>write('App/App.csproj','<Project changed="true"/>'),error:/outside refactor scope/},
    {name:'source removal',edit:({root})=>rmSync(join(root,'App/Engine.cs')),error:/deleted assigned source/},
    {name:'friend grant',edit:({write})=>write('App/Engine.cs','[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Tests")]'),error:/friend-assembly declarations/},
    {name:'cancellation',edit:({abort})=>abort.abort(),error:/frozen tests changed/},
    {name:'compiler regression repaired',recovery:'repair',changed:true},
    {name:'two failed repairs restore exact checkpoint',recovery:'rollback',changed:true},
    {name:'infrastructure failure rolls back without agent repair',recovery:'infra',changed:true},
    {name:'scope drift during repair blocks rollback',recovery:'scope',error:/outside refactor scope/},
    {name:'rollback cannot accept a failed fresh GREEN',recovery:'rollback-fail',error:/rollback verification failed/}
  ]
  for(const scenario of scenarios)await t.test(scenario.name,async st=>{
    const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-refactor-')));st.after(()=>rmSync(root,{recursive:true,force:true}))
    execFileSync('git',['init','-q'],{cwd:root})
    const write=(p,content)=>{mkdirSync(join(root,...p.split('/').slice(0,-1)),{recursive:true});writeFileSync(join(root,p),content)}
    const project='Tests/Tests.csproj',source='Tests/Unit.cs',linked='Shared/Assertions.cs',app='App/Engine.cs'
    for(const [p,content] of [[project,'<Project/>'],[source,'// test'],[linked,'// linked assertions'],[app,'public class Engine { public int Add(int x) => x; }'],['App/Program.cs','// program'],['App/App.csproj','<Project/>'],['Other/Unrelated.cs','// unrelated']])write(p,content)
    const criterion={kind:'test',target:project},state={greenPassed:true,task:{codingFiles:[app,'App/Program.cs','App/App.csproj','App/Missing.cs'],testFiles:[project,source],criteria:[criterion]}}
    const controls={unavailable:false},abort=new AbortController()
    const fp=(ignore=[])=>controls.unavailable&&ignore.length?{available:false,tree:null}:{available:true,tree:hashFiles(root,gitFiles(root).filter(p=>!ignore.includes('./'+p)))}
    const controller=tddController(root,[project],async()=>{throw Error('refactor must not invoke SDK checks itself')},fp,(a,b)=>a.tree===b.tree?'same':'different')
    const paths=controller.refactorPaths(state)
    assert.deepEqual(paths,[app,'App/Program.cs'])
    const testProject={inputs:[source,linked],targets:[]}
    const red={valid:true,testProject,testPatchHash:hashFiles(root,[...testInputFiles(root,[project]),...state.task.testFiles,...testProject.inputs]),commandHash:createHash('sha256').update(JSON.stringify(criterion)).digest('hex')}
    const snapshot=fp(),context={root,write,state,red,paths,controls,abort}
    scenario.prepare?.(context);scenario.before?.(context)
    let calls=0,repairs=0,checks=0
    const original=readFileSync(join(root,app)),untouched=readFileSync(join(root,'App/Program.cs'))
    const recovery=scenario.recovery?{
      verify:async()=>{
        checks++
        const value=readFileSync(join(root,app),'utf8')
        if(scenario.recovery!=='rollback-fail'&&(value==='fixed'||value===original.toString()))return {status:'pass',run:{classifier:'test_pass',fingerprint:fp()}}
        if(scenario.recovery==='infra')return {status:'blocked',reason:'test host unavailable',run:{classifier:'infra_failure',fingerprint:fp()}}
        return {status:'fail',reason:'CS0177',run:{classifier:'compile_failure',fingerprint:fp(),compileErrors:[{path:app,code:'CS0177'}]}}
      },
      repair:async evidence=>{
        repairs++
        assert.equal(evidence.compileErrors[0].code,'CS0177')
        if(scenario.recovery==='scope')write('Other/Unrelated.cs','do not overwrite')
        write(app,scenario.recovery==='repair'?'fixed':'still broken '.repeat(repairs+1))
        return {structured:{verdict:'pass'}}
      }
    }:undefined
    const action=()=>controller.runRefactor(state,red,paths,snapshot,async()=>{calls++;scenario.edit?.(context);if(recovery)write(app,'broken source longer than original '.repeat(5));return {structured:{verdict:'pass'}}},abort.signal,recovery)
    if(scenario.error){await assert.rejects(action,scenario.error);assert.equal(calls,scenario.notCalled?0:1)}
    else {
      const result=await action();assert.equal(result.changed,scenario.changed);assert.equal(calls,1);assert.equal(controller.checkTdd(state,red),true)
      if(recovery){
        assert.equal(result.verifiedGreen.status,'pass')
        assert.deepEqual(readFileSync(join(root,'App/Program.cs')),untouched)
        if(scenario.recovery==='repair'){assert.equal(repairs,1);assert.equal(checks,2);assert.equal(readFileSync(join(root,app),'utf8'),'fixed')}
        else {assert.equal(result.rolledBack,true);assert.equal(repairs,scenario.recovery==='infra'?0:2);assert.equal(checks,scenario.recovery==='infra'?2:4);assert.deepEqual(readFileSync(join(root,app)),original)}
      }
    }
  })
})

test('explicit static API contract in a file or review criterion detects instance substitution',()=>{
  const path='Calculator.cs',task={criteria:[{id:'api',kind:'file',target:path,desc:'Calculator.cs declares public static int Run(TextReader, TextWriter)'}]}
  const actual=publicApiFacts(path,'namespace Calculator; public class Calculator { public int Run(TextReader input, TextWriter output) => 0; }',true)
  assert.equal(explicitApiModifierIssues(task,actual).length,1)
  assert.equal(explicitApiModifierIssues(task,actual)[0].actual,'public instance')
  const correct=publicApiFacts(path,'namespace Calculator; public class Calculator { public static int Run(TextReader input, TextWriter output) => 0; }',true)
  assert.deepEqual(explicitApiModifierIssues(task,correct),[])
  const overloaded=publicApiFacts(path,'namespace Calculator; public class Calculator { public static int Run(TextReader input, TextWriter output) => 0; public int Run(string value) => 0; }',true)
  assert.deepEqual(explicitApiModifierIssues(task,overloaded),[])
})

test('class-as-method RED contract proposes only exact executed identities without reducing counts',()=>{
  const fixture='Calculator.UnitTests.CalculatorTests'
  const rows=Array.from({length:17},(_,i)=>({name:'Test'+i,method:fixture+'.Test'+i,source:'tests.dll',framework:'net10.0',adapter:'nunit',outcome:'Failed',message:'NotImplementedException'}))
  const expected=[{name:fixture,caseCount:16,message:'NotImplementedException'}]
  const correction=proposeClassSelectorCorrection(expected,rows,rows)
  assert.equal(correction.expectedFailures.length,17)
  assert.equal(correction.replacements[0].observedCount,17)
  assert.equal(redMismatch(expected,[],{results:rows,failures:rows}).repairKind,'selector')
  assert.equal(redMismatch(correction.expectedFailures,[],{results:rows,failures:rows}),null)
  assert.equal(proposeClassSelectorCorrection(expected,rows.slice(0,15),rows.slice(0,15)),null)
  assert.equal(proposeClassSelectorCorrection([{...expected[0],name:rows[0].method}],rows,rows),null)
  assert.equal(proposeClassSelectorCorrection(expected,[...rows,{...rows[0],name:'Unrelated',method:'Other.Fixture.Unrelated'}],[...rows,{...rows[0],name:'Unrelated',method:'Other.Fixture.Unrelated'}]),null)
  const passed=[{...rows[0],outcome:'Passed'},...rows.slice(1)]
  assert.equal(proposeClassSelectorCorrection(expected,passed,rows.slice(1)),null)
  assert.equal(proposeClassSelectorCorrection(expected,rows.map(({method,...r})=>r),rows),null)
  assert.equal(proposeClassSelectorCorrection(expected,rows,[...rows.slice(1),{...rows[0],message:'different actual diagnostic'}]).expectedFailures.length,17)
})
test('archive prompt-reader and EOF helper defects are reported before Coding',()=>{
  const source=`using System.IO;
class CalculatorTests {
[Test]
public void Run_Handles_End_Of_Input() { }
private static void Input(string? first,string? second) {
var lines = new List<string>();
if (first is not null) lines.Add(first);
if (second is not null) lines.Add(second);
var input = new StringReader(string.Join(Environment.NewLine, lines));
}
private sealed class AssertingReader : StringReader {
private readonly StringWriter _snapshot;
public AssertingReader(string[] lines) : base(string.Join(Environment.NewLine, lines)) {
_snapshot = new StringWriter();
}
public override string? ReadLine() {
var snapshot = _snapshot.ToString();
return base.ReadLine();
}
}
}`
  const kinds=inspectTestSource('Tests/CalculatorTests.cs',source).map(x=>x.kind)
  assert.ok(kinds.includes('isolated-prompt-writer'))
  assert.ok(kinds.includes('shifted-eof-input'))
  const fixed=source.replace('if (first is not null) lines.Add(first);','if (first is null) return; lines.Add(first);').replace('public AssertingReader(string[] lines)','public AssertingReader(string[] lines, StringWriter writer)').replace('_snapshot = new StringWriter();','_snapshot = writer;')
  const good=inspectTestSource('Tests/CalculatorTests.cs',fixed).map(x=>x.kind)
  assert.ok(!good.includes('isolated-prompt-writer')&&!good.includes('shifted-eof-input'))
})


test('new scaffold default success values cannot accidentally satisfy RED',()=>{
  const path='Calculator.cs'
  const task={criteria:[{kind:'review',target:path,desc:'public static decimal Calculate(decimal left, decimal right, char op); public static int Run(TextReader input, TextWriter output); public static int Main(string[] args)'}]}
  const source='public class Calculator { public static decimal Calculate(decimal left, decimal right, char op) { return 0m; } public static int Run(TextReader input, TextWriter output) => 0; public static int Main(string[] args) => Run(Console.In, Console.Out); public static int Unrelated() => 0; }'
  assert.deepEqual(scaffoldDefaultStubIssues(task,[{path,source}]).map(x=>x.member),['Calculate','Run'])
  const fixed=source.replace('return 0m;','throw new System.NotImplementedException();').replace('=> 0;','=> throw new System.NotImplementedException();')
  assert.deepEqual(scaffoldDefaultStubIssues(task,[{path,source:fixed}]),[])
  assert.deepEqual(scaffoldDefaultStubIssues({criteria:[]},[{path,source}]),[])
})
test('prompt callback with only an exit code assertion is vacuous when Run reads nothing',()=>{
  const source=`[TestMethod]
public void Run_PromptsBeforeEachRead()
{
  var writer = new PromptTrackingWriter(new StringWriter());
  var input = new PromptOrderingReader("1", writer);
  var exitCode = Calculator.Program.Run(input, writer);
  Assert.AreEqual(0, exitCode);
}`
  assert.ok(inspectTestSource('Tests/Calc.cs',source).some(x=>x.kind==='vacuous-prompt-order'))
  const fixed=source.replace('Assert.AreEqual(0, exitCode);','Assert.AreEqual(0, exitCode); Assert.AreEqual(3, input.ReadCount);')
  assert.ok(!inspectTestSource('Tests/Calc.cs',fixed).some(x=>x.kind==='vacuous-prompt-order'))
})

test('RED actual causes are grouped with all identities, not model-predicted strings',()=>{
  const rows=[{name:'A',message:'NotImplementedException'},{name:'B',message:'Assertion failed'},{name:'C',message:'NotImplementedException'}]
  const {evidence}=buildRedEvidence(rows)
  assert.equal(evidence.failed,3)
  assert.deepEqual(evidence.groups,[{message:'NotImplementedException',tests:[{id:'F1',name:'A'},{id:'F3',name:'C'}]},{message:'Assertion failed',tests:[{id:'F2',name:'B'}]}])
  assert.equal(buildRedEvidence([{name:'A',message:''}]).evidence,undefined)
  assert.equal(buildRedEvidence([rows[0],rows[0]]).evidence,undefined)
  assert.equal(buildRedEvidence([{name:'A',message:'x'.repeat(64001),diagnosticTruncated:true}]).evidence,undefined)
})

test('fingerprint diagnostics distinguish test content, file inventory and native metadata changes',()=>{
  const before=new Map([['Tests/A.cs','a'],['Tests/B.cs','b'],['Tests/Missing.cs','missing']])
  const after=new Map([['Tests/A.cs','c'],['Tests/Missing.cs','d']])
  assert.equal(describeInputChanges(before,after),'3 path(s): content changed: Tests/A.cs; removed: Tests/B.cs; added: Tests/Missing.cs')
  const a=Buffer.alloc(128),b=Buffer.alloc(128)
  b.writeBigUInt64LE(7n,48) // write time only
  assert.equal(describeSealChanges({strategy:'directory',paths:['A.cs','B.cs'],records:a},{strategy:'directory',paths:['A.cs','C.cs'],records:b}),'3 path(s): metadata changed (write time): A.cs; removed: B.cs; added: C.cs')
  assert.equal(describeSealChanges({strategy:'legacy',paths:['A.cs'],records:['old']},{strategy:'legacy',paths:['A.cs'],records:['new']}),'1 path(s): metadata changed: A.cs')
  assert.equal(describeSealChanges({strategy:'directory',paths:['A.cs','B.cs'],records:a},{strategy:'directory',paths:['A.cs','B.cs'],records:Buffer.from(a)}),'')
  assert.match(describeFingerprintDifference({available:true,tree:'old'},{available:false,reason:'budget exhausted'}),/fingerprint unavailable: budget exhausted/)
})

test('console error fragment membership and nonblank prompt snapshots are detected before RED',()=>{
  const source=`[Test]
public void Run_InvalidSecondOperand_WritesErrorMessage()
{
  var output = new StringWriter();
  Run(new StringReader("1\nbad"), output);
  var lines = output.ToString().Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
  lines.Should().Contain("Invalid");
}
[Test]
public void Run_PromptIsWrittenBeforeEachRead()
{
  var writer = new StringWriter();
  var input = new PromptOrderingReader("1\n2\n+\n", writer);
  Run(input, writer);
  input.Snapshots.Should().HaveCount(3);
  input.Snapshots[0].Should().NotBeNullOrWhiteSpace();
  input.Snapshots[1].Should().NotBeNullOrWhiteSpace();
  input.Snapshots[2].Should().NotBeNullOrWhiteSpace();
}`
  const issues=inspectTestSource('Tests/Calc.cs',source)
  assert.deepEqual(issues.map(x=>x.kind),['error-line-membership','prompt-snapshots-nonblank'])
  const fixed=source.replace('lines.Should().Contain("Invalid");','lines.Should().Contain(line => line.Contains("Invalid input", StringComparison.OrdinalIgnoreCase));')
    .replace('input.Snapshots[0].Should().NotBeNullOrWhiteSpace();','input.Snapshots[0].Should().Contain("First number:").And.NotContain("Second number:");')
    .replace('input.Snapshots[1].Should().NotBeNullOrWhiteSpace();','input.Snapshots[1].Should().Contain("Second number:").And.NotContain("Operation:");')
    .replace('input.Snapshots[2].Should().NotBeNullOrWhiteSpace();','input.Snapshots[2].Should().Contain("Operation:");')
  assert.deepEqual(inspectTestSource('Tests/Calc.cs',fixed),[])
  assert.deepEqual(inspectTestSource('Tests/Calc.cs',source.replace('lines.Should().Contain("Invalid");','lines.Should().Contain("Invalid input: a decimal number is expected.");')).map(x=>x.kind),['prompt-snapshots-nonblank'])
})


// Native archive 2026-12-01: the xUnit adapter emitted one Error RunInfo
// for an actual failed test, while all infrastructure counters were zero.
test('xUnit RunInfo failure notifications are correlated, never blindly ignored',()=>{
  const name='Fixture.Tests.Case(value: "a & b")'
  const escaped='Fixture.Tests.Case(value: &quot;a &amp; b&quot;)'
  const make=()=>({TestRun:{
    TestDefinitions:{UnitTest:{'@_id':'one','@_storage':'C:\\Fixture\\Tests.dll',TestMethod:{'@_className':'Fixture.Tests','@_name':'Case','@_codeBase':'C:\\Fixture\\Tests.dll','@_adapterTypeName':'executor://xunit/VsTestRunner3/netcore/'}}},
    Results:{UnitTestResult:{'@_testId':'one','@_testName':escaped,'@_outcome':'Failed',Output:{ErrorInfo:{Message:'Expected 5; actual 6',StackTrace:'at Fixture.Tests.Case()'}}}},
    ResultSummary:{'@_outcome':'Failed',Counters:{'@_total':1,'@_executed':1,'@_passed':0,'@_failed':1,'@_error':0,'@_timeout':0,'@_aborted':0,'@_notRunnable':0,'@_disconnected':0,'@_inProgress':0,'@_pending':0,'@_notExecuted':0},RunInfos:{RunInfo:{'@_outcome':'Error',Text:'[xUnit.net 00:00:00.12]     '+name.replaceAll('&','&amp;')+' [FAIL]'}}}
  }})
  const parse=doc=>summarizeTrx([doc],{requireIdentity:true})
  const good=parse(make())
  assert.equal(classifyTest({exitCode:1},good),'test_failure')
  assert.equal(classifyTest({exitCode:0},good),'infra_failure')
  assert.equal(classifyTest({exitCode:1,timedOut:true},good),'timed_out')
  const attacks=[
    [r=>r.ResultSummary.RunInfos.RunInfo.Text='testhost crashed',/run-level infrastructure/],
    [r=>r.ResultSummary.RunInfos.RunInfo.Text+='; testhost crashed',/run-level infrastructure/],
    [r=>r.ResultSummary.RunInfos.RunInfo.Text='[xUnit.net 00:00:00.12]     Fixture.Tests.Other [FAIL]',/run-level infrastructure/],
    [r=>r.ResultSummary.RunInfos.RunInfo['@_outcome']='Aborted',/run-level infrastructure/],
    [r=>r.ResultSummary.RunInfos.RunInfo.Message='separate error',/run-level infrastructure/],
    [r=>r.ResultSummary.RunInfos.RunInfo=[r.ResultSummary.RunInfos.RunInfo,{...r.ResultSummary.RunInfos.RunInfo}],/run-level infrastructure/],
    [r=>r.TestDefinitions.UnitTest.TestMethod['@_adapterTypeName']='executor://nunit3testexecutor/',/run-level infrastructure/],
    [r=>r.Results.UnitTestResult.Output.ErrorInfo.Message='',/run-level infrastructure/],
    [r=>delete r.ResultSummary.Counters['@_timeout'],/run-level infrastructure/],
    [r=>r.ResultSummary.Counters['@_error']=1,/infrastructure\/incomplete outcome/],
    [r=>{r.ResultSummary['@_outcome']='Passed';r.Results.UnitTestResult['@_outcome']='Passed';r.ResultSummary.Counters['@_failed']=0;r.ResultSummary.Counters['@_passed']=1},/run-level infrastructure/],
    [r=>{r.ResultSummary.RunInfos.RunInfo=[r.ResultSummary.RunInfos.RunInfo,{'@_outcome':'Error',Text:'testhost crashed'}]},/run-level infrastructure/]
  ]
  for(const [mutate,error] of attacks){const doc=make();mutate(doc.TestRun);assert.throws(()=>parse(doc),error)}
  assert.throws(()=>summarizeTrx([make()]),/run-level infrastructure/)
  const ambiguous=make(),run=ambiguous.TestRun
  run.TestDefinitions.UnitTest=[run.TestDefinitions.UnitTest,{...run.TestDefinitions.UnitTest,'@_id':'two',TestMethod:{...run.TestDefinitions.UnitTest.TestMethod,'@_name':'Other'}}]
  run.Results.UnitTestResult=[run.Results.UnitTestResult,{...run.Results.UnitTestResult,'@_testId':'two'}]
  Object.assign(run.ResultSummary.Counters,{'@_total':2,'@_executed':2,'@_failed':2})
  assert.throws(()=>parse(ambiguous),/run-level infrastructure/)
})


test('xUnit failure correlation handles real XML attributes and escaped parameter names',async()=>{
  const xml=await import('fast-xml-parser')
  const {createTrxParser}=await import('../../src/dotnet/index.ts')
  // Minimal anonymized shape from the native TRX reports. Preserve the
  // discrepancy between a quoted display name in Text and XML attributes.
  const raw='<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">'+
    '<Results><UnitTestResult testId="one" testName="Fixture.Tests.Case(value: &quot;a &amp; b&quot;)" outcome="Failed"><Output><ErrorInfo><Message>Expected 5; actual 6</Message></ErrorInfo></Output></UnitTestResult></Results>'+
    '<TestDefinitions><UnitTest id="one" storage="C:\\Fixture\\Tests.dll"><TestMethod codeBase="C:\\Fixture\\Tests.dll" adapterTypeName="executor://xunit/VsTestRunner3/netcore/" className="Fixture.Tests" name="Case"/></UnitTest></TestDefinitions>'+
    '<ResultSummary outcome="Failed"><Counters total="1" executed="1" passed="0" failed="1" error="0" timeout="0" aborted="0" notRunnable="0" disconnected="0" inProgress="0" pending="0"/>'+
    '<RunInfos><RunInfo outcome="Error"><Text>[xUnit.net 00:00:00.12]     Fixture.Tests.Case(value: "a &amp; b") [FAIL]</Text></RunInfo></RunInfos></ResultSummary></TestRun>'
  const parse=createTrxParser(xml)
  assert.equal(classifyTest({exitCode:1},summarizeTrx([parse(raw)],{requireIdentity:true})),'test_failure')
  assert.throws(()=>summarizeTrx([parse(raw.replace('</RunInfos>','<RunInfo outcome="Error"><Text>Test host process crashed</Text></RunInfo></RunInfos>'))],{requireIdentity:true}),/run-level infrastructure/)
  assert.throws(()=>parse('<!DOCTYPE TestRun [<!ENTITY x "injected">]>'+raw),/invalid or unsafe/)
})


test('exact arithmetic oracle catches the December 3 frozen console test before RED',()=>{
  const task={criteria:[{desc:'CalculatorEngine supports +, -, *, / with correct arithmetic results'}]}
  const source=String.raw`
    [Test]
    public void Run_WithValidNegativeAndDecimalInput_WritesCorrectResult()
    {
        var input = new StringReader("-12.5\n0.5\n*\n");
        var output = new StringWriter();
        var exitCode = Program.Run(input, output);
        exitCode.Should().Be(0);
        var lines = output.ToString().Split(new[] { "\r\n", "\n" }, StringSplitOptions.None);
        lines.Should().Contain("-25");
    }
  `
  const findings=src=>inspectTestSource('Tests/CalculatorEngineTests.cs',src,task).filter(x=>x.kind==='incorrect-arithmetic-oracle')
  assert.equal(findings(source).length,1)
  assert.match(findings(source)[0].detail,/-12\.5 \* 0\.5 = -25\/4, not -25/)
  assert.equal(findings(source)[0].scope,'Run_WithValidNegativeAndDecimalInput_WritesCorrectResult')
  assert.equal(findings(source.replace('Contain("-25")','Contain("-6.25")')).length,0)
  assert.equal(findings(source.replace('Contain("-25")','Contain("Result: -6.25")')).length,0)
  assert.equal(findings(source.replace('Contain("-25")','Contain("Result: -25")')).length,1)
  assert.equal(findings(source.replace('-12.5\\n0.5\\n*','0.1\\n0.2\\n+')).length,0)
  assert.equal(findings(source.replace('-12.5\\n0.5\\n*','1\\n3\\n/')).length,0)
  assert.equal(findings(source.replace('-12.5\\n0.5\\n*','1\\n0\\n/')).length,0)
  assert.equal(findings(source.replace('Program.Run(input, output)','Custom.Run(input, output)').replace('var lines =','output.WriteLine("override");\n        var lines =')).length,0)
  assert.equal(inspectTestSource('Tests/Other.cs',source).some(x=>x.kind==='incorrect-arithmetic-oracle'),false)
  for(const contract of [{criteria:[{desc:'Division-by-zero handling'}]},{...task,objective:'Display the rounded result'},{criteria:[...task.criteria,{desc:'Limit precision to 1 decimal place'}]}])assert.equal(inspectTestSource('Tests/Other.cs',source,contract).some(x=>x.kind==='incorrect-arithmetic-oracle'),false)
})


test('captured text oracle rejects a trailing delimiter failure without application-specific rules',()=>{
  const task={objective:'Write a human-readable result to the console',criteria:[{desc:'Display the result through a TextWriter'}]}
  const source=String.raw`
private static void Capture(IEnumerable<string> inputs, out string output)
{
    var reader = new StringReader(string.Join("\n", inputs));
    var writer = new StringWriter();
    Application.Execute(reader, writer);
    output = writer.ToString();
}
private static List<string> SplitLines(string text)
{
    return text.Split(new[] { "\r\n", "\n" }, StringSplitOptions.None).ToList();
}
[Test]
public void SuccessfulResult()
{
    Capture(new[] { "sample" }, out var output);
    var lines = SplitLines(output);
    var resultLine = lines.Last();
    var value = decimal.Parse(resultLine, CultureInfo.InvariantCulture);
    Assert.That(value, Is.EqualTo(7m));
}
[Test]
public void ReportsError()
{
    Capture(new[] { "invalid" }, out var output);
    var lines = SplitLines(output);
    Assert.That(lines.Any(line => line.Contains("error")), Is.True);
}
`
  const findings=(text,contract=task)=>inspectTestSource('Tests/OutputTests.cs',text,contract).filter(x=>x.kind==='captured-text-boundary')
  assert.equal(findings(source).length,1)
  assert.equal(findings(source)[0].scope,'SuccessfulResult')
  assert.match(findings(source)[0].detail,/final empty token/)
  // Modified chains outside the deliberately narrow rule remain subject to
  // semantic review; zero findings is not proof of correct test semantics.
  for(const fixed of [
    source.replace('StringSplitOptions.None','StringSplitOptions.RemoveEmptyEntries'),
    source.replace('lines.Last()','lines.Last(line => !string.IsNullOrWhiteSpace(line))'),
    source.replace('text.Split','text.TrimEnd().Split'),
    source.replace('output = writer.ToString();','output = writer.ToString().TrimEnd();'),
    source.replace('decimal.Parse(resultLine,','decimal.Parse(resultLine.Trim(),'),
    source.replace('Assert.That(value, Is.EqualTo(7m));','Assert.That(value, Is.GreaterThan(0m));')
  ])assert.equal(findings(fixed).length,0)
  assert.equal(findings(source,{...task,criteria:[{desc:'Exact output without a trailing newline'}]}).length,0)
  assert.equal(findings(source,{objective:'Parse a binary data stream',criteria:[]}).length,0)
})


test('December 4 regression: MSTest NUnit dialect, one-line expressions and required label are rejected before RED',()=>{
  const task={objective:'Calculator with two decimal operands (MSTest); prompt-before-read ordering; result formatting may be any equivalent decimal representation',criteria:[],testFramework:'mstest'}
  const source=String.raw`using Microsoft.VisualStudio.TestTools.UnitTesting;
class T {
  private static decimal ParseResultLine(string output) { return decimal.Parse(output.Split('\n').First(line => line.StartsWith("Result:")).Substring(7)); }
  [TestMethod]
  public void Run_Adds_Two_Decimals() {
    var reader = new StringReader("1.5 + 2.25");
    var output = new StringWriter();
    App.Run(reader, output);
    Assert.That(ParseResultLine(output.ToString()), Is.EqualTo(3.75m));
  }
}`
  const kinds=inspectTestSource('Tests/T.cs',source,task).map(x=>x.kind)
  for(const kind of ['foreign-assertion-api','wrong-console-input-protocol','overconstrained-result-format'])assert.ok(kinds.includes(kind),kind)
  const good=source.replace('1.5 + 2.25','1.5\\n+\\n2.25').replace('Assert.That(ParseResultLine(output.ToString()), Is.EqualTo(3.75m))','Assert.AreEqual(3.75m, ParseResultLine(output.ToString()))').replace('.First(line => line.StartsWith("Result:")).Substring(7)','.Last()')
  assert.ok(!inspectTestSource('Tests/T.cs',good,task).some(x=>['foreign-assertion-api','wrong-console-input-protocol','overconstrained-result-format'].includes(x.kind)))
})


test('culture-pinning helper is recognized without rediscovery or inlining',()=>{
  const source=String.raw`class T {
  private static void Execute(string input, out int exitCode, out string output) {
    var original = CultureInfo.CurrentCulture;
    try {
      CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
      var reader = new StringReader(input);
      var writer = new StringWriter();
      exitCode = App.Run(reader, writer);
      output = writer.ToString();
    }
    finally { CultureInfo.CurrentCulture = original; }
  }
  [TestMethod]
  public void Run_Adds_Two_Decimals() {
    Execute("1.5 + 2.25", out var exitCode, out var output);
    Assert.AreEqual(0, exitCode);
  }
}`
  const task={objective:'two decimal operands; prompt-before-read ordering',criteria:[]}
  const findings=inspectTestSource('Tests/T.cs',source,task)
  assert.ok(findings.some(x=>x.kind==='wrong-console-input-protocol'))
  assert.ok(!findings.some(x=>x.kind==='uncontrolled-culture'))
})


test('separate console prompts preserve invalid operand, division by zero and EOF positions',()=>{
  const task={objective:'Console calculator',requirements:[{quote:'two decimal operands; prompt-before-read ordering',description:'Read each operand on separate input lines'}],criteria:[]}
  const source=String.raw`class T {
  [TestMethod]
  public void Run_Reports_Error_When_Second_Operand_Is_Invalid() {
    var reader = new StringReader("1 + abc");
  }
  [TestMethod]
  public void Run_Reports_Error_When_Dividing_By_Zero() {
    var reader = new StringReader("1 / 0");
  }
  [TestMethod]
  public void Run_Handles_End_Of_Input_At_Second_Operand_Prompt() {
    var reader = new StringReader("1 +");
  }
}`
  const findings=s=>inspectTestSource('Tests/T.cs',s,task).filter(x=>x.kind==='wrong-console-input-protocol')
  assert.equal(findings(source).length,3)
  assert.equal(findings(source.replace('1 + abc','1\\n+\\nabc').replace('1 / 0','1\\n/\\n0').replace('1 +','1\\n+')).length,0)
  assert.equal(inspectTestSource('Tests/T.cs',source,{objective:'Read a single expression on one input line',criteria:[]}).filter(x=>x.kind==='wrong-console-input-protocol').length,0)
})

test('workspace seal diagnostics distinguish additions removals and metadata with bounded reporting',()=>{
 const before={strategy:'legacy',paths:['a.cs','b.cs','gone.cs'],records:['1','2','3']}
 const after={strategy:'legacy',paths:['a.cs','b.cs','new.cs'],records:['1','4','5']}
 assert.equal(describeSealChanges(before,after,2),'3 path(s): metadata changed: b.cs; removed: gone.cs; more omitted')
 assert.equal(describeSealChanges(before,after,5),'3 path(s): metadata changed: b.cs; removed: gone.cs; added: new.cs')
})

test('real Git fingerprints distinguish membership, file content and metadata changes',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-fingerprint-evidence-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root})
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000)
  git('init','-q')
  const empty=fresh(),source=join(root,'Calculator.cs')
  writeFileSync(source,'class Calculator {}')
  const untracked=fresh()
  assert.match(describeFingerprintDifference(empty,untracked),/added untracked: Calculator\.cs/)
  git('add','Calculator.cs')
  const tracked=fresh()
  assert.equal(stalegreen.compareFingerprints(untracked,tracked),'different')
  assert.match(describeFingerprintDifference(untracked,tracked),/content digest unchanged; .*Git membership changed \(untracked to tracked\): Calculator\.cs/)
  utimesSync(source,new Date('2026-01-01'),new Date('2026-01-01'))
  const touched=fresh()
  assert.match(describeFingerprintDifference(tracked,touched),/content digest unchanged; .*metadata changed.*Calculator\.cs/)
  writeFileSync(source,'class DifferentCalculator {}')
  assert.match(describeFingerprintDifference(touched,fresh()),/content digest changed; .*metadata changed.*Calculator\.cs/)
})

test('actual Fingerprint distinguishes staged blobs even when dirty worktree bytes stay identical',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-index-fingerprint-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(args,input=undefined)=>execFileSync('git',args,{cwd:root,input,encoding:'utf8',windowsHide:true})
  git(['init','-q'])
  const source=join(root,'Example.cs')
  writeFileSync(source,'first staged value')
  git(['add','Example.cs'])
  writeFileSync(source,'unchanged dirty worktree value')
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000)
  const before=fresh()
  assert.equal(before.available,true,before.reason)
  const blob=git(['hash-object','-w','--stdin'],'second staged value').trim()
  const stage=()=>git(['update-index','--cacheinfo','100644,'+blob+',Example.cs'])
  stage()
  const after=fresh()
  assert.equal(after.available,true,after.reason)
  assert.notEqual(after.tree,before.tree)
  assert.match(describeFingerprintDifference(before,after),/Git index changed.*Example\.cs/)
  git(['add','Example.cs'])
  const interrupted=createWorkspaceFingerprint(root,{
    ...stalegreen,computeFingerprint(...args){const result=stalegreen.computeFingerprint(...args);stage();return result}
  },60000)()
  assert.equal(interrupted.available,false)
  assert.match(interrupted.reason,/workspace changed during fingerprint: .*Git index changed/)
})

test('actual Fingerprint rejects concurrent external edits and tracks creation, rename and deletion',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-concurrent-input-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root,windowsHide:true})
  const source=join(root,'Example.cs'),renamed=join(root,'Renamed.cs')
  const scan=createWorkspaceFingerprint(root,stalegreen,60000)
  const empty=scan()
  writeFileSync(source,'before')
  const created=scan()
  assert.match(describeFingerprintDifference(empty,created),/added untracked: Example\.cs/)
  renameSync(source,renamed)
  const moved=scan()
  assert.match(describeFingerprintDifference(created,moved),/removed untracked: Example\.cs; added untracked: Renamed\.cs/)
  const conflict=createWorkspaceFingerprint(root,{
    ...stalegreen,computeFingerprint(...args){
      const result=stalegreen.computeFingerprint(...args)
      execFileSync(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],'after!')",renamed],{windowsHide:true})
      return result
    }
  },60000)()
  assert.equal(conflict.available,false)
  assert.match(conflict.reason,/workspace changed during fingerprint/)
  rmSync(renamed)
  assert.equal(scan().tree,empty.tree)
  const short=createWorkspaceFingerprint(root,stalegreen,1)()
  assert.equal(short.available,false)
  assert.equal(short.retryableTimeout,true)
})

test('workspace Fingerprint rejects a working-tree file symlink',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-fingerprint-symlink-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root,windowsHide:true})
  writeFileSync(join(root,'Target.cs'),'class Target {}')
  try{
    symlinkSync(join(root,'Target.cs'),join(root,'Alias.cs'),'file')
  }catch(error){
    if(process.platform==='win32'&&['EPERM','EACCES'].includes(error.code))return t.skip('creating file symlinks requires Developer Mode or elevation')
    throw error
  }
  const result=createWorkspaceFingerprint(root,stalegreen,60000)()
  assert.equal(result.available,false)
  assert.match(result.reason,/not a regular in-tree file/)
})


test('project facts use the supervised evaluator and refuse fallback on workspace drift',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-project-facts-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'App.csproj'),'<Project/>')
  const policy={mode:'danger-full-access'},session={},agent={session}
  let version=1,mode='success',calls=0
  const controller=new AbortController()
  const fp=()=>({available:true,tree:'v'+version})
  const ctx={sandboxPolicy:{resolve:()=>policy,registerWritableRoot(){throw Error('full access must not register grants')}},shell:{sandboxMode:'workspace-write',resolve:spec=>spec,async execute(spec){
    assert.equal(spec.sandboxPolicy,policy)
    assert.match(spec.command,/-getItem:ProjectReference,PackageReference/)
    assert.doesNotMatch(spec.command,/dotnet build|--logger trx/)
    calls++
    if(mode==='reject')throw Error('raw-secret shell rejection')
    if(mode==='abort')controller.abort()
    if(process.platform==='win32'){
      const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1]
      writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),mode==='job-failed'?'E':'D')
    }
    if(mode==='race')version++
    const doc={Properties:{TargetFramework:'net10.0',TargetFrameworks:'',TargetFrameworkVersion:'v10.0',MSBuildProjectFullPath:join(root,'App.csproj'),OutputType:'Exe',IsTestProject:'false',ImplicitUsings:'enable',Nullable:'enable',LangVersion:'latest'},Items:{ProjectReference:[],PackageReference:[]}}
    return {result:async()=>({exitCode:['success','invalid-json'].includes(mode)?0:1,timedOut:mode==='timeout',aborted:false,signal:null,jobFailure:mode==='job-failed',stdout:{text:mode==='success'?JSON.stringify(doc):mode==='invalid-json'?'raw-secret Welcome to .NET\n'+JSON.stringify(doc):''},stderr:{text:mode==='success'?'':'SDK unavailable: raw-secret'}})}
  }}}
  const check=()=>runCheck(ctx,agent,root,{kind:'project-facts',target:'App.csproj'},fp,(a,b)=>a.tree===b.tree?'same':'different',()=>{throw Error('TRX not used')},controller.signal)
  const pass=await check();assert.equal(pass.outcome,'pass',pass.summary);assert.equal(pass.facts.variants[0].framework,'net10.0')
  mode='invalid-json';const invalid=await check();assert.equal(invalid.outcome,'unverified');assert.match(invalid.summary,/MSBUILD_JSON_INVALID/);assert.match(invalid.summary,/"firstRunBanner":true/);assert.doesNotMatch(JSON.stringify(invalid),/raw-secret/)
  mode='unsupported';const unavailable=await check();assert.equal(unavailable.advisoryFallbackSafe,true,unavailable.summary)
  assert.doesNotMatch(JSON.stringify(unavailable),/raw-secret/)
  mode='race';const race=await check();assert.equal(race.workspaceChanged,true,race.summary);assert.equal(race.advisoryFallbackSafe,undefined)
  for(mode of ['timeout','job-failed','reject','abort']){
    const blocked=await check()
    assert.equal(blocked.outcome,'unverified',mode)
    assert.equal(blocked.advisoryFallbackSafe,undefined,mode)
    assert.doesNotMatch(JSON.stringify(blocked),/raw-secret/)
  }
  assert.equal(calls,8)
})


test('large located compiler diagnostic inventories are complete before scope authorization',()=>{
  const source='Tests/Parameterized.cs'
  const rows=Array.from({length:1000},(_,i)=>source+'('+(i+1)+',15): error CS0182: An attribute argument must be a constant expression [Tests/T.csproj]')
  for(const n of [30,31,63,1000]){
    const text=rows.slice(0,n).join('\r\n')
    const parsed=compilerDiagnostics(text+'\r\n'+text,p=>p)
    assert.equal(parsed.length,n)
    assert.equal(scopedCompileRepair(parsed,[source]).length,n)
    assert.equal(scopedCompileRepair(compilerDiagnostics(text+'\nApp/Outside.cs(2,3): error CS0103: unknown name',p=>p),[source]).length,0)
    assert.deepEqual(compilerDiagnostics(text+'\nerror NU1301: source unavailable',p=>p),[])
  }
})

test('compiler-located NUnit decimal attribute recovery preserves exact rows and unaffected test methods',()=>{
  const source=[
    'using NUnit.Framework;',
    'class Tests {',
    '    [TestCase(2.5m, 3.5m, 6.0m)]',
    '    [TestCase(1m, 3m, 0.3333333333333333333333333333m)]',
    '    public void Value(decimal a, decimal b, decimal expected) {}',
    '    [TestCase(null)]',
    '    public void Null(string value) {}',
    '}'
  ].join('\r\n')
  const error={code:'CS0182',line:4}
  const edits=nunitDecimalCaseEdits(source,[error])
  assert.equal(edits.length,1)
  assert.equal(edits[0].caseCount,2)
  assert.match(edits[0].after,/TestCaseSource\(nameof\(HarnessCases_Value\)\)/)
  assert.match(edits[0].after,/new TestCaseData\(1m, 3m, 0\.3333333333333333333333333333m\)/)
  const changed=source.replace(edits[0].before,()=>edits[0].after)
  assert.ok(changed.includes('public void Value(decimal a, decimal b, decimal expected) {}'))
  assert.ok(changed.includes('[TestCase(null)]'))
  assert.ok(changed.includes('\r\n'))
  assert.equal(nunitDecimalCaseEdits(source,[{code:'CS0246',line:4}]).length,0)
  assert.equal(nunitDecimalCaseEdits(source.replace('6.0m)','6.0m, TestName = "named")'),[error]).length,0)
  assert.equal(nunitDecimalCaseEdits(source.replace('using NUnit.Framework;','using Xunit;'),[error]).length,0)
  assert.equal(nunitDecimalCaseEdits(source.replace('    [TestCase(2.5m','    [Category("unit")]\r\n    [TestCase(2.5m'),[{...error,line:5}]).length,0)
})

test('evaluated Compile inventory rejects shared source and validates project identity',()=>{
  const canonical=p=>p.toLowerCase()
  const doc=(project,paths)=>({Properties:{MSBuildProjectFullPath:project,TargetFramework:'net10.0'},Items:{Compile:paths.map(FullPath=>({FullPath}))}})
  const app=evaluatedCompileInputs(['net10.0'],[doc('App.csproj',['App.cs','Tests.cs'])],'App.csproj',canonical)
  const tests=evaluatedCompileInputs(['net10.0'],[doc('Tests.csproj',['tests.cs'])],'Tests.csproj',canonical)
  assert.deepEqual(compileInputOverlap(tests,app),['tests.cs'])
  assert.deepEqual(compileInputOverlap(['other.cs'],app),[])
  assert.throws(()=>evaluatedCompileInputs(['net10.0'],[doc('wrong.csproj',[])],'App.csproj',canonical),/identity/)
  assert.throws(()=>evaluatedCompileInputs(['net10.0'],[{Properties:{MSBuildProjectFullPath:'App.csproj',TargetFramework:'net10.0'},Items:{}}],'App.csproj',canonical),/missing evaluated Compile/)
})
test('December archive: numeric parameter and parse predicate cannot weaken oracle',()=>{
  const task={objective:'Compare the numeric result in the returned message',criteria:[]}
  const bad=`[TestCase(5)]
public void Numeric(decimal expected) {
  var (success, message) = Calculator.Operate(2, 3);
  message.Should().Contain(expected.ToString(CultureInfo.InvariantCulture));
  var resultLine = output.ToString().Split('x').Last(line => line.Trim().Length > 0);
  resultLine.Should().Contain("5");
  resultLine.Split(' ').Should().Contain(token => decimal.TryParse(token, out _));
}`
  const issues=inspectTestSource('Tests/CalculatorTests.cs',bad,task)
  assert.equal(issues.filter(x=>x.kind==='numeric-substring').length,2)
  assert.equal(issues.filter(x=>x.kind==='numeric-parse-predicate').length,1)
  const good=`[TestCase(5)]
public void Numeric(decimal expected) {
  var (success, message) = Calculator.Operate(2, 3);
  decimal.Parse(message, CultureInfo.InvariantCulture).Should().Be(expected);
  var lines = output.ToString().Split('x');
  lines.Should().Contain(expected.ToString(CultureInfo.InvariantCulture));
}`
  assert.deepEqual(inspectTestSource('Tests/CalculatorTests.cs',good,task).filter(x=>x.kind==='numeric-substring'||x.kind==='numeric-parse-predicate'),[])
})


test('TRX diagnostic entities decode once before RED classification; escaped CRLF and generic names survive',()=>{
 const message='System.NotImplementedException : The method or operation is not implemented.'
 const stack='   at App.Service.Execute() in C:\\repo\\App\\Service.cs:line 17&#xD;\n   at Tests.&lt;&gt;c.Run() in C:\\repo\\Tests\\ServiceTests.cs:line 8&#13;\n'
 const doc={TestRun:{Results:{UnitTestResult:{'@_testName':'Run(&quot;x&amp;y&quot;)','@_outcome':'Failed',Output:{ErrorInfo:{Message:message,StackTrace:stack}}}},ResultSummary:{Counters:{'@_total':1,'@_passed':0,'@_failed':1}}}}
 const row=summarizeTrx([doc]).failures[0]
 assert.equal(row.name,'Run("x&y")')
 assert.equal(row.message,message)
 assert.match(row.stackTrace,/Service\.cs:line 17\n/)
 assert.match(row.stackTrace,/Tests\.<>c\.Run/)
 assert.doesNotMatch(row.stackTrace,/&#xD;|&#13;/)
 doc.TestRun.Results.UnitTestResult.Output.ErrorInfo.Message='literal &amp;#xD; and &amp;lt;'
 assert.equal(summarizeTrx([doc]).failures[0].message,'literal &#xD; and &lt;')
})


test('numeric string TestCase parameters in captured writer output require value comparison',()=>{
 const source="[TestCase(\"2\", \"3\", \"+\", \"5\")]\n[TestCase(\"4\", \"5\", \"*\", \"20\")]\npublic void ConsoleResult(string first, string second, string operation, string expected)\n{\n    using var output = new StringWriter();\n    Program.Run(new StringReader(first), output);\n    string text = output.ToString();\n    text.Should().Contain(expected);\n}"
 const task={objective:'Display arithmetic result in console',testFramework:'nunit'}
 assert.equal(inspectTestSource('Tests/Console.cs',source,task).filter(x=>x.kind==='numeric-substring').length,1)
 assert.equal(inspectTestSource('Tests/Console.cs',source.replace('text.Should().Contain(expected);','decimal.Parse(text).Should().Be(decimal.Parse(expected));'),task).filter(x=>x.kind==='numeric-substring').length,0)
 assert.equal(inspectTestSource('Tests/Console.cs',source.replace('"20"','"twenty"'),task).filter(x=>x.kind==='numeric-substring').length,0)
})

 test('shared receipt factory admits only trusted outcome classes with usable fingerprints',async()=>{
  const {createCheckReceipt}=await import('../../src/contracts/execution-contract.ts')
  const criterion={kind:'test',id:'test',target:'Tests.csproj'},value={kind:'test',outcome:'pass',classifier:'test_pass',fingerprint:{available:true,tree:'fresh'}}
  assert.equal(createCheckReceipt(criterion,value).criterion,JSON.stringify(criterion))
  for(const patch of [{cleanupIncomplete:true},{outcome:'unverified'},{classifier:'infra_failure'},{fingerprint:{available:true,tree:''}},{kind:'build'}])assert.equal(createCheckReceipt(criterion,{...value,...patch}),undefined)
 })


test('owned source rollback restores RED content without accepting stale metadata or a staged change',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'harness-owned-rollback-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:'pipe'})
  git('init','-q')
  const file=join(root,'App.cs')
  writeFileSync(file,'original scaffold')
  git('add','App.cs')
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000,undefined,{strategy:'legacy'})
  const before=fresh()
  assert.equal(before.available,true,before.reason)
  const tx=createScaffoldTransaction(root,['App.cs'],()=>{},{captureAll:true})
  tx.begin('App.cs','a',{name:'write',args:{content:'correct implementation'}})
  writeFileSync(file,'correct implementation')
  tx.settle('a',true)
  const changed=fresh()
  assert.equal(changed.available,true,changed.reason)
  assert.equal(sameOwnedRollbackContent(before,changed),false)
  tx.assertRestorable()
  assert.equal(tx.rollback().status,'restored')
  const restored=fresh()
  assert.equal(restored.available,true,restored.reason)
  assert.equal(readFileSync(file,'utf8'),'original scaffold')
  assert.equal(sameOwnedRollbackContent(before,restored),true)
  assert.notEqual(stalegreen.compareFingerprints(before,restored),'same')
  assert.equal(sameOwnedRollbackContent({...before},restored),false)
  writeFileSync(file,'staged different content');git('add','App.cs');writeFileSync(file,'original scaffold')
  assert.equal(sameOwnedRollbackContent(before,fresh()),false)
})
