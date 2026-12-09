import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {fileURLToPath} from 'node:url'
import {bundleDesktopGui} from '../../tools/release/build-desktop-gui.mjs'
import view from '../../src/adapters/opencode/handoff-desktop-model.cjs'
import {createSnapshotHandler} from '../../src/adapters/opencode/handoff-rpc-server.mjs'
import rpc from '../../src/adapters/opencode/handoff-rpc.cjs'

const root='C:/fixture'
const step=(id,order,taskId,stage,status,role='coding')=>({id,order,taskId,stage,status,role,stageAttempt:1,startedAt:1000,endedAt:status==='running'?null:2000,detail:'<script>text only</script>'})
const run={id:'r1',sessionId:'s1',workspace:root,revision:2,status:'running',phase:'red-verification',taskId:'t2',lastWorkPhase:'red-verification',lastWorkTaskId:'t2',plannedTasks:[{id:'t1',objective:'First'},{id:'t2',objective:'Second'},{id:'t3',objective:'Third'}],acceptedTaskIds:['t1'],steps:[step('p',1,null,'planning','completed','planning'),step('a',2,'t1','implementation','pass'),step('b',3,'t2','test-authoring','rejected','testing'),step('c',4,'t1','refactor','pass'),step('d',5,'t2','test-authoring','completed','testing')],totalSteps:5,diagnostics:[{at:3,count:2,event:{kind:'tool-error',taskId:'t2',code:'FAIL',detail:'error'}}]}
const snapshot=()=>({runs:[run,{...run,id:'old',status:'blocked'},{...run,id:'foreign',sessionId:'other'},{...run,id:'different-root',workspace:'C:/other'}]})
const signal=()=>({signal:new AbortController().signal})
test('Desktop groups all revisits into the task, retains global order and shows host-only gate',()=>{
  const projection=view.projectRun(run)
  const groups=view.groupRun(projection)
  assert.deepEqual(groups.map(g=>g.key),['common:plan','task:t1','task:t2','task:t3'])
  assert.deepEqual(groups[1].steps.map(s=>s.order),[2,4])
  assert.equal(groups[1].tone,'good')
  assert.equal(groups[2].tone,'active')
  assert.equal(groups[2].steps.at(-1).host,true)
  assert.match(groups[2].steps.at(-1).title,/ожидаемых падений/)
  assert.equal(groups[3].tone,'pending')
  assert.deepEqual(projection.steps.map(s=>s.order),[1,2,3,4,5])
  assert.equal(view.tone('rejected'),'bad');assert.equal(view.tone('validating'),'active')
})
test('failure wins over accepted-task color and projection is bounded/read-only',()=>{
  const original=JSON.stringify(run)
  const p=view.projectRun({...run,status:'blocked',lastWorkTaskId:'t1',failure:{failedStage:'verification',failureClass:'cleanup',reason:'failed'}})
  assert.equal(view.groupRun(p).find(g=>g.taskId==='t1').tone,'bad')
  assert.equal(p.failure.reason,'failed')
  assert.equal(JSON.stringify(run),original)
  assert.equal(view.projectRun({...run,steps:Array(300).fill(run.steps[0])}).steps.length,256)
})
test('RPC returns only exact session/workspace and selected run',async()=>{
  const sessions={s1:{id:'s1',projectID:'p',location:{directory:root}},child:{id:'child',parentID:'s1',projectID:'p',location:{directory:root}},foreign:{id:'foreign',projectID:'p2',location:{directory:root}},other:{id:'other',projectID:'p',location:{directory:'C:/other'}}}
  const ctx={location:{project:{id:'p'}},session:{get:async({sessionID})=>sessions[sessionID]}}
  const read=createSnapshotHandler(ctx,root,{snapshot},x=>x)
  const result=JSON.parse((await read({sessionID:'s1'},signal())).json)
  assert.deepEqual(result.runs.map(x=>x.id),['r1','old'])
  assert.equal(result.run.id,'r1')
  assert.equal(JSON.parse((await read({sessionID:'s1',runID:'old'},signal())).json).run.id,'old')
  assert.equal(JSON.parse((await read({sessionID:'s1',runID:'foreign'},signal())).json).run,null)
  for(const sessionID of ['child','foreign','other','absent'])await assert.rejects(read({sessionID},signal()),/unavailable/)
  const cancelled=new AbortController();cancelled.abort()
  await assert.rejects(read({sessionID:'s1'},{signal:cancelled.signal}))
  assert.deepEqual(Object.keys(rpc.createHandoffRpc({define:x=>x}).methods),['snapshot'])
})
test('native idle is not a host result; only completed harness_run output is recognized',()=>{
  assert.equal(view.persistedResult([{type:'idle',outcome:'succeeded'}]),null)
  const message=status=>[{content:[{type:'tool',name:'harness_run',state:{status,content:'{"status":"blocked","reason":"bad"}'}}]}]
  assert.equal(view.persistedResult(message('running')),null)
  assert.equal(view.persistedResult(message('completed')).status,'blocked')
})
const sourceDir=fileURLToPath(new URL('../../src/adapters/opencode/',import.meta.url))
test('single-file GUI bundle loads in main process without touching DOM, registers real panel/launcher contract',()=>{
  const bundle=bundleDesktopGui(sourceDir),exports={}
  assert.equal(bundle,bundleDesktopGui(sourceDir))
  const Panel=Symbol(),MenuItem=Symbol(),Command=Symbol()
  const gui={Plugin:{define:x=>x},Panel,MenuItem,Command}
  runInNewContext(bundle,{exports,require:name=>{
    if(name==='@opencode/plugin/gui')return gui
    if(name==='@opencode/plugin/rpc')return {Rpc:{define:x=>x}}
    if(name==='solid-js')return {}
    throw Error('unexpected external '+name)
  }})
  const defs=new Map(),calls=[]
  const session={id:'s1'}
  exports.default.setup({id:'harness-opencode',add:(k,v)=>defs.set(k,v),sessions:{current:()=>session},layout:{state:()=> 'closed',open:(...args)=>calls.push(args)}})
  assert.equal(defs.get(Panel).region,'side')
  assert.equal(defs.get(Panel).list({open:[]}).length,0)
  assert.equal(defs.get(Panel).list({open:['handoffs']})[0].title,'Передача работ')
  defs.get(MenuItem)().run();defs.get(Command)().run()
  assert.deepEqual(calls,[['harness-opencode:handoffs',session],['harness-opencode:handoffs',session]])
})

test('Desktop global plugin loads without mounting engineering outside configured workspace',async t=>{
  const {mkdtempSync,realpathSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {execFileSync}=await import('node:child_process')
  const {default:plugin}=await import('../../src/adapters/opencode/plugin.mjs')
  const workspace=realpathSync.native(mkdtempSync(join(tmpdir(),'harness-desktop-config-')))
  const elsewhere=realpathSync.native(mkdtempSync(join(tmpdir(),'harness-desktop-other-')))
  t.after(()=>{rmSync(workspace,{recursive:true,force:true});rmSync(elsewhere,{recursive:true,force:true})})
  execFileSync('git',['init','-q'],{cwd:workspace})
  // No tools, RPC or agent services are supplied: mounting here is a failure.
  const dispose=await plugin.setup({options:{workspace},location:{directory:elsewhere}})
  assert.equal(typeof dispose,'function');await dispose()
})

test('Desktop renders grouped cards, reacts to selected session, and aborts stale requests on cleanup',async()=>{
  class Node{
    constructor(tag){this.tagName=tag;this.children=[];this.style={};this.dataset={};this.textContent='';this.events=new Map()}
    append(...nodes){this.children.push(...nodes)}
    replaceChildren(...nodes){this.children=[...nodes]}
    setAttribute(){}
    addEventListener(k,fn){this.events.set(k,fn)}
    removeEventListener(k){this.events.delete(k)}
  }
  class Option extends Node{constructor(text,value){super('option');this.textContent=text;this.value=value}}
  const all=n=>[n,...n.children.flatMap(all)]
  const bundle=bundleDesktopGui(sourceDir),exports={},Panel=Symbol(),MenuItem=Symbol(),Command=Symbol(),defs=new Map()
  let effect,cleanup,seq=0,session,resolveOld
  const timers=new Map(),calls=[]
  const schedule=(fn,ms)=>{timers.set(++seq,{fn,ms});return seq}
  const server={client:{rpc:()=>({snapshot:async(input,opts)=>{
    calls.push({input,opts})
    if(input.sessionID==='pending')return new Promise(resolve=>resolveOld=resolve)
    return {json:JSON.stringify({version:1,runs:input.sessionID==='s1'?[{id:'r1',status:'running',startedAt:1000}]:[],run:input.sessionID==='s1'?view.projectRun(run):null})}
  }})},data:{session:{message:{list:()=>[]}}}}
  session={id:'s1',key:'server\ns1',directory:root,server}
  runInNewContext(bundle,{exports,document:{createElement:tag=>new Node(tag)},Option,AbortController,setTimeout:schedule,clearTimeout:id=>timers.delete(id),require:name=>{
    if(name==='@opencode/plugin/gui')return {Plugin:{define:x=>x},Panel,MenuItem,Command}
    if(name==='@opencode/plugin/rpc')return {Rpc:{define:x=>x}}
    if(name==='solid-js')return {createEffect:fn=>{effect=fn;fn()},onCleanup:fn=>{cleanup=fn}}
    throw Error('unexpected external '+name)
  }})
  exports.default.setup({id:'harness-opencode',add:(k,v)=>defs.set(k,v),sessions:{current:()=>session},layout:{state:()=> 'closed',open:()=>{}}})
  const panel=defs.get(Panel).render({get session(){return session}})
  const settle=()=>new Promise(resolve=>setImmediate(resolve))
  await settle()
  assert.ok(all(panel).some(n=>n.textContent==='Задача 1 из 3 · t1 (2)'))
  assert.ok(all(panel).some(n=>n.style.background==='seagreen'))
  assert.ok(all(panel).some(n=>n.style.background==='maroon'))
  assert.ok(all(panel).some(n=>n.style.background==='#c49a36'))
  assert.ok(all(panel).some(n=>n.textContent.includes('Полная хронология')))
  assert.equal(calls[0].input.sessionID,'s1')
  assert.equal(calls[0].opts.location.directory,root)
  cleanup()
  session={...session,id:'pending',key:'server\npending'};effect()
  const pending=calls.at(-1)
  cleanup();assert.equal(pending.opts.signal.aborted,true)
  session={...session,id:'s2',key:'server\ns2'};effect()
  resolveOld({json:JSON.stringify({version:1,runs:[{id:'r1'}],run:view.projectRun(run)})})
  await settle()
  assert.ok(all(panel).some(n=>n.textContent.includes('ещё нет запусков')))
  assert.ok(!all(panel).some(n=>n.textContent.includes('Задача 1 из 3')))
  cleanup();assert.equal(timers.size,0)
})


test('shared grouping agrees with Desktop projection for task order and failure states',async()=>{
  const {default:createHandoffView}=await import('../../src/core/ui/handoff-view.cjs')
  const model=createHandoffView()
  for(const raw of [run,{...run,status:'blocked',lastWorkTaskId:'t1'}, {...run,status:'completed'}]){
    const expected=model.routeGroups(raw).map(g=>[g.key,g.steps.map(s=>s.order),model.groupState(g,raw).tone])
    assert.deepEqual(view.groupRun(view.projectRun(raw)).map(g=>[g.key,g.steps.map(s=>s.order),g.tone]),expected)
  }
})
