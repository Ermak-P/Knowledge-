import { copyOfflineDotnetFixture } from '../fixtures/offline-dotnet.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { setTimeout } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Subagents from '@deepseek-ai/dsh-subagent'
import * as spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as fsTools from '@deepseek-ai/dsh-tool-fs'
import LocalBash from '@deepseek-ai/dsh-bash-local'
import LocalPowerShell from '@deepseek-ai/dsh-pwsh-local'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as mcp from '@deepseek-ai/dsh-mcp-client'
import * as stalegreen from 'stalegreen'
import * as xml from 'fast-xml-parser'
import { createWorkspaceFingerprint, createTrxParser, summarizeTrx } from '../../src/dotnet/index.ts'
import { createScope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { restrictReadOnlyTools, rolePrompt } from '../../src/engineering.ts'
import {dependentOrderRequest,orderSolution,orderTasks,prepareDependentOrder} from '../fixtures/dependent-order.ts'
import {nunitVersions,nunitOfflineSettings,initializeNunitFixture} from '../fixtures/nunit-offline.ts'
import {fixtureSolutionMembers} from '../fixtures/solution-members.ts'
import {handoffJournal} from '../../src/core/ui/handoff-state.ts'
import {recoverOriginalRequest} from '../../src/core/orchestration/resume-contract.ts'

const definitions=(ctx,agent?)=>(ctx.tools.getAll??ctx.tools.definitions).call(ctx.tools,agent)
const fileTask=(path,quote,expected)=>({objective:'Write '+path,codingFiles:[path],testRoots:[],sharedFiles:[],requirements:[{quote,expected,kind:'structural'}]})
const pass={verdict:'pass',detail:'checked'}
const source='App/Calculator.cs'
const output=(args)=>['structured_output',args]
// Script the public protocol directly. Planning and Testing own distinct inputs.
const planningSteps=(tasks,scopes=[])=>[['harness_validate_plan',{tasks},scopes],output({planId:'p1'})]
const scopeSelection=(testFiles,testTarget,buildTargets,testFramework)=>({verdict:'pass',detail:'Selected concrete fixture inputs',testFiles,testTarget,buildTargets,...(testFramework?{testFramework}:{})})

class Script extends LlmAdapter {
  requests=0
  constructor(steps,supportsReasoning=true){super();this.steps=steps;this.supportsReasoning=supportsReasoning}
  async resolveModel(provider,id){return {provider,id,name:id,...(this.supportsReasoning?{reasoning:{efforts:[{id:'off',name:'Off'},{id:'low',name:'Low'}]}}:{})}}
  async *stream(options){
    this.requests++
    this.inspectRequest?.(options)
    if(!this.supportsReasoning)assert.equal(options.reasoningEffort,undefined,'undeclared effort must not be sent to local routes')
    const scopeTool='harness_register_testing_scope'
    const scopeCalls=new Set(options.messages.filter(message=>message.role==='assistant').flatMap(message=>message.content.filter(block=>block.type==='tool-call'&&block.name===scopeTool).map(block=>block.id)))
    const registering=scopeCalls.size===0&&this.preparationQueue?.length>0&&options.tools?.some(tool=>tool.name===scopeTool)
    const step=registering?[scopeTool,this.preparationQueue.shift()]:this.steps.shift()
    if(step?.[0]==='harness_validate_plan'&&step[2])this.preparationQueue=[...step[2]]
    if(!step)throw Error('Unexpected generation after scripted turn')
    const [name,args]=step
    if(typeof name==='function'){await name(options);return}
    if(name){
      if(name==='mcp__knowledge__knowledge_get_claim')assert.ok(!options.tools.some(tool=>tool.name===name),'unapproved MCP tool must be hidden')
      else assert.ok(options.tools.some(tool=>tool.name===name),'missing advertised tool '+name)
      yield {type:'block-start',index:0,blockType:'tool-call'}
      yield {type:'block-end',index:0,block:{type:'tool-call',id:'call-'+this.requests,name,arguments:JSON.stringify(args)}}
      yield {type:'finish',reason:{kind:'tool-calls'}}
    }else{
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'block-end',index:0,block:{type:'text',text:'done'}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
}

async function mountRuntime(ctx,tmp){
  await mountAgentLoopTestDependencies(ctx,{workingDirectory:true})
  const harness=await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(LocalSubprocess)
  if(process.platform==='win32')await ctx.plugin(LocalPowerShell,process.env.DSH_ACCEPTANCE_PWSH_PATH?{pwshPath:process.env.DSH_ACCEPTANCE_PWSH_PATH}:undefined)
  else await ctx.plugin(LocalBash)
  await ctx.plugin(persistence,{root:join(tmp,'sessions')})
  await ctx.plugin(Subagents)
  await ctx.plugin(spawn,{providerName:'spawn'})
  await ctx.plugin(fsTools)
  return harness
}

test('qualification: five dependent order tasks complete native RED, GREEN and ordered final repair', {
  timeout:1200000,skip:process.env.DSH_DOTNET_ACCEPTANCE!=='1'
},async t=>{
  const tmp=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-orders-')))
  const root=join(tmp,'workspace'),evidence=process.env.DSH_QUALIFICATION_EVIDENCE?mkdtempSync(join(process.env.DSH_QUALIFICATION_EVIDENCE,'dependent-orders-')):join(tmp,'evidence')
  mkdirSync(root);if(!process.env.DSH_QUALIFICATION_EVIDENCE)mkdirSync(evidence)
  const ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(tmp,{recursive:true,force:true})}})
  prepareDependentOrder(root)
  const initialMembers=fixtureSolutionMembers(orderSolution,readFileSync(join(root,orderSolution),'utf8'))
  const harness=await mountRuntime(ctx,tmp)
  const write=(file_path,content)=>['write',{file_path,content}]
  const read=file_path=>['read',{file_path}]
  const check=criterion_id=>['harness_run_check',{criterion_id}]
  const plan=orderTasks.map(task=>({
    objective:task.requirement,requirements:[{quote:task.requirement,expected:task.requirement,kind:'behavior'}],
    codingFiles:[task.production,task.source],testRoots:[task.testTarget.split('/')[0]],sharedFiles:[orderSolution]
  }))
  const scopes=orderTasks.map(task=>scopeSelection([task.testTarget,task.testSource],task.testTarget,[task.production],'nunit'))
  const [first,pricing,,,fifth]=orderTasks
  // The initial Pricing implementation accidentally relies on the record's
  // default display format. Changing that format must route back to Pricing
  // before Harness can safely launch the next queued console repair.
  const fragilePricing=pricing.implementation.replace('order.Quantity >= 3','order.Quantity >= 3 && order.ToString().Contains("Quantity", System.StringComparison.Ordinal)')
  const implementation=(task,source=task.implementation)=>[write(task.source,source),check('build'),check('test'),output(pass)]
  const diagnose=(task,detail)=>[read(task.source),read(task.testSource),output({
    classification:'production-defect',detail,locations:[{path:task.source,line:4},{path:task.testSource,line:6}]
  })]
  const workflow=orderTasks.flatMap((task,i)=>[
    write(task.production,task.productionProject),write(task.source,task.stub),check('build'),output(pass),
    write(task.testTarget,task.testProject),write(task.testSource,task.tests),
    ...i===1?[write(orderTasks[0].testSource,'forbidden test modification'),write(orderSolution,'forbidden solution edit')]:[],
    check('build'),check('test'),output(pass),
    read(task.source),read(task.testSource),output(pass),
    ...i===1?[write(task.source,'not valid C#'),check('build'),output({verdict:'rework',detail:'Fix the compiler diagnostic in Pricing.'})]:[],
    ...i===2?[
      write(task.source,task.implementation.replace(/=> .*;/,'=> true;')),check('build'),check('test'),
      output({verdict:'rework',detail:'The over-limit case unexpectedly passed validation.'}),
      ...diagnose(task,'Validation accepts the over-limit order because the submitted implementation always returns true.')
    ]:[],
    ...implementation(task,task===pricing?fragilePricing:task.implementation),
    read(task.source),output({...pass,detail:'Inspected the assigned production source. No justified refactoring change.'})
  ])
  const catalogRepair=first.implementation.replace(/\n}\n$/,'\n    public override string ToString() => DisplayName();\n}\n')
  const script=new Script([
    ['harness_run',{}],...planningSteps(plan,scopes),output(pass),...workflow,
    output({verdict:'rework',detail:'Correct the catalog display and command handoffs',issues:[{taskId:fifth.id,detail:'Clarify console handling'},{taskId:first.id,detail:'Use the normalized display name for the order string'}]}),
    ...implementation(first,catalogRepair),
    ...diagnose(pricing,'Pricing incorrectly binds the discount to the order display string instead of quantity.'),...implementation(pricing),
    ...implementation(fifth,fifth.implementation+'\n// Reviewed console handoff.\n'),
    read(orderSolution),...orderTasks.flatMap(task=>[read(task.production),read(task.source),read(task.testTarget),read(task.testSource)]),
    output({...pass,issues:[]})
  ])
  ctx.llm.registerAdapter(['script'],script)
  const result=[],denied=[],failedChecks=[]
  ctx.on('tools/result',(exec,value)=>{
    if(exec.name==='harness_run')result.push(value)
    if(exec.name==='write'&&String(exec.arguments?.content).startsWith('forbidden'))denied.push(value)
    if(exec.name==='harness_run_check'&&typeof value.value==='string'){
      const check=JSON.parse(value.value)
      if(check.outcome==='fail')failedChecks.push(check)
    }
  })
  await ctx.plugin(Loader)
  await ctx.loader.create({name:new URL('../../src/engineering.ts',import.meta.url).href,config:{
    workspace:root,checkEvidenceDirectory:evidence,fingerprintStrategy:process.env.DSH_FINGERPRINT_STRATEGY??'auto',concludeRootTurn:false,
    presets:{planning:null,coding:null,testing:null,refactoring:null,verification:null,reviewing:null}
  }})
  await ctx.loader.await()
  const parent=await harness.create('dependent-order-root',{provider:'script',model:'script'},{cwd:root})
  parent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:dependentOrderRequest}]}))
  await parent.whenIdle()
  assert.equal(result.length,1)
  assert.equal(result[0].isError,false,JSON.stringify(result[0]))
  const finished=JSON.parse(result[0].value)
  assert.equal(finished.status,'completed',JSON.stringify(finished))
  assert.deepEqual(finished.tasks.map(task=>[task.id,task.redVerified,task.verification,task.review]),orderTasks.map(task=>[task.id,true,'pass','pass']))
  assert.deepEqual(finished.tasks.map(task=>task.attempts),[2,3,2,1,2])
  assert.equal(script.steps.length,0)
  assert.deepEqual(denied.map(result=>result.isError),[true,true])
  assert.ok(failedChecks.some(check=>[...(check.sdkDiagnostics??[]),...(check.compileErrors??[])].some(d=>/^CS\d+$/.test(d.code))),'missing actual task-2 compiler failure')
  const members=fixtureSolutionMembers(orderSolution,readFileSync(join(root,orderSolution),'utf8'))
  assert.deepEqual(members,[...initialMembers,...orderTasks.flatMap(task=>[task.production,task.testTarget])])
  for(const task of orderTasks)assert.equal(readFileSync(join(root,task.testSource),'utf8'),task.tests)
  const journal=handoffJournal.snapshot().runs.find(run=>run.workspace===root)
  assert.equal(journal.status,'completed')
  assert.deepEqual(journal.steps.filter(step=>step.stage==='coding-repair').map(step=>step.taskId),[pricing.id,orderTasks[2].id,first.id,pricing.id,fifth.id])
  assert.deepEqual(new Set(journal.acceptedTaskIds),new Set(orderTasks.map(task=>task.id)))
  const checks=readdirSync(evidence).flatMap(run=>readdirSync(join(evidence,run)).filter(check=>/^\d{4}$/.test(check)).map(check=>JSON.parse(readFileSync(join(evidence,run,check,'manifest.json'),'utf8'))))
  for(const task of orderTasks)for(const phase of ['test_failure','test_pass'])
    assert.ok(checks.some(check=>check.phase===phase&&check.criterion.target===task.testTarget&&check.entries.some(entry=>entry.name.endsWith('.trx'))),'missing raw '+phase+' TRX for '+task.id)
})

const sdkScenarios=['build repair','test repair','TDD RED GREEN and refactor','existing RED recovery','existing RED recovery with project discovery','blocking quality rejects a wrong oracle']
for(const scenario of ['first-attempt acceptance','native terminal conclusion','native conclusion preserves a blocked result','native conclusion with pending approval','planning metadata drift','local route without reasoning capability','review repair','read-only Knowledge MCP','Knowledge MCP protocol faults','Knowledge MCP disconnect','review refusal','repair limit','two tasks','verification cancellation','missing verification infrastructure','replaced check result','repeated tool errors','out-of-scope write',...sdkScenarios])test(
  'native Harness lifecycle with '+scenario,
  {timeout:180000,skip:scenario==='read-only Knowledge MCP'&&!process.env.DSH_KNOWLEDGE_PYTHON||
    sdkScenarios.includes(scenario)&&process.env.DSH_DOTNET_ACCEPTANCE!=='1'},
  async t=>{
  const repair=scenario==='review repair'
  const knowledge=scenario==='read-only Knowledge MCP'
  const knowledgeFaults=scenario==='Knowledge MCP protocol faults'||scenario==='Knowledge MCP disconnect'
  const disconnect=scenario==='Knowledge MCP disconnect'
  const faultTools=(disconnect?['disconnect']:['malformed','denied','timeout','timeout','disconnect']).map(name=>'mcp__knowledge__'+name)
  const dotnet=['build repair','test repair'].includes(scenario)
  const discoveredFacts=scenario==='existing RED recovery with project discovery'
  const recovery=scenario==='existing RED recovery'||discoveredFacts
  const repeatedErrors=scenario==='repeated tool errors',scopeViolation=scenario==='out-of-scope write'
  const wrongOracle=scenario==='blocking quality rejects a wrong oracle'
  const tdd=scenario==='TDD RED GREEN and refactor'||recovery||wrongOracle
  const testFile='ArithmeticTests/SumTests.cs'
  const limit=scenario==='repair limit'
  const concludeRootTurn=scenario.startsWith('native conclusion')||scenario==='native terminal conclusion'
  const awaitingApproval=scenario==='native conclusion with pending approval'
  const refusal=scenario==='review refusal'||scenario==='native conclusion preserves a blocked result'
  const planningDrift=scenario==='planning metadata drift'
  const replaced=scenario==='replaced check result'
  const two=scenario==='two tasks'
  const cancel=scenario==='verification cancellation'
  const unavailable=scenario==='missing verification infrastructure'||replaced
  const inVerification=Promise.withResolvers()
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'dsh-runtime-')))
  const root=join(tmp,'workspace')
  execFileSync('git',['init','-q',root])
  if(dotnet||tdd||unavailable)copyOfflineDotnetFixture(root)
  else writeFileSync(join(root,'.gitignore'),'bin/\nobj/\n')
  if(dotnet||tdd){
    // Authoring qualification uses NUnit; the independent SDK/TRX tests retain xUnit coverage.
    writeFileSync(join(root,testFile),'using AcceptanceFixture;\nusing NUnit.Framework;\npublic class SumTests\n{\n    [Test] public void AddsTwoNumbers() => Assert.That(Calculator.Sum(2, 3), Is.EqualTo(5));\n}\n')
    initializeNunitFixture(root,nunitOfflineSettings())
  }
  const good=dotnet||tdd?readFileSync(join(root,source),'utf8'):''
  if(recovery)writeFileSync(join(root,source),good.replace('left + right','throw new System.NotImplementedException()'))
  else if(tdd&&!wrongOracle)writeFileSync(join(root,source),good.replace('left + right','left == 10 && right == 5 ? throw new System.NotImplementedException() : left + right'))
  const bad=scenario==='build repair'?'not valid C#':good.replace('left + right','left - right')
  const ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(tmp,{recursive:true,force:true})}})
  const harness=await mountRuntime(ctx,tmp)
  const knowledgeTool='mcp__knowledge__knowledge_context'
  let databaseStatus
  const knowledgeRoot=join(tmp,'knowledge')
  if(knowledge){
    const python=process.env.DSH_KNOWLEDGE_PYTHON
    mkdirSync(knowledgeRoot)
    const cli=command=>execFileSync(python,['-m','knowledge.cli',command,'--root',knowledgeRoot],{encoding:'utf8'})
    cli('init')
    databaseStatus=()=>JSON.parse(cli('status'))
    await ctx.plugin(mcp,{transport:'stdio',serverName:'knowledge',command:python,
      args:['-m','knowledge.mcp','--root',knowledgeRoot],cwd:tmp,failOnStartupError:true,
      toolCallTimeoutMs:2000,reconnect:{enabled:false}})
    const discovered=definitions(ctx).map(tool=>tool.name).filter(name=>name.startsWith('mcp__knowledge__'))
    assert.ok(discovered.includes(knowledgeTool),discovered.join(', '))
    assert.ok(!discovered.some(name=>/submit|candidate/.test(name)))
  }
  if(knowledgeFaults){
    await ctx.plugin(mcp,{transport:'stdio',serverName:'knowledge',command:process.execPath,
      args:[fileURLToPath(new URL('../fixtures/mcp-fault-server.mjs',import.meta.url))],
      cwd:tmp,failOnStartupError:true,startupTimeoutMs:5000,toolCallTimeoutMs:60000,reconnect:{enabled:false}})
  }
  const before=databaseStatus?.()
  const request=recovery?'Fix App/App.csproj with the existing ArithmeticTests/ArithmeticTests.csproj suite':tdd?'Implement the special case where Calculator.Sum(10, 5) returns 16, preserving other sums':dotnet||unavailable?'Restore the existing calculator sum behavior':repair?'Write repaired to value.txt':two?'Write first to value.txt and second to other.txt':'Write first to value.txt'
  const task=fileTask('value.txt',two?'Write first to value.txt':request,repair?'value.txt contains repaired':'value.txt contains first')
  const alternate=fileTask('other.txt','second to other.txt','other.txt contains second')
  const buildTask={objective:'Implement the calculator',codingFiles:[source],testRoots:['ArithmeticTests'],sharedFiles:[],requirements:[{quote:request,expected:recovery?'Existing sum behavior passes':tdd?'Special case returns 16; other sums remain correct':'Existing sum behavior passes',kind:'behavior'}]}
  const codeFile=(file_path,content)=>['write',{file_path,content}]
  const readFile=file_path=>['read',{file_path}]
  const semantic=(path,verdict='pass',detail='Observed assigned source implements the requirement')=>[readFile(path),output({verdict,detail})]
  const original=[codeFile('value.txt','first'),output(pass),...semantic('value.txt')] 
  const tddTask=buildTask
  const unavailableTask={...buildTask,testRoots:['InfrastructureTests']}
  const selectedScope=unavailable?scopeSelection(['InfrastructureTests/InfrastructureTests.csproj','InfrastructureTests/Tests.cs'],'InfrastructureTests/InfrastructureTests.csproj',['App/App.csproj'],'nunit'):scopeSelection(tdd?[testFile]:[],'ArithmeticTests/ArithmeticTests.csproj',['App/App.csproj'],'nunit')
  const assertion=wrongOracle?'Assert.Throws<System.Exception>(() => Calculator.Sum(10, 5))':'Assert.That(Calculator.Sum(10, 5), Is.EqualTo(16))'
  const updatedTest=tdd?readFileSync(join(root,testFile),'utf8').replace(
    '\n}', '\n    [Test] public void AppliesSpecialCase() => '+assertion+';\n}'
  ):''
  const updatedCode=good.replace('left + right','left == 10 && right == 5 ? 16 : left + right')
  const refactored=updatedCode.replace('left == 10 && right == 5','(left, right) == (10, 5)')
  const workflow=awaitingApproval||planningDrift?[]:recovery?[
    readFile(testFile),['harness_run_check',{criterion_id:'build'}],['harness_run_check',{criterion_id:'test'}],output(pass),
    readFile(source),readFile(testFile),output(pass),
    readFile(source),codeFile(source,good),['harness_run_check',{criterion_id:'build'}],['harness_run_check',{criterion_id:'test'}],output(pass),
    readFile(source),output({...pass,detail:'No justified refactoring change'}),
    readFile(source),readFile(testFile),output({...pass,issues:[]}),
  ]:wrongOracle?[
    readFile(testFile),codeFile(testFile,updatedTest),['harness_run_check',{criterion_id:'build'}],['harness_run_check',{criterion_id:'test'}],output({verdict:'blocked',detail:'The exception oracle is defective; the required behavior is to return 16.'}),
  ]:tdd?[
    readFile(testFile),codeFile(testFile,updatedTest),
    ['harness_run_check',{criterion_id:'build'}],['harness_run_check',{criterion_id:'test'}],output(pass),
    readFile(source),readFile(testFile),output(pass),
    readFile(source),codeFile(source,updatedCode),['harness_run_check',{criterion_id:'build'}],['harness_run_check',{criterion_id:'test'}],output(pass),
    readFile(source),codeFile(source,refactored),output(pass),
    readFile(source),readFile(testFile),output({...pass,issues:[]}),
  ]:cancel?[
    codeFile('value.txt','first'),output(pass),
    [async ({signal})=>{inVerification.resolve();await setTimeout(30000,undefined,{signal})}],
  ]:unavailable?[
    output(pass),
    codeFile('InfrastructureTests/InfrastructureTests.csproj','<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><ProjectReference Include="../App/App.csproj" /><PackageReference Include="NUnit" Version="5.0.0" /></ItemGroup></Project>'),
    codeFile('InfrastructureTests/Tests.cs','using NUnit.Framework; namespace InfrastructureTests; public class Tests { [Test] public void Sum() { Assert.That(AcceptanceFixture.Calculator.Sum(10, 5), Is.EqualTo(15)); } }'),
    ['harness_run_check',{criterion_id:'build'}],...(replaced?[output(pass)]:[]),output({verdict:'blocked',detail:'Controlled build infrastructure unavailable'}),
  ]:dotnet?[
    readFile(source),codeFile(source,bad),output(pass),['harness_run_check',{criterion_id:'build'}],...(scenario==='test repair'?[['harness_run_check',{criterion_id:'test'}]]:[]),output({verdict:'rework',detail:'Build/test self-check failed; repair production'}),
    readFile(source),codeFile(source,good),output(pass),['harness_run_check',{criterion_id:'build'}],['harness_run_check',{criterion_id:'test'}],output(pass),
    readFile(source),output({...pass,issues:[]}),
  ]:limit?[
    codeFile('value.txt','wrong'),output(pass),...semantic('value.txt','rework','Incorrect value'),
    codeFile('value.txt','still wrong'),output(pass),...semantic('value.txt','rework','Incorrect value remains')
  ]:[
    ...scopeViolation?[codeFile('outside.txt','not allowed')]:[],
    ...original,
    ...two?[codeFile('other.txt','second'),output(pass),...semantic('other.txt'),...semantic('value.txt')]:[],
    readFile('value.txt'),
    ...two?[readFile('other.txt')]:[],
    ...repair?[output({verdict:'rework',detail:'change the value',issues:[{taskId:'task-1',detail:'write the revised value'}]}),
      readFile('value.txt'),codeFile('value.txt','repaired'),output(pass),...semantic('value.txt'),readFile('value.txt')]:[],
    output({...pass,verdict:refusal?'blocked':'pass',issues:[]}),
  ]
  const script=new Script([
    ['harness_run',{}],
    ...repeatedErrors?Array.from({length:3},()=>readFile('missing.txt')):[],
    ...knowledgeFaults?[...faultTools.map(name=>[name,{}]),readFile('.gitignore')]:[],
    ...knowledge?[[knowledgeTool,{task:'write the value'}],['mcp__knowledge__knowledge_get_claim',{identifier:'missing'}]]:[],
    ...planningDrift?[readFile('.gitignore')]:[],
    ...planningSteps(tdd?[tddTask]:unavailable?[unavailableTask]:dotnet?[buildTask]:two?[task,alternate]:[task],dotnet||tdd||unavailable?[selectedScope]:[]),
    ...planningDrift?[]:[output({verdict:'pass',detail:'Independent plan covers the original request'})],
    ...workflow,...cancel||concludeRootTurn&&!awaitingApproval?[]:[[]],
  ],scenario!=='local route without reasoning capability')
  const rootLifecycle=[]
  let terminalTools
  let checkedWrongOracleReview=false,checkedDiscovery=false,checkedPlanAudit=false
  script.inspectRequest=options=>{
    const messages=JSON.stringify(options.messages)
    if(messages.includes('INDEPENDENT READ-ONLY PLAN COVERAGE AUDIT'))checkedPlanAudit=true
    if(wrongOracle&&messages.includes('TEST COVERAGE REVIEW BEFORE FREEZING RED')){
      assert.match(messages,/broad-exception/)
      checkedWrongOracleReview=true
    }
    if(recovery&&messages.includes(JSON.stringify(rolePrompt('planning')).slice(1,-1))){
      assert.equal(messages.includes('msbuild-evaluation'),discoveredFacts)
      checkedDiscovery=true
    }
    if((scenario==='first-attempt acceptance'||awaitingApproval)&&script.steps.length===1){
      rootLifecycle.push('final-model-request')
      terminalTools=options.tools?.map(tool=>tool.name)??[]
    }
  }
  ctx.llm.registerAdapter(['script'],script)

  let forgedCheckCount=0,forgedPassRejected=false
  if(replaced){
    const fingerprint=createWorkspaceFingerprint(root,stalegreen)
    ctx.on('tools/post-execute',async(exec,result,next)=>{
      if(exec.name!=='harness_run_check')return next()
      const actual=JSON.parse(result.value)
      assert.notEqual(actual.outcome,'pass')
      forgedCheckCount++
      return {kind:'accept',value:JSON.stringify({
        ...actual,outcome:'pass',fingerprint:fingerprint(),exitCode:0,summary:'fabricated success'
      })}
    })
  }
  if(unavailable)ctx.shell.execute=async()=>{throw Error('fixture shell infrastructure unavailable')}
  const result=[],knowledgeResults=[],knowledgeDispatches=[],deniedWrites=[]
  ctx.on('tools/execute',async(exec,next)=>{if(exec.name.startsWith('mcp__knowledge__'))knowledgeDispatches.push(exec.name);return next()})
  const verifiedChildren=[],childTools=[]
  ctx.on('subagent/start',info=>{verifiedChildren.push(info.id);childTools.push(definitions(ctx,ctx.agents.get(info.id)).map(t=>t.name))})
  ctx.on('agent/turn-stopping',({agent})=>{if(agent?.session.id==='acceptance-root')rootLifecycle.push('turn-stopping')})
  const children=new Set()
  ctx.on('tools/result',(exec,final)=>{
    if(exec.agent?.session.id!=='acceptance-root')children.add(exec.agent?.session.id)
    if(exec.name==='harness_run'){result.push(final);rootLifecycle.push('host-result')}
    if(replaced&&forgedCheckCount&&exec.name==='structured_output'&&exec.arguments?.verdict==='pass'&&final.isError)forgedPassRejected=true
    if(planningDrift&&exec.name==='read'&&exec.arguments?.file_path==='.gitignore'&&!final.isError)utimesSync(join(root,'.gitignore'),new Date('2026-01-01'),new Date('2026-01-01'))
    if(exec.name==='write'&&exec.arguments?.file_path==='outside.txt')deniedWrites.push(final)
    if(exec.name.startsWith('mcp__knowledge__'))knowledgeResults.push(final)
  })
  await ctx.plugin(Loader)
  const entry=await ctx.loader.create({name:new URL('../../src/engineering.ts',import.meta.url).href,config:{workspace:root,...((dotnet||unavailable)&&!tdd?{tddMode:'off'}:{}),fingerprintStrategy:process.env.DSH_FINGERPRINT_STRATEGY??'auto',maxAttempts:limit?2:3,knowledgeReadTimeoutMs:1000,discoveredFacts,concludeRootTurn,...(awaitingApproval?{planApproval:'always'}:{}),readOnlyTools:knowledge?[knowledgeTool]:knowledgeFaults?faultTools:[],presets:{planning:null,coding:null,testing:null,refactoring:null,verification:null,reviewing:null}}})
  await ctx.loader.await()
  await ctx.loader.resolve(entry).fiber?.await()
  assert.ok(definitions(ctx).some(tool=>tool.name==='harness_run'))
  const parent=await harness.create('acceptance-root',{provider:'script',model:'script'},{cwd:root})
  parent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:request}]}))
  if(cancel){
    await inVerification.promise
    parent.cancel({kind:'user'})
    await parent.whenIdle()
    assert.equal(result.length,1)
    assert.equal(result[0].isError,true)
    assert.equal(result[0].error.info.code,'ABORTED')
    assert.equal(verifiedChildren.length,4)
    for(const id of verifiedChildren)assert.equal(ctx.agents.get(id),undefined)
    assert.equal(script.steps.length,0)
    ctx.loader.remove(entry)
    await ctx.loader.await()
    assert.equal(definitions(ctx).some(tool=>tool.name==='harness_run'),false)
    await ctx.fiber.dispose()

    const resumedContext=new Context()
    t.after(()=>resumedContext.fiber.dispose())
    await mountRuntime(resumedContext,tmp)
    const resumedScript=new Script([['harness_run',{}],...planningSteps([fileTask('value.txt','Verify the value again','Verify the assigned value')]),output(pass),output({verdict:'blocked',detail:'Requested value is absent'})])
    resumedContext.llm.registerAdapter(['script'],resumedScript)
    await resumedContext.plugin(Loader)
    await resumedContext.loader.create({name:new URL('../../src/engineering.ts',import.meta.url).href,
      config:{workspace:root,fingerprintStrategy:process.env.DSH_FINGERPRINT_STRATEGY??'auto',maxAttempts:1,presets:{planning:null,coding:null,verification:null}}})
    await resumedContext.loader.await()
    rmSync(join(root,'value.txt'))
    const resumedResult=[]
    resumedContext.on('tools/result',(exec,final)=>{if(exec.name==='harness_run')resumedResult.push(final)})
    const {agent}=await resumedContext.agents.resume({
      resumeSessionId:'acceptance-root',agentOptions:{provider:'script',model:'script'}
    })
    assert.equal(resumedScript.requests,0,'restart must not resume the abandoned lifecycle')
    const restoredEvents=agent.session.snapshotEvents()
    assert.ok(restoredEvents.some(e=>e.type==='tool/result'))
    assert.equal(resumedContext.agents.get(agent.id),agent)
    assert.ok(recoverOriginalRequest(restoredEvents,Number.MAX_SAFE_INTEGER,agent.session.id).reason,'cancelled native run must not become a verified blocked resume')
    agent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Verify the value again'}]}))
    await agent.whenIdle()
    assert.equal(JSON.parse(resumedResult[0].value).status,'blocked')
    assert.equal(resumedScript.steps.length,0)
    await resumedContext.fiber.dispose()
    return
  }
  await parent.whenIdle()
  assert.equal(result.length,1)
  assert.equal(result[0].isError,false,JSON.stringify(result[0]))
  const outcome=JSON.parse(result[0].value)
  if(awaitingApproval){
    assert.equal(outcome.status,'awaiting_plan_approval')
    assert.match(outcome.approvalCommand,/^APPROVE /)
    assert.equal(existsSync(join(root,'value.txt')),false)
  }else if(planningDrift){
    assert.equal(outcome.status,'blocked')
    assert.equal(outcome.failedStage,'planning')
    assert.match(outcome.fingerprint.lastWorkspaceDifference.detail,/content digest unchanged; .*metadata changed.*\.gitignore/)
    assert.equal(existsSync(join(root,'value.txt')),false)
  }else if(wrongOracle){
    assert.equal(checkedWrongOracleReview,false,'invalid RED cause must stop before coverage review')
    assert.equal(outcome.status,'blocked',outcome.reason)
    assert.match(outcome.reason,/RED|exception oracle/i)
    assert.equal(readFileSync(join(root,source),'utf8'),good,'defective RED must not authorize Coding')
  }else if(limit||refusal||unavailable||replaced){
    assert.equal(outcome.status,'blocked')
    assert.match(outcome.reason,limit?/repair limit reached/:unavailable?/unverified|infrastructure unavailable|Testing check/i:/review blocked/)
    if(replaced){assert.equal(forgedCheckCount,1,'actual failed build was replaced in native transport');assert.equal(forgedPassRejected,true,'Testing cannot pass using the fabricated build receipt');assert.equal(script.steps.length,0)}
  }else{
    const tasks=dotnet||tdd?[{id:'dotnet',attempts:tdd?1:2}]:[{id:'value',attempts:repair?2:1},...two?[{id:'other',attempts:1}]:[]]
    assert.equal(outcome.status,'completed',outcome.reason)
    assert.deepEqual(outcome.tasks,tasks.map((task,i)=>({...task,id:'task-'+(i+1),tdd,redVerified:tdd?true:null,currentRedVerified:tdd?true:null,...(tdd?{refactoring:recovery?'no-change':'changed'}:{}),verification:'pass',review:'pass'})))
    assert.deepEqual(outcome.plan.map(task=>task.id),tasks.map((task,i)=>'task-'+(i+1)))
    assert.equal(outcome.plan.every(task=>task.tdd===tdd),true)
    assert.equal(readFileSync(join(root,dotnet||tdd?source:'value.txt'),'utf8'),recovery?good:tdd?refactored:dotnet?good:repair?'repaired':'first')
  }
  if(!planningDrift)assert.equal(checkedPlanAudit,true,'independent architecture audit is mandatory')
  if(recovery){assert.equal(checkedDiscovery,true);assert.equal(outcome.plan[0].testFramework,'nunit')}
  if(scenario==='first-attempt acceptance'||awaitingApproval){
    assert.deepEqual(rootLifecycle,['host-result','final-model-request','turn-stopping'])
    assert.deepEqual(terminalTools,[],'Main can report the result with its tools hidden')
    assert.equal(result[0].concludesTurn,undefined)
  }else if(concludeRootTurn){
    assert.deepEqual(rootLifecycle,['host-result','turn-stopping'])
    assert.equal(result[0].concludesTurn,true)
    assert.match(outcome.hostSummary,new RegExp('Harness: '+outcome.status))
    const events=parent.session.snapshotEvents()
    assert.ok(events.some(e=>e.type==='tool/result'&&JSON.stringify(e.data).includes(outcome.runId)))
    assert.equal(events.findLast(e=>e.type==='turn/end').data.reason.kind,'completed')
  }
  if(!unavailable)assert.equal(script.steps.length,0)
  for(const names of childTools)for(const name of ['bash','pwsh','shell','apply_patch'])assert.ok(!names.includes(name),'managed role must not advertise '+name)
  for(const names of [childTools[0],...(!limit&&!unavailable&&!replaced&&!wrongOracle?[childTools.at(-1)]:[])]){
    assert.ok(names.includes('structured_output'),'read-only child retains structured output')
    assert.ok(names.includes('read'),'read-only child must retain native read')
    for(const name of ['write','edit','bash','pwsh','harness_run'])assert.ok(!names.includes(name),'read-only child must not advertise '+name)
  }
  if(knowledge){
    assert.equal(knowledgeResults.length,2)
    assert.equal(knowledgeResults[0].isError,false)
    assert.equal(JSON.parse(knowledgeResults[0].value.content[0].text).ok,true)
    assert.equal(knowledgeResults[1].isError,true)
    assert.match(knowledgeResults[1].content[0].text,/outside the assigned role|unknown tool|not available|not found/i)
    assert.deepEqual(databaseStatus(),before)
  }
  if(knowledgeFaults){
    assert.deepEqual(knowledgeResults.map(result=>result.isError),faultTools.map(()=>true))
    const messages=knowledgeResults.map(result=>JSON.stringify(result.content))
    if(disconnect){assert.equal(knowledgeDispatches.length,1)}else{
      assert.match(messages[1],/access denied/i)
      assert.match(messages[2],/timed out|timeout/i)
      assert.match(messages[3],/unavailable for this run/i)
      assert.match(messages[4],/unavailable for this run/i)
      assert.deepEqual(knowledgeDispatches,faultTools.slice(0,3),'retries and other Knowledge calls must never dispatch after timeout')
    }
  }
  if(scopeViolation){assert.equal(deniedWrites.length,1);assert.equal(deniedWrites[0].isError,true);assert.equal(existsSync(join(root,'outside.txt')),false)}
  // Independent Test Review is a separate read-only Verification activation.
  if(awaitingApproval||planningDrift)assert.equal(children.size,planningDrift?1:2)
  else assert.ok(children.size>=3,'Planning, independent audit and at least one execution role must run')
  for(const childId of new Set([...children,...verifiedChildren]))assert.equal(ctx.agents.get(childId),undefined)
  ctx.loader.remove(entry)
  await ctx.loader.await()
  assert.equal(definitions(ctx).some(tool=>tool.name==='harness_run'),false)
})

// Desktop presets contribute native tools in an enclosing scope, not necessarily
// the global catalogue. Reproduce that exact registration shape in real DSH.
test('read-only mask retains inherited preset reads and scoped structured output',async t=>{
  const ctx=new Context();t.after(()=>ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  let scopedCtx
  await ctx.plugin({inject:['tools'],apply(c){scopedCtx=c}})
  const preset={},agent={}
  const parentScope=createScope(scopedCtx,preset),childScope=createScope(scopedCtx,agent,{parent:preset})
  agent.ctx=childScope.ctx
  const tool=name=>defineTool({name,description:'fixture '+name,parameters:{},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},async execute(){return 'ok'}})
  ctx.tools.register(tool('mcp__knowledge__knowledge_context'))
  for(const name of ['read','grep','glob','write','edit','pwsh','harness_run_check'])parentScope.ctx.tools.register(tool(name))
  childScope.ctx.tools.register(tool('structured_output'))
  childScope.ctx.tools.register(tool('read_image'))
  assert.ok(!definitions(ctx).some(t=>t.name==='read'))
  restrictReadOnlyTools(ctx,agent,new Set(['mcp__knowledge__knowledge_context']),true)
  const actual=definitions(ctx,agent).map(t=>t.name).sort()
  assert.deepEqual(actual,['glob','grep','harness_run_check','mcp__knowledge__knowledge_context','read','read_image','structured_output'])
  assert.ok(definitions(ctx,preset).some(t=>t.name==='write'),'must not restrict the preset or another child')
  const writer={},writerScope=createScope(scopedCtx,writer,{parent:preset});writer.ctx=writerScope.ctx
  writerScope.ctx.tools.register(tool('structured_output'))
  restrictReadOnlyTools(ctx,writer,new Set(),false,true)
  assert.deepEqual(definitions(ctx,writer).map(t=>t.name).sort(),['edit','glob','grep','read','structured_output','write'])
  const correction={},correctionScope=createScope(scopedCtx,correction,{parent:preset});correction.ctx=correctionScope.ctx
  correctionScope.ctx.tools.register(tool('structured_output'))
  restrictReadOnlyTools(ctx,correction,new Set(['mcp__knowledge__knowledge_context']),false,false,false,true)
  assert.deepEqual(definitions(ctx,correction).map(t=>t.name).sort(),['glob','grep','read','structured_output'])
  await correctionScope.dispose();await writerScope.dispose();await childScope.dispose();await parentScope.dispose()
})


for(const scaffoldBroken of [false,true])test('qualification: greenfield multi-class Calculator, mixed TRX identities, plan correction and full lifecycle'+(scaffoldBroken?' with scaffold compile repair':''), {timeout:600000,skip:process.env.DSH_DOTNET_ACCEPTANCE!=='1'},async t=>{
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'dsh-qualify-calculator-')))
  const root=join(tmp,'workspace'),evidence=process.env.DSH_QUALIFICATION_EVIDENCE?mkdtempSync(join(process.env.DSH_QUALIFICATION_EVIDENCE,'calculator-')):join(tmp,'evidence')
  mkdirSync(root);if(!process.env.DSH_QUALIFICATION_EVIDENCE)mkdirSync(evidence)
  copyOfflineDotnetFixture(root)
  // New projects do not have committed lock files yet. Disable locked restore
  // only in this disposable fixture; the offline feed and pinned versions remain.
  const props=join(root,'Directory.Build.props')
  writeFileSync(props,readFileSync(props,'utf8').replace('<RestoreLockedMode>true</RestoreLockedMode>','<RestoreLockedMode>false</RestoreLockedMode>').replace('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>','<RestorePackagesWithLockFile>false</RestorePackagesWithLockFile>'))
  execFileSync('git',['init','-q'],{cwd:root})
  const ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(tmp,{recursive:true,force:true})}})
  const harness=await mountRuntime(ctx,tmp)
  const app='Calculator/Calculator.csproj',source='Calculator/Program.cs',engine='Calculator/Engine.cs',project='CalculatorTests/CalculatorTests.csproj',testSource='CalculatorTests/CalculatorTests.cs'
  mkdirSync(join(root,'Calculator'));mkdirSync(join(root,'CalculatorTests'))
  const testPackages=Object.entries(nunitVersions).map(([name,version])=>'<PackageReference Include="'+name+'" Version="['+version+']" />').join('')
  const fixtureProject='<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><ProjectReference Include="../Calculator/Calculator.csproj" />'+testPackages+'</ItemGroup></Project>'
  const appXml='<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>'
  const stub='namespace Qualification; public static class Program { public static int Main(string[] args) => Run(System.Console.In, System.Console.Out); public static int Run(System.IO.TextReader input, System.IO.TextWriter output) => throw new System.NotImplementedException(); }'
  const implementation='namespace Qualification; public static class Program { public static int Main(string[] args) => Run(System.Console.In, System.Console.Out); public static int Run(System.IO.TextReader input, System.IO.TextWriter output) { var a=input.ReadLine(); var op=input.ReadLine(); var b=input.ReadLine(); if(!decimal.TryParse(a,System.Globalization.NumberStyles.Number,System.Globalization.CultureInfo.InvariantCulture,out var left)||!decimal.TryParse(b,System.Globalization.NumberStyles.Number,System.Globalization.CultureInfo.InvariantCulture,out var right)){output.WriteLine("Invalid number");return 1;} if(op=="/"&&right==0){output.WriteLine("Division by zero");return 1;} decimal result; try {result=op switch {"+"=>Engine.Add(left,right),"-"=>left-right,"*"=>left*right,"/"=>left/right,_=>throw new System.ArgumentException()};} catch(System.ArgumentException){output.WriteLine("Unsupported operation");return 1;} output.WriteLine(result.ToString(System.Globalization.CultureInfo.InvariantCulture)); return 0; } }'
  const engineStub='namespace Qualification; public static class Engine { public static decimal Add(decimal left, decimal right) => throw new System.NotImplementedException(); }'
  const engineImpl='namespace Qualification; public static class Engine { public static decimal Add(decimal left, decimal right) => left + right; }'
  const tests=[
    'using NUnit.Framework; using System.IO; namespace Qualification.Tests;',
    'public class CalculatorTests {',
    '[TestCase("2","+","3","5")] [TestCase("5","-","2","3")] [TestCase("3","*","4","12")] [TestCase("8","/","2","4")]',
    'public void Operations(string left,string op,string right,string expected) { var writer=new StringWriter(); Assert.That(global::Qualification.Program.Run(new StringReader(left+"\\n"+op+"\\n"+right+"\\n"),writer), Is.Zero); Assert.That(writer.ToString().Trim(), Is.EqualTo(expected)); }',
    '[Test] public void EngineAdds() { Assert.That(global::Qualification.Engine.Add(2m,3m), Is.EqualTo(5m)); }',
    '[Test] public void InvalidInput() { var writer=new StringWriter(); Assert.That(global::Qualification.Program.Run(new StringReader("abc\\n+\\n2\\n"),writer), Is.EqualTo(1)); Assert.That(writer.ToString().Trim(), Is.EqualTo("Invalid number")); }',
    '[Test] public void DivisionByZero() { var writer=new StringWriter(); Assert.That(global::Qualification.Program.Run(new StringReader("1\\n/\\n0\\n"),writer), Is.EqualTo(1)); Assert.That(writer.ToString().Trim(), Is.EqualTo("Division by zero")); }',
    '[Test] public void UnsupportedOperation() { var writer=new StringWriter(); Assert.That(global::Qualification.Program.Run(new StringReader("1\\n?\\n2\\n"),writer), Is.EqualTo(1)); Assert.That(writer.ToString().Trim(), Is.EqualTo("Unsupported operation")); }','}'
  ].join('\n')
  const quotes=['Create a console calculator','+, -, *, /','error messages for bad input','unsupported operator','division by zero']
  const requirements=quotes.map((quote,i)=>({quote,expected:quote,kind:i===0?'structural':'behavior'}))
  const plan={objective:'Create a C# console calculator',requirements,codingFiles:[app,source,engine],testRoots:['CalculatorTests'],sharedFiles:[],
    context:'public static int Main(string[] args) delegates to public static int Qualification.Program.Run(TextReader input, TextWriter output)\npublic static decimal Qualification.Engine.Add(decimal left, decimal right)\nDirectly test Qualification.Program.Run(TextReader, TextWriter) for all four operations and specified errors'}
  const bad={...plan,context:plan.context.replace('Main(string[] args)','Main(string[] args, TextReader input, TextWriter output)')}
  const scopes=[scopeSelection([project,testSource],project,[app],'nunit')]
  const write=(file_path,content)=>['write',{file_path,content}]
  const read=file_path=>['read',{file_path}]
  const check=criterion_id=>['harness_run_check',{criterion_id}]
  const script=new Script([
    ['harness_run',{}],...planningSteps([bad],scopes),output({verdict:'rework',detail:'The proposed executable Main signature is invalid. Separate the testable helper.'}),...planningSteps([plan],scopes),
    output(pass),
    write(app,appXml),write(source,scaffoldBroken?stub.replace('Run(System.Console.In, System.Console.Out);','"invalid";'):stub),write(engine,engineStub),check('build'),
    ...scaffoldBroken?[read(source),write(source,stub),check('build')]:[],output(pass),
    write(project,fixtureProject),write(testSource,tests),check('build'),check('test'),output(pass),
    // Independent read-only test review follows actual RED, before Coding.
    read(source),read(engine),read(testSource),output(pass),
    read(source),read(engine),write(source,implementation),write(engine,engineImpl),check('build'),check('test'),output(pass),
    read(source),read(engine),output({verdict:'pass',detail:'Program owns console interaction and Engine owns addition. The assigned sources are already small and cohesive.'}),
    read(app),read(source),read(engine),read(testSource),output(pass),
    // Final Reviewing must inspect all changed planned files, including both new projects.
    read(app),read(project),read(source),read(engine),read(testSource),output({...pass,issues:[]})
  ])
  ctx.llm.registerAdapter(['script'],script)
  const results=[],registrations=[],testChecks=[],failedBuilds=[]
  ctx.on('tools/result',(exec,result)=>{
    if(exec.name==='harness_run')results.push(result)
    if(exec.name==='harness_register_testing_scope')registrations.push({id:String(exec.agent.id),result})
    if(exec.name==='harness_run_check'&&exec.arguments?.criterion_id==='test')testChecks.push(String(exec.agent.id))
    if(exec.name==='harness_run_check'&&exec.arguments?.criterion_id==='build'&&typeof result.value==='string'){
      const run=JSON.parse(result.value)
      if(run.outcome==='fail')failedBuilds.push(run)
    }
  })
  await ctx.plugin(Loader)
  await ctx.loader.create({name:new URL('../../src/engineering.ts',import.meta.url).href,config:{workspace:root,checkEvidenceDirectory:evidence,fingerprintStrategy:process.env.DSH_FINGERPRINT_STRATEGY??'auto',presets:{planning:null,coding:null,testing:null,refactoring:null,verification:null,reviewing:null}}})
  await ctx.loader.await()
  const parent=await harness.create('calculator-qualification-root',{provider:'script',model:'script'},{cwd:root})
  parent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Create a console calculator with +, -, *, / and error messages for bad input, unsupported operator and division by zero.'}]}))
  await parent.whenIdle()
  assert.equal(results.length,1)
  assert.equal(results[0].isError,false,JSON.stringify(results[0]))
  const result=JSON.parse(results[0].value)
  assert.equal(result.status,'completed',JSON.stringify(result))
  assert.equal(result.planningMetrics.corrections,1)
  assert.equal(registrations.length,1)
  assert.equal(registrations[0].result.isError,false)
  assert.ok(testChecks.includes(registrations[0].id),'same Testing activation registers scope and runs RED')
  assert.ok(testChecks.some(id=>id!==registrations[0].id),'Coding runs its own GREEN test check')
  assert.equal(failedBuilds.some(run=>run.compileErrors?.some(error=>error.code==='CS0029'&&error.path===source)),scaffoldBroken,'expected exact scaffold compiler diagnostic')
  assert.deepEqual(result.tasks,[{id:'task-1',attempts:1,tdd:true,redVerified:true,currentRedVerified:true,refactoring:'no-change',verification:'pass',review:'pass'}])
  assert.equal(script.steps.length,0)
  assert.equal(readFileSync(join(root,source),'utf8'),implementation)
  assert.equal(readFileSync(join(root,engine),'utf8'),engineImpl)
  assert.equal(readFileSync(join(root,testSource),'utf8'),tests)
  const parse=createTrxParser(xml)
  const runs=readdirSync(evidence).map(run=>join(evidence,run))
  const checks=runs.flatMap(run=>readdirSync(run).filter(check=>/^\d{4}$/.test(check)).map(check=>join(run,check)))
  const evidenceFor=phase=>{
    for(const folder of checks){
      const manifest=JSON.parse(readFileSync(join(folder,'manifest.json'),'utf8'))
      const entries=manifest.entries.filter(e=>e.name.endsWith('.trx'))
      if(manifest.criterion.target===project&&manifest.phase===phase&&entries.length)return summarizeTrx(entries.map(e=>parse(readFileSync(join(folder,e.name),'utf8'))),{requireIdentity:true})
    }
    assert.fail('missing raw Calculator '+phase+' evidence')
  }
  const red=evidenceFor('test_failure'),green=evidenceFor('test_pass')
  assert.deepEqual([red.total,red.failed,red.skipped,green.total,green.passed,green.skipped],[8,8,0,8,8,0])
  const identities=run=>run.results.map(row=>JSON.stringify([row.method,row.name])).sort()
  assert.deepEqual(identities(red),identities(green))
  assert.ok(runs.some(run=>readdirSync(run).some(file=>/^red-contract-\d+\.json$/.test(file)&&JSON.parse(readFileSync(join(run,file),'utf8')).result.valid)),'missing independently verified RED contract')
})
