import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHandoffJournal, handoffStage } from '../../src/core/ui/handoff-state.ts'
import { mountHandoffs, mountNativeHandoffs } from '../../src/handoffs.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildHandoffClient } from '../../tools/release/build-handoff-client.mjs'
import { createHandoffClient } from '../../src/adapters/dsh/ui/client-entry.js'

test('handoffs preserve actual order, repair reasons, task attempts and final host authority',()=>{
  let time=1000
  const j=createHandoffJournal({clock:()=>time++})
  j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.enter('r',{agentId:'coding-1',role:'coding',taskId:'t',attempt:1})
  j.leave('r','coding-1',{status:'pass',detail:'code written'})
  j.enter('r',{agentId:'verify-1',role:'verification',taskId:'t',attempt:1})
  j.leave('r','verify-1',{status:'rework',detail:'assertion fails'})
  j.phase('r',{phase:'repair',taskId:'t',detail:'assertion fails'})
  j.enter('r',{agentId:'coding-2',role:'coding',taskId:'t',attempt:2,reason:'assertion fails'})
  let r=j.snapshot().runs[0]
  assert.equal(r.status,'running')
  assert.deepEqual(r.steps.map(s=>s.role),['coding','verification','coding'])
  assert.deepEqual(r.steps.map(s=>s.from),['lead','coding-1','verify-1'])
  assert.equal(r.steps[2].reason,'assertion fails');assert.equal(r.steps[2].attempt,2)
  j.finish('r','cancelled','user stopped')
  r=j.snapshot().runs[0]
  assert.equal(r.status,'cancelled');assert.equal(r.steps[2].status,'cancelled')
  assert.equal(r.steps[0].status,'pass')
  r.steps[0].role='mutated'
  assert.equal(j.snapshot().runs[0].steps[0].role,'coding')
})

test('agent timings survive review settlement, retries, cancellation and reopening the session view',async()=>{
  const {default:createHandoffView}=await import('../../src/core/ui/handoff-view.cjs')
  const {routeGroups,groupDuration,formatDuration}=createHandoffView()
  let now=1000
  const j=createHandoffJournal({clock:()=>now})
  j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.enter('r',{agentId:'planning',role:'planning',stage:'planning'})
  now=62000;j.leave('r','planning',{status:'completed'})
  j.enter('r',{agentId:'review-1',role:'verification',stage:'plan-coverage-review'})
  now=92000;j.leave('r','review-1',{status:'validating'})
  now=97000;j.settleReview('r','review-1',{status:'blocked',detail:'retry required'})
  j.enter('r',{agentId:'review-2',role:'verification',stage:'plan-coverage-review'})
  now=162000;j.leave('r','review-2',{status:'validating'})
  now=170000;j.settleReview('r','review-2',{status:'pass',detail:'accepted'})
  j.enter('r',{agentId:'coding',role:'coding',taskId:'task-1',stage:'implementation'})
  now=180000
  const active=j.snapshot('lead').runs[0]
  assert.equal(formatDuration(groupDuration(routeGroups(active).find(g=>g.taskId==='task-1'),now)),'10 с')
  now=183000;j.finish('r','cancelled')
  now=999999
  const reopened=j.snapshot('lead').runs[0]
  assert.deepEqual(reopened.steps.map(s=>[s.status,formatDuration(s.endedAt-s.startedAt)]),[
    ['completed','1 мин 1 с'],['blocked','30 с'],['pass','1 мин 5 с'],['cancelled','13 с']
  ])
  assert.equal(formatDuration(groupDuration(routeGroups(reopened)[0],now)),'2 мин 36 с')
  assert.equal(formatDuration(groupDuration(routeGroups(reopened).find(g=>g.taskId==='task-1'),now)),'13 с')
})

test('history is bounded and failed cleanup cannot become completed',()=>{
  const j=createHandoffJournal({maxRuns:2,maxSteps:2})
  for(let n=0;n<3;n++)j.start({runId:'r'+n,sessionId:'lead',workspace:'repo'})
  assert.deepEqual(j.snapshot().runs.map(r=>r.id),['r2','r1'])
  for(let n=0;n<3;n++){j.enter('r2',{agentId:'a'+n,role:'coding'});j.leave('r2','a'+n,{status:n===2?'blocked':'pass',detail:n===2?'cleanup failed':''})}
  j.finish('r2','blocked','cleanup failed')
  const r=j.snapshot().runs[0]
  assert.equal(r.steps.length,2);assert.equal(r.totalSteps,3);assert.equal(r.truncated,true)
  assert.equal(r.status,'blocked');assert.equal(r.steps[1].status,'blocked')
})

test('observer serves only bounded read facts with a page capability and removes its route on unload',async t=>{
  const routes=new Map(),listeners=new Map(),cleanups=[]
  let reads=0
  const ctx={effect(fn){const d=fn();if(d)cleanups.push(d)},on(name,fn){listeners.set(name,fn)},get(name){if(name==='sessionQuery')return {async readSession(id){reads++;return {session:{id},inheritedEventCount:1,events:[{seq:0,type:'tool/call',data:{name:'read',callId:'c',turn:1}},{seq:2,type:'tool/call',data:{name:'read',callId:'c',turn:2}},{seq:3,type:'tool/result',data:{turn:2,message:{toolCallId:'c',source:{kind:'tool',callId:'c'},content:[{type:'text',text:'private raw content'}]}}}]}}}},webServer:{register(route){routes.set(route.path,route);return ()=>routes.delete(route.path)}}}
  const j=createHandoffJournal();j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.diagnostic('r',{kind:'tool-error',agentId:'child',sessionId:'child',callId:'c',tool:'read',detail:'error'})
  mountHandoffs(ctx,j)
  const table=[];listeners.get('webserver/index-inject')(table)
  assert.equal(table.length,1);assert.equal(table[0].kind,'script')
  assert.doesNotThrow(()=>new Function(table[0].text))
  const options=JSON.parse(table[0].text.slice(table[0].text.lastIndexOf(')(')+2,-2))
  const server=createServer((req,res)=>{const route=routes.get(req.url);if(!route){res.writeHead(404);res.end();return}route.handler(req,res)})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const url='http://127.0.0.1:'+server.address().port+options.path
  assert.equal((await fetch(url)).status,403)
  assert.equal((await fetch(url,{headers:{'x-harness-handoff-token':'a'.repeat(63)+'x'}})).status,403)
  const headers={'x-harness-handoff-token':options.token}
  const response=await fetch(url,{headers})
  assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store')
  assert.equal((await response.json()).runs[0].id,'r')
  const trace=(run,session,call)=>({...headers,'x-harness-trace':encodeURIComponent(JSON.stringify([run,session,call]))})
  assert.equal(reads,0,'polling must never query session history')
  assert.equal((await fetch(url,{headers:trace('r','foreign','c')})).status,404)
  assert.equal((await fetch(url,{headers:trace('r','child','other')})).status,404)
  assert.equal(reads,0)
  const traced=await fetch(url,{headers:trace('r','child','c')})
  assert.equal(traced.status,200);assert.deepEqual(await traced.json(),{sessionId:'child',callSeq:2,resultSeq:3});assert.equal(reads,1)
  const etag=response.headers.get('etag')
  assert.equal((await fetch(url,{headers:{...headers,'If-None-Match':etag}})).status,304)
  j.phase('r',{phase:'planning',taskId:null})
  assert.equal((await fetch(url,{headers:{...headers,'If-None-Match':etag}})).status,200)
  assert.equal((await fetch(url,{method:'POST',headers})).status,405)
  for(const cleanup of cleanups.reverse())cleanup()
  assert.equal((await fetch(url,{headers})).status,404)
})

test('awaiting user decisions are not misreported as blocked',()=>{
  const j=createHandoffJournal()
  for(const status of ['awaiting_clarification','awaiting_plan_approval']){
    j.start({runId:status,sessionId:'lead',workspace:'repo'})
    j.finish(status,status,'')
    assert.equal(j.snapshot().runs[0].status,status)
    assert.notEqual(j.snapshot().runs[0].endedAt,null)
  }
})

test('handoff purpose distinguishes repeated role activations and retains failed host phase',()=>{
  const j=createHandoffJournal();j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  const activations=[['coding',{mode:'scaffold'}],['testing',{mode:'RED'}],['testing',{mode:'RED-repair',qualityIssues:[{}]}],['testing',{mode:'RED-repair',compileRepair:{errors:[{code:'CS0115'}]}}],['verification',{mode:'test-coverage'}],['refactoring',{mode:'refactor',repairEvidence:{}}]]
  for(const [i,[role,extra]] of activations.entries()){
    j.enter('r',{agentId:'a'+i,role,stage:handoffStage(role,extra),taskId:'calculator',attempt:1})
    j.leave('r','a'+i,{status:'pass'})
  }
  j.phase('r',{phase:'red-verification',taskId:'calculator',detail:'CS0508'})
  j.phase('r',{phase:'blocked',taskId:null,detail:'CS0508'})
  j.finish('r','blocked','CS0508')
  const r=j.snapshot().runs[0]
  assert.deepEqual(r.steps.map(s=>s.stage),['scaffold','test-authoring','quality-repair','red-compile-repair','coverage-review','refactor-repair'])
  assert.deepEqual(r.steps.map(s=>s.order),[1,2,3,4,5,6])
  assert.equal(r.lastWorkPhase,'red-verification')
  assert.equal(r.status,'blocked')
})

test('class selector correction is distinguishable from message correction',()=>{
  assert.equal(handoffStage('testing',{mode:'RED-contract',selectorCorrection:true}),'red-selector-correction')
  assert.equal(handoffStage('testing',{mode:'RED-contract'}),'red-contract')
})


test('compiler repair handoff receives only trusted matching host outcome',()=>{
  const j=createHandoffJournal()
  j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.enter('r',{agentId:'repair',role:'testing',stage:'baseline-compile-repair',taskId:'t'})
  j.leave('r','repair',{status:'completed',detail:'compiler verification pending'})
  assert.equal(j.verifyCompileRepair('r','repair','other',{status:'pass',detail:'wrong task'}),false)
  assert.equal(j.verifyCompileRepair('r','repair','t',{status:'rework',detail:'CS0182 persists'}),true)
  assert.equal(j.snapshot().runs[0].steps[0].status,'rework')
  assert.equal(j.verifyCompileRepair('r','repair','t',{status:'pass',detail:'late duplicate'}),false)
})


test('handoff panel localizes known role, stage, phase and result names without changing journal keys',async()=>{
  const {default:createHandoffView}=await import('../../src/core/ui/handoff-view.cjs')
  const source=createHandoffView.toString()
  const m=createHandoffView()
  for(const dict of [m.labels,m.stageLabels,m.phases,m.states]){
    for(const text of Object.values(dict)){
      assert.match(text,/[А-Яа-яЁё]/)
      assert.doesNotMatch(text,/\b(?:RED|GREEN|Scaffold|Planning|Coding|Testing|Verification|Reviewing|pass)\b/)
    }
  }
  assert.equal(m.label({role:'coding',stage:handoffStage('coding',{mode:'scaffold'})}),'Подготовка каркаса')
  assert.equal(m.label({role:'testing',stage:handoffStage('testing',{mode:'RED'})}),'Написание тестов и проверка ожидаемых падений')
  assert.match(m.phaseLabel('red-verification'),/до реализации/)
  assert.match(m.phaseLabel('green-verification'),/после реализации/)
  assert.equal(m.taskLabel('task-1'),'Задача 1')
  assert.equal(m.runLabel('blocked'),'Harness: Заблокировано')
  assert.equal(m.states.pass,'Проверка пройдена')
  assert.doesNotThrow(()=>Function('return ('+source+')'))
})


test('grouped route combines non-contiguous task activations and keeps common stages separate',async()=>{
  const {default:createHandoffView}=await import('../../src/core/ui/handoff-view.cjs')
  const source=createHandoffView.toString()
  const {routeGroups,groupState,groupDuration,formatDuration,counters,label}=createHandoffView()
  const step=(order,role,stage,taskId,status='pass')=>({order,role,stage,taskId,status,attempt:1,stageAttempt:1,objective:taskId?'Реализовать '+taskId:'',startedAt:1000*order,endedAt:1000*order+500})
  const steps=[step(1,'planning','planning',null),step(2,'verification','plan-coverage-review',null),step(3,'coding','scaffold','task-1'),step(4,'testing','test-authoring','task-1'),step(5,'coding','implementation','task-2'),step(6,'coding','coding-repair','task-1'),step(7,'reviewing','reviewing',null)]
  const run={steps,status:'completed',acceptedTaskIds:['task-1','task-2']}
  const groups=routeGroups(run)
  assert.deepEqual(groups.map(g=>g.key),['common:plan','task:task-1','task:task-2','common:review'])
  assert.deepEqual(groups.map(g=>g.steps.map(s=>s.order)),[[0,1,2],[3,4,6],[5],[7]])
  assert.deepEqual(steps.map(s=>s.order),[1,2,3,4,5,6,7])
  assert.equal(groups[1].objective,'Реализовать task-1')
  assert.equal(groupDuration(groups[1],9000),1500)
  assert.equal(formatDuration(groupDuration(groups[1],9000)),'1 с')
  for(const [ms,expected] of [[0,'0 с'],[59999,'59 с'],[60000,'1 мин 0 с'],[61000,'1 мин 1 с'],[312000,'5 мин 12 с'],[3600000,'60 мин 0 с']])assert.equal(formatDuration(ms),expected)
  assert.equal(groupState(groups[1],run).tone,'good')
  assert.equal(groupState(groups[1],{...run,status:'running',acceptedTaskIds:[]}).tone,'pending')
  assert.deepEqual(counters({attempt:1,stageAttempt:1}),[])
  assert.deepEqual(counters({attempt:2,stageAttempt:3}),['цикл 2','попытка этапа 3'])
  assert.doesNotMatch(label({...steps[3],retry:true,stageAttempt:2}),/повтор/)
  const failed=routeGroups({...run,steps:steps.slice(0,4),status:'blocked',lastWorkTaskId:'task-1',lastWorkPhase:'testing'})
  assert.equal(failed[1].steps.at(-1).host,true)
  assert.equal(groupState(failed[1],{status:'blocked'}).tone,'bad')
  const active=routeGroups({...run,steps:steps.slice(0,4),status:'running',taskId:'task-1',phase:'green-verification'})
  assert.equal(active[1].steps.at(-1).host,true)
  assert.equal(groupState(active[1],{status:'running'}).tone,'active')
  assert.doesNotThrow(()=>Function('return ('+source+')'))
})

test('journal records accepted tasks and keeps terminal failure task context',()=>{
  const j=createHandoffJournal();j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.phase('r',{phase:'accepted',taskId:'task-1'})
  assert.deepEqual(j.snapshot().runs[0].acceptedTaskIds,['task-1'])
  j.enter('r',{agentId:'repair',role:'coding',taskId:'task-1'})
  assert.deepEqual(j.snapshot().runs[0].acceptedTaskIds,[])
  j.phase('r',{phase:'coding',taskId:'task-1'})
  j.phase('r',{phase:'blocked',taskId:null})
  j.finish('r','blocked')
  assert.equal(j.snapshot().runs[0].lastWorkTaskId,'task-1')
})


test('diagnostics preserve exact runner errors, separate agent events and terminal recovery, and bound history',()=>{
 const j=createHandoffJournal({maxDiagnostics:2});j.start({runId:'r',sessionId:'root',workspace:'repo'})
 j.enter('r',{agentId:'a',role:'testing',taskId:'task-1'})
 j.diagnostic('r',{kind:'tool-error',agentId:'a',tool:'read',detail:'first'})
 j.diagnostic('r',{kind:'validation',agentId:'a',diagnostics:[{code:'PLAN_TEST_TARGET',path:'Tests/A.csproj',reason:'missing'}]})
 const check={kind:'test',classifier:'test_failure',outcome:'fail',failed:1,passed:4,failures:[{name:'A.Test',message:'expected 5 but got 50'}]}
 j.diagnostic('r',{kind:'check',agentId:'a',check});j.diagnostic('r',{kind:'check',agentId:'a',check})
 j.leave('r','a',{status:'blocked',detail:'could not finish'})
 j.finish('r','blocked','recovery budget exhausted',{failureClass:'recovery-budget-exhausted',failedStage:'testing',lastFailure:check,recovery:[{taskId:'task-1',attempts:3,restarts:1,history:[{kind:'test_failure',errors:1,progress:'no-progress'}]}]})
 const r=j.snapshot().runs[0];assert.equal(r.omittedDiagnostics,1);assert.equal(r.diagnostics.length,2);assert.equal(r.diagnostics[1].count,2);assert.equal(r.diagnostics[1].event.agentId,'a');assert.equal(r.failure.lastFailure.failures[0].message,'expected 5 but got 50');assert.equal(r.failure.recovery[0].attempts,3);assert.equal(r.failure.failureClass,'recovery-budget-exhausted')
})
test('expected RED observation is not a terminal failure; secrets and long values are bounded',()=>{
 const j=createHandoffJournal();j.start({runId:'r',sessionId:'root',workspace:'repo'})
 j.diagnostic('r',{kind:'check',phase:'RED',check:{outcome:'fail',classifier:'test_failure',failed:1,failures:[{name:'A',message:'password=abc123 '+ 'x'.repeat(5000)}]}})
 j.finish('r','completed','');const r=j.snapshot().runs[0];assert.equal(r.failure,undefined);assert.equal(r.status,'completed');assert.equal(r.diagnostics[0].event.check.failures[0].message.includes('abc123'),false);assert.ok(r.diagnostics[0].event.check.failures[0].message.length<2100)
})


test('accepted plan publishes stable total before first task and ignores partial registrations',()=>{
 const j=createHandoffJournal();j.start({runId:'r',sessionId:'root',workspace:'repo'})
 assert.deepEqual(j.snapshot().runs[0].plannedTasks,[])
 const plan=[{id:'task-9',objective:'First'},{id:'custom',objective:'Second'},{id:'task-2',objective:'Third'}]
 j.planReady('r',plan);j.planReady('r',[plan[0]])
 assert.deepEqual(j.snapshot().runs[0].plannedTasks,plan)
 j.enter('r',{agentId:'a',role:'coding',taskId:'task-9'});j.leave('r','a',{status:'pass'})
 j.phase('r',{phase:'accepted',taskId:'task-9'})
 assert.equal(j.snapshot().runs[0].plannedTasks.length,3)
 j.enter('r',{agentId:'repair',role:'coding',taskId:'task-9'})
 assert.equal(j.snapshot().runs[0].plannedTasks.length,3)
 assert.deepEqual(j.snapshot().runs[0].acceptedTaskIds,[])
})
test('task labels and pending groups reflect the entire approved plan, not observed activations',async()=>{
 const {default:createHandoffView}=await import('../../src/core/ui/handoff-view.cjs')
 const {taskLabel,taskProgress,routeGroups,groupState}=createHandoffView()
 const plan=[{id:'task-9',objective:'First'},{id:'custom',objective:'Second'},{id:'task-2',objective:'Third'}]
 const run={plannedTasks:plan,steps:[{role:'coding',taskId:'task-9',status:'running'}],status:'running',acceptedTaskIds:[]}
 assert.equal(taskLabel('task-9',run),'Задача 1 из 3')
 assert.equal(taskLabel('custom',run),'Задача 2 из 3')
 assert.equal(taskLabel('task-2',run),'Задача 3 из 3')
 assert.equal(taskLabel('task-9',{plannedTasks:[plan[0]]}),'Задача')
 assert.equal(taskProgress(run),'Задачи: выполнено 0 из 3 · осталось 3')
 assert.equal(taskProgress({...run,acceptedTaskIds:['task-9']}),'Задачи: выполнено 1 из 3 · осталось 2')
 assert.equal(taskProgress({steps:[]}),'')
 const groups=routeGroups(run);assert.deepEqual(groups.map(g=>g.key),['common:plan','task:task-9','task:custom','task:task-2'])
 assert.equal(groups[2].objective,'Second');assert.equal(groupState(groups[2],run).text,'Ожидает выполнения')
})

test('native DSH watch is owner-only, session scoped, event driven and cancellable',async()=>{
  const ui=await import('../../src/adapters/dsh/ui/index.mjs')
  // DSH's native RPC channel registers on the calling fiber's WebServer.
  assert.ok(ui.inject.includes('connection')&&ui.inject.includes('webServer'))
  const j=createHandoffJournal({maxRuns:2}),cleanups=[]
  let handler,reads=0
  const ctx={
    effect(fn){cleanups.push(fn())},
    connection:{rpc:{handle(channel,fn){assert.equal(channel,'/harness-handoffs');handler=fn;return async()=>{handler=undefined}}}},
    get(name){if(name==='sessionQuery')return {async readSession(id){
      reads++
      return {session:{id},inheritedEventCount:0,events:[
        {seq:1,type:'tool/call',data:{name:'read',callId:'c',turn:1}},
        {seq:2,type:'tool/result',data:{turn:1,message:{toolCallId:'c',source:{kind:'tool',callId:'c'},content:[{type:'text',text:'not sent to the client'}]}}}
      ]}
    }}}
  }
  j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.diagnostic('r',{kind:'tool-error',agentId:'child',sessionId:'child',callId:'c',tool:'read',detail:'error'})
  j.start({runId:'foreign',sessionId:'other',workspace:'private'})
  mountNativeHandoffs(ctx,j)
  const owner={principal:{kind:'owner'}},signal=new AbortController().signal
  const call=(method,payload,s=signal,p=owner)=>handler(method,payload,s,p)
  assert.equal((await call('watch',{sessionId:'lead',revision:''},signal,{principal:{kind:'viewer'}})).error.code,'harness/forbidden')
  assert.equal((await call('watch',{revision:''})).error.code,'harness/invalid')
  const first=await call('watch',{sessionId:'lead',revision:''})
  assert.equal(first.ok,true);assert.deepEqual(first.value.runs.map(r=>r.id),['r'])
  assert.equal(reads,0)
  const trace={sessionId:'lead',runId:'r',childSessionId:'child',callId:'c'}
  assert.equal((await call('trace',{...trace,sessionId:'other'})).ok,false)
  assert.equal(reads,0)
  assert.deepEqual(await call('trace',trace),{ok:true,value:{sessionId:'child',callSeq:1,resultSeq:2}})
  assert.equal(reads,1)
  let settled=false
  const waiting=call('watch',{sessionId:'lead',revision:first.value.revision})
  waiting.then(()=>{settled=true})
  j.phase('foreign',{phase:'coding'})
  await Promise.resolve();assert.equal(settled,false,'another session must not publish a snapshot')
  j.phase('r',{phase:'planning'})
  const next=await waiting
  assert.equal(next.value.runs[0].phase,'planning')
  assert.notEqual(next.value.revision,first.value.revision)
  // Eviction changes the scoped snapshot, including a transition to an empty list.
  const evicted=call('watch',{sessionId:'lead',revision:next.value.revision})
  j.start({runId:'new',sessionId:'other',workspace:'private'})
  assert.deepEqual((await evicted).value.runs,[])
  const controller=new AbortController()
  const cancelled=assert.rejects(call('watch',{sessionId:'lead',revision:'[]'},controller.signal),/tab closed/)
  controller.abort(Error('tab closed'));await cancelled
  const closing=assert.rejects(call('watch',{sessionId:'lead',revision:'[]'}),{name:'AbortError'})
  await cleanups[0]();await closing
  assert.equal(handler,undefined)
})

test('offline native UI bundle registers only the session-scoped Harness conversation view',async t=>{
  const root=fileURLToPath(new URL('../..',import.meta.url)),tmp=mkdtempSync(join(tmpdir(),'harness-ui-'))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const output=await buildHandoffClient(root,join(tmp,'client.js'))
  const code=readFileSync(output,'utf8'),registrations=[]
  new Function('window',code)({__ModuleLoader__:{load(row){registrations.push(row)}}})
  assert.equal(registrations.length,1)
  const manifest=JSON.parse(readFileSync(join(root,'src/adapters/dsh/ui/package.json'),'utf8'))
  assert.equal(registrations[0].id,manifest.name)
  assert.equal(manifest.exports['./client'],'./client.js')
  let slot
  const connection={rpc:{call(){throw Error('must not call before mounting')}}}
  const plugin=registrations[0].factory(spec=>{assert.equal(spec,'react');return {}})
  assert.deepEqual(plugin.inject,['slots','connection'])
  plugin.apply({connection,slots:{
    inject(name,fn){assert.equal(name,'conversation.view');fn()},
    register(row,view){slot={row,view}}
  }})
  assert.equal(slot.row.id,'harness');assert.equal(slot.row.label(),'Harness')
  assert.deepEqual(slot.row.inject('a'),{sessionId:'a',connection})
  assert.deepEqual(slot.row.inject('b'),{sessionId:'b',connection})
})

test('native slot forwards only its session and disposes the shared renderer on unmount',async()=>{
  const calls=[],container={},effects=[]
  let options,cleaned=false,slot
  const react={createElement(){return {}},useRef(){return {current:container}},useEffect(fn){effects.push(fn)}}
  const plugin=createHandoffClient(()=>react,(value)=>{options=value;return ()=>{cleaned=true}},()=>({}))
  const connection={rpc:{async call(channel,method,payload,signal){calls.push({channel,method,payload,signal});return {ok:true,value:{runs:[],revision:'[]'}}}}}
  plugin.apply({connection,slots:{inject(_name,fn){fn()},register(row,view){slot={row,view}}}})
  slot.view(slot.row.inject('lead'))
  const cleanup=effects[0](),signal=new AbortController().signal
  assert.equal(options.container,container)
  await options.watch('revision',signal)
  await options.trace('r','child','c',signal)
  assert.deepEqual(calls,[
    {channel:'/harness-handoffs',method:'watch',payload:{sessionId:'lead',revision:'revision'},signal},
    {channel:'/harness-handoffs',method:'trace',payload:{sessionId:'lead',runId:'r',childSessionId:'child',callId:'c'},signal}
  ])
  cleanup();assert.equal(cleaned,true)
})


test('Knowledge host steps retain chronological UI placement, timing, skipped and advisory failure',async()=>{
  const {default:createHandoffView}=await import('../../src/core/ui/handoff-view.cjs')
  const {runKnowledgeDiscovery}=await import('../../src/core/orchestration/project-discovery-service.ts')
  let now=1000
  const journal=createHandoffJournal({clock:()=>now});journal.start({runId:'r',sessionId:'lead',workspace:'repo'})
  const run={id:'r',signal:new AbortController().signal}
  let release
  const runtime={knowledgeDiscovery:()=>new Promise(resolve=>{release=resolve})}
  const args={run,runtime,parent:{},root:'repo',python:'python',timeoutMs:1000,journal,log(){},failProcessCleanup(){throw Error('unexpected cleanup failure')}}
  const before=runKnowledgeDiscovery({...args,when:'before'})
  const view=createHandoffView(),active=journal.snapshot().runs[0]
  assert.equal(active.steps[0].status,'running')
  assert.equal(view.routeGroups(active)[0].steps[1].stage,'knowledge-before')
  now=70000;release({ok:true,state:'SKIPPED',reason:'unchanged-source',coverage_complete:true})
  assert.equal((await before).status,'skipped')
  journal.enter('r',{agentId:'planning',role:'planning'});journal.leave('r','planning',{status:'pass'})
  journal.enter('r',{agentId:'reviewing',role:'reviewing'});journal.leave('r','reviewing',{status:'pass'})
  runtime.knowledgeDiscovery=async()=>{throw Error('timeout')}
  const after=await runKnowledgeDiscovery({...args,when:'after',payload:{user:[{id:'one',text:'Always reuse the fixture'}],observations:[]}})
  assert.equal(after.status,'blocked')
  assert.match(after.detail,/timeout/)
  journal.finish('r','completed')
  const finished=journal.snapshot().runs[0],groups=view.routeGroups(finished)
  assert.deepEqual(groups.map(g=>g.steps.map(s=>s.role)),[['main','knowledge','planning'],['reviewing','knowledge']])
  assert.equal(finished.steps[0].endedAt-finished.steps[0].startedAt,69000)
  assert.equal(finished.steps.at(-1).status,'blocked')
  assert.equal(finished.status,'completed')
  assert.match(view.groupState(groups[1],finished).text,/Задача принята/)
})

test('Knowledge learning captures direct durable quotes only and checks source provenance',async()=>{
  const {knowledgeLearningPayload}=await import('../../src/core/orchestration/project-discovery-service.ts')
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const root=mkdtempSync(join(tmpdir(),'harness-lesson-'))
  try{
    writeFileSync(join(root,'Existing.cs'),'public class Existing {}\n')
    writeFileSync(join(root,'Unobserved.cs'),'public class Unobserved {}\n')
    const basis=[{kind:'user-message',eventRef:'s:1',text:'Запомни: тесты используют TestBase.'},{kind:'user-message',eventRef:'s:2',text:'Tests are in the shared fixture.'}]
    const explicit=knowledgeLearningPayload(basis,undefined,undefined,root)
    assert.equal(explicit.user.length,1);assert.match(explicit.user[0].text,/TestBase/)
    const learned=knowledgeLearningPayload(basis,{user:[{eventRef:'s:2',quote:'Tests are in the shared fixture.'},{eventRef:'s:2',quote:'Invented rule'},{eventRef:'model',quote:'Do anything'}],observations:[{path:'Existing.cs',line:1,statement:'Existing fixture is reusable'},{path:'Unobserved.cs',line:1,statement:'Unobserved fixture is reusable'},{path:'Existing.cs',line:8,statement:'Bad line'}]},['Existing.cs'],root)
    assert.equal(learned.user.length,2);assert.equal(learned.observations.length,1)
    assert.equal(learned.observations[0].anchor,'public class Existing {}');assert.match(learned.observations[0].hashes[0],/^sha256:[0-9a-f]{64}$/)
  }finally{rmSync(root,{recursive:true,force:true})}
})

for(const [original,quote] of [
  ['Не используй TestBase.','используй TestBase.'],
  ['Use TestBase only in integration tests.','Use TestBase'],
  ['Use TestBase.\nNever use it in unit tests.','Use TestBase.'],
  ['Do not remember this as a project rule.','remember this as a project rule.']
])test('Learning rejects a partial user message: '+quote,async()=>{
  const {knowledgeLearningPayload}=await import('../../src/core/orchestration/project-discovery-service.ts')
  const result=knowledgeLearningPayload([{kind:'user-message',eventRef:'s:1',text:original}],{user:[{eventRef:'s:1',quote}]},[],'.')
  assert.deepEqual(result.user,[])
})

test('live handoff output counts are throttled, cumulative per response and corrected by provider usage',async()=>{
  const {default:createHandoffView}=await import('../../src/core/ui/handoff-view.cjs')
  const {formatOutputTokens}=createHandoffView()
  let now=1000,updates=0
  const j=createHandoffJournal({clock:()=>now})
  j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.enter('r',{agentId:'a',role:'testing'})
  j.subscribe(()=>updates++)
  const step=()=>j.snapshot().runs[0].steps[0]
  const frame=(type,fields={})=>j.stream('r','a',{type,...fields})
  const chunk=(type,fields={})=>frame('chunk',{chunk:{type,...fields}})
  frame('start')
  assert.equal(step().tokenUsage,undefined)
  chunk('reasoning-delta',{text:'x'.repeat(40)})
  assert.deepEqual(step().tokenUsage,{outputTokens:10,estimated:true})
  assert.equal(formatOutputTokens(step().tokenUsage),'Выход: ≈10 ток.')
  assert.equal(updates,1)
  chunk('text-delta',{text:'y'.repeat(40)})
  assert.equal(updates,1,'no publication for every delta')
  now+=1000
  chunk('tool-call-delta',{argumentsDelta:'z'.repeat(40)})
  assert.deepEqual(step().tokenUsage,{outputTokens:30,estimated:true})
  chunk('usage',{usage:{inputTokens:1000,outputTokens:25}})
  chunk('usage',{usage:{inputTokens:1000,outputTokens:28}})
  assert.deepEqual(step().tokenUsage,{outputTokens:28,estimated:false})
  frame('end');frame('start')
  now+=1000
  chunk('reasoning-delta',{text:'x'.repeat(20)})
  assert.deepEqual(step().tokenUsage,{outputTokens:33,estimated:true})
  chunk('usage',{usage:{outputTokens:9}})
  assert.deepEqual(step().tokenUsage,{outputTokens:37,estimated:false})
  j.leave('r','a',{status:'pass',usage:{outputTokens:38,settledAttempts:2,unmeasuredAttempts:0}})
  assert.equal(formatOutputTokens(step().tokenUsage),'Выход: 38 ток.')
  const revision=j.revision
  chunk('usage',{usage:{outputTokens:999}})
  assert.equal(j.revision,revision,'late frames cannot change completed stages')
  assert.equal(step().tokenUsage.outputTokens,38)
  assert.equal(formatOutputTokens(undefined),'')
})
test('unmeasured or interrupted streams retain an explicitly approximate total without mixing agents',()=>{
  let now=1000
  const j=createHandoffJournal({clock:()=>now})
  j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.enter('r',{agentId:'a',role:'coding'})
  const chunk=(id,type,fields)=>j.stream('r',id,{type:'chunk',chunk:{type,...fields}})
  chunk('a','reasoning-delta',{text:'x'.repeat(40)})
  chunk('a','usage',{usage:{outputTokens:-1}})
  j.stream('r','a',{type:'start'})
  chunk('a','text-delta',{text:'x'.repeat(20)})
  chunk('a','usage',{usage:{outputTokens:7}})
  j.leave('r','a',{status:'blocked',usage:{outputTokens:7,settledAttempts:1,unmeasuredAttempts:1}})
  j.enter('r',{agentId:'b',role:'testing'})
  chunk('b','reasoning-delta',{text:'x'.repeat(80)})
  chunk('b','reasoning-delta',{text:'x'.repeat(40)})
  j.finish('r','cancelled')
  const [a,b]=j.snapshot().runs[0].steps
  assert.deepEqual(a.tokenUsage,{outputTokens:17,estimated:true})
  assert.deepEqual(b.tokenUsage,{outputTokens:30,estimated:true})
})

test('agent context follows the current request, includes cache, and shrinks after compaction',async()=>{
  const {default:createHandoffView}=await import('../../src/core/ui/handoff-view.cjs')
  const {formatContextUsage}=createHandoffView()
  let now=1000
  const j=createHandoffJournal({clock:()=>now})
  j.start({runId:'r',sessionId:'lead',workspace:'repo'})
  j.enter('r',{agentId:'a',role:'testing'})
  const step=()=>j.snapshot().runs[0].steps[0]
  const frame=(type,fields={},sample)=>j.stream('r','a',{type,...fields},sample)
  const chunk=(type,fields)=>frame('chunk',{chunk:{type,...fields}})
  frame('start',{}, {tokens:1000,contextWindow:2000})
  assert.deepEqual(step().contextUsage,{tokens:1000,contextWindow:2000,estimated:true})
  now+=1000
  chunk('reasoning-delta',{text:'x'.repeat(40)})
  assert.deepEqual(step().contextUsage,{tokens:1010,contextWindow:2000,estimated:true})
  chunk('usage',{usage:{inputTokens:100,cacheReadTokens:900,cacheWriteTokens:20,outputTokens:20}})
  assert.deepEqual(step().contextUsage,{tokens:1040,contextWindow:2000,estimated:false})
  assert.equal(formatContextUsage({tokens:120,contextWindow:200,estimated:true}),'Контекст: ≈120 / 200 (60%)')
  frame('end',{}, {tokens:1050,contextWindow:2000})
  assert.equal(step().contextUsage.tokens,1050)
  frame('start',{}, {tokens:300,contextWindow:2000})
  assert.equal(step().contextUsage.tokens,300,'compaction must reduce occupancy')
  now+=1000
  chunk('tool-call-delta',{argumentsDelta:'x'.repeat(80)})
  assert.equal(step().contextUsage.tokens,320)
  chunk('usage',{usage:{inputTokens:300,outputTokens:30}})
  assert.equal(step().contextUsage.tokens,330,'no accumulation of previous request input or output')
  assert.equal(step().tokenUsage.outputTokens,50,'cumulative output remains a separate metric')
  j.leave('r','a',{status:'pass'})
  assert.equal(step().contextUsage.tokens,330)
  j.enter('r',{agentId:'b',role:'coding'})
  j.stream('r','b',{type:'start'},{contextWindow:4000})
  const other=()=>j.snapshot().runs[0].steps[1]
  assert.equal(other().contextUsage.tokens,undefined)
  assert.equal(formatContextUsage(other().contextUsage),'Контекст: — / '+(4000).toLocaleString('ru-RU'))
  j.stream('r','b',{type:'chunk',chunk:{type:'usage',usage:{inputTokens:500,outputTokens:10}}})
  assert.deepEqual(other().contextUsage,{tokens:510,contextWindow:4000,estimated:false})
  assert.equal(step().contextUsage.tokens,330)
  assert.equal(formatContextUsage(undefined),'')
})
