import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createAgentProgress,compactDiscoveryContext,toolFailureObservation,reasoningRecovery,activationRecoveryObjective} from '../../src/core/recovery/agent-progress.ts'

test('periodic tool sequences stop before identical-observation limits, while exploration proceeds',()=>{
  const stops=[],monitor=createAgentProgress('verification',reason=>stops.push(reason))
  for(let i=0;i<3;i++){
    monitor.tool('read',true,'file A',{file_path:'File.cs'});monitor.tool('grep',true,'symbol B',{pattern:'variant '+i})
  }
  assert.match(stops[0],/tool-call cycle.*read.*grep/)
  const useful=[],distinct=createAgentProgress('verification',reason=>useful.push(reason))
  for(let i=0;i<28;i++){
    distinct.tool('read',true,'file A');distinct.tool('grep',true,'new symbol '+i)
  }
  assert.deepEqual(useful,[])
})

test('stable errors despite argument variation stop, with a correction diagnostic',()=>{
  const stops=[],monitor=createAgentProgress('planning',reason=>stops.push(reason))
  const failure=toolFailureObservation({error:{message:'Unavailable workspace reader',info:{code:'READER_OFFLINE'}}})
  for(let i=0;i<5;i++){
    monitor.tool('read',false,'arguments changed '+i,{},failure)
    monitor.tool('grep',true,'new symbol '+i)
  }
  assert.match(stops[0],/repeated diagnostic.*READER_OFFLINE.*Unavailable workspace reader/)
})

test('identical structured responses and non-discovery calls have a dedicated signal',()=>{
  for(const [name,pattern] of [['structured_output',/invalid structured output/],['knowledge_context',/repeated identical tool call/]]){
    const stops=[],monitor=createAgentProgress('planning',reason=>stops.push(reason))
    for(let i=0;i<4;i++)monitor.tool(name,name!=='structured_output','same')
    assert.match(stops[0],pattern)
  }
})

test('detects repeating reasoning even without deliberation markers',()=>{
  const stops=[],monitor=createAgentProgress('verification',reason=>stops.push(reason))
  for(let i=0;i<50&&!stops.length;i++)monitor.frame({type:'chunk',chunk:{type:'reasoning-delta',text:'The source and the expected result are consistent on every path. '}})
  assert.match(stops[0],/repetitive reasoning/)
})
test('watchdog stops identical errors across model attempts, not changed results or useful writes',()=>{
  const stopped=[],m=createAgentProgress('coding',r=>stopped.push(r))
  for(let i=0;i<3;i++){m.frame({type:'start'});m.tool('read',false,'same-error')}
  assert.deepEqual(stopped,['repeated identical tool failure'])
  assert.equal(m.stats().peakActionStreak,3)
  const safe=[],n=createAgentProgress('testing',r=>safe.push(r))
  for(let i=0;i<10;i++)n.tool('read',false,'different-'+i)
  for(let i=0;i<10;i++){n.tool('read',true,'same');n.tool('write',true)}
  assert.deepEqual(safe,[])
  for(let i=0;i<4;i++)n.tool('read',true,'same')
  assert.deepEqual(safe,['repeated identical read observation'])
})


test('planning tool argument stream stops before dispatch on excessive size and repeated content',()=>{
  const stops=[],m=createAgentProgress('planning',r=>stops.push(r),{planArgumentLimit:512})
  m.frame({type:'start'})
  m.frame({type:'chunk',chunk:{type:'tool-call-delta',index:0,name:'harness_validate_plan',argumentsDelta:'x'.repeat(513)}})
  assert.match(stops[0],/size limit/)
  assert.equal(m.stats().toolArgumentChars,513)
  m.dispose()
  const repeated=[],n=createAgentProgress('planning',r=>repeated.push(r))
  const fragment='I need to correct the context again. '
  for(let i=0;i<32&&!repeated.length;i++)n.frame({type:'chunk',chunk:{type:'tool-call-delta',index:0,argumentsDelta:fragment}})
  assert.match(repeated[0],/repetitive tool argument/)
  n.dispose()
})
test('unfinished tool timeout fires without more frames; settled tool and disposed activation cancel timers',()=>{
  let callback,cleared=0
  const stops=[],m=createAgentProgress('planning',r=>stops.push(r),{schedule:fn=>(callback=fn,1),unschedule:()=>{cleared++;callback=undefined}})
  const delta={type:'chunk',chunk:{type:'tool-call-delta',index:0,argumentsDelta:'{"tasks":['}}
  m.frame(delta);const fire=callback;fire()
  assert.match(stops[0],/timeout/)
  assert.equal(cleared,1)
  const n=createAgentProgress('planning',r=>stops.push(r),{schedule:fn=>(callback=fn,1),unschedule:()=>{cleared++;callback=undefined}})
  n.frame(delta);n.tool('harness_validate_plan',true,'done');assert.equal(callback,undefined)
  n.frame(delta);n.dispose();assert.equal(callback,undefined)
  assert.equal(stops.length,1)
})

test('closing one streamed argument does not cancel another in-flight timeout',()=>{
  const timers=new Map(),stops=[]
  let next=0
  const monitor=createAgentProgress('planning',reason=>stops.push(reason),{
    schedule:fn=>{timers.set(++next,fn);return next},unschedule:id=>timers.delete(id)
  })
  for(const index of [0,1])monitor.frame({type:'chunk',chunk:{type:'tool-call-delta',index,name:'grep',argumentsDelta:'{"pattern":'}})
  monitor.frame({type:'chunk',chunk:{type:'block-end',index:0}})
  assert.equal(timers.size,1)
  timers.get(2)()
  assert.match(stops[0],/inactivity timeout.*grep/)
  assert.equal(timers.size,0)
})
test('large coding writes have separate budgets and repeated source is not a plan loop',()=>{
  const stops=[],m=createAgentProgress('coding',r=>stops.push(r),{argumentLimit:128,writeArgumentLimit:10000})
  m.frame({type:'chunk',chunk:{type:'tool-call-delta',index:0,name:'write',argumentsDelta:'content'.repeat(900)}})
  assert.equal(stops.length,0)
  m.frame({type:'chunk',chunk:{type:'tool-call-delta',index:0,name:'write',argumentsDelta:'x'.repeat(5000)}})
  assert.match(stops[0],/size limit/)
  m.dispose()
})

test('active structured output survives multiple inactivity windows; silence still stops it',()=>{
  let now=0,seq=0
  const timers=new Map(),stops=[]
  const m=createAgentProgress('testing',r=>stops.push(r),{
    argumentTimeoutMs:60,clock:()=>now,
    schedule:(fn,delay)=>{const id=++seq;timers.set(id,{fn,due:now+delay});return id},
    unschedule:id=>timers.delete(id)
  })
  const advance=ms=>{now+=ms;for(const [id,t] of [...timers])if(t.due<=now){timers.delete(id);t.fn()}}
  const delta=argumentsDelta=>m.frame({type:'chunk',chunk:{type:'tool-call-delta',index:0,name:'structured_output',argumentsDelta}})
  delta('{"detail":"')
  for(let i=0;i<6;i++){advance(30);delta(String(i))}
  assert.deepEqual(stops,[])
  assert.equal(m.stats().peakArgumentMs,180)
  assert.equal(timers.size,1)
  advance(59);assert.deepEqual(stops,[])
  advance(1);assert.match(stops[0],/inactivity timeout/)
  assert.equal(timers.size,0)
  m.dispose()
})

test('distinct tiny sequential reads stop even with interleaved discovery; substantive reads reset',()=>{
  const stops=[],m=createAgentProgress('planning',r=>stops.push(r))
  for(let i=0;i<8;i++){
    m.tool('read',true,'row-'+i,{file_path:'Ipm.sln',offset:331+i,limit:1})
    m.tool('grep',true,'search-'+i,{pattern:'p'+i})
  }
  assert.match(stops[0],/sequential tiny reads/)
  assert.equal(m.stats().peakTinyReadStreak,8)
  const safe=[],n=createAgentProgress('planning',r=>safe.push(r))
  for(let i=0;i<30;i++){
    n.tool('read',true,'row-'+i,{file_path:'Ipm.sln',offset:i,limit:1})
    if(i%4===3)n.tool('read',true,'range-'+i,{file_path:'Ipm.sln',offset:i,limit:100})
  }
  assert.deepEqual(safe,[])
})
test('alternating discovery does not hide repeated failures',()=>{
  const stops=[],m=createAgentProgress('testing',r=>stops.push(r))
  for(let i=0;i<4;i++){m.tool('edit',false,'same');m.tool('read',true,'row-'+i)}
  assert.match(stops[0],/repeated tool failure across discovery/)
})
test('compact discovery retains whole observations under budget without mutating original',()=>{
  const rows=[{name:'glob',args:{pattern:'**/*.csproj'},value:'x'.repeat(9000)},{name:'read',args:{file_path:'App.csproj'},value:'<Project/>'}]
  const output=compactDiscoveryContext(rows,300)
  assert.equal(output.omittedCount,1);assert.equal(output.observations[0].value,'<Project/>')
  assert.equal(rows[0].value.length,9000);assert.ok(JSON.stringify(output.observations).length<=300)
  const ordered=[...rows,{name:'read',args:{file_path:'New.csproj'},value:'<Project/>'}]
  const before=JSON.stringify(ordered)
  assert.deepEqual(compactDiscoveryContext(ordered,20000).observations.map(row=>row.args),[ordered[2].args,ordered[1].args,ordered[0].args])
  assert.equal(JSON.stringify(ordered),before)
})

test('changing query arguments cannot disguise identical read observations',()=>{
  const stops=[],monitor=createAgentProgress('testing',r=>stops.push(r))
  for(let i=0;i<4;i++)monitor.tool('grep',true,'same observation',{pattern:'different '+i})
  assert.deepEqual(stops,['repeated identical read observation'])
})
test('actual edits reset repeated-read detection',()=>{
  const stops=[],monitor=createAgentProgress('testing',r=>stops.push(r))
  for(let i=0;i<8;i++){monitor.tool('read',true,'same');monitor.tool('edit',true)}
  assert.deepEqual(stops,[])
})

test('new transport attempts cannot reset the no-action reasoning budget',()=>{
  const stops=[],monitor=createAgentProgress('testing',reason=>stops.push(reason),{textLimit:100})
  monitor.frame({type:'start'})
  monitor.frame({type:'chunk',chunk:{type:'reasoning-delta',text:'a'.repeat(60)}})
  monitor.frame({type:'end'})
  monitor.frame({type:'start'})
  monitor.frame({type:'chunk',chunk:{type:'reasoning-delta',text:'b'.repeat(40)}})
  assert.deepEqual(stops,['continuous text/reasoning budget exceeded'])
})


test('sustained non-periodic recurrence stops only Testing; other roles retain the original watchdog',()=>{
  const groups=Array.from({length:32},(_,i)=>Array.from({length:8},(_,j)=>'fact'+i+'word'+j).join(' '))
  for(const role of ['testing','planning','coding','verification','reviewing','refactoring']){
    const stops=[],m=createAgentProgress(role,r=>stops.push(r))
    for(let round=0;round<6&&!stops.length;round++){
      const block=groups.map((_,i)=>groups[(i*(round%2?5:3)+round)%32]).join(' ')+' '
      // Replay the same non-periodic stream for every role.
      for(let i=0;i<block.length;i+=37)m.frame({type:'chunk',chunk:{type:'reasoning-delta',text:block.slice(i,i+37)}})
    }
    if(role==='testing')assert.match(stops[0],/recurring reasoning/)
    else{
      assert.deepEqual(stops,[],role)
      // Exact periodic repetition is still stopped by the original watchdog.
      for(let i=0;i<50&&!stops.length;i++)m.frame({type:'chunk',chunk:{type:'reasoning-delta',text:'The source and the expected result are consistent on every path. '}})
      assert.match(stops[0],/repetitive reasoning/)
    }
    m.dispose()
  }
})
test('distinct reasoning and completed tool actions do not accumulate recurrence',()=>{
  const stops=[],m=createAgentProgress('testing',r=>stops.push(r))
  const frame=text=>m.frame({type:'chunk',chunk:{type:'reasoning-delta',text}})
  for(let i=0;i<12;i++)frame(Array.from({length:256},(_,j)=>'unique'+i+'word'+j).join(' ')+' ')
  assert.deepEqual(stops,[])
  const block=Array.from({length:256},(_,j)=>'sourcefact'+j).join(' ')+' '
  for(let i=0;i<8;i++){frame(block);m.tool('read',true,'different-source-'+i)}
  assert.deepEqual(stops,[])
  m.dispose()
})


test('generation-budget recovery preserves reasoning effort while focusing on concrete actions, not arbitrary interruptions',()=>{
  for(const [code,diagnostic] of [['max-tokens','output-token budget exhausted'],['agent-no-progress','planning failed: continuous text/reasoning budget exceeded']]){
    assert.equal(reasoningRecovery(code,diagnostic),true)
    assert.match(activationRecoveryObjective(code,diagnostic),/configured reasoning effort.*next required tool action/)
  }
  for(const diagnostic of ['recurring reasoning without concrete action','repeated tool failure','tool argument generation inactivity timeout'])assert.equal(reasoningRecovery('agent-no-progress',diagnostic),false)
  assert.equal(reasoningRecovery('invalid-structured-output'),false)
})

test('temporary non-interrupting mode allows repetition while retaining generation and tool limits',()=>{
  for(const role of ['testing','planning','coding','verification','reviewing','refactoring']){
    const stops=[],m=createAgentProgress(role,r=>stops.push(r),{detectRepetition:false,textLimit:8192,toolLimit:100,failureLimit:20,planArgumentLimit:4096,argumentLimit:4096})
    for(let i=0;i<10;i++)m.tool('read',true,'same',{file_path:'App.cs',offset:i,limit:1})
    for(let i=0;i<6;i++){m.tool('grep',true,'same');m.tool('read',true,'same')}
    for(let i=0;i<6;i++)m.tool('read',false,'same',{},'same error')
    assert.deepEqual(stops,[],role)
    m.frame({type:'chunk',chunk:{type:'tool-call-delta',index:0,name:'grep',argumentsDelta:'Repeat the same structured argument. '.repeat(40)}})
    m.frame({type:'chunk',chunk:{type:'block-end',index:0}})
    const repeated='The source and the expected result are consistent on every path. '
    m.frame({type:'chunk',chunk:{type:'reasoning-delta',text:repeated.repeat(50)}})
    assert.deepEqual(stops,[],role)
    m.frame({type:'chunk',chunk:{type:'reasoning-delta',text:'x'.repeat(8192)}})
    assert.deepEqual(stops,['continuous text/reasoning budget exceeded'])
    m.dispose()
    const calls=[],n=createAgentProgress(role,r=>calls.push(r),{detectRepetition:false,toolLimit:4})
    for(let i=0;i<4;i++)n.tool('read',true,'same')
    assert.deepEqual(calls,['tool call budget exceeded'])
    const failures=[],f=createAgentProgress(role,r=>failures.push(r),{detectRepetition:false,failureLimit:4})
    for(let i=0;i<4;i++)f.tool('read',false,'same')
    assert.deepEqual(failures,['failed tool budget exceeded'])
  }
})
