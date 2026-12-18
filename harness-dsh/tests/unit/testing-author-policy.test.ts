import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {hashFiles} from '../../src/dotnet/discovery/workspace-paths.ts'
import {registerEngineeringTools} from '../../src/core/orchestration/engineering-tools.ts'
import {createAuthorOutputGuard} from '../../src/core/orchestration/author-self-check.ts'
import {testingQualityPreflight,testingQualityRecovery,testingCompilationObservation,recordTestingAudit} from '../../src/core/testing/testing-author-policy.ts'
import {inspectTestSource} from '../../src/core/testing/test-quality.ts'
import {authorTestingSchema} from '../../src/core/orchestration/lifecycle.ts'
import {createAgentActivation} from '../../src/core/orchestration/agent-activation.ts'
import {createActivationRecovery} from '../../src/core/orchestration/activation-recovery.ts'
import {createRecoveryPolicy,recoveryDefaults} from '../../src/core/recovery/recovery-policy.ts'
import {canExpandTesting} from '../../src/core/orchestration/role-policy.ts'
import {rolePrompt} from '../../src/core/orchestration/role-prompts.ts'
import {buildActivationPrompt} from '../../src/core/orchestration/activation-prompt.ts'

test('Testing output has only disposition and detail',()=>{
  assert.deepEqual(Object.keys(authorTestingSchema.properties),['verdict','detail'])
  assert.deepEqual(authorTestingSchema.required,['verdict','detail'])
  assert.equal(authorTestingSchema.additionalProperties,false)
})
test('early quality blocks invalid tests without spending runner budget',()=>{
  let inspected=0
  const inspect=()=>{inspected++;return [{path:'Tests.cs',line:3,kind:'broad-exception'}]}
  assert.equal(testingQualityPreflight({role:'coding',inspect}),null)
  assert.equal(testingQualityPreflight({role:'testing',baselineCompileRepair:true,inspect}),null)
  assert.equal(inspected,0)
  const result=testingQualityPreflight({role:'testing',inspect})
  assert.equal(result.outcome,'not-run')
  assert.equal(result.qualityIssues[0].kind,'broad-exception')
  assert.equal(testingQualityPreflight({role:'testing',inspect:()=>[]}),null)
})
test('role prompts preserve outcomes and boundaries without framework tutorials',()=>{
  for(const mode of [undefined,'RED','RED-repair']){
    const prompt=rolePrompt('testing',mode)
    assert.match(prompt,/minimal, correct tests/)
    assert.match(prompt,/do not modify production/)
    assert.match(prompt,/public/)
    assert.doesNotMatch(prompt,/TestCaseSource|Assembly\.Location|Cartesian|Console\.Write|csproj first/)
  }
  assert.match(rolePrompt('testing','RED'),/NotImplementedException or genuine FluentAssertions failures/)
  assert.match(rolePrompt('planning'),/No algorithms, test design, edits or builds/)
  assert.match(rolePrompt('planning'),/harness_validate_plan/)
  assert.match(rolePrompt('verification','test-coverage'),/violating implementation/)
  assert.match(rolePrompt('verification','plan-coverage'),/testability/)
  for(const [role,mode] of [['verification','test-coverage'],['reviewing'],['refactoring'],['coding','repair']]){
    assert.doesNotMatch(rolePrompt(role,mode),/Console\.Write|Cartesian|TestCaseSource|SOLID|Assembly\.Location/)
  }
  assert.equal(testingCompilationObservation({classifier:'compile_failure'}),false)
  assert.equal(testingCompilationObservation({classifier:'test_failure',results:[{}]}),true)
  assert.equal(testingCompilationObservation({classifier:'infra_failure'}),null)
})
test('quality catches invalid attributes, broad exception and unsafe console helper',()=>{
  const src='using NUnit.Framework;\n[TestCase(1.5m)]\npublic void Evaluate(decimal x) { act.Should().Throw<Exception>(); }\n'+
    '[Test]\npublic void PrintsErrorMessage() { var result=Run(); result.StandardOutput.Should().NotBeNullOrWhiteSpace(); }\n'+
    'private static (int ExitCode,string StandardOutput) Run(){ var path=typeof(App).Assembly.Location; var info=new ProcessStartInfo { FileName=path }; \n process.WaitForExit(30000);\n return (process.ExitCode, output); }\n'
  const kinds=inspectTestSource('Tests.cs',src,{testFramework:'nunit',objective:'Print an error'}).map(x=>x.kind)
  for(const kind of ['nunit-decimal-attribute','broad-exception','missing-observable-error','managed-assembly-process','ignored-process-timeout'])assert.ok(kinds.includes(kind),kind)
  const correct='using NUnit.Framework;\n[TestCase("1m")]\npublic void Parse(string x) { act.Should().ThrowExactly<FormatException>(); }\n'
  assert.deepEqual(inspectTestSource('Tests.cs',correct,{testFramework:'nunit'}),[])
})

test('first audit metric distinguishes true first-pass acceptance from protocol and quality repair',()=>{
  const first=recordTestingAudit(undefined,{accepted:false,attempts:1,verdict:'rework'})
  const later=recordTestingAudit(first,{accepted:true,attempts:1,verdict:'pass'})
  assert.equal(later.firstAuditAccepted,false)
  assert.equal(later.lastAuditAccepted,true)
  assert.equal(later.audits,2)
  assert.equal(later.protocolAttempts,2)
  assert.equal(recordTestingAudit(undefined,{accepted:true,attempts:2,verdict:'pass'}).firstAuditAccepted,false)
  assert.equal(recordTestingAudit(undefined,{accepted:true,attempts:1,verdict:'pass'}).firstAuditAccepted,true)
})


test('interrupted Testing re-inspects qualified sources and resumes the actual quality repair',async()=>{
  const path='Tests/ProgramInteractionTests.cs'
  const task={id:'task-5',testFiles:[path,'Tests/OtherTests.cs'],codingFiles:['App/Program.cs'],criteria:[{id:'build',kind:'build'},{id:'test',kind:'test'}]}
  const state={task,registrationRequired:true,registrationBaseline:{comparable:true}}
  const bad='using NUnit.Framework;\n[Test] public void Result(){ var output = Run(); output.Should().Contain("42"); }\n'
  let current=bad,inspections=0,digest='before',locks=0,activations=0
  const quality=[{path,line:2,kind:'numeric-substring',detail:'Compare the numeric value, not a substring.'}]
  const signal=new AbortController().signal
  const run={id:'quality-recovery-regression',signal,checks:new Set(),book:{drain:async()=>{}},recovery:createRecoveryPolicy({}, {signal}),authorTestQuality:()=>{inspections++;return current===bad?quality:[]}}
  const host={testSourceDigest:()=>digest,async spawnOnce(role,actual,extra,schema,attemptSignal,onUsage){
    assert.equal(role,'testing')
    assert.equal(actual,state)
    activations++
    onUsage({inputTokens:10,outputTokens:10,cacheReadTokens:0})
    if(activations===1){
      const e=Error('testing failed: max-tokens: output-token budget exhausted')
      e.agentStop='max-tokens';e.qualityCriterion='build';throw e
    }
    assert.equal(extra.mode,'RED')
    assert.equal(extra.registerTesting,false)
    assert.equal(extra.task,task)
    const repair=extra.agentRecovery.qualityRepair
    assert.deepEqual(repair.qualityIssues,quality)
    assert.deepEqual(repair.paths,[path])
    assert.equal(repair.criterionId,'build')
    assert.match(extra.agentRecovery.instruction,/edit immediately/)
    // A duplicate preflight on unchanged inputs uses the retained rejection.
    const blocked=testingQualityPreflight({role:'testing',recovered:repair,currentDigest:digest,inspect:()=>{throw Error('duplicate quality inspection')}})
    assert.equal(blocked.outcome,'not-run')
    assert.deepEqual(blocked.qualityIssues,quality)
    current='corrected';digest='after'
    assert.equal(testingQualityPreflight({role:'testing',recovered:repair,currentDigest:digest,inspect:()=>run.authorTestQuality(state)}),null)
    return {structured:{verdict:'pass',detail:'author checks ready for independent RED'}}
  }}
  const spawn=createActivationRecovery({run,host,recoveryConfig:recoveryDefaults,lock:{assertOwned(){locks++}},tdd:{},log(){}})
  const result=await spawn('testing',state,{mode:'RED',task:{id:'task-5',testFiles:[]},registerTesting:true},null,signal)
  assert.equal(result.structured.verdict,'pass')
  assert.equal(activations,2)
  assert.equal(inspections,2)
  assert.equal(locks,1)
})
test('quality recovery never widens scope or qualifies stale, frozen or unregistered sources',()=>{
  const state={task:{id:'task-5',testFiles:['Tests/Test.cs'],criteria:[{id:'build',kind:'build'}]},registrationRequired:true,registrationBaseline:{comparable:true}}
  const finding={path:'Tests/Test.cs',kind:'assertion-in-test-helper',line:9}
  const inspect=()=>[finding]
  const recovery=testingQualityRecovery({state,mode:'RED',inspect,digest:()=> 'current'})
  assert.deepEqual(recovery.paths,['Tests/Test.cs'])
  assert.equal(recovery.digest,'current')
  assert.equal(testingQualityRecovery({state,mode:'RED',inspect:()=>[]}),null)
  assert.equal(testingQualityRecovery({state,mode:'RED',inspect:()=>[{...finding,path:'App/Program.cs'}]}),null)
  for(const candidate of [{...state,architecturePending:{}},{...state,red:{valid:true}},{...state,satisfied:{kind:'already-satisfied'}},{...state,registrationBaseline:null}]){
    assert.equal(testingQualityRecovery({state:candidate,mode:'RED',inspect:()=>{throw Error('unsafe inspection')}}),null)
  }
  assert.equal(testingQualityRecovery({state,mode:'RED-repair',inspect}),null)
  assert.equal(canExpandTesting({role:'testing',mode:'RED',state,focusedRepair:true}),false)
})


test('quality recovery activation limits writes and supplies fresh findings without unrelated discovery',async()=>{
  const path='Tests/ProgramInteractionTests.cs',other='Tests/OtherTests.cs'
  const task={id:'task-5',objective:'Console interaction',codingFiles:['App/Program.cs'],testFiles:[path,other],criteria:[{id:'build',kind:'build',target:'App/App.csproj'},{id:'test',kind:'test',target:'Tests/Tests.csproj'}],requirements:[{id:'R1',kind:'behavior',description:'Print the result'}],sharedFiles:[]}
  const state={task,registrationRequired:true,registrationBaseline:{comparable:true}}
  const assignments=new Map(),signal=new AbortController().signal
  let captured
  const run={id:'focused-quality-activation',signal,approvedControls:new Set(),planningReferences:['Unrelated.csproj'],projectPaths:['Unrelated.csproj'],testProjects:[],discoveredFacts:[],book:{lib:{s:{compareFingerprints:()=>true}}}}
  const runtime={async reasoningEffort(_parent,effort){assert.equal(effort,'high');return 'high'},async startAgent(request){
    captured=request
    const a=assignments.get(request.childId)
    assert.equal(a.focusedRepair,true)
    assert.deepEqual(a.writablePaths,[path])
    assert.equal(canExpandTesting(a),false)
    assert.equal(a.qualityRecovery.criterionId,'build')
    return {childId:request.childId,result:Promise.resolve({stopReason:'completed',structured:{verdict:'blocked',detail:'test-only transport fixture'}}),dispose:async()=>{}}
  },getAgent:()=>({}),agentEvents:()=>[]}
  const activate=createAgentActivation({runtime,run,host:{},root:process.cwd(),parent:{},request:'implement calculator',fresh:()=>({available:true,tree:'snapshot'}),assertUnchanged(){},redDiagnostics:new Map(),agentTextLimit:131072,assignments,outputLimits:{testing:16384},presets:{},subagentReasoningEffort:'high',tdd:{apiFacts:()=>[],friendFacts:()=>[]},confirmedConventions:()=>[],controlConventions:()=>[],existingTestHints:()=>[],extensionFindings:()=>[],rememberConventions(){},checkMembership(){},authorTestingResult:(_a,out)=>({structured:out})})
  const qualityRepair={qualityIssues:[{path,kind:'numeric-substring',line:27}],omitted:0,paths:[path],criterionId:'build',digest:'private-source-digest'}
  const result=await activate('testing',state,{mode:'RED',task,agentRecovery:{reason:'agent-no-progress',diagnostic:'Testing quality preflight repeated without progress',qualityRepair}},null,signal,()=>{})
  assert.equal(result.structured.verdict,'blocked')
  assert.equal(assignments.size,0)
  assert.equal(captured.reasoningEffort,'high')
  assert.match(captured.prompt,/apply the minimal edit/)
  assert.match(captured.prompt,/numeric-substring/)
  assert.doesNotMatch(captured.prompt,/Unrelated\.csproj|private-source-digest/)
})


test('controlled check returns a retained quality rejection without running compiler or test, even after an agent restart',async()=>{
  const root=mkdtempSync(join(tmpdir(),'harness-quality-retry-'))
  try{
    const path='Tests/ProgramInteractionTests.cs'
    mkdirSync(join(root,'Tests'))
    writeFileSync(join(root,path),'[Test] public void Result(){ var output=Run(); output.Should().Contain("42"); }')
    const digest=hashFiles(root,[path]),signal=new AbortController().signal
    const issue={path,line:1,kind:'numeric-substring'}
    const a={role:'testing',mode:'RED',state:{task:{id:'task-5',testFiles:[path],codingFiles:[],criteria:[{id:'build',kind:'build'}]}},run:{signal,authorTestQuality(){throw Error('must use retained rejection')}},attemptSignal:signal,qualityRecovery:{digest,qualityIssues:[issue],omitted:0},qualityPreflightGuard:createAuthorOutputGuard({sameLimit:3,totalLimit:8}),authorRevision:0,authorChecks:new Map(),testingMetrics:{qualityBlocks:0}}
    const tools=new Map(),stops=[]
    registerEngineeringTools({runtime:{registerTool(tool){tools.set(tool.name,tool)}},assignment:()=>a,stopAuthor:(_a,reason)=>stops.push(reason),referenceIssues:()=>[],autoRegisterShared(){},checkMembership(){},root,controlledCheck(){throw Error('compiler must not run')}})
    for(let i=0;i<3;i++){
      const args={criterion_id:'build'}
      const result=JSON.parse(await tools.get('harness_run_check').execute(args,{agent:{id:'retry'},signal,arguments:args,callId:String(i)}))
      assert.equal(result.classifier,'test_quality_failure')
      assert.deepEqual(result.qualityIssues,[issue])
    }
    assert.equal(a.lastQualityCriterion,'build')
    assert.equal(a.qualityPreflightExhausted,true)
    assert.equal(stops.length,1)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('interrupted registered Testing continues from actual criteria and last observed failure',async()=>{
 const task={id:'task-5',testFiles:['Tests/Test.cs'],codingFiles:['App/Program.cs'],criteria:[{id:'build',kind:'build'},{id:'test',kind:'test'}]}
 const state={task,registrationRequired:true,registrationBaseline:{comparable:true}}
 const signal=new AbortController().signal
 const compileErrors=[{code:'CS0122',path:'Tests/Test.cs',line:2,message:'inaccessible member'}]
 const run={id:'registered-recovery',signal,checks:new Set(),book:{drain:async()=>{}},recovery:createRecoveryPolicy({}, {signal}),authorTestQuality:()=>[]}
 let calls=0
 const host={async spawnOnce(role,actual,extra,schema,attemptSignal,onUsage){
   calls++
   onUsage({inputTokens:1,outputTokens:1,cacheReadTokens:0})
   if(calls===1){
     state.lastTestingCheck={criterionId:'test',kind:'test',outcome:'fail',classifier:'compile_failure',summary:'Actual compiler failure',compileErrors}
     const e=Error('output-token budget exhausted');e.agentStop='max-tokens';throw e
   }
   assert.equal(extra.task,task)
   assert.equal(extra.registerTesting,false)
   assert.equal(extra.agentRecovery.completed.testingScopeRegistered,true)
   assert.equal(extra.agentRecovery.lastCheck.criterionId,'test')
   assert.deepEqual(extra.agentRecovery.lastCheck.compileErrors,compileErrors)
   assert.match(extra.agentRecovery.instruction,/Do not repeat registration/)
   return {structured:{verdict:'pass',detail:'Resume existing work'}}
 }}
 const spawn=createActivationRecovery({run,host,recoveryConfig:recoveryDefaults,lock:{assertOwned(){}},tdd:{},log(){}})
 const result=await spawn('testing',state,{mode:'RED',registerTesting:true,task:{id:task.id,testFiles:[]}},null,signal)
 assert.equal(result.structured.verdict,'pass')
 assert.equal(calls,2)
})

test('Testing registration has no provisional check contract and recovery supplies only current scoped sources',t=>{
 const root=mkdtempSync(join(tmpdir(),'testing-contract-'))
 t.after(()=>rmSync(root,{recursive:true,force:true}))
 for(const dir of ['App','Tests','Other'])mkdirSync(join(root,dir))
 const app='App/App.csproj',testProject='Tests/Tests.csproj',source='Tests/Test.cs',unrelated='Other/Other.csproj'
 for(const path of [app,testProject,unrelated])writeFileSync(join(root,path),'<Project/>')
 writeFileSync(join(root,source),'old source')
 const requirement={id:'R1',quote:'Implement',description:'current required behavior',kind:'behavior'}
 const task={id:'task-1',objective:'Implement',tdd:true,codingFiles:['App/Program.cs'],testFiles:[],requirements:[requirement],criteria:[{id:'build',kind:'build',target:app}]}
 const state={task,architecturePending:{...task,testRoots:['Tests']},registrationRequired:true}
 const run={planningReferences:[app,testProject,unrelated],projectPaths:[app,testProject,unrelated],testProjects:[testProject],discoveredFacts:[],approvedControls:new Set(),architectureTasks:[task,{id:'task-2',objective:'Later',codingFiles:['App/Later.cs'],requirements:[{description:'future detailed requirement'}]}],readAuthorSource:p=>readFileSync(join(root,p),'utf8')}
 let discoveryCalls=0
 const params={role:'testing',state,extra:{mode:'RED',task,registerTesting:true},run,root,request:'Implement',a:{role:'testing',mode:'RED',state},reusable:[],tdd:{apiFacts:()=>[],friendFacts:()=>[]},confirmedConventions:filter=>[app,testProject,unrelated].filter(filter).map(path=>({path})),controlConventions:paths=>paths.map(path=>({path})),existingTestHints:()=>{discoveryCalls++;return [{project:testProject,sources:[source]}]},extensionFindings:()=>[]}
 const payload=p=>JSON.parse(p.split('\n').at(-1))
 const first=payload(buildActivationPrompt(params))
 assert.equal(first.task.criteria,undefined)
 assert.equal(first.task.nonExecutableCriteria,undefined)
 assert.deepEqual(first.registrationChecks.productionBuilds,[app])
 assert.equal(first.registrationChecks.addsTestCriterion,true)
 assert.deepEqual(first.task.requirements,[requirement])
 assert.deepEqual(first.referencePaths,[app,testProject])
 assert.deepEqual(first.confirmedProjectConventions.map(f=>f.path).sort(),[app,testProject])
 assert.equal(first.remainingArchitecture[0].requirements,undefined)
 state.architecturePending=undefined
 state.registrationBaseline={comparable:true}
 state.task={...task,testFiles:[source],criteria:[...task.criteria,{id:'test',kind:'test',target:testProject}]}
 writeFileSync(join(root,source),'fresh source')
 const resumed=payload(buildActivationPrompt({...params,extra:{mode:'RED',task:state.task,registerTesting:false,agentRecovery:{reason:'max-tokens'}}}))
 assert.equal(resumed.registeredScope,true)
 assert.deepEqual(resumed.task.criteria,state.task.criteria)
 assert.deepEqual(resumed.currentAuthorSources,[{path:source,source:'fresh source'}])
 assert.equal(resumed.registrationChecks,undefined)
 assert.equal(discoveryCalls,1)
})
