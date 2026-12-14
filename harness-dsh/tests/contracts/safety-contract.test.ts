import assert from 'node:assert/strict'
import {test} from 'node:test'
import {validateFormalPlan} from '../../src/core/planning/plan-validator.ts'
import {semanticVerdictError} from '../../src/core/evidence/evidence-book.ts'
import {summarizeTrx,classifyTest,bindTrxToProject,evaluatedFrameworks,reusableCheck,createTrxParser} from '../../src/dotnet/index.ts'
import * as xml from 'fast-xml-parser'

const task=()=>({id:'task',objective:'Implement requested behavior',codingFiles:['App/Engine.cs'],testFiles:['Tests/Tests.cs'],tdd:true,criteria:[{id:'tests',kind:'test',target:'Tests/Tests.csproj',desc:'All required tests execute'},{id:'review',kind:'review',target:'App/Engine.cs',desc:'Requested behavior'}]})
test('plan validator enforces malformed contract boundaries without changing valid input',()=>{
  const invalid=[
    x=>x.tasks=[],x=>x.tasks=Array.from({length:33},(_,i)=>({...task(),id:'t'+i})),
    x=>x.tasks.push(task()),x=>x.tasks[0].id='a'.repeat(49),
    x=>x.tasks[0].objective=' ',x=>x.tasks[0].testFramework='unknown',
    x=>x.tasks[0].sharedFiles=['App/Engine.cs'],
    x=>x.tasks[0].tdd='true',x=>x.tasks[0].criteria=[],
    x=>x.tasks[0].criteria.push({...x.tasks[0].criteria[0]}),
    x=>x.tasks[0].criteria[0].kind='shell',x=>x.tasks[0].criteria[0].target='../outside',
    x=>x.tasks[0].criteria[0].desc=' ',x=>x.tasks[0].codingFiles=null,
    x=>x.tasks[0].codingFiles=Array.from({length:101},(_,i)=>'App/F'+i+'.cs'),
    x=>x.tasks[0].codingFiles=['App/Engine.cs','App\\Engine.cs'],
    x=>x.tasks[0].testFiles=['App/Engine.cs'],x=>x.tasks[0].testFiles=[],
    x=>x.tasks[0].criteria=x.tasks[0].criteria.filter(c=>c.kind!=='test'),
    x=>x.tasks[0].criteria.push({...x.tasks[0].criteria[0],id:'test2'}),
    x=>x.tasks[0].context={advisory:true}
  ]
  for(const [i,mutate] of invalid.entries()){
    const raw={tasks:[task()]};mutate(raw)
    const result=validateFormalPlan(raw)
    assert.equal(result.valid,false,'invalid plan '+i)
    assert.ok(result.diagnostics.length>0,'missing diagnostics for invalid plan '+i)
  }
  const withinLimit='A'.repeat(2001)
  assert.equal(validateFormalPlan({tasks:[{...task(),context:withinLimit}]}).plan[0].context,withinLimit)
  const raw={tasks:[{...task(),context:'A'.repeat(8001)}]}
  const result=validateFormalPlan(raw)
  assert.equal(result.valid,true,JSON.stringify(result.diagnostics))
  const frozen=result.plan
  assert.ok(Object.isFrozen(frozen)&&Object.isFrozen(frozen[0])&&Object.isFrozen(frozen[0].criteria[0]))
  assert.ok(frozen[0].context.length<=8000);assert.match(frozen[0].context,/truncated/)
  raw.tasks[0].criteria[0].target='Other.csproj'
  assert.equal(frozen[0].criteria[0].target,'Tests/Tests.csproj')
})

test('semantic acceptance rejects wrong IDs, missing observations and inconsistent overall verdict',()=>{
  const t=task(),observed=['App/Engine.cs','App/Other.cs']
  const result=()=>({verdict:'pass',criteria:[{id:'review',verdict:'pass',detail:'Observed behavior',paths:['App/Engine.cs']}]})
  assert.equal(semanticVerdictError(t,result(),observed),null)
  for(const mutate of [
    x=>x.criteria=null,x=>x.criteria=[],x=>x.criteria[0].id='tests',
    x=>x.criteria.push({...x.criteria[0]}),x=>x.criteria[0].verdict='maybe',
    x=>x.criteria[0].detail=' ',x=>x.criteria[0].paths=[],
    x=>x.criteria[0].paths=['App/Other.cs'],x=>x.criteria[0].paths.push('Unobserved.cs'),
    x=>x.verdict='blocked',x=>x.criteria[0].verdict='rework',x=>x.criteria[0].verdict='blocked'
  ]){
    const r=result();mutate(r);assert.match(semanticVerdictError(t,r,observed),/semantic verdict contract/)
  }
  assert.match(semanticVerdictError(t,result(),undefined),/observed file evidence/)
  for(const verdict of ['rework','blocked']){
    const r=result();r.verdict=verdict;r.criteria[0].verdict=verdict
    assert.equal(semanticVerdictError(t,r,observed),null)
  }
})

const counts=(passed,failed,skipped=0)=>({passed,failed,skipped,total:passed+failed+skipped})
for(const [exitCode,trx,expected] of [
  [0,counts(1,0),'test_pass'],[1,counts(0,1),'test_failure'],
  [0,counts(0,1),'infra_failure'],[1,counts(1,0),'infra_failure'],
  [0,counts(0,0),'not_discovered'],[0,counts(0,0,1),'not_discovered'],
  [0,counts(1,0,1),'infra_failure'],[1,counts(0,1,1),'infra_failure'],
  [null,counts(1,0),'infra_failure'],[126,counts(0,1),'infra_failure'],
  [127,counts(0,1),'infra_failure'],[0,undefined,'infra_failure']
]){
  test('runner result classification '+JSON.stringify([exitCode,trx,expected]),()=>{
    assert.equal(classifyTest({exitCode},trx),expected)
  })
}
for(const [flags,expected] of [
  [{aborted:true,timedOut:true},'cancelled'],[{timedOut:true},'timed_out'],
  [{signal:'SIGTERM'},'crashed'],[{sandbox:{denied:true}},'infra_failure'],
  [{sandbox:{runnerFailed:true}},'infra_failure'],[{stderr:{text:'CommandNotFoundException'}},'infra_failure']
]){
  test('runner infrastructure veto '+JSON.stringify(flags),()=>{
    for(const [exitCode,trx] of [[0,counts(1,0)],[1,counts(0,1)]])
      assert.equal(classifyTest({exitCode,...flags},trx),expected)
  })
}

test('TRX rejects unsafe XML, missing definitions and every incomplete counter',()=>{
  const parser=createTrxParser(xml)
  const raw='<TestRun><TestDefinitions><UnitTest id="a" storage="/repo/Tests.dll"><TestMethod className="N.T" name="Case" adapterTypeName="executor://fixture"/></UnitTest></TestDefinitions><Results><UnitTestResult testId="a" testName="Case" outcome="Passed"/></Results><ResultSummary outcome="Completed"><Counters total="1" executed="1" passed="1" failed="0"/></ResultSummary></TestRun>'
  assert.equal(summarizeTrx([parser(raw)],{requireIdentity:true}).passed,1)
  for(const invalid of ['<!DOCTYPE x>'+raw,'<!ENTITY x "x">'+raw,'<TestRun>','<TestRun><a></TestRun>'])assert.throws(()=>parser(invalid),/invalid or unsafe/)
  for(const name of ['error','timeout','aborted','inconclusive','passedButRunAborted','notRunnable','disconnected','inProgress','pending']){
    const doc=parser(raw);doc.TestRun.ResultSummary.Counters['@_'+name]='1'
    assert.throws(()=>summarizeTrx([doc],{requireIdentity:true}),/infrastructure\/incomplete/)
  }
  for(const field of ['@_id','@_storage','TestMethod']){
    const doc=parser(raw);delete doc.TestRun.TestDefinitions.UnitTest[field]
    assert.throws(()=>summarizeTrx([doc],{requireIdentity:true}),/lacks exact/)
  }
  assert.throws(()=>summarizeTrx([parser(raw),parser(raw)],{requireIdentity:true}),/ambiguous duplicate/)
  for(const bad of ['-1','1.2','abc','Infinity']){
    const doc=parser(raw);doc.TestRun.ResultSummary.Counters['@_total']=bad
    assert.throws(()=>summarizeTrx([doc],{requireIdentity:true}))
  }
})

test('project inventory vetoes foreign storage, missing frameworks, empty rows and unknown frameworks',()=>{
  const a='/repo/net8.0/Tests.dll',b='/repo/net10.0/Tests.dll'
  const project={targets:[{source:a,framework:'net8.0'},{source:b,framework:'net10.0'}],inputs:['Tests/Tests.cs']}
  const row=source=>({source,name:'Case',method:'N.T.Case',adapter:'executor://fixture',outcome:'Passed'})
  const bind=results=>bindTrxToProject({results},project,p=>p)
  assert.equal(bind([row(a),row(b)]).results.length,2)
  assert.throws(()=>bind([]),/missing executed tests/)
  assert.throws(()=>bind([row(a),{...row(b),outcome:'Skipped'}]),/missing executed tests/)
  assert.throws(()=>bind([row(a),{...row(b),source:undefined}]),/missing binary source/)
  assert.throws(()=>bind([row(a),{...row(b),storage:a}]),/conflicting/)
  for(const tfms of ['net10.0;','net10.0;net10.0','net10.0;bad value',Array.from({length:17},(_,i)=>'net'+i).join(';')])
    assert.throws(()=>evaluatedFrameworks({Properties:{TargetFramework:'',TargetFrameworks:tfms}}),/unsupported or ambiguous/)
  assert.throws(()=>evaluatedFrameworks({Properties:{TargetFramework:'net10.0'}}),/missing/)
})

test('cached checks require exact criterion, policy, fresh fingerprint and matching outcomes',()=>{
  const criterion={kind:'test',id:'tests',target:'Tests.csproj'},fp={available:true,tree:'tree'}
  const receipt={criterion:JSON.stringify(criterion),policyMode:'workspace-write',value:{kind:'test',outcome:'pass',classifier:'test_pass',fingerprint:fp}}
  const reuse=(r=receipt,c=criterion,mode='workspace-write',before=fp,aborted=false)=>reusableCheck(r,c,mode,before,(a,b)=>a.tree===b.tree?'same':'different',{aborted})
  assert.equal(reuse().reused,true)
  assert.equal(reuse(undefined,criterion,'full-access'),undefined)
  assert.equal(reuse(receipt,{...criterion,id:'other'}),undefined)
  assert.equal(reuse(receipt,criterion,'workspace-write',{...fp,tree:'changed'}),undefined)
  assert.equal(reuse(receipt,criterion,'workspace-write',fp,true),undefined)
  for(const value of [undefined,{...receipt.value,fingerprint:null},{...receipt.value,fingerprint:{available:true,tree:''}},{...receipt.value,kind:'build'},{...receipt.value,outcome:'unverified'},{...receipt.value,classifier:'test_failure'}])
    assert.equal(reuse({...receipt,value}),undefined)
})
