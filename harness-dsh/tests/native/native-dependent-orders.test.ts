import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import {dependentOrderRequest,orderSolution,orderTasks,prepareDependentOrder} from '../fixtures/dependent-order.ts'
import {fixtureSolutionMembers} from '../fixtures/solution-members.ts'
import {handoffJournal} from '../../src/core/ui/handoff-state.ts'
import {Script,mountRuntime,pass,output,planningSteps,scopeSelection} from '../fixtures/native-runtime.ts'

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
    workspace:root,checkEvidenceDirectory:evidence,fingerprintStrategy:process.env.DSH_FINGERPRINT_STRATEGY??'auto',fingerprintMetrics:true,concludeRootTurn:false,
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
