import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Context } from '@deepseek-ai/cordis';
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit';
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local';
import SubagentRuntime from '@deepseek-ai/dsh-subagent';
import CommandRuntime from '@deepseek-ai/dsh-commands';
import * as fileTools from '@deepseek-ai/dsh-tool-fs';
import * as plugin from '../index.js';
import { settings } from '../backend.js';

const python = process.env.KNOWLEDGE_TEST_PYTHON ?? settings().python;
function command(cwd, exe, args, input) {
  const r = spawnSync(exe,args,{cwd,input,encoding:'utf8',windowsHide:true});
  assert.equal(r.status,0,JSON.stringify({args,error:r.error,stdout:r.stdout,stderr:r.stderr}));
  return r.stdout.trim();
}
function cli(root,args,input) {
  return JSON.parse(command(root,python,['-I','-B','-X','utf8','-m','knowledge.core.cli',...args,'--root',root],input));
}
const git = (root,...args) => command(root,'git',args);
function fixture(t, className='Existing', initialize=true) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(),'knowledge-native-')));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const seed = join(temp,'seed'), origin = join(temp,'origin.git'), project = join(temp,'project');
  mkdirSync(seed);
  git(seed,'init','-b','main');git(seed,'config','user.name','Fixture');git(seed,'config','user.email','fixture@example.invalid');
  writeFileSync(join(seed,'Existing.cs'),`public class ${className} {}\n`);
  git(seed,'add','.');git(seed,'commit','-m','baseline');git(temp,'clone','--bare','--no-hardlinks',seed,origin);
  git(temp,'clone','--no-hardlinks','-c','core.autocrlf=false',origin,project);
  git(project,'checkout','-b','feature');
  if (initialize) cli(project,['init']);
  return {temp,project,origin,seed};
}
function* message(text,finish='stop') {
  yield {type:'block-start',index:0,blockType:'text'};
  yield {type:'text-delta',index:0,text};
  yield {type:'block-end',index:0,block:{type:'text',text}};
  yield {type:'finish',reason:{kind:finish}};
}
const prompt = text => createUserMessage({content:[{type:'text',text}],source:{kind:'user'}});
class Model extends LlmAdapter {
  calls = [];
  read = false;
  knowledge = false;
  contextReads = 0;
  confluenceRead = false;
  collectionSnapshot = undefined;
  confluenceReview = {findings:[]};
  reviewResponse = {user:[],observations:[]};
  async resolveModel(provider,model) { return {provider,id:model,name:model}; }
  providerInfo(provider) { return {id:provider,name:provider}; }
  async *stream(request) {
    this.calls.push(request);
    if (request.purpose === 'knowledge-confluence-learning') {
      const response=typeof this.confluenceReview==='function' ? this.confluenceReview(request) : this.confluenceReview;
      yield* message(JSON.stringify(response),response.finish ?? 'stop');return;
    }
    if (this.collectionSnapshot) {
      const name='mcp__knowledge__knowledge_confluence',id='collection-'+this.calls.length;
      const args=JSON.stringify({action:'register_snapshot',request:this.collectionSnapshot});
      this.collectionSnapshot=undefined;
      yield {type:'block-start',index:0,blockType:'tool-call'};
      yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};
      yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    if (this.confluenceRead) {
      this.confluenceRead=false;
      const name='mcp__confluence__confluence_get_page',id='confluence-'+this.calls.length,args='{"page_id":"101"}';
      yield {type:'block-start',index:0,blockType:'tool-call'};
      yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};
      yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    if (request.purpose === 'knowledge-learning') {
      yield* message(JSON.stringify(this.reviewResponse));return;
    }
    if(this.parallelContexts){
      const tasks=this.parallelContexts;this.parallelContexts=undefined;
      const name='mcp__knowledge__knowledge_context';
      for(const [index,task] of tasks.entries()){
        const id='parallel-'+this.calls.length+'-'+index,args=JSON.stringify({task});
        yield {type:'block-start',index,blockType:'tool-call'};
        yield {type:'tool-call-delta',index,id,name,argumentsDelta:args};
        yield {type:'block-end',index,block:{type:'tool-call',id,name,arguments:args}};
      }
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    if (this.knowledge || this.contextReads || this.semanticQuery) {
      const name=this.semanticQuery?'mcp__knowledge__knowledge_symbols':this.contextReads ? 'mcp__knowledge__knowledge_context' : 'mcp__knowledge__knowledge_capabilities';
      const args=this.semanticQuery?JSON.stringify(this.semanticQuery):this.contextReads ? JSON.stringify({task:this.contextTask ?? 'Inspect Existing'}) : '{}';
      if(this.semanticQuery)this.semanticQuery=undefined;
      else if (this.contextReads) this.contextReads--;
      else this.knowledge=false;
      const id='knowledge-'+this.calls.length;
      yield {type:'block-start',index:0,blockType:'tool-call'};
      yield {type:'tool-call-delta',index:0,id,name,argumentsDelta:args};
      yield {type:'block-end',index:0,block:{type:'tool-call',id,name,arguments:args}};
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    if (this.read) {
      this.read=typeof this.read==='number' ? this.read-1 : false;
      yield {type:'block-start',index:0,blockType:'tool-call'};
      yield {type:'tool-call-delta',index:0,id:'read-existing',name:'read',argumentsDelta:'{"file_path":"Existing.cs"}'};
      yield {type:'block-end',index:0,block:{type:'tool-call',id:'read-existing',name:'read',arguments:'{"file_path":"Existing.cs"}'}};
      yield {type:'finish',reason:{kind:'tool-calls'}};return;
    }
    yield* message('Task completed.');
  }
}
async function runtime(t, root, options={}) {
  const ctx = new Context();
  t.after(()=>ctx.fiber.dispose());
  await mountAgentLoopTestDependencies(ctx,{workingDirectory:true});
  await ctx.plugin(LocalSubprocessRuntime);
  await ctx.plugin(SubagentRuntime);
  await ctx.plugin(CommandRuntime);
  const fiber = ctx.plugin(plugin,{python,backgroundLearning:false,persistentLearning:false,remoteCheckIntervalMs:0,...options});await fiber;
  const model = new Model();ctx.llm.registerAdapter(['fixture'],model);
  await ctx.plugin(fileTools,{read:true,readImage:false,write:false,edit:false,applyPatch:false});
  const harness=await mountAgentLoopTestHarness(ctx);
  const agent=await harness.create('knowledge-root',{provider:'fixture',model:'fixture'},{cwd:root});
  const send=async text=>{agent.followup(prompt(text));await agent.whenIdle();assert.equal(agent.session.snapshotEvents().findLast(e=>e.type==='turn/end')?.data.reason.kind,'completed');};
  const report=async()=>JSON.parse((await ctx.commands.find(agent,'knowledge-status').handler({agent})).text).phases;
  return {ctx,agent,model,send,report,harness,fiber};
}

test('native init and update commands discover, import, compact and never call the model', {timeout:60000}, async t=>{
  const f=fixture(t,'Existing',false), r=await runtime(t,f.project);
  const names=r.ctx.commands.list(r.agent).map(row=>row.name);
  assert.ok(names.includes('knowledge-init'));
  assert.ok(names.includes('knowledge-update'));
  const invoke=async name=>(await r.ctx.commands.execute(r.agent,'/'+name,[],new AbortController().signal)).result;
  assert.equal((await invoke('knowledge-update')).kind,'error');
  assert.equal((await invoke('knowledge-init extra')).kind,'error');
  assert.throws(()=>readFileSync(join(f.project,'.knowledge','store.sqlite3')));
  const first=await invoke('knowledge-init');
  assert.equal(first.kind,'success',first.text);
  const created=JSON.parse(first.text);
  assert.equal(created.created,true);
  assert.ok(created.import.imported>0,first.text);
  let exported=cli(f.project,['export']);
  assert.ok(exported.records.claims.some(row=>row.statement.includes('Existing')));
  assert.ok(exported.queue.every(row=>row.status==='imported'));
  const again=JSON.parse((await invoke('knowledge-init')).text);
  assert.equal(again.created,false);
  assert.equal(again.import.imported,0);

  writeFileSync(join(f.seed,'New.cs'),'public class NewClass {}\n');
  git(f.seed,'add','New.cs');git(f.seed,'commit','-m','New claim');git(f.seed,'push',f.origin,'main');
  const second=await invoke('knowledge-update');
  assert.equal(second.kind,'success',second.text);
  const updated=JSON.parse(second.text);
  assert.equal(updated.import.state,'ACKNOWLEDGED',second.text);
  assert.ok(updated.import.imported>0);
  assert.ok(updated.storage.ok);
  exported=cli(f.project,['export']);
  assert.ok(exported.records.claims.some(row=>row.statement.includes('NewClass')));
  assert.ok(exported.queue.every(row=>row.status==='imported'));
  assert.equal(r.model.calls.length,0);
  assert.ok(cli(f.project,['validate']).ok);
});

test('ordinary messages never launch a Knowledge backend, even on a new initialized project', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{if (!spec.argv.includes('status-summary')) calls.push(spec.argv);return spawn(spec);});
  await r.send('Привет');
  await r.send('Как дела?');
  assert.equal(calls.length,0,JSON.stringify(calls));
  assert.equal(r.model.calls.length,2);
  assert.equal((await r.report()).Discovery,undefined);
  assert.equal((await r.report()).Context,undefined);
  // Capability inspection itself should not fetch or scan the project.
  r.model.knowledge=true;
  await r.send('Тебе доступен Knowledge?');
  assert.equal(calls.length,1);
  assert.ok(calls[0].includes('knowledge.adapters.dsh.native_read'));
  assert.equal((await r.report()).Discovery,undefined);
});

test('real DSH AgentLoop and Python: readonly context never starts Discovery, explicit learning remains', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  writeFileSync(join(f.project,'Feature.cs'),'public class FeatureOnly {}\n');
  const rule='Запомни: интеграционные тесты должны использовать TestBase.';
  await r.send(rule);
  const first=await r.report();
  assert.equal(first.Discovery,undefined);
  assert.equal(first.Learning.saved_rules,1);
  assert.equal(cli(f.project,['memory-inspect']).records[0].original,rule);

  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{if (!spec.argv.includes('status-summary')) calls.push(spec.argv);return spawn(spec);});
  r.model.contextReads=2;
  await r.send('Добавь интеграционные тесты');
  const second=await r.report();
  assert.equal(second.Discovery,undefined,JSON.stringify(second));
  assert.equal(second.Context.state,'COMPLETED',JSON.stringify(second));
  assert.equal(calls.filter(a=>a.includes('scan')).length,0);
  assert.equal(calls.filter(a=>a.includes('session-rules')).length,0);
  assert.equal(calls.filter(a=>a.includes('session-context')).length,0);
  assert.equal(calls.filter(a=>a.includes('knowledge.adapters.dsh.native_read')).length,1);
  assert.ok(JSON.stringify(r.model.calls.at(-1).messages).includes('TestBase'),'rule must be present after data access');
  assert.equal(cli(f.project,['export']).queue.length,0);
  assert.ok(!JSON.stringify(cli(f.project,['export']).queue).includes('FeatureOnly'));

  r.model.contextReads=1;
  await r.send('Inspect again');
  assert.equal((await r.report()).Discovery,undefined);
  assert.equal(cli(f.project,['memory-inspect']).records.length,1);
  assert.equal(r.model.calls.filter(c=>c.purpose==='knowledge-learning').length,0);
  calls.length=0;
  await r.send('Как дела?');
  assert.equal(calls.length,0,JSON.stringify(calls));
  assert.equal((await r.report()).Discovery,undefined);
});

test('native independent review uses only actual primary read evidence, never applies candidates', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  const fact='Existing implementation exposes the reusable Existing class.';
  r.model.read=true;
  r.model.reviewResponse={user:['forged-id'],observations:[
    {path:'Existing.cs',line:1,statement:fact},
    {path:'Feature.cs',line:1,statement:'Invented feature'},
    {path:'Existing.cs',line:99,statement:'Invented anchor'}
  ]};
  await r.send('Inspect Existing');
  const report=await r.report();
  assert.equal(report.Review.state,'COMPLETED',JSON.stringify(report));
  assert.equal(report.Learning.candidate_count,1);
  const exported=cli(f.project,['export']);
  assert.equal(exported.records.claims.length,0);
  const lessons=exported.queue.filter(r=>r.payload.reason.startsWith('Reviewed Knowledge'));
  assert.equal(lessons.length,1);
  assert.ok(JSON.stringify(lessons).includes(fact));
  assert.ok(!JSON.stringify(lessons).includes('Invented'));
  assert.equal(cli(f.project,['memory-inspect']).records.length,0);
  const plan=cli(f.project,['prepare']);
  cli(f.project,['apply','--plan',plan.fingerprint,'--approve',plan.fingerprint]);
  assert.ok(cli(f.project,['export']).records.claims.some(r=>r.statement===fact && r.status==='INFERRED'));
  // Feature edit invalidates this otherwise identical path as new learning evidence.
  writeFileSync(join(f.project,'Existing.cs'),'public class FeatureOnly {}\n');
  r.model.read=true;r.model.reviewResponse={user:[],observations:[{path:'Existing.cs',line:1,statement:'Not a primary fact'}]};
  await r.send('Inspect feature changes');
  assert.equal((await r.report()).Learning.state,'SKIPPED');
  assert.ok(!JSON.stringify(cli(f.project,['export']).queue).includes('Not a primary fact'));
});

test('missing store and backend failures never stop the normal DSH turn', {timeout:60000}, async t=>{
  const f=fixture(t);
  const absent=join(f.temp,'absent');mkdirSync(absent);
  const r=await runtime(t,absent);
  await r.send('Remember a rule');
  assert.equal(r.model.calls.length,1);
  assert.throws(()=>readFileSync(join(absent,'.knowledge','store.sqlite3')));
  const broken=await runtime(t,f.project,{python:join(f.temp,'missing-python')});
  broken.model.contextReads=1;
  await broken.send('Inspect existing code');
  const report=await broken.report();
  assert.equal(report.Discovery,undefined);
  assert.equal(report.Context.state,'FAILED');
  assert.equal(broken.model.calls.length,2);
});

test('cancelling native Discovery settles process, preserves engineering host and retries on next turn', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess);
  let started, child;
  const ready=new Promise(resolve=>{started=resolve;});
  let intercept=true;
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    if (intercept && spec.argv.includes('scan')) {
      intercept=false;
      child=spawn({...spec,argv:[process.execPath,'-e','setTimeout(()=>{},60000)']});
      started();return child;
    }
    return spawn(spec);
  });
  r.model.read=true;
  r.agent.followup(prompt('Inspect project'));
  await ready;
  r.agent.cancel({kind:'user'});
  await r.agent.whenIdle();
  assert.equal(r.agent.session.snapshotEvents().findLast(e=>e.type==='turn/end').data.reason.kind,'aborted');
  assert.equal(r.model.calls.length,2);
  assert.equal(await child.waitForExit(AbortSignal.timeout(2000)),true);
  assert.equal((await r.report()).Discovery.state,'CANCELLED');
  r.model.read=true;
  await r.send('Inspect project again');
  assert.equal((await r.report()).Discovery.state,'COMPLETED');
  assert.equal(r.model.calls.length,5);
});

test('concurrent root turns share project serialization and unchanged source is not re-extracted', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  const second=await r.harness.create('knowledge-second',{provider:'fixture',model:'fixture'},{cwd:f.project});
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess);
  let running=0,maxRunning=0;
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    const handle=spawn(spec);
    if (spec.argv.includes('scan')) {
      running++;maxRunning=Math.max(maxRunning,running);
      void handle.done.finally(()=>{running--;});
    }
    return handle;
  });
  r.model.read=2;
  r.agent.followup(prompt('Inspect Existing'));
  second.followup(prompt('Inspect Existing'));
  await Promise.all([r.agent.whenIdle(),second.whenIdle()]);
  const reports=[await r.report(),JSON.parse((await r.ctx.commands.find(second,'knowledge-status').handler({agent:second})).text).phases];
  assert.equal(maxRunning,1);
  assert.deepEqual(reports.map(v=>v.Discovery.state).sort(),['COMPLETED','SKIPPED']);
  assert.equal(reports.reduce((sum,v)=>sum+v.Discovery.processed_files,0),1);
  assert.equal(r.model.calls.length,6);
  await r.fiber.dispose();
  await r.send('Запомни: этот плагин выключен.');
  assert.equal(cli(f.project,['memory-inspect']).records.length,0);
});

const capsTool = 'mcp__knowledge__knowledge_capabilities';
const contextTool = 'mcp__knowledge__knowledge_context';
async function callKnowledge(ctx,agent,name,args={}) {
  const result = await ctx.tools.execute({agent,signal:AbortSignal.timeout(15000),
    calls:[{type:'tool-call',id:'test-knowledge',name,arguments:JSON.stringify(args)}]});
  return result.results[0].result;
}
function payload(result) {
  assert.equal(result.isError,false,JSON.stringify(result));
  return JSON.parse(result.content[0].text);
}

test('native Knowledge tools select isolated current projects, switch workspace and disappear without a store', {timeout:60000}, async t=>{
  const a=fixture(t,'AlphaProject'), b=fixture(t,'BetaProject'), r=await runtime(t,a.project);
  const other=await r.harness.create('other-project',{provider:'fixture',model:'fixture'},{cwd:b.project});
  const absent=join(a.temp,'absent');mkdirSync(absent);
  const empty=await r.harness.create('empty-project',{provider:'fixture',model:'fixture'},{cwd:absent});
  assert.equal(r.ctx.tools.getAll(r.agent).filter(tool=>tool.name.startsWith('mcp__knowledge__')).length,16);
  for(const name of ['impact','tests','traceability','decisions','dictionary','architecture','runtime','gaps']){
    const result=await callKnowledge(r.ctx,r.agent,'mcp__knowledge__knowledge_'+name,name==='impact'?{query:'AlphaProject'}:{});
    assert.equal(result.isError!==true,true,name);
  }
  assert.equal(r.ctx.tools.getAll(empty).filter(tool=>tool.name.startsWith('mcp__knowledge__')).length,0);
  // The actual model-facing tool and committed tool result, not just a direct backend call.
  r.model.knowledge=true;
  await r.send('Read Knowledge capabilities');
  assert.ok(r.model.calls[0].tools.some(tool=>tool.name===capsTool));
  const resultEvent=r.agent.session.snapshotEvents().find(e=>e.type==='tool/result');
  assert.ok(resultEvent);
  assert.ok(JSON.stringify(resultEvent.data).includes('knowledge-machine-v2'));
  const [first,second]=await Promise.all([callKnowledge(r.ctx,r.agent,capsTool),callKnowledge(r.ctx,other,capsTool)]);
  assert.equal(payload(first).root,a.project);
  assert.equal(payload(second).root,b.project);
  const symbols='mcp__knowledge__knowledge_symbols';
  assert.ok(payload(first).tools.includes('knowledge_symbols'));
  assert.deepEqual(payload(await callKnowledge(r.ctx,r.agent,symbols,{query:'AlphaProject'})).symbols,[]);
  const disabled=await r.ctx.commands.find(r.agent,'knowledge-semantic-index').handler({
    agent:r.agent,signal:new AbortController().signal});
  assert.equal(disabled.kind,'error');
  assert.match(disabled.text,/configure the trusted semanticAnalyzer/);
  // Materially different approved claims prove the tools read the two separate databases.
  cli(a.project,['scan','--automatic']);
  cli(b.project,['scan','--automatic']);
  function approveAndId(root,label) {
    const plan=cli(root,['prepare']);
    cli(root,['apply','--plan',plan.fingerprint,'--approve',plan.fingerprint]);
    const claim=cli(root,['export']).records.claims.find(row=>row.statement.includes(label));
    assert.ok(claim, label);
    return claim.id;
  }
  const alpha=approveAndId(a.project,'AlphaProject'), beta=approveAndId(b.project,'BetaProject');
  const claimTool='mcp__knowledge__knowledge_get_claim';
  assert.notEqual(alpha,beta);
  const [ownA,ownB,foreignA,foreignB]=await Promise.all([
    callKnowledge(r.ctx,r.agent,claimTool,{identifier:alpha}),
    callKnowledge(r.ctx,other,claimTool,{identifier:beta}),
    callKnowledge(r.ctx,r.agent,claimTool,{identifier:beta}),
    callKnowledge(r.ctx,other,claimTool,{identifier:alpha})
  ]);
  assert.equal(payload(ownA).result,'found');
  assert.equal(payload(ownB).result,'found');
  assert.equal(payload(foreignA).result,'no-match');
  assert.equal(payload(foreignB).result,'no-match');

  // A model cannot choose a different repository through tool arguments.
  assert.equal((await callKnowledge(r.ctx,r.agent,capsTool,{root:b.project})).isError,true);
  assert.equal((await callKnowledge(r.ctx,undefined,capsTool)).isError,true);
  assert.equal((await callKnowledge(r.ctx,empty,capsTool)).isError,true);
  assert.equal((await callKnowledge(r.ctx,r.agent,'mcp__knowledge__knowledge_plan')).isError,true);
  const old=r.ctx.tools.get(capsTool,r.agent);
  await r.ctx.workingDirectory.set(r.agent,b.project);
  assert.notEqual(r.ctx.tools.get(capsTool,r.agent),old);
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,capsTool)).root,b.project);
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'BetaProject'})).ok,true);
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,claimTool,{identifier:beta})).result,'found');
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,claimTool,{identifier:alpha})).result,'no-match');
  assert.equal(payload(await callKnowledge(r.ctx,other,capsTool)).root,b.project);
  await r.ctx.workingDirectory.set(r.agent,absent);
  assert.equal(r.ctx.tools.get(capsTool,r.agent),undefined);
  assert.equal((await callKnowledge(r.ctx,r.agent,capsTool)).isError,true);
  await r.ctx.workingDirectory.set(r.agent,a.project);
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,capsTool)).root,a.project);
  await r.fiber.dispose();
  assert.equal(r.ctx.tools.get(capsTool,r.agent),undefined);
});

test('in-flight readonly call never publishes results from a workspace that changed', {timeout:60000}, async t=>{
  const a=fixture(t), b=fixture(t), r=await runtime(t,a.project);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess);
  let started, release;
  const ready=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  let intercept=true;
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    const handle=spawn(spec);
    if (intercept && spec.argv.includes('knowledge.adapters.dsh.native_read')) {
      intercept=false;
      started();
      return {
        done: Promise.all([handle.done,gate]).then(([outcome])=>outcome),
        waitForExit: handle.waitForExit.bind(handle),
        terminate: handle.terminate.bind(handle),
        collected: handle.collected
      };
    }
    return handle;
  });
  const pending=callKnowledge(r.ctx,r.agent,capsTool);
  await ready;
  try {
    await r.ctx.workingDirectory.set(r.agent,b.project);
    await r.ctx.workingDirectory.set(r.agent,a.project);
  } finally { release(); }
  const result=await pending;
  assert.equal(result.isError,true,JSON.stringify(result));
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,capsTool)).root,a.project);
});

async function phaseSettled(runtime,name,expected){
  const until=Date.now()+20000;
  while(Date.now()<until){
    const row=(await runtime.report())[name];
    if(row&&['COMPLETED','COMPLETED_WITH_GAPS','SKIPPED','FAILED','CANCELLED','BLOCKED'].includes(row.state)){
      if(expected)assert.equal(row.state,expected,JSON.stringify(row));
      return row;
    }
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  assert.fail('Background phase did not settle: '+name);
}

function advancePrimary(f) {
  writeFileSync(join(f.seed,'New.cs'),'public class NewClass {}\n');
  git(f.seed,'add','New.cs');git(f.seed,'commit','-m','New claim');
  git(f.seed,'push',f.origin,'main');git(f.project,'fetch','origin');
}

test('stale primary context schedules scoped update and a subsequent read sees imported knowledge', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  cli(f.project,['manual-init']);advancePrimary(f);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{calls.push(spec.argv);return spawn(spec);});
  // Capability checks and greetings must not trigger maintenance even while stale.
  await r.send('Привет');
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,capsTool)).ok,true);
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,0);
  r.model.contextReads=2;
  await r.send('Inspect Existing');
  await phaseSettled(r,'Auto Update','COMPLETED');
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,1);
  const items=r.agent.session.snapshotEvents().filter(e=>e.type==='tool/result');
  assert.ok(items.some(e=>JSON.stringify(e.data).includes('update-in-progress')));
  const fresh=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'NewClass'}));
  assert.equal(fresh.diagnostics.verification_scope.state,'verified');
  assert.ok(fresh.claims.some(c=>JSON.stringify(c).includes('NewClass')));
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,1);
  assert.equal(cli(f.project,['status-summary']).candidates.pending_unreplaced,0);
});

test('K31 refresh with a drifting remote does not publish the later commit in the same request', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project,{remoteCheckIntervalMs:0});
  cli(f.project,['manual-init']);advancePrimary(f);
  const requested=git(f.project,'rev-parse','refs/remotes/origin/main');
  // Advance origin again without updating the project's tracking ref.
  writeFileSync(join(f.seed,'Later.cs'),'public class LaterClass {}\n');
  git(f.seed,'add','Later.cs');git(f.seed,'commit','-m','Later');git(f.seed,'push',f.origin,'main');
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{calls.push(spec);return spawn(spec);});
  const result=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'LaterClass'}));
  assert.equal(result.partial,true);
  assert.equal(result.claims.length,0);
  await phaseSettled(r,'Auto Update');
  const writes=calls.filter(spec=>spec.argv.includes('auto-update'));
  assert.equal(writes.length,1);
  const request=JSON.parse(writes[0].stdio.stdin.data);
  assert.equal(request.revision,requested);
  assert.match(request.ref,/^[0-9a-f]{64}$/);
  assert.equal(cli(f.project,['status-summary']).primary_snapshot.state,'STALE');
  assert.ok(!cli(f.project,['export']).records.claims.some(c=>c.statement.includes('LaterClass')));
});

test('remote-only advance is fetched on first engineering context read and throttled afterwards', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project,{remoteCheckIntervalMs:900000});
  cli(f.project,['manual-init']);
  const before=git(f.project,'rev-parse','refs/remotes/origin/main');
  // Age the successful fetch deterministically; do not fetch in the checkout.
  command(f.project,python,['-I','-B','-c',
    "import sqlite3,json; db=sqlite3.connect('.knowledge/store.sqlite3'); k='publication-fetch-v1'; v=json.loads(db.execute('SELECT value FROM metadata WHERE key=?',(k,)).fetchone()[0]); v['at']='2000-01-01T00:00:00+00:00'; db.execute('UPDATE metadata SET value=? WHERE key=?',(json.dumps(v),k)); db.commit()"]);
  writeFileSync(join(f.seed,'RemoteOnly.cs'),'public class RemoteOnlyWidget {}\n');
  git(f.seed,'add','RemoteOnly.cs');git(f.seed,'commit','-m','Remote only');git(f.seed,'push',f.origin,'main');
  assert.equal(git(f.project,'rev-parse','refs/remotes/origin/main'),before);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{calls.push(spec.argv);return spawn(spec);});
  await r.send('Привет');
  assert.equal(calls.filter(a=>a.includes('primary-check')).length,0);
  const value=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'RemoteOnlyWidget'}));
  assert.equal(value.partial,true);
  assert.equal(value.diagnostics.remote_check.state,'PENDING');
  await phaseSettled(r,'Remote Check','COMPLETED');
  await phaseSettled(r,'Auto Update','COMPLETED');
  const refreshed=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'RemoteOnlyWidget'}));
  assert.ok(refreshed.claims.some(c=>c.statement.includes('RemoteOnlyWidget')),JSON.stringify(refreshed));
  assert.equal(calls.filter(a=>a.includes('primary-check')).length,1);
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,1);
  assert.equal(git(f.project,'rev-parse','HEAD'),before);
  await callKnowledge(r.ctx,r.agent,contextTool,{task:'RemoteOnlyWidget'});
  assert.equal(calls.filter(a=>a.includes('primary-check')).length,1);
  assert.ok(calls.filter(a=>a.includes('--worker')).length>=1);
});

test('S01 slow maintenance does not delay the next model step or turn end',{timeout:60000},async t=>{
  const f=fixture(t),r=await runtime(t,f.project);
  cli(f.project,['manual-init']);advancePrimary(f);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess);
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  t.after(release);
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    const handle=spawn(spec);
    if(!spec.argv.includes('auto-update'))return handle;
    return {done:Promise.all([handle.done,gate]).then(([outcome])=>outcome),
      waitForExit:handle.waitForExit.bind(handle),terminate:handle.terminate.bind(handle),collected:handle.collected};
  });
  r.model.contextReads=1;r.model.contextTask='NewClass';
  try{
    await Promise.race([r.send('Inspect new class'),new Promise((_,reject)=>{
      const timer=setTimeout(()=>reject(Error('foreground waited for maintenance')),8000);timer.unref();
    })]);
    const result=r.agent.session.snapshotEvents().find(e=>e.type==='tool/result'&&JSON.stringify(e.data).includes('update-in-progress'));
    assert.ok(result);
    assert.match(JSON.parse(result.data.message.content[0].text).maintenance.operation_id,/^[a-f0-9-]{36}$/);
    assert.ok(!JSON.stringify(r.model.calls.at(-1)).includes('completed_contexts'));
  }finally{release();}
  await phaseSettled(r,'Auto Update','COMPLETED');
  const fresh=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'NewClass'}));
  assert.ok(fresh.claims.some(c=>c.statement.includes('NewClass')));
});

test('S03 native context deadline includes a stalled managed read',{timeout:60000},async t=>{
  const f=fixture(t),r=await runtime(t,f.project,{contextTimeoutMs:1000,persistentReads:false,autoUpdateOnStale:false});
  cli(f.project,['manual-init']);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess);
  let release,seen=false;
  const gate=new Promise(resolve=>{release=resolve;});
  t.after(release);
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    const handle=spawn(spec);
    if(!spec.argv.includes('knowledge.adapters.dsh.native_read'))return handle;
    seen=true;
    return {done:Promise.all([handle.done,gate]).then(([outcome])=>outcome),
      waitForExit:handle.waitForExit.bind(handle),terminate:handle.terminate.bind(handle),collected:handle.collected};
  });
  const start=performance.now();
  try{
    const value=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'Existing'}));
    assert.equal(seen,true);
    assert.equal(value.result,'context-timeout');
    assert.equal(value.partial,true);
    assert.deepEqual(value.claims,[]);
    assert.ok(performance.now()-start<3000);
  }finally{release();}
});

test('automatic maintenance failure leaves stale context diagnostic and does not retry in the same turn', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  cli(f.project,['manual-init']);advancePrimary(f);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    calls.push(spec.argv);
    if(spec.argv.includes('auto-update')) throw Error('fixture maintenance failed');
    return spawn(spec);
  });
  r.model.contextReads=2;
  await r.send('Inspect Existing');
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,1);
  await phaseSettled(r,'Auto Update','FAILED');
  const results=r.agent.session.snapshotEvents().filter(e=>e.type==='tool/result');
  assert.ok(results.some(e=>JSON.stringify(e.data).includes('update-in-progress')));
  r.model.contextReads=1;
  await r.send('Inspect again');
  await phaseSettled(r,'Auto Update','FAILED');
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,2);
});

test('automatic stale update can be disabled; readonly context stays readonly', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project,{autoUpdateOnStale:false});
  cli(f.project,['manual-init']);advancePrimary(f);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{calls.push(spec.argv);return spawn(spec);});
  const before=readFileSync(join(f.project,'.knowledge','store.sqlite3'));
  const value=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'Existing'}));
  assert.equal(value.result,'primary-snapshot-refresh-required');
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,0);
  assert.deepEqual(readFileSync(join(f.project,'.knowledge','store.sqlite3')),before);
});

test('concurrent stale context calls share the same maintenance lock and do not update twice', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  cli(f.project,['manual-init']);advancePrimary(f);
  const other=await r.harness.create('other-root',{provider:'fixture',model:'fixture'},{cwd:f.project});
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{calls.push(spec.argv);return spawn(spec);});
  const results=await Promise.all([callKnowledge(r.ctx,r.agent,contextTool,{task:'Existing'}),callKnowledge(r.ctx,other,contextTool,{task:'NewClass'})]);
  const receipts=results.map(payload);
  assert.ok(receipts.every(x=>x.maintenance?.reason==='update-in-progress'));
  assert.equal(receipts[0].maintenance.operation_id,receipts[1].maintenance.operation_id);
  await phaseSettled(r,'Auto Update','COMPLETED');
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,1);
});

test('already scanned primary is published automatically even when the query budget is 256 bytes', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  cli(f.project,['manual-init']);advancePrimary(f);cli(f.project,['scan','--automatic']);
  assert.equal(cli(f.project,['status-summary']).primary_snapshot.publication.state,'PENDING');
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{calls.push(spec);return spawn(spec);});
  const small=await callKnowledge(r.ctx,r.agent,contextTool,{task:'NewClass',max_bytes:256});
  assert.ok(Buffer.byteLength(small.content[0].text,'utf8')<=256);
  assert.equal(payload(small).maintenance.action,'none');
  await phaseSettled(r,'Auto Update');
  const writes=calls.filter(spec=>spec.argv.includes('auto-update'));
  assert.equal(writes.length,1);
  assert.equal(JSON.parse(writes[0].stdio.stdin.data).action,'import');
  assert.ok(!calls.some(spec=>spec.argv.includes('manual-update')||spec.argv.includes('scan')));
  const fresh=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'NewClass'}));
  assert.ok(fresh.claims.some(c=>c.statement.includes('NewClass')));
  assert.equal(cli(f.project,['status-summary']).primary_snapshot.publication.state,'APPLIED');
});

test('an unchanged overlapping review conflict never retries automatic writes in another turn', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  cli(f.project,['manual-init']);advancePrimary(f);cli(f.project,['scan','--automatic']);
  const pending=cli(f.project,['export']).queue.find(row=>row.status==='pending').payload;
  pending.source=null;pending.reason='Synthetic explicit overlapping review';
  for(const op of pending.operations)if(op.kind==='claims')op.payload.statement='Synthetic conflicting meaning';
  const input=join(f.temp,'candidate.json');
  writeFileSync(input,JSON.stringify(pending));cli(f.project,['submit','--input',input]);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{calls.push(spec.argv);return spawn(spec);});
  const blocked=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'NewClass'}));
  assert.equal(blocked.maintenance.action,'none');
  assert.equal(blocked.maintenance.reason,'update-in-progress');
  await phaseSettled(r,'Auto Update');
  const verifiedBlock=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'NewClass'}));
  assert.equal(verifiedBlock.diagnostics.verification_scope.publication.state,'BLOCKED');
  assert.ok(!blocked.claims.some(c=>c.statement.includes('NewClass')||c.statement.includes('Synthetic conflicting meaning')));
  const before=readFileSync(join(f.project,'.knowledge','store.sqlite3'));
  const independent=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'Existing'}));
  assert.ok(independent.claims.some(c=>c.statement.includes('Existing')));
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,1);
  assert.deepEqual(readFileSync(join(f.project,'.knowledge','store.sqlite3')),before);
  assert.equal(cli(f.project,['status-summary']).next_action,'review-import-conflict');
});

test('switching workspace during automatic publication never delivers old-project results', {timeout:60000}, async t=>{
  const a=fixture(t), b=fixture(t,'OtherProject'), r=await runtime(t,a.project);
  cli(a.project,['manual-init']);advancePrimary(a);cli(a.project,['scan','--automatic']);
  cli(b.project,['manual-init']);
  const before=readFileSync(join(b.project,'.knowledge','store.sqlite3'));
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess);
  let started, release;
  const ready=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{release=resolve;});
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    const handle=spawn(spec);
    if(!spec.argv.includes('auto-update'))return handle;
    started();
    return {done:Promise.all([handle.done,gate]).then(([outcome])=>outcome),
      waitForExit:handle.waitForExit.bind(handle),terminate:handle.terminate.bind(handle),collected:handle.collected};
  });
  const pending=callKnowledge(r.ctx,r.agent,contextTool,{task:'NewClass'});
  const receipt=payload(await pending);
  assert.equal(receipt.maintenance.reason,'update-in-progress');
  await ready;
  try {
    await r.ctx.workingDirectory.set(r.agent,b.project);
  } finally {release();}
  const other=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'OtherProject'}));
  assert.ok(other.claims.some(c=>c.statement.includes('OtherProject')));
  assert.ok(!other.claims.some(c=>c.statement.includes('NewClass')));
  assert.deepEqual(readFileSync(join(b.project,'.knowledge','store.sqlite3')),before);
});

test('second primary shift before scoped import refuses the obsolete request', {timeout:60000}, async t=>{
  const f=fixture(t), r=await runtime(t,f.project);
  cli(f.project,['manual-init']);advancePrimary(f);cli(f.project,['scan','--automatic']);
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess), calls=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    calls.push(spec.argv);
    if(spec.argv.includes('auto-update')){
      writeFileSync(join(f.seed,'Later.cs'),'public class LaterClass {}\n');
      git(f.seed,'add','Later.cs');git(f.seed,'commit','-m','second primary change');
      git(f.seed,'push',f.origin,'main');git(f.project,'fetch','origin');
    }
    return spawn(spec);
  });
  const value=payload(await callKnowledge(r.ctx,r.agent,contextTool,{task:'NewClass'}));
  assert.equal(value.maintenance.action,'none');
  assert.equal(value.maintenance.reason,'update-in-progress');
  await phaseSettled(r,'Auto Update');
  assert.equal(calls.filter(a=>a.includes('auto-update')).length,1);
  assert.ok(!cli(f.project,['export']).records.claims.some(c=>c.statement.includes('NewClass')));
});

test('knowledge-status reports database and snapshot without writes or model calls', {timeout:60000}, async t=>{
  const f=fixture(t,'Existing',false), r=await runtime(t,f.project);
  const invoke=async name=>(await r.ctx.commands.execute(r.agent,'/'+name,[],new AbortController().signal)).result;
  const absent=JSON.parse((await invoke('knowledge-status')).text);
  assert.equal(absent.database.present,false);
  assert.equal(absent.next_action,'/knowledge-init');
  assert.throws(()=>readFileSync(join(f.project,'.knowledge','store.sqlite3')));
  await invoke('knowledge-init');
  const db=join(f.project,'.knowledge','store.sqlite3');
  const before=readFileSync(db);
  const status=JSON.parse((await invoke('knowledge-status')).text);
  assert.ok(status.ok,JSON.stringify(status));
  assert.ok(status.knowledge.confirmed_active>0);
  assert.equal(status.candidates.pending_unreplaced,0);
  assert.ok(status.candidates.imported>0);
  assert.equal(status.primary_snapshot.state,'CURRENT');
  assert.equal(status.primary_snapshot.remote_checked,false);
  assert.ok(status.primary_snapshot.snapshot_captured_at);
  assert.ok(status.knowledge.last_canonical_revision_at);
  assert.equal(status.database.size_bytes,before.length);
  assert.deepEqual(readFileSync(db),before);
  assert.equal(r.model.calls.length,0);
  assert.equal((await invoke('knowledge-status extra')).kind,'error');
  await r.send('Привет');
  assert.equal((await r.report()).Learning.state,'SKIPPED');
  const other=fixture(t,'Other',false);
  await r.ctx.workingDirectory.set(r.agent,other.project);
  const changed=JSON.parse((await invoke('knowledge-status')).text);
  assert.equal(changed.project,other.project);
  assert.equal(changed.database.present,false);
  assert.deepEqual(changed.phases,{});
});

test('Confluence MCP read automatically collects candidates and explicit update imports them', {timeout:180000}, async t=>{
  const f=fixture(t),r=await runtime(t,f.project);
  const quote='Checkout requires a shipping address.';
  let page={id:'101',version:52,type:'page',title:'Checkout',
    url:'https://docs.example.invalid/pages/viewpage.action?pageId=101',
    space:{key:'TEST',name:'Fixture'},author:'Fixture',
    version_date:'2026-12-22T10:01:37.913+03:00',
    attachments:[{id:'102',type:'attachment',title:'example.txt',download_url:'/download/attachments/101/example.txt'}],
    content:{value:quote+' 🚀',format:'markdown'}};
  const name='mcp__confluence__confluence_get_page';
  const tool={name,description:'Fixture Confluence page read',
    parameters:{type:'object',properties:{page_id:{type:'string'}},required:['page_id']},
    output:{schema:{type:'object',properties:{content:{type:'array',items:{}}},required:['content']},
      render:(_args,value)=>value.content},
    execute:async()=>({content:[{type:'text',text:JSON.stringify({metadata:page})}]})};
  r.ctx.tools.include({get:n=>n===name?tool:undefined,getAll:()=>[tool]});
  r.model.confluenceReview={findings:[{statement:quote,evidence:[1,1],role:'requirement'}]};
  r.model.confluenceRead=true;
  await r.send('Study Confluence page 101');
  let status=cli(f.project,['status-summary']);
  assert.equal(status.confluence.pages,1);
  assert.equal(status.confluence.analyzed_pages,1);
  assert.equal(status.confluence.pending_candidates,1);
  assert.equal(status.knowledge.claims,0);
  let phases=await r.report();
  assert.equal(phases['Confluence Learning'].state,'COMPLETED',JSON.stringify(phases));
  assert.equal(phases['Confluence Learning'].candidate_count,1);
  assert.equal(phases.Discovery,undefined);
  r.model.confluenceRead=true;
  await r.send('Study again');
  assert.equal(r.model.calls.filter(c=>c.purpose==='knowledge-confluence-learning').length,1);
  assert.equal((await r.report())['Confluence Learning'].pages_unchanged,1);
  assert.equal(cli(f.project,['status-summary']).confluence.pending_candidates,1);
  const update=await r.ctx.commands.find(r.agent,'knowledge-update').handler({agent:r.agent,signal:new AbortController().signal});
  assert.equal(update.kind,'success',update.text);
  status=cli(f.project,['status-summary']);
  assert.equal(status.confluence.applied_pages,1);
  assert.equal(status.confluence.imported_candidates,1);
  assert.ok(cli(f.project,['export']).records.claims.some(c=>c.statement===quote));
  assert.ok(cli(f.project,['validate']).ok);
  // Incomplete response cannot register or certify a partial revision.
  page={...page,version:53,truncated:true};
  r.model.confluenceRead=true;
  await r.send('Study changed page');
  assert.equal((await r.report())['Confluence Learning'].state,'COMPLETED_WITH_GAPS');
  assert.equal(cli(f.project,['status-summary']).confluence.snapshots,1);
  // Explicit command sends an ordinary user-authorized study turn.
  page={...page,version:53,truncated:false,content:{value:'Checkout requires email.',format:'markdown'}};
  r.model.confluenceReview={findings:[{statement:'Checkout requires email.',evidence:[1,1],role:'requirement'}]};
  r.model.confluenceRead=true;
  const cmd=r.ctx.commands.find(r.agent,'knowledge-confluence');
  assert.equal((await cmd.handler({agent:r.agent,rawInput:'',signal:new AbortController().signal})).kind,'success');
  assert.equal((await cmd.handler({agent:r.agent,rawInput:'101',signal:new AbortController().signal})).kind,'success');
  await r.agent.whenIdle();
  status=cli(f.project,['status-summary']);
  assert.equal(status.confluence.snapshots,2);
  assert.equal(status.confluence.pending_candidates,1);
  // The collection tool cannot apply/approve a plan or choose another project.
  const collection='mcp__knowledge__knowledge_confluence';
  assert.equal((await callKnowledge(r.ctx,r.agent,collection,{action:'apply',request:{}})).isError,true);
  assert.equal((await callKnowledge(r.ctx,r.agent,collection,{action:'inventory',request:{},root:f.seed})).isError,true);
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,collection,{action:'inventory',request:{}})).ok,true);
  const collect=async (action,request)=>payload(await callKnowledge(r.ctx,r.agent,collection,{action,request}));
  const explicitPage={instance:'approved-other-site',page_id:'201',version:1,title:'Fallback page',
    url:'https://other.example.invalid/wiki/pages/201',content:'Explicit documentation rule.',
    representation:'text',retrieved_at:new Date().toISOString()};
  const reg=await collect('register_snapshot',explicitPage);
  const chunk=await collect('snapshot',{snapshot:reg.source.snapshot});
  const queued=await collect('analyze',{source:reg.source,complete:true,findings:[{
    statement:explicitPage.content,quote:explicitPage.content,role:'requirement'}],
    coverage:{...chunk.coverage_binding,chunks:[chunk.analysis_chunk]}});
  assert.equal(queued.candidates.length,1);
  assert.equal(cli(f.project,['status-summary']).confluence.pending_candidates,2);
  // An invalid evidence anchor must not certify coverage or create candidates.
  // Retry the durable snapshot with a Unicode page spanning multiple chunks.
  const longQuote='Long page requires validation.';
  page={id:'301',version:1,title:'Long page',url:'https://docs.example.invalid/wiki/pages/301',
    content:{value:'🚀'.repeat(6000)+'\n'+longQuote,format:'markdown'}};
  r.model.confluenceReview={findings:[{statement:'Invented.',evidence:[999,999],role:'requirement'}]};
  r.model.confluenceRead=true;
  await r.send('Study long Confluence page');
  let longStatus=cli(f.project,['status-summary']).confluence;
  assert.equal(longStatus.pages_needing_analysis,1);
  assert.equal(longStatus.pending_candidates,2);
  assert.equal((await r.report())['Confluence Learning'].gap_reasons['invalid-evidence-range'],1);
  assert.equal((await r.report())['Confluence Learning'].review_retries,2);
  assert.deepEqual((await r.report())['Confluence Learning'].page_failures,[{page_id:'301',version:1,reason:'invalid-evidence-range',offset:0}]);
  r.model.confluenceReview=request=>{
    const {segments}=JSON.parse(request.messages[0].content[0].text);
    const segment=segments.find(s=>s.text.includes(longQuote));
    return {findings:segment?[{statement:longQuote,evidence:[segment.id,segment.id],role:'requirement'}]:[]};
  };
  assert.equal((await cmd.handler({agent:r.agent,rawInput:'',signal:new AbortController().signal})).kind,'success');
  longStatus=cli(f.project,['status-summary']).confluence;
  assert.equal(longStatus.pages_needing_analysis,0);
  assert.equal(longStatus.pending_candidates,3);
  // Reproduce a pre-existing backlog: seven pages registered via the
  // explicit collection tool, with no recognized Confluence read in this turn.
  for (let i=0;i<7;i++) await collect('register_snapshot',{...explicitPage,page_id:String(401+i),
    content:'Saved documentation rule '+i+'.'});
  assert.equal(cli(f.project,['status-summary']).confluence.pages_needing_analysis,7);
  assert.equal(cli(f.project,['status-summary']).next_action,'/knowledge-confluence');
  r.model.confluenceReview=request=>{
    const {segments}=JSON.parse(request.messages[0].content[0].text);
    return {findings:[{statement:segments[0].text,evidence:[1,1],role:'requirement'}]};
  };
  r.model.confluenceRead=true;
  await r.send('Study the already analyzed long page again');
  assert.equal((await r.report())['Confluence Learning'].pages_analyzed,7);
  assert.equal(cli(f.project,['status-summary']).confluence.pages_needing_analysis,0);
  assert.equal(cli(f.project,['status-summary']).confluence.pending_candidates,10);
  // A persisted partial coverage window is reused, not sent to the reviewer again.
  const partial=await collect('register_snapshot',{...explicitPage,page_id:'501',
    content:'a'.repeat(2000)+'Remaining rule.'});
  const first=await collect('snapshot',{snapshot:partial.source.snapshot});
  await collect('analyze',{source:partial.source,complete:false,findings:[],
    coverage:{...first.coverage_binding,chunks:[first.analysis_chunk]}});
  const calls=r.model.calls.length;
  assert.equal((await cmd.handler({agent:r.agent,rawInput:'',signal:new AbortController().signal})).kind,'success');
  const reviews=r.model.calls.slice(calls).filter(c=>c.purpose==='knowledge-confluence-learning');
  assert.equal(reviews.length,1);
  assert.equal(JSON.parse(reviews[0].messages[0].content[0].text).segments.map(s=>s.text).join(''),'Remaining rule.');
  assert.equal(cli(f.project,['status-summary']).confluence.pages_needing_analysis,0);
  // An explicit native registration during a turn also triggers durable review.
  r.model.collectionSnapshot={...explicitPage,page_id:'601',content:'Native collection rule.'};
  await r.send('Register the complete snapshot');
  assert.equal((await r.report())['Confluence Learning'].pages_read,0);
  assert.equal((await r.report())['Confluence Learning'].pages_analyzed,1);
  // A conflicting same-version body must not overwrite or analyze that page,
  // but it must not prevent analysis of an unrelated registered page.
  await collect('register_snapshot',{...explicitPage,instance:'https://docs.example.invalid',
    page_id:'701',content:'Original registered body.'});
  await collect('register_snapshot',{...explicitPage,page_id:'702',content:'Unaffected pending rule.'});
  page={id:'701',version:1,title:'Conflict',url:'https://docs.example.invalid/wiki/pages/701',
    content:{value:'Different body at the same version.',format:'text'}};
  r.model.confluenceRead=true;
  await r.send('Study conflicting page');
  const conflictPhase=(await r.report())['Confluence Learning'];
  assert.equal(conflictPhase.gap_reasons['confluence-version-content-conflict'],1);
  assert.equal(conflictPhase.pages_analyzed,1);
  assert.equal(cli(f.project,['status-summary']).confluence.pages_needing_analysis,1);
  // Conflict survives another pass until the saved version is retrieved consistently.
  await cmd.handler({agent:r.agent,rawInput:'',signal:new AbortController().signal});
  assert.equal(cli(f.project,['status-summary']).confluence.capture_required,1);
  assert.equal(cli(f.project,['status-summary']).confluence.pages_needing_analysis,1);
  await collect('register_snapshot',{...explicitPage,instance:'https://docs.example.invalid',
    page_id:'701',content:'Original registered body.'});
  await cmd.handler({agent:r.agent,rawInput:'',signal:new AbortController().signal});
  assert.equal(cli(f.project,['status-summary']).confluence.pages_needing_analysis,0);
  const imported=await r.ctx.commands.find(r.agent,'knowledge-update').handler({agent:r.agent,signal:new AbortController().signal});
  assert.equal(imported.kind,'success',imported.text);
  assert.equal(cli(f.project,['status-summary']).confluence.pending_candidates,0);
  assert.ok(cli(f.project,['export']).records.claims.some(c=>c.statement==='Saved documentation rule 0.'));

  assert.ok(cli(f.project,['validate']).ok);
});

test('durable Confluence cursor gives the ninth page a chance despite eight failing pages', {timeout:120000}, async t=>{
  const f=fixture(t),r=await runtime(t,f.project);
  const collect=async(action,request)=>payload(await callKnowledge(r.ctx,r.agent,
    'mcp__knowledge__knowledge_confluence',{action,request}));
  const pages=[];
  for(let i=0;i<9;i++){
    const title='RoundRobin'+i, page_id=String(1100+i);
    const registered=await collect('register_snapshot',{instance:'https://docs.example.invalid',page_id,version:1,
      title,url:'https://docs.example.invalid/wiki/pages/'+page_id,content:'Rule '+i+'.',
      representation:'text',retrieved_at:new Date().toISOString()});
    pages.push({title,identity:registered.source.identity});
  }
  pages.sort((a,b)=>a.identity.localeCompare(b.identity));
  const ninth=pages[8].title,attempted=[];
  r.model.confluenceReview=request=>{
    const {title}=JSON.parse(request.messages[0].content[0].text);
    attempted.push(title);
    return title===ninth?{findings:[]}:{finish:'error',findings:[]};
  };
  const cmd=r.ctx.commands.find(r.agent,'knowledge-confluence');
  const pass=()=>cmd.handler({agent:r.agent,rawInput:'',signal:new AbortController().signal});
  await pass();
  assert.equal(attempted.length,8);
  assert.ok(!attempted.includes(ninth));
  await pass();
  assert.equal(attempted[8],ninth);
  const status=cli(f.project,['status-summary']).confluence;
  assert.equal(status.status_totals.ANALYZED_NO_CLAIMS,1);
  assert.ok(status.analysis_delayed>=7);
  assert.equal(status.pending_candidates,0);
});

test('Confluence review recovers from token limits and malformed findings without certifying failed chunks', {timeout:60000}, async t=>{
  const f=fixture(t),r=await runtime(t,f.project);
  const collect=async(action,request)=>payload(await callKnowledge(r.ctx,r.agent,
    'mcp__knowledge__knowledge_confluence',{action,request}));
  const facts=['Первая настройка: **точное значение** 🚀.',
    'Second chunk requires review.','Third chunk must be retained.'];
  const padded=fact=>fact+'\n'+' '.repeat(2000-Array.from(fact+'\n').length);
  const content=padded(facts[0])+padded(facts[1])+facts[2];
  const source={instance:'https://docs.example.invalid',page_id:'901',version:1,title:'Review recovery',
    url:'https://docs.example.invalid/wiki/pages/901',content,representation:'markdown',retrieved_at:new Date().toISOString()};
  await collect('register_snapshot',source);
  const cmd=r.ctx.commands.find(r.agent,'knowledge-confluence');
  const resume=()=>cmd.handler({agent:r.agent,rawInput:'',signal:new AbortController().signal});
  let repair=false;
  const requests=[];
  r.model.confluenceReview=request=>{
    const {segments,retry}=JSON.parse(request.messages[0].content[0].text);
    const text=segments.map(s=>s.text).join('');
    requests.push({text,retry});
    if (Array.from(text).length>2000) return {findings:[],finish:'max-tokens'};
    const fact=facts.find(f=>text.startsWith(f));
    assert.ok(fact);
    if (fact===facts[1] && !repair) return {findings:[{statement:fact,role:'unknown',evidence:[1,1]}]};
    // Even if the model adds an incorrect quote, only the validated source
    // segment is used as evidence. Other unsolicited fields are discarded.
    return {findings:[{statement:fact,role:'requirement',evidence:[1,1],quote:'not present in the source'}]};
  };
  await resume();
  const failed=(await r.report())['Confluence Learning'];
  assert.equal(failed.state,'COMPLETED_WITH_GAPS');
  assert.equal(failed.pages_analyzed,0);
  assert.equal(failed.review_retry_reasons['review-max-tokens'],2);
  assert.equal(failed.review_retry_reasons['invalid-finding-role'],1);
  assert.deepEqual(failed.page_failures,[{page_id:'901',version:1,reason:'invalid-finding-role',offset:2000}]);
  let summary=cli(f.project,['status-summary']).confluence;
  assert.equal(summary.status_totals.PARTIAL_ANALYSIS,1);
  assert.equal(summary.pending_candidates,0);
  const inventory=await collect('inventory',{});
  const saved=inventory.rows.find(row=>row.page_id==='901');
  const progress=await collect('resume_analysis',{checkpoint:saved.analysis_checkpoint});
  assert.equal(progress.coverage.continuous_until,2000);
  assert.equal(progress.persisted_findings,1);

  repair=true;
  requests.length=0;
  await resume();
  const recovered=(await r.report())['Confluence Learning'];
  assert.equal(recovered.state,'COMPLETED');
  assert.equal(recovered.pages_analyzed,1);
  assert.equal(recovered.pages_failed,0);
  assert.equal(requests.some(row=>row.text.includes(facts[0])),false);
  summary=cli(f.project,['status-summary']).confluence;
  assert.equal(summary.pages_needing_analysis,0);
  assert.equal(summary.pending_candidates,1);

  // A short single-window page also gets one correction attempt for bad JSON.
  await collect('register_snapshot',{...source,page_id:'902',content:'Single-window requirement.'});
  let attempts=0;
  r.model.confluenceReview=()=>{
    attempts++;
    return attempts===1?{findings:null}:{findings:[{statement:'Single-window requirement.',role:'requirement',evidence:[1,1]}]};
  };
  await resume();
  assert.equal(attempts,2);
  assert.equal((await r.report())['Confluence Learning'].review_retry_reasons['invalid-review-json'],1);
  assert.equal(cli(f.project,['status-summary']).confluence.pages_needing_analysis,0);
  const updated=await r.ctx.commands.find(r.agent,'knowledge-update').handler({agent:r.agent,signal:new AbortController().signal});
  assert.equal(updated.kind,'success',updated.text);
  const records=cli(f.project,['export']).records;
  for (const fact of facts) {
    const claim=records.claims.find(c=>c.statement===fact);
    assert.ok(claim,fact);
    assert.ok(records.evidence.some(e=>claim.evidence.includes(e.id) && e.description.includes(fact)));
  }
  assert.ok(records.evidence.every(e=>e.description!=='not present in the source'));
  assert.ok(cli(f.project,['validate']).ok);
});

test('Knowledge calls existing Roslyn MCP through the DSH registry and stores only worktree navigation', {timeout:60000}, async t=>{
  const f=fixture(t,'AlphaProject'),foreign=fixture(t,'AlphaProject'),r=await runtime(t,f.project);
  const calls=[], name='mcp__knowledge__knowledge_symbols';
  writeFileSync(join(f.project,'Fixture.sln'),'fixture solution');
  const provider=(tool,properties,required,reply)=>({
    name:'mcp__roslyn__'+tool,description:'Fixture read-only '+tool,
    parameters:{type:'object',properties,required},
    output:{schema:{type:'object',properties:{content:{type:'array',items:{}}},required:['content']},render:(_args,value)=>value.content},
    execute:async args=>{calls.push([tool,args]);return {content:[{type:'text',text:JSON.stringify(reply(args))}]};}
  });
  const definitions=[
    provider('search_symbols',{solutionPath:{type:'string'},query:{type:'string'},maxResults:{type:'integer'},exactMatch:{type:'boolean'}},['solutionPath','query'],args=>{
      assert.equal(args.solutionPath,join(f.project,'Fixture.sln'));
      return {success:true,data:{symbols:[
        {name:'AlphaProject',fullyQualifiedName:'Fixture.AlphaProject',file:join(f.project,'Existing.cs'),line:1,column:14},
        {name:'AlphaProject',fullyQualifiedName:'Fixture.AlphaProject',file:join(foreign.project,'Existing.cs'),line:1,column:14}]}};}),
    provider('find_references',{solutionPath:{type:'string'},sourceFile:{type:'string'},symbolName:{type:'string'},line:{type:'integer'},maxResults:{type:'integer'}},
      ['solutionPath','sourceFile'],args=>{
        assert.equal(args.solutionPath,join(f.project,'Fixture.sln'));
        return {success:true,data:{references:[{file:join(f.project,'Existing.cs'),line:1,column:14}]}};}),
    provider('find_implementations',{solutionPath:{type:'string'},sourceFile:{type:'string'},symbolName:{type:'string'},line:{type:'integer'}},
      ['solutionPath','sourceFile'],()=>({success:true,data:{implementations:[{name:'Implementation',file:join(f.project,'Existing.cs'),line:1,column:14}]}}))
  ];
  r.ctx.tools.include({get:n=>definitions.find(x=>x.name===n),getAll:()=>definitions});
  const cap=payload(await callKnowledge(r.ctx,r.agent,capsTool));
  assert.deepEqual(cap.semantic_mcp.tools.roslyn,['search_symbols','find_references','find_implementations']);
  const result=payload(await callKnowledge(r.ctx,r.agent,name,{query:'AlphaProject'}));
  assert.equal(result.result,'navigation-hints',JSON.stringify(result));
  assert.deepEqual(result.symbols,[]);
  assert.deepEqual(result.relationships,[]);
  const nav=result.provider_navigation;
  assert.equal(nav.authority,'live-mcp-navigation-only');
  assert.equal(nav.provider_revision_verified,false);
  assert.equal(nav.hints.length,3);
  assert.equal(nav.hints[0].path,'Existing.cs');
  assert.equal(nav.hints[1].kind,'reference');
  assert.equal(nav.capture.checkout_head_at_capture,git(f.project,'rev-parse','HEAD'));
  assert.equal(nav.hints[2].kind,'implementation');
  assert.equal(calls.length,3);
  assert.ok(cli(f.project,['validate']).ok);
  const stored=JSON.parse(command(f.project,python,['-c',
    "import sqlite3,json; db=sqlite3.connect('.knowledge/tmp/semantic-index-v1.sqlite3'); print(db.execute('select payload from semantic_navigation_observations').fetchone()[0])"]));
  assert.equal(stored.hints.length,3);
  assert.equal(stored.authority,'live-mcp-navigation-only');
  // An explicit compilation scope never consumes a workspace observation.
  const explicit=payload(await callKnowledge(r.ctx,r.agent,name,{query:'AlphaProject',configuration:'Release'}));
  assert.equal(explicit.provider_navigation,undefined);
  assert.equal(calls.length,3);
  // Multiple solutions require an explicit selection, not a guess.
  writeFileSync(join(f.project,'Other.sln'),'other solution');
  const ambiguous=payload(await callKnowledge(r.ctx,r.agent,name,{query:'AlphaProject'}));
  assert.equal(ambiguous.provider_navigation.providers.roslyn,'provider-solution-unavailable-or-ambiguous');
  assert.equal(calls.length,3);
  const explicitSolution=payload(await callKnowledge(r.ctx,r.agent,name,{query:'AlphaProject',solution:'Fixture.sln'}));
  assert.equal(explicitSolution.result,'navigation-hints');
  assert.equal(calls.length,6);
  // Actual DSH tool policy is consulted for every nested dispatch.
  let blocked=true;
  r.ctx.on('tools/pre-execute',async(exec,next)=>blocked&&exec.name==='mcp__roslyn__search_symbols'
    ? {kind:'deny',reason:'fixture policy'}:next());
  const denied=payload(await callKnowledge(r.ctx,r.agent,name,{query:'AlphaProject',solution:'Fixture.sln'}));
  assert.equal(denied.provider_navigation.providers.roslyn,'provider-call-failed');
  assert.equal(denied.provider_navigation.hints.length,0);
  assert.equal(calls.length,6);
  blocked=false;
  r.model.semanticQuery={query:'AlphaProject',solution:'Fixture.sln'};
  await r.send('Inspect AlphaProject C# symbol');
  const event=r.agent.session.snapshotEvents().findLast(e=>e.type==='tool/result');
  assert.ok(JSON.stringify(event.data).includes('navigation-hints'),JSON.stringify(event.data));
  assert.equal(calls.length,9);
});

test('Serena relative paths require active project identity and changed source never becomes compiler evidence', {timeout:60000}, async t=>{
  const f=fixture(t,'AlphaProject'),foreign=fixture(t,'AlphaProject'),r=await runtime(t,f.project);
  let active=foreign.project, seen=[];
  const provider=(tool,properties,required,reply)=>({
    name:'mcp__serena__'+tool,description:'Fixture read-only '+tool,parameters:{type:'object',properties,required},
    output:{schema:{type:'object',properties:{content:{type:'array',items:{}}},required:['content']},render:(_args,value)=>value.content},
    execute:async args=>{seen.push(tool);return {content:[{type:'text',text:JSON.stringify(reply(args))}]};}
  });
  const definitions=[
    provider('get_current_config',{},[],()=>'Current configuration:\nActive project: Project\nAvailable projects:\nProject\nActive context: ide'),
    provider('initial_instructions',{},[],()=>`<serena>\n<active-project>\nThe project with name 'Project' at ${active} is activated.\n</active-project>\n</serena>`),
    provider('find_symbol',{name_path_pattern:{type:'string'},include_body:{type:'boolean'}},['name_path_pattern'],
      ()=>[{name_path:'AlphaProject',relative_path:'Existing.cs',body_location:{start_line:0,end_line:0}}]),
    provider('find_referencing_symbols',{name_path:{type:'string'},relative_path:{type:'string'}},['name_path','relative_path'],
      ()=>({'Existing.cs':{Class:[{name_path:'AlphaProject',body_location:{start_line:0,end_line:0},content_around_reference:'reference snippet'}]}}))
  ];
  r.ctx.tools.include({get:n=>definitions.find(x=>x.name===n),getAll:()=>definitions});
  const name='mcp__knowledge__knowledge_symbols';
  const wrong=payload(await callKnowledge(r.ctx,r.agent,name,{query:'AlphaProject'}));
  assert.equal(wrong.provider_navigation.hints.length,0);
  assert.equal(wrong.provider_navigation.capture,undefined);
  assert.equal(wrong.provider_navigation.providers.serena,'wrong-active-project');
  assert.ok(!seen.includes('find_symbol'));
  active=f.project;
  const correct=payload(await callKnowledge(r.ctx,r.agent,name,{query:'AlphaProject'}));
  assert.equal(correct.result,'navigation-hints',JSON.stringify(correct));
  assert.equal(correct.provider_navigation.hints[0].line,1);
  assert.equal(correct.provider_navigation.hints[1].kind,'reference');
  const input=correct.provider_navigation.hints[0];
  writeFileSync(join(f.project,'Existing.cs'),'public class Changed {}\n');
  const bad=spawnSync(python,['-I','-m','knowledge.core.cli','semantic-navigation','--root',f.project],
    {cwd:f.project,input:JSON.stringify({query:'AlphaProject',hints:[input]}),encoding:'utf8'});
  assert.notEqual(bad.status,0,bad.stdout);
  assert.match(bad.stdout,/navigation-source-changed/);
  assert.ok(seen.includes('find_symbol'));
});

test('K22–K28 native context references omit duplicate payload and gaps command is readable',{timeout:60000},async t=>{
  const f=fixture(t,'Existing'),r=await runtime(t,f.project);
  cli(f.project,['manual-init']);
  r.model.contextReads=1;r.model.contextTask='Existing';
  await r.send('Inspect Existing class with Knowledge');
  assert.ok(JSON.stringify(r.model.calls.at(-1)).includes('context_reference'));
  const delivery=(await r.report())['Context Delivery'];
  assert.equal(delivery.mode,'reference-only');
  assert.ok(delivery.deliveredBytes<delivery.fullBytes,JSON.stringify(delivery));
  const overlay=await callKnowledge(r.ctx,r.agent,'mcp__knowledge__knowledge_overlay',{});
  assert.equal(payload(overlay).branch,'refs/heads/feature');
  const term=await r.ctx.commands.find(r.agent,'knowledge-term').handler({agent:r.agent,signal:new AbortController().signal,
    rawInput:JSON.stringify({id:'license',expected_revision:0,data:{canonical:'LicenseType',aliases:['Тип лицензии'],definition:'Reviewed term',source:{kind:'user',reference:'fixture'},targets:[],status:'active'}})});
  assert.equal(term.kind,'success',term.text);
  assert.equal(payload(await callKnowledge(r.ctx,r.agent,'mcp__knowledge__knowledge_dictionary',{query:'LicenseType'})).terms.length,1);
  const gaps=await r.ctx.commands.find(r.agent,'knowledge-gaps').handler({agent:r.agent,signal:new AbortController().signal});
  assert.equal(gaps.kind,'success',gaps.text);
  assert.equal(JSON.parse(gaps.text).result,'knowledge-gaps');
});

test('K41 DSH update exposes no-op reason and explicit force-repack',{timeout:60000},async t=>{
  const f=fixture(t),r=await runtime(t,f.project);
  cli(f.project,['manual-init']);
  const handler=r.ctx.commands.find(r.agent,'knowledge-update').handler;
  const update=rawInput=>handler({agent:r.agent,rawInput,signal:new AbortController().signal});
  const first=await update('');assert.equal(first.kind,'success',first.text);
  assert.equal(JSON.parse(first.text).storage.state,'COMPLETED');
  const second=await update('');assert.equal(second.kind,'success',second.text);
  assert.equal(JSON.parse(second.text).storage.reason,'verified-unchanged-storage',second.text);
  const forced=await update('--force-repack');assert.equal(forced.kind,'success',forced.text);
  assert.equal(JSON.parse(forced.text).storage.state,'COMPLETED');
  assert.equal((await update('--unknown')).kind,'error');
  assert.equal((await r.ctx.commands.find(r.agent,'knowledge-init').handler({agent:r.agent,rawInput:'--force-repack'})).kind,'error');
});

test('K40 four native DSH sessions use isolated root/lane results',{timeout:60000},async t=>{
  const a=fixture(t,'Alpha'),b=fixture(t,'Beta'),r=await runtime(t,a.project,{remoteCheckIntervalMs:0});
  cli(a.project,['manual-init']);cli(b.project,['manual-init']);
  const agents=[r.agent,...await Promise.all([a.project,a.project,b.project].map((cwd,i)=>
    r.harness.create('k40-session-'+i,{provider:'fixture',model:'fixture'},{cwd})))];
  const saved=await r.ctx.commands.find(r.agent,'knowledge-term').handler({agent:r.agent,signal:new AbortController().signal,
    rawInput:JSON.stringify({id:'alpha-term',expected_revision:0,data:{canonical:'AlphaTerm',aliases:['Alpha'],definition:'Project A only',source:{kind:'user',reference:'fixture'},targets:[],status:'active'}})});
  assert.equal(saved.kind,'success',saved.text);
  const [gaps,context,dictionary,beta]=await Promise.all([
    callKnowledge(r.ctx,agents[0],'mcp__knowledge__knowledge_gaps',{}),
    callKnowledge(r.ctx,agents[1],contextTool,{task:'Alpha'}),
    callKnowledge(r.ctx,agents[2],'mcp__knowledge__knowledge_dictionary',{query:'AlphaTerm'}),
    callKnowledge(r.ctx,agents[3],'mcp__knowledge__knowledge_dictionary',{query:'AlphaTerm'})
  ]);
  assert.equal(payload(gaps).result,'knowledge-gaps');
  assert.ok(payload(context).claims.some(c=>c.statement.includes('Alpha')));
  assert.equal(payload(dictionary).terms.length,1);
  assert.equal(payload(beta).terms.length,0);
  await r.ctx.workingDirectory.set(agents[2],b.project);
  assert.equal(payload(await callKnowledge(r.ctx,agents[2],'mcp__knowledge__knowledge_dictionary',{query:'AlphaTerm'})).terms.length,0);
});

test('K39 native role-independent context delta, omitted decisions and session reset',{timeout:60000},async t=>{
  const f=fixture(t,'Existing'),r=await runtime(t,f.project,{remoteCheckIntervalMs:0});
  cli(f.project,['manual-init']);
  const decision=await r.ctx.commands.find(r.agent,'knowledge-decision').handler({agent:r.agent,signal:new AbortController().signal,
    rawInput:JSON.stringify({id:'nunit-policy',expected_revision:0,data:{decision:'Use NUnit',reason:'Project standard',scope:['project-wide'],constraints:['Do not use VSTest'],alternatives:['VSTest rejected'],source:{kind:'user',reference:'Fixture operator'},status:'active',review_when:'When operator changes the framework',review_due:null,superseded_by:null}})});
  assert.equal(decision.kind,'success',decision.text);
  for(let i=0;i<6;i++)cli(f.project,['memory-teach'],JSON.stringify({text:'Existing NUnit task fixture '+i,source:{type:'user-message',id:'session:'+i}}));
  r.model.contextReads=1;r.model.contextTask='Existing NUnit';
  await r.send('Inspect Existing NUnit task');
  assert.ok(JSON.stringify(r.model.calls.at(-1).messages).includes('rules_diagnostics'));
  assert.ok(JSON.stringify(r.model.calls.at(-1).messages).includes('nunit-policy'));
  const fresh=await r.harness.create('k39-fresh-session',{provider:'fixture',model:'fixture'},{cwd:f.project});
  {
    const args={task:'Existing',known:{}};
    const full=payload(await callKnowledge(r.ctx,r.agent,contextTool,args));
    assert.equal('role' in full.context_delivery,false);
    assert.ok(full.claims.length,JSON.stringify(full));
    assert.ok(full.evidence.length);
    const delta=payload(await callKnowledge(r.ctx,r.agent,contextTool,{...args,known:full.context_delivery.fingerprints}));
    assert.ok(delta.context_delivery.unchanged.length);
    const restored=payload(await callKnowledge(r.ctx,fresh,contextTool,args));
    assert.deepEqual(restored.claims,full.claims);
    assert.deepEqual(restored.evidence,full.evidence);
  }
  const handler=r.ctx.commands.find(r.agent,'knowledge-gaps').handler;
  assert.equal((await handler({agent:r.agent,rawInput:'bad cursor'})).kind,'error');
  const report=payload(await callKnowledge(r.ctx,r.agent,'mcp__knowledge__knowledge_gaps',{max_items:1}));
  assert.ok(report.details_cursor);
  const detail=payload(await callKnowledge(r.ctx,r.agent,'mcp__knowledge__knowledge_gaps',{max_items:1,cursor:report.details_cursor}));
  assert.equal(detail.gap_offset,1);
  const cliDetail=await handler({agent:r.agent,rawInput:report.details_cursor});
  assert.equal(cliDetail.kind,'success',cliDetail.text);
  assert.equal(JSON.parse(cliDetail.text).gap_offset,1);
});

test('S01 overlapping context queries share a background update, with no next-step barrier',{timeout:60000},async t=>{
  const f=fixture(t),r=await runtime(t,f.project,{remoteCheckIntervalMs:0});
  cli(f.project,['manual-init']);
  writeFileSync(join(f.seed,'AlphaUnique.cs'),'public class AlphaUnique {}\n');
  writeFileSync(join(f.seed,'BetaUnique.cs'),'public class BetaUnique {}\n');
  git(f.seed,'add','.');git(f.seed,'commit','-m','two independent classes');git(f.seed,'push',f.origin,'main');
  git(f.project,'fetch','origin');
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess),updates=[];
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    if(!spec.argv.includes('auto-update'))return spawn(spec);
    updates.push(spec.argv);
    // Delay the real CLI entry, not just the result; both original queries
    // must see the stale revision while the shared maintenance is pending.
    return spawn({...spec,argv:[python,'-I','-B','-c',
      'import time,runpy,sys;time.sleep(3);sys.argv=sys.argv[1:];runpy.run_module("knowledge.core.cli",run_name="__main__")',
      ...spec.argv.slice(spec.argv.indexOf('knowledge.core.cli'))]});
  });
  r.model.parallelContexts=['AlphaUnique','BetaUnique'];
  await r.send('Investigate AlphaUnique and BetaUnique');
  const progress=r.agent.session.snapshotEvents().filter(e=>e.type==='tool/result').map(e=>{
    try{return JSON.parse(e.data.message.content[0].text);}catch{return {};}
  }).filter(x=>x.maintenance?.reason==='update-in-progress');
  assert.equal(progress.length,2,JSON.stringify(progress));
  assert.equal(progress[0].maintenance.operation_id,progress[1].maintenance.operation_id);
  assert.notEqual(progress[0].maintenance.request_id,progress[1].maintenance.request_id);
  const finalPrompt=JSON.stringify(r.model.calls.at(-1));
  assert.ok(!finalPrompt.includes('completed_contexts'));
  await phaseSettled(r,'Auto Update','COMPLETED');
  // A transient backend lock can require another CLI invocation after a
  // completed scan. It must remain inside the original maintenance flight.
  const maintenance=(await r.report())['Auto Update'];
  assert.equal(updates.length,1+(maintenance.retry_count??0));
  assert.equal(maintenance.operation_id,progress[0].maintenance.operation_id);
  for(const name of ['AlphaUnique','BetaUnique']){
    const claim=cli(f.project,['export']).records.claims.find(c=>c.statement.includes(name));
    assert.ok(claim);
  }
  const timing=(await r.report())['Turn Timing'];
  assert.equal(timing.knowledge_calls,2);
  assert.ok(timing.first_model_ms<=timing.first_knowledge_ms);
  assert.ok(timing.elapsedMs>=timing.first_knowledge_ms);
  assert.equal(timing.usage_complete,false,'scripted model does not report actual usage');
  await r.send('Hello');
  // The current system prompt must not reuse a deferred reply from the
  // prior turn, even though earlier committed messages remain in history.
  assert.equal((await r.report())['Turn Timing'].knowledge_calls,0);
  assert.equal((await r.report())['Context Delivery'],undefined);
});

test('K44 controlled evaluation profiles expose only their intended knowledge capabilities',{timeout:60000},async t=>{
  const f=fixture(t);cli(f.project,['manual-init']);
  const options={semanticLearning:false,autoUpdateOnStale:false,semanticMcp:false,remoteCheckIntervalMs:0};
  const full=await runtime(t,f.project,{...options,evaluationProfile:'full'});
  const delta=await runtime(t,f.project,{...options,evaluationProfile:'delta'});
  const graph=await runtime(t,f.project,{...options,evaluationProfile:'delta-graph'});
  for(const runtime of [full,delta,graph]){
    const tools=runtime.ctx.tools.getAll(runtime.agent).map(x=>x.name);
    assert.equal(tools.includes('mcp__knowledge__knowledge_confluence'),false);
    assert.equal(tools.includes('mcp__knowledge__knowledge_symbols'),runtime===graph);
  }
  const args={task:'Existing',known:{},use_dictionary:true};
  const a=payload(await callKnowledge(full.ctx,full.agent,contextTool,args));
  const b=payload(await callKnowledge(delta.ctx,delta.agent,contextTool,args));
  assert.equal(a.context_delivery,undefined);
  assert.equal('role' in b.context_delivery,false);
  assert.deepEqual(b.context_delivery.dictionary_aliases,[]);
  assert.throws(()=>settings({evaluationProfile:'full'}),/evaluation requires/);
});

test('K52/K53: background learning finishes turn, preempts on next foreground turn and resumes durable review', {timeout:60000},async t=>{
  const f=fixture(t), r=await runtime(t,f.project,{backgroundLearning:true,persistentLearning:true});
  // A deliberately stalled independent review must not keep the DSH turn open.
  const original=r.model.stream.bind(r.model);
  let entered, aborted;
  const started=new Promise(resolve=>entered=resolve);
  const cancelled=new Promise(resolve=>aborted=resolve);
  let slow=true;
  r.model.stream=async function*(request){
    if(request.purpose==='knowledge-learning'&&slow){
      entered();
      await new Promise(resolve=>{
        request.signal.addEventListener('abort',()=>{aborted();resolve();},{once:true});
      });
      request.signal.throwIfAborted();
    }
    yield* original(request);
  };
  r.model.read=true;
  await r.send('Inspect Existing');
  await started;
  assert.equal(r.agent.session.snapshotEvents().findLast(e=>e.type==='turn/end').data.reason.kind,'completed');
  slow=false;
  await r.send('A new foreground task');
  await cancelled;
  const deadline=Date.now()+15000;
  while(Date.now()<deadline){
    const files=(await import('node:fs')).readdirSync(join(f.project,'.knowledge','learning-jobs'));
    if(!files.some(x=>x.endsWith('.json')))break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.deepEqual((await import('node:fs')).readdirSync(join(f.project,'.knowledge','learning-jobs')),[]);
  assert.equal(r.model.calls.filter(c=>c.purpose==='knowledge-learning').length,1);
  // Same observed code and model: empty successful review is reused.
  r.model.read=true;await r.send('Inspect Existing again');
  const end=Date.now()+15000;
  while(Date.now()<end&&(await import('node:fs')).readdirSync(join(f.project,'.knowledge','learning-jobs')).some(x=>x.endsWith('.json')))
    await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(r.model.calls.filter(c=>c.purpose==='knowledge-learning').length,1);
  await r.fiber.dispose();
});

test('K53: source intent survives plugin disposal and resumes in a new host', {timeout:60000},async t=>{
  const f=fixture(t), r=await runtime(t,f.project,{backgroundLearning:true,persistentLearning:true});
  const original=r.model.stream.bind(r.model);
  let entered;
  const ready=new Promise(resolve=>entered=resolve);
  r.model.stream=async function*(request){
    if(request.purpose==='knowledge-learning'){
      entered();await new Promise(resolve=>request.signal.addEventListener('abort',resolve,{once:true}));
      request.signal.throwIfAborted();
    }
    yield* original(request);
  };
  r.model.read=true;await r.send('Inspect Existing');await ready;
  await r.fiber.dispose();
  const fs=await import('node:fs'),path=join(f.project,'.knowledge','learning-jobs');
  assert.equal(fs.readdirSync(path).filter(x=>x.endsWith('.json')).length,1);
  assert.ok(!fs.readFileSync(join(path,fs.readdirSync(path)[0]),'utf8').includes('public class Existing'));
  const next=await runtime(t,f.project,{backgroundLearning:true,persistentLearning:true});
  next.model.reviewResponse={user:[],observations:[{path:'Existing.cs',line:1,statement:'The existing class is declared public.'}]};
  await next.send('Continue work');
  const deadline=Date.now()+15000;
  while(Date.now()<deadline&&fs.readdirSync(path).some(x=>x.endsWith('.json')))await new Promise(resolve=>setTimeout(resolve,100));
  assert.deepEqual(fs.readdirSync(path),[]);
  assert.equal(cli(f.project,['export']).queue.filter(x=>x.payload.reason.startsWith('Reviewed Knowledge')).length,1);
  await next.fiber.dispose();
});

test('K52/K53: preempt a managed Python learning worker, then reuse a replacement and preserve explicit rules', {timeout:60000},async t=>{
  const f=fixture(t),r=await runtime(t,f.project,{backgroundLearning:true,persistentLearning:true});
  const spawn=r.ctx.subprocess.spawn.bind(r.ctx.subprocess);
  let ready, child, intercepted=false, workers=0;
  const started=new Promise(resolve=>ready=resolve);
  t.mock.method(r.ctx.subprocess,'spawn',spec=>{
    if(spec.argv.includes('knowledge.core.learning_worker')){
      workers++;
      if(!intercepted){
        intercepted=true;child=spawn({...spec,argv:[process.execPath,'-e','setTimeout(()=>{},60000)']});ready();return child;
      }
    }
    return spawn(spec);
  });
  r.model.read=true;
  await r.send('Inspect Existing');await started;
  await r.send('Запомни: тесты должны использовать общий FixtureBase.');
  assert.equal(await child.waitForExit(AbortSignal.timeout(10000)),true);
  const fs=await import('node:fs'),path=join(f.project,'.knowledge','learning-jobs'),deadline=Date.now()+15000;
  while(Date.now()<deadline&&fs.readdirSync(path).some(x=>x.endsWith('.json')))await new Promise(resolve=>setTimeout(resolve,100));
  assert.deepEqual(fs.readdirSync(path),[]);
  assert.equal(cli(f.project,['memory-inspect']).records.length,1);
  assert.equal(workers,2,'one cancelled worker and one replacement handle all backend stages');
  await r.fiber.dispose();
});
