import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { hashFiles, runCheck, reusableCheck } from '../../src/dotnet/index.ts'
import { tddController } from '../../src/core/testing/tdd.ts'
import { inspectTestSource } from '../../src/core/testing/test-quality.ts'
import {mockTestBinary,mockProjectEvaluation} from '../fixtures/dotnet-runner-double.ts'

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

test('a failed initial seal reports its actual diagnostic before shell execution',async()=>{
  const result=await runCheck({shell:null},{session:{}},'unused',{kind:'test',target:'unused'},
    ()=>({available:false,reason:'workspace seal budget exhausted'}),()=>assert.fail('unexpected comparison'),undefined,new AbortController().signal)
  assert.equal(result.outcome,'unverified')
  assert.equal(result.summary,'check fingerprint unavailable: workspace seal budget exhausted')
  assert.equal(result.exitCode,null)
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
