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
