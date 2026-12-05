import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createAgentProgress} from '../src/agent-progress.ts'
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
test('large coding writes have separate budgets and repeated source is not a plan loop',()=>{
  const stops=[],m=createAgentProgress('coding',r=>stops.push(r),{argumentLimit:128,writeArgumentLimit:10000})
  m.frame({type:'chunk',chunk:{type:'tool-call-delta',index:0,name:'write',argumentsDelta:'content'.repeat(900)}})
  assert.equal(stops.length,0)
  m.frame({type:'chunk',chunk:{type:'tool-call-delta',index:0,name:'write',argumentsDelta:'x'.repeat(5000)}})
  assert.match(stops[0],/size limit/)
  m.dispose()
})
