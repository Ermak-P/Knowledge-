// Real DSH, native shell, Python CLI, SQLite and Git; only the model is scripted.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,realpathSync,rmSync,writeFileSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,isAbsolute} from 'node:path'
import {Context} from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import {createUserMessage} from '@deepseek-ai/dsh-llm'
import {Script,mountRuntime,pass,output,planningSteps} from '../fixtures/native-runtime.ts'
import {handoffJournal} from '../../src/core/ui/handoff-state.ts'

test('native Harness learns a durable user instruction in feature and delivers it on the next task',
  {timeout:180000,skip:!process.env.DSH_KNOWLEDGE_PYTHON},async t=>{
  const python=process.env.DSH_KNOWLEDGE_PYTHON
  assert.ok(isAbsolute(python))
  const tmp=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-knowledge-'))),root=join(tmp,'workspace')
  const ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(tmp,{recursive:true,force:true})}})
  mkdirSync(root)
  const git=(...args)=>execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim()
  git('init','-q','-b','development');git('config','core.autocrlf','false');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid')
  writeFileSync(join(root,'.gitignore'),'.knowledge/\n')
  writeFileSync(join(root,'Existing.cs'),'public class Existing {}\n')
  git('add','.');git('commit','-qm','primary');git('init','--bare',join(tmp,'remote'))
  git('remote','add','origin',join(tmp,'remote'));git('push','origin','development')
  git('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/development');git('checkout','-b','feature')
  const cli=(...args)=>JSON.parse(execFileSync(python,['-I','-B','-X','utf8','-m','knowledge.core.cli',...args,'--root',root],{encoding:'utf8'}))
  cli('init')
  const harness=await mountRuntime(ctx,tmp)
  const rule='Запомни: integration tests use SharedFixture.'
  const script=new Script([])
  ctx.llm.registerAdapter(['script'],script)
  await ctx.plugin(Loader)
  const entry=await ctx.loader.create({name:new URL('../../src/engineering.ts',import.meta.url).href,
    config:{workspace:root,knowledgeDiscoveryPython:python,checkTimeoutMs:60000,concludeRootTurn:true,
      presets:{planning:null,coding:null,testing:null,verification:null,reviewing:null,refactoring:null}}})
  await ctx.loader.await();await ctx.loader.resolve(entry).fiber?.await()
  const results=[]
  let switchCheckout=true
  ctx.on('tools/result',(exec,result)=>{
    if(exec.name==='harness_run')results.push(result)
    if(switchCheckout&&exec.name==='structured_output'&&exec.arguments?.verdict==='pass'&&!result.isError){switchCheckout=false;git('checkout','-b','another-feature')}
  })
  const parent=await harness.create('knowledge-root',{provider:'script',model:'script'},{cwd:root})
  const request=rule
  const task=(path,quote)=>({objective:'Create '+path,codingFiles:[path],testRoots:[],sharedFiles:[],requirements:[{quote,expected:'File contains value',kind:'structural'}]})
  const run=async(path,quote)=>{
    script.steps.push(['harness_run',{}],...planningSteps([task(path,quote)]),output(pass),
      ['write',{file_path:path,content:'value'}],output(pass),['read',{file_path:path}],output(pass),
      ['read',{file_path:path}],output({...pass,issues:[]}))
    parent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:quote}]}))
    await parent.whenIdle()
    assert.equal(script.steps.length,0)
    assert.equal(results.at(-1)?.isError,false,JSON.stringify(results.at(-1)))
    const result=JSON.parse(results.at(-1).value)
    assert.equal(result.status,'completed',result.reason)
    return result
  }
  const first=await run('first.txt',request)
  assert.equal(first.knowledgeDiscovery.before.mode,'full',JSON.stringify(first.knowledgeDiscovery))
  assert.equal(first.knowledgeDiscovery.after.savedRules,1,JSON.stringify(first.knowledgeDiscovery))
  const memory=cli('memory-inspect')
  assert.ok(memory.records.some(r=>r.original===rule))
  assert.equal(git('branch','--show-current'),'another-feature')
  assert.equal(first.knowledgeDiscovery.checkoutRefresh.status,'skipped','same primary revision is not rescanned on checkout switch')
  assert.equal(first.knowledgeDiscovery.checkoutRefresh.revision,first.knowledgeDiscovery.before.revision)
  let delivered=false
  script.inspectRequest=options=>{
    const messages=JSON.stringify(options.messages)
    if(messages.includes('projectInstructions')&&messages.includes('SharedFixture'))delivered=true
  }
  const second=await run('second.txt','Create second.txt')
  assert.equal(second.knowledgeDiscovery.before.status,'skipped')
  assert.equal(delivered,true,'saved rule must be delivered to a later agent')
  // Saturate the rule budget with newer direct instructions. The legacy
  // Harness delivery must preserve the omitted decision diagnostics too.
  const inputCli=(command,input)=>JSON.parse(execFileSync(python,['-I','-B','-X','utf8','-m','knowledge.core.cli',command,'--root',root],
    {encoding:'utf8',input:JSON.stringify(input)}))
  inputCli('engineering-manage',{action:'decision',id:'project-policy',expected_revision:0,data:{
    decision:'Use the approved project policy',reason:'Operator decision',scope:['project-wide'],constraints:['Keep existing behavior'],
    alternatives:[],source:{kind:'user',reference:'fixture'},status:'active',review_when:'Operator changes policy',review_due:null,superseded_by:null}})
  for(let i=0;i<6;i++)inputCli('memory-teach',{text:'Create third.txt project instruction '+i,source:{type:'user-message',id:'fixture:'+i}})
  let diagnosticsDelivered=false
  script.inspectRequest=options=>{
    const messages=JSON.stringify(options.messages)
    if(messages.includes('projectInstructionsDiagnostics')&&messages.includes('project-policy')&&messages.includes('omitted_decisions'))diagnosticsDelivered=true
  }
  await run('third.txt','Create third.txt')
  assert.equal(diagnosticsDelivered,true,'omitted decision must be visible in an actual Harness role activation')
  const journal=handoffJournal.snapshot().runs.find(r=>r.runId===second.runId)
  if(journal)assert.ok(journal.steps.some(s=>s.stage==='knowledge-before'))
})
