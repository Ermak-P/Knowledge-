import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarizeTrx, classifyTest } from '../../src/dotnet/index.ts'
import { redRowKey } from '../../src/reprolab/red-verifier.ts'

async function trxCases(api,assert,t){
  const row=(name,outcome,message='')=>({'@_testName':name,'@_outcome':outcome,Output:{ErrorInfo:{Message:message}}})
  const doc=(rows,counters={})=>({TestRun:{Results:{UnitTestResult:rows},ResultSummary:{Counters:{'@_total':String(rows.length),'@_passed':String(rows.filter(r=>r['@_outcome']==='Passed').length),'@_failed':String(rows.filter(r=>r['@_outcome']==='Failed').length),...counters}}}})
  const ok={exitCode:0,timedOut:false,aborted:false,signal:null}
  const run=(name,fn)=>t.test(name,fn)
  await run('actual TRX rows and counters, multi-target aggregation',()=>{
    const r=api.summarizeTrx([doc([row('A','Passed')]),doc([row('B','Passed'),row('C','Failed','expected')])])
    assert.equal(r.total,3);assert.equal(r.passed,2);assert.equal(r.failed,1);assert.equal(r.failures[0].name,'C');assert.equal(r.failures[0].message,'expected')
    assert.equal(api.classifyTest({...ok,exitCode:1},r),'test_failure')
  })
  await run('zero test results are not pass',()=>assert.equal(api.classifyTest(ok,api.summarizeTrx([doc([])])),'not_discovered'))
  await run('skipped required tests are unverified',()=>assert.equal(api.classifyTest(ok,api.summarizeTrx([doc([row('A','Passed'),row('B','NotExecuted')])])),'infra_failure'))
  await run('no TRX and invalid counters fail closed',()=>{assert.throws(()=>api.summarizeTrx([]));assert.throws(()=>api.summarizeTrx([doc([row('A','Passed')],{'@_total':'2'})]));assert.throws(()=>api.summarizeTrx([doc([row('A','Passed')],{'@_timeout':'1'})]))})
  await run('cancel, timeout, sandbox denial override exit zero',()=>{
    const t=api.summarizeTrx([doc([row('A','Passed')])])
    assert.equal(api.classifyTest({...ok,aborted:true},t),'cancelled')
    assert.equal(api.classifyTest({...ok,timedOut:true},t),'timed_out')
    assert.equal(api.classifyTest({...ok,sandbox:{denied:true}},t),'infra_failure')
    assert.equal(api.classifyTest({...ok,exitCode:1},t),'infra_failure')
    assert.equal(api.classifyTest(ok,t),'test_pass')
  })
  await run('failed test with exit zero is inconsistent and blocked',()=>assert.equal(api.classifyTest(ok,api.summarizeTrx([doc([row('A','Failed')])])),'infra_failure'))
}

test('TRX interpretation and process outcome policy',async t=>{await trxCases({summarizeTrx,classifyTest},assert,t)})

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
