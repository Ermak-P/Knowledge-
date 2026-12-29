import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startProjectFlight} from '../update-flight.js';
import {registerReadTools,withinContextDeadline} from '../read-tools.js';

test('S01 project flight survives foreground cancellation and deduplicates',async()=>{
  const jobs=new Map(), lifetime=new AbortController(), foreground=new AbortController();
  let signal,finish,starts=0;
  const start=s=>{starts++;signal=s;return new Promise(resolve=>{finish=resolve;});};
  const a=startProjectFlight(jobs,'root/revision',lifetime.signal,start);
  const b=startProjectFlight(jobs,'root/revision',lifetime.signal,start);
  await Promise.resolve();
  foreground.abort();
  assert.equal(signal.aborted,false);
  assert.equal(a,b);
  finish('done');assert.equal(await a.promise,'done');
  assert.equal(starts,1);assert.equal(jobs.size,0);
});
test('S01 plugin shutdown stops project work',async()=>{
  const jobs=new Map(), lifetime=new AbortController();
  const flight=startProjectFlight(jobs,'root/revision',lifetime.signal,signal=>
    new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
  await Promise.resolve();lifetime.abort(Error('shutdown'));
  await assert.rejects(flight.promise,/shutdown/);assert.equal(jobs.size,0);
});
test('S03 deadline returns partial result without waiting for subprocess cleanup',async()=>{
  const parent=new AbortController();
  let aborted=false,finish;
  const keepAlive=setTimeout(()=>{},2000);
  try{
    const before=performance.now();
    const result=await withinContextDeadline(parent.signal,30,signal=>{
      signal.addEventListener('abort',()=>{aborted=true;},{once:true});
      return new Promise(resolve=>{finish=resolve;});
    },()=>true);
    assert.ok(performance.now()-before<1000);
    assert.equal(aborted,true);
    const value=JSON.parse(result.content[0].text);
    assert.equal(value.result,'context-timeout');assert.equal(value.partial,true);
    assert.deepEqual(value.claims,[]);
  }finally{finish?.({});clearTimeout(keepAlive);}
});
test('S03 caller cancellation is not misrepresented as a context timeout',async()=>{
  const parent=new AbortController();
  const work=withinContextDeadline(parent.signal,1000,()=>new Promise(()=>{}),()=>true);
  parent.abort(Error('cancelled'));
  await assert.rejects(work,/cancelled/);
});
test('native Knowledge refuses duplicate external MCP tool registration',()=>{
  const ctx={tools:{getAll:()=>[{name:'mcp__knowledge__knowledge_context'}]}};
  assert.throws(()=>registerReadTools(ctx),/duplicate MCP registration/);
});
test('S03 temporary lock contention returns a partial result without retrying in foreground',async()=>{
  const parent=new AbortController();
  let attempts=0;
  const result=await withinContextDeadline(parent.signal,1000,async()=>{
    attempts++;throw Error('Knowledge: maintenance-busy');
  },()=>true);
  assert.equal(JSON.parse(result.content[0].text).result,'context-busy');
  assert.equal(attempts,1);
});
