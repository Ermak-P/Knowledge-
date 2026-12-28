import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,readdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLearningQueue} from '../learning-queue.js';

function setup(t,learn){
  const root=mkdtempSync(join(tmpdir(),'knowledge-queue-'));mkdirSync(join(root,'.knowledge'));
  const lifetime=new AbortController(),session={};
  const q=createLearningQueue({lifetime:lifetime.signal,localRoot:()=>root,learn,enabled:true});
  q.attach({session},root);q.start(session);
  t.after(()=>{lifetime.abort();rmSync(root,{recursive:true,force:true});});
  const state=ids=>({root,users:new Map(ids.map(id=>[id,{id,text:'Always use convention '+id}])),
    handled:new Set(),reads:new Map(),pages:new Map(),confluenceConflicts:new Set(),
    confluenceReads:0,confluenceGaps:0,confluenceGapReasons:{},report:{}});
  return {q,root,session,state,folder:join(root,'.knowledge','learning-jobs')};
}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){for(let i=0;i<200;i++){if(fn())return;await delay(10);}assert.fail('queue timeout');}

test('K56: 12 rules and more than 64 pending jobs are durably retained',t=>{
  const {q,root,state,folder}=setup(t,async()=>true);
  q.enqueue(state(Array.from({length:12},(_,i)=>'first-'+i)));
  for(let i=0;i<64;i++)q.enqueue(state(['next-'+i]));
  const jobs=readdirSync(folder).filter(x=>x.endsWith('.json')).map(x=>JSON.parse(readFileSync(join(folder,x),'utf8')));
  assert.equal(jobs.length,66);
  assert.equal(jobs.flatMap(j=>j.users).length,76);
  assert.ok(jobs.every(j=>j.users.length<=8));
  assert.equal(q.status(root).pending,66);
});

test('K57: durable completed phase survives preemption without replay',async t=>{
  let runs=0,entered=false;
  const {q,root,session,state}=setup(t,async(s,signal)=>{
    runs++;
    if(runs===1){
      s.handled.add('first');s.checkpoint();entered=true;
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));return false;
    }
    assert.ok(s.handled.has('first'));return true;
  });
  q.enqueue(state(['first']));q.end(session);await until(()=>entered);
  q.start(session);await delay(20);q.end(session);
  await until(()=>q.status(root).pending===0);
  assert.equal(runs,2);assert.equal(q.status(root).metrics.cancelled,1);
});
