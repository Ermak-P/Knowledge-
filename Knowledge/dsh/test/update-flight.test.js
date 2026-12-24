import {test} from 'node:test';
import assert from 'node:assert/strict';
import {subscribeUpdate} from '../update-flight.js';
import {registerReadTools} from '../read-tools.js';

test('one cancelled subscriber does not cancel another subscriber sharing the same revision',async()=>{
  const jobs=new Map(), lifetime=new AbortController(), first=new AbortController(), second=new AbortController();
  let workerSignal,finish,starts=0;
  const start=signal=>{
    starts++;workerSignal=signal;
    return new Promise(resolve=>{finish=resolve;});
  };
  const a=subscribeUpdate(jobs,'root/revision',first.signal,lifetime.signal,start);
  const b=subscribeUpdate(jobs,'root/revision',second.signal,lifetime.signal,start);
  await Promise.resolve();
  first.abort(Error('cancel one'));
  await assert.rejects(a,/cancel one/);
  assert.equal(workerSignal.aborted,false);
  finish('done');
  assert.equal(await b,'done');
  assert.equal(starts,1);
  assert.equal(jobs.size,0);
});

test('the last interested subscriber cancels its worker, without poisoning the next request',async()=>{
  const jobs=new Map(), lifetime=new AbortController(), first=new AbortController();
  let workerSignal;
  const a=subscribeUpdate(jobs,'root/revision',first.signal,lifetime.signal,signal=>{
    workerSignal=signal;
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  await Promise.resolve();
  first.abort(Error('cancel all'));
  await assert.rejects(a,/cancel all/);
  assert.equal(workerSignal.aborted,true);
  const b=subscribeUpdate(jobs,'root/revision',new AbortController().signal,lifetime.signal,()=>Promise.resolve('retry'));
  assert.equal(await b,'retry');
  assert.equal(jobs.size,0);
});


test('native Knowledge refuses duplicate external MCP tool registration',()=>{
  const ctx={tools:{getAll:()=>[{name:'mcp__knowledge__knowledge_context'}]}};
  assert.throws(()=>registerReadTools(ctx),/duplicate MCP registration/);
});
