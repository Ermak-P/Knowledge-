import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitFiles, testInputFiles, summarizeTrx, newTestLayoutIssues, testOwnershipIssues, productionProjectsForTask, testDiagnosticSummary, safePath, hashFiles, validateTaskPaths, runCheck } from '../../src/dotnet/index.ts'
import {createScaffoldTransaction} from '../../src/core/workspace/scaffold-transaction.ts'
import { tddController, redMismatch, greenFailure, greenFailureReason } from '../../src/core/testing/tdd.ts'
import { buildRedEvidence } from '../../src/core/evidence/red-evidence.ts'
import { compilerComparison } from '../../src/dotnet/compiler/compiler-provenance.ts'
import { inspectTestSource } from '../../src/core/testing/test-quality.ts'
import { redExpectationError, proposeClassSelectorCorrection } from '../../src/reprolab/red-verifier.ts'
import {mockTestBinary,mockProjectEvaluation} from '../fixtures/dotnet-runner-double.ts'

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

test('parameterized caseCount bounds stay strict in the host without unsupported schema keywords',()=>{
  const entry={name:'Calculator.Tests.CalculatorTests.Operation',message:'NotImplementedException'}
  for(const caseCount of [1,2,1024])assert.equal(redExpectationError([{...entry,caseCount}],[]),null)
  for(const caseCount of [0,-1,1025,1.5,'14',null])assert.match(redExpectationError([{...entry,caseCount}],[]),/caseCount/)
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
    {name:'scoped change receives fresh GREEN',recovery:'accept',changed:true},
    {name:'compiler regression repaired',recovery:'repair',changed:true},
    {name:'two failed repairs restore exact checkpoint',recovery:'rollback',changed:true},
    {name:'infrastructure failure rolls back without agent repair',recovery:'infra',changed:true},
    {name:'interrupted author restores settled changes',recovery:'interrupted',changed:true},
    {name:'owned forbidden friend grant is safely rolled back',recovery:'friend-rollback',changed:true},
    {name:'interrupted repair restores settled changes',recovery:'repair-interrupted',changed:true},
    {name:'verification exception restores settled changes',recovery:'check-interrupted',changed:true},
    {name:'unconfirmed cleanup prevents restoration',recovery:'cleanup',error:/cleanup unconfirmed/},
    {name:'external edit within assigned scope prevents restoration',recovery:'external',error:/rollback conflict/},
    {name:'unsettled write prevents restoration',recovery:'pending',error:/unsettled mutations/},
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
    const tx=scenario.recovery?createScaffoldTransaction(root,paths,()=>{},{captureAll:true}):undefined
    let seq=0,unsafe=false
    const ownedWrite=content=>{const key=++seq;tx.begin(app,key,{name:'write',args:{content}});write(app,content);tx.settle(key,true)}
    const recovery=scenario.recovery?{
      transaction:tx,assertSettled:()=>{if(unsafe)throw Error('cleanup unconfirmed')},
      verify:async(expectedSnapshot)=>{
        checks++
        assert.deepEqual(expectedSnapshot,fp(),'verification must receive the current transaction snapshot')
        if(checks===1&&!['interrupted','friend-rollback'].includes(scenario.recovery))assert.notEqual(expectedSnapshot.tree,snapshot.tree,'first refactor verification must not use the old Coding snapshot')
        if(checks===1&&scenario.recovery==='check-interrupted')throw Error('SDK check interrupted')
        const value=readFileSync(join(root,app),'utf8')
        if(scenario.recovery==='accept'||scenario.recovery!=='rollback-fail'&&(value==='fixed'||value===original.toString()))return {status:'pass',run:{classifier:'test_pass',fingerprint:fp()}}
        if(scenario.recovery==='infra')return {status:'blocked',reason:'test host unavailable',run:{classifier:'infra_failure',fingerprint:fp()}}
        return {status:'fail',reason:'CS0177',run:{classifier:'compile_failure',fingerprint:fp(),compileErrors:[{path:app,code:'CS0177'}]}}
      },
      repair:async evidence=>{
        repairs++
        assert.equal(evidence.compileErrors[0].code,'CS0177')
        if(scenario.recovery==='scope')write('Other/Unrelated.cs','do not overwrite')
        ownedWrite(scenario.recovery==='repair'?'fixed':'still broken '.repeat(repairs+1))
        if(scenario.recovery==='repair-interrupted')throw Error('repair output budget exhausted')
        return {structured:{verdict:'pass'}}
      }
    }:undefined
    const action=()=>controller.runRefactor(state,red,paths,snapshot,async()=>{
      calls++;scenario.edit?.(context)
      if(recovery){
        ownedWrite(scenario.recovery==='friend-rollback'?'[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Tests")]':'broken source longer than original '.repeat(5))
        if(scenario.recovery==='cleanup'){unsafe=true;throw Error('agent interrupted')}
        if(scenario.recovery==='external'){write(app,'external user edit');throw Error('agent interrupted')}
        if(scenario.recovery==='pending'){tx.begin(app,++seq,{name:'write',args:{content:'unsettled'}});throw Error('agent interrupted')}
        if(scenario.recovery==='interrupted')throw Error('output budget exhausted')
      }
      return {structured:{verdict:'pass'}}
    },abort.signal,recovery)
    if(scenario.error){await assert.rejects(action,scenario.error);assert.equal(calls,scenario.notCalled?0:1)}
    else {
      const result=await action();assert.equal(result.changed,scenario.changed);assert.equal(calls,1);assert.equal(controller.checkTdd(state,red),true)
      if(recovery){
        assert.equal(result.verifiedGreen.status,'pass')
        assert.deepEqual(readFileSync(join(root,'App/Program.cs')),untouched)
        if(scenario.recovery==='accept'){assert.equal(repairs,0);assert.equal(checks,1);assert.notEqual(result.verifiedGreen.run.fingerprint.tree,snapshot.tree);assert.equal(result.rolledBack,undefined)}
        else if(scenario.recovery==='repair'){assert.equal(repairs,1);assert.equal(checks,2);assert.equal(readFileSync(join(root,app),'utf8'),'fixed')}
        else {assert.equal(result.rolledBack,true);assert.equal(repairs,['infra','interrupted','check-interrupted','friend-rollback'].includes(scenario.recovery)?0:scenario.recovery==='repair-interrupted'?1:2);assert.equal(checks,['interrupted','friend-rollback'].includes(scenario.recovery)?1:['infra','repair-interrupted','check-interrupted'].includes(scenario.recovery)?2:4);assert.deepEqual(readFileSync(join(root,app)),original)}
      }
    }
  })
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
test('RED actual causes are grouped with all identities, not model-predicted strings',()=>{
  const rows=[{name:'A',message:'NotImplementedException'},{name:'B',message:'Assertion failed'},{name:'C',message:'NotImplementedException'}]
  const {evidence}=buildRedEvidence(rows)
  assert.equal(evidence.failed,3)
  assert.deepEqual(evidence.groups,[{message:'NotImplementedException',tests:[{id:'F1',name:'A'},{id:'F3',name:'C'}]},{message:'Assertion failed',tests:[{id:'F2',name:'B'}]}])
  assert.equal(buildRedEvidence([{name:'A',message:''}]).evidence,undefined)
  assert.equal(buildRedEvidence([rows[0],rows[0]]).evidence,undefined)
  assert.equal(buildRedEvidence([{name:'A',message:'x'.repeat(64001),diagnosticTruncated:true}]).evidence,undefined)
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

test('shared test project accepts only independently frozen additive test sources',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-shared-red-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  for(const dir of ['App','Tests'])mkdirSync(join(root,dir))
  const project='Tests/Tests.csproj',a='Tests/FirstTests.cs',b='Tests/SecondTests.cs',app='App/First.cs',app2='App/Second.cs'
  const write=(p,v)=>writeFileSync(join(root,p),v)
  const first={task:{codingFiles:[app],testFiles:[project,a],criteria:[{kind:'test',target:project}]}}
  const second={task:{codingFiles:[app2],testFiles:[b],criteria:[{kind:'test',target:project}]}}
  const targets=[{source:'/workspace/Tests.dll',framework:'net10.0'}]
  const row=(name,outcome)=>({name,method:name,source:targets[0].source,framework:targets[0].framework,adapter:'executor://fixture',outcome,...(outcome==='Failed'?{message:'NotImplementedException'}:{})})
  const runFor=(inputs,rows)=>({classifier:rows.some(r=>r.outcome==='Failed')?'test_failure':'test_pass',testProject:{targets,inputs},results:rows,failures:rows.filter(r=>r.outcome==='Failed')})
  const fp=(ignore=[])=>({available:true,tree:hashFiles(root,gitFiles(root).filter(p=>!ignore.includes('./'+p)))})
  const signal=new AbortController().signal
  let run,checks=0
  const controller=tddController(root,[project],async()=>{checks++;return run},fp,(x,y)=>x.tree===y.tree?'same':'different',undefined,{otherTasks:s=>[first,second].filter(t=>t!==s)})
  write(app,'stub')
  const base=await controller.baseline(first,signal)
  write(project,'<Project/>');write(a,'first tests')
  run=runFor([a],[row('Fixture.First','Failed')])
  first.red=await controller.red(first,base,[{name:'Fixture.First'}],signal)
  assert.equal(first.red.valid,true,first.red.reason)
  write(app,'implemented')
  run=runFor([a],[row('Fixture.First','Passed')])
  assert.equal((await controller.green(first,first.red,signal)).status,'pass')
  first.greenPassed=true
  write(app2,'stub')
  // Archive regression: a new type can shadow a namespace in a previously
  // GREEN test file. The old baseline gate used to discard CS0426 before
  // evaluating the compilation evidence. Preserve the frozen file verbatim.
  const originalPass=run
  const error={path:a,line:12,column:24,code:'CS0426',message:'The type name Program does not exist in the type Calculator'}
  run={classifier:'compile_failure',outcome:'unverified',exitCode:1,summary:'No fresh TRX; compiler failed',fingerprint:fp(),compileErrors:[error]}
  const blocked=await controller.baseline(second,signal)
  assert.equal(blocked.comparable,false)
  assert.match(blocked.reason,/CS0426/)
  assert.deepEqual(blocked.diagnostic.compileErrors,[error])
  assert.equal(blocked.compileErrors,undefined,'diagnostics in frozen tests are not a Testing write grant')
  const conflict=await controller.scaffoldGreen(second,signal)
  assert.equal(conflict.status,'fail',conflict.reason)
  assert.deepEqual(conflict.diagnostic.compileErrors,[error])
  assert.equal(readFileSync(join(root,a),'utf8'),'first tests')
  // Unknown, infrastructure, or missing compiler evidence must not be routed
  // to a speculative repair.
  for(const untrusted of [{...run,compileErrors:[]},{...run,compileErrors:[{...error,path:'Unknown.cs'}]},{...run,cleanupIncomplete:true},{...run,fingerprint:{available:false}}]){
    run=untrusted
    assert.equal((await controller.scaffoldGreen(second,signal)).status,'blocked')
  }
  write(app2,'non-conflicting stub')
  run={...originalPass,outcome:'pass',exitCode:0,fingerprint:fp(),passed:1,failed:0,skipped:0}
  assert.equal((await controller.scaffoldGreen(second,signal)).status,'pass')
  assert.equal(controller.checkTdd(first,first.red),true)
  const nextBase=await controller.baseline(second,signal)
  assert.equal(nextBase.comparable,true,nextBase.reason)
  write(b,'second tests')
  assert.equal(controller.checkTdd(first,first.red),false,'new source needs its own RED')
  run=runFor([a,b],[row('Fixture.First','Failed'),row('Fixture.Second','Failed')])
  assert.match((await controller.red(second,nextBase,[{name:'Fixture.First'},{name:'Fixture.Second'}],signal)).reason,/previously passing case regressed/)
  run=runFor([a,b],[row('Fixture.First','Passed'),row('Fixture.Second','Failed')])
  second.red=await controller.red(second,nextBase,[{name:'Fixture.Second'}],signal)
  assert.equal(second.red.valid,true,second.red.reason)
  assert.equal(controller.checkTdd(first,first.red),true)
  write(app2,'implemented')
  run=runFor([a,b],[row('Fixture.First','Passed'),row('Fixture.Second','Passed')])
  assert.equal((await controller.green(second,second.red,signal)).status,'pass')
  assert.equal((await controller.green(first,first.red,signal)).status,'pass')
  second.greenPassed=true
  const third={task:{codingFiles:['App/Third.cs'],testFiles:[],criteria:[]}}
  const bothPassed={...run,outcome:'pass',exitCode:0,fingerprint:fp(),passed:2,failed:0,skipped:0}
  run=bothPassed
  const beforeChecks=checks
  assert.equal((await controller.scaffoldGreen(third,signal)).status,'pass')
  assert.equal(checks-beforeChecks,1,'one run per shared test project, not per earlier task')
  run={...bothPassed,results:[bothPassed.results[0]],passed:1}
  assert.equal((await controller.scaffoldGreen(third,signal)).status,'blocked','missing previous identity is not a repair grant')
  run=bothPassed
  const repair={regression:true,paths:[a],originalSources:[{path:a,source:'first tests'}]}
  first.testingRepair=repair
  const regressionBase=await controller.baseline(first,signal)
  assert.equal(regressionBase.comparable,true,regressionBase.reason)
  first.red=null
  await controller.repairTests(first,async()=>write(a,'first tests\nadditional regression'),signal,[a])
  assert.equal(controller.checkTdd(second,second.red),false,'unreviewed append is not authorized')
  run=runFor([a,b],[row('Fixture.First','Passed'),row('Fixture.Second','Passed'),row('Fixture.Regression','Failed')])
  first.red=await controller.red(first,regressionBase,[{name:'Fixture.Regression'}],signal)
  assert.equal(first.red.valid,true,first.red.reason)
  assert.equal(controller.checkTdd(second,second.red),false,'RED alone must not release prior test seal')
  controller.attestRegression(first,repair)
  first.testingRepair=undefined
  assert.equal(controller.checkTdd(second,second.red),true)
  write(app,'repaired implementation')
  run=runFor([a,b],[row('Fixture.First','Passed'),row('Fixture.Second','Passed'),row('Fixture.Regression','Passed')])
  assert.equal((await controller.green(first,first.red,signal)).status,'pass')
  assert.equal((await controller.green(second,second.red,signal)).status,'pass')
  const complete=run
  run=runFor([b],[row('Fixture.Second','Passed')])
  assert.equal((await controller.green(first,first.red,signal)).status,'blocked')
  run=runFor([a,b,'Tests/Unknown.cs'],complete.results)
  assert.equal((await controller.green(first,first.red,signal)).status,'blocked')
  run=complete;write(a,'weakened earlier test')
  assert.equal(controller.checkTdd(first,first.red),false)
  assert.equal(controller.checkTdd(second,second.red),false)
  write(a,'first tests\nadditional regression');write(project,'changed project')
  assert.equal(controller.checkTdd(first,first.red),false)
  assert.equal(controller.checkTdd(second,second.red),false)
})

test('baseline does not recover a genuine failure from a later-owned production stub',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-cross-task-red-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const project='ChecksTests.csproj',tests='ChecksTests.cs'
  writeFileSync(join(root,project),'<Project/>');writeFileSync(join(root,tests),'existing suite')
  const state={task:{codingFiles:['Operations.cs'],testFiles:[project,tests],criteria:[{kind:'test',target:project}]}}
  const next={task:{codingFiles:['Parser.cs']},attempts:0}
  const row={name:'Parse',outcome:'Failed',message:'System.NotImplementedException: stub',stackTrace:'at App.Parser.Parse() in '+join(root,'Parser.cs')+':line 3\n at Checks.Parse() in '+join(root,tests)+':line 8'}
  const fp=()=>({available:true,tree:'current'})
  const controller=tddController(root,[project],async()=>({classifier:'test_failure',results:[row],failures:[row],fingerprint:fp()}),fp,(a,b)=>a.tree===b.tree?'same':'different',undefined,{otherTasks:()=>[next]})
  const baseline=await controller.baseline(state,new AbortController().signal)
  assert.equal(baseline.comparable,false)
  assert.match(baseline.reason,/Existing RED crosses task boundary/)
  assert.deepEqual(baseline.failures,['Parse'])
  assert.equal(baseline.recoveryFailures,undefined)
  assert.equal(baseline.planConflict.path,'Parser.cs');assert.equal(baseline.planConflict.testTarget,project);assert.deepEqual(baseline.planConflict.fingerprint,fp())
  assert.equal(readFileSync(join(root,tests),'utf8'),'existing suite')
})

test('already-satisfied evidence is a real passing suite, never a RED, and preserves baseline cases and frozen inputs',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-already-satisfied-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'App'));mkdirSync(join(root,'Tests'))
  const target='Tests/Tests.csproj',source='Tests/Check.cs',prod='App/Value.cs'
  writeFileSync(join(root,target),'<Project/>');writeFileSync(join(root,source),'// original source');writeFileSync(join(root,prod),'public class Value {}')
  const state={task:{id:'task-1',tdd:true,codingFiles:[prod],testFiles:[source],criteria:[{kind:'test',target}]}}
  let version='current'
  const fp=()=>({available:true,tree:version}),compare=(a,b)=>a?.tree===b?.tree?'same':'different',signal=new AbortController().signal
  const row={name:'Existing',method:'Tests.Existing',source:'tests.dll',outcome:'Passed'}
  const project={inputs:[target,source],targets:['net10.0']}
  const success={kind:'test',classifier:'test_pass',outcome:'pass',exitCode:0,fingerprint:fp(),results:[row],failures:[],passed:1,failed:0,skipped:0,testProject:project}
  let run=success
  const controller=tddController(root,[target],async()=>run,fp,compare)
  const baseline=await controller.baseline(state,signal)
  assert.ok(baseline.passingBaseline)
  for(const bad of [{...success,skipped:1},{...success,results:[],passed:0},{...success,results:[{...row,name:'Replacement'}]},{...success,cleanupIncomplete:true},{...success,testProject:{...project,inputs:[target]}},{...success,testProject:undefined},{...success,classifier:'test_failure',outcome:'fail'}]){
    run=bad
    const candidate=await controller.red(state,baseline,null,signal)
    assert.equal(candidate.valid,false);assert.equal(candidate.satisfaction,undefined,candidate.reason)
  }
  run=success
  writeFileSync(join(root,source),'// original source\n// additional meaningful case')
  const candidate=await controller.red(state,baseline,null,signal)
  assert.equal(candidate.valid,false);assert.equal(candidate.satisfaction.kind,'already-satisfied')
  assert.deepEqual(candidate.originalSources,[{path:source,source:'// original source'}])
  state.satisfied=candidate.satisfaction
  assert.equal(controller.checkTdd(state,state.satisfied),true)
  assert.equal((await controller.green(state,state.satisfied,signal)).status,'pass')
  run={...success,results:[{...row,name:'Replacement'}]}
  assert.equal((await controller.green(state,state.satisfied,signal)).status,'blocked')
  const originalSeal=state.satisfied
  version='regressed';writeFileSync(join(root,prod),'public class Value { /* regression */ }')
  const failedRow={...row,outcome:'Failed',message:'FluentAssertions assertion failed'}
  const failed={...success,fingerprint:fp(),classifier:'test_failure',outcome:'fail',exitCode:1,results:[failedRow],failures:[failedRow],passed:0,failed:1}
  run=failed
  const failure=await controller.green(state,state.satisfied,signal)
  assert.equal(failure.status,'fail');assert.equal(failure.failure.classifier,'test_failure')
  const qualified=await controller.qualifySatisfiedRegression(state,state.satisfied,failed,signal)
  assert.equal(qualified.red.valid,true);assert.equal(qualified.red.redExpected[0],row.name)
  state.red=qualified.red;state.satisfied=undefined
  version='repaired';writeFileSync(join(root,prod),'public class Value {}');run={...success,fingerprint:fp()};assert.equal((await controller.green(state,state.red,signal)).status,'pass')
  state.red=null;state.satisfied=originalSeal
  run=success;writeFileSync(join(root,source),'changed after acceptance')
  assert.equal(controller.checkTdd(state,state.satisfied),false)
  assert.equal((await controller.green(state,state.satisfied,signal)).status,'blocked')
})
