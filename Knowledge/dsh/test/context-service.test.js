import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createContextService} from '../context-service.js';
import {MAX_DEFERRED_CONTEXTS} from '../context-mailbox.js';

const root='/fixture';
const stale=JSON.stringify({ok:true,partial:true,result:'primary-snapshot-refresh-required',
  claims:[],maintenance:{action:'refresh',revision:'a'.repeat(40),ref:'b'.repeat(64)}});

function harness({partialBusy=false}={}){
  const lifetime=new AbortController(),session={},agent={session},active=new WeakMap(),status=new WeakMap();
  const state={root,agent,task:'task',report:{}};active.set(session,state);status.set(session,{root,report:state.report});
  let publish,started,starts=0,published=false,captured=false;
  const requests=[];
  const ready=new Promise(resolve=>{started=resolve;});
  const gate=new Promise(resolve=>{publish=()=>{published=true;resolve({exitCode:0});};});
  const ctx={subprocess:{spawn(spec){
    starts++;started();requests.push(JSON.parse(spec.stdio.stdin.data));
    const busy=partialBusy&&starts===1;if(busy)captured=true;
    return {done:busy?Promise.resolve({exitCode:1}):gate,waitForExit:async()=>true,terminate(){},
      collected:{stdout:{readFrom:()=>({text:busy?'{"ok":false,"error":"maintenance-busy"}':'{"ok":true,"state":"COMPLETED"}',lossy:false})},stderr:{readFrom:()=>({text:''})}}};
  }}};
  const service=createContextService(ctx,{options:{python:'/python',contextTimeoutMs:5000,readTimeoutMs:5000,updateTimeoutMs:5000},
    lifetime,active,status,rootOf:()=>agent,localRoot:()=>root,signalFor:(_session,signal)=>AbortSignal.any([lifetime.signal,signal]),
    serialized:(_root,_signal,fn)=>fn(),stage:async(state,phase,_signal,fn)=>{
      const row=state.report[phase]={state:'RUNNING',startedAt:performance.now()};
      const result=await fn();row.state=result.state;return result;
    }});
  const call=(task,signal=new AbortController().signal,initial=stale)=>JSON.parse(service.refreshContext(agent,root,initial,async()=>published
    ?JSON.stringify({ok:true,result:'matches',claims:[{id:task}],evidence:[]})
    :captured?JSON.stringify({ok:true,partial:true,claims:[],maintenance:{action:'import',revision:'a'.repeat(40),scan:'c'.repeat(64)}}):stale,signal,()=>true,16000));
  return {agent,session,active,state,lifetime,service,ready,publish,call,requests,starts:()=>starts};
}

async function eventually(check){
  for(let i=0;i<100;i++){
    if(check())return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.fail('deferred result was not delivered');
}

test('S01 full mailbox never blocks, shared update delivers exact admitted queries',async()=>{
  const h=harness();
  try{
    const receipts=Array.from({length:MAX_DEFERRED_CONTEXTS+2},(_,i)=>h.call('query-'+i));
    assert.ok(receipts.every(x=>x.maintenance.reason==='update-in-progress'));
    assert.equal(new Set(receipts.map(x=>x.maintenance.operation_id)).size,1);
    assert.equal(receipts.filter(x=>x.maintenance.request_id).length,MAX_DEFERRED_CONTEXTS);
    await h.ready;
    assert.equal(h.starts(),1);
    assert.equal(h.service.maintenanceStatus(root)[0].operation_id,receipts[0].maintenance.operation_id);
    h.publish();
    await eventually(()=>h.state.agentContexts?.get(h.agent)?.completed.length===MAX_DEFERRED_CONTEXTS);
    const completed=h.state.agentContexts.get(h.agent).completed;
    for(let i=0;i<MAX_DEFERRED_CONTEXTS;i++){
      const item=completed.find(x=>x.request_id===receipts[i].maintenance.request_id);
      assert.equal(item.context.claims[0].id,'query-'+i);
    }
    assert.equal(h.service.maintenanceStatus(root).length,0);
  }finally{h.publish();h.lifetime.abort();}
});

test('S01 ending a turn discards its mailbox but does not stop project maintenance',async()=>{
  const h=harness();
  try{
    h.call('previous-task');
    await h.ready;
    h.service.abort(h.session);h.active.delete(h.session);
    assert.equal(h.service.maintenanceStatus(root).length,1);
    h.publish();
    await eventually(()=>h.service.maintenanceStatus(root).length===0);
    assert.equal(h.state.agentContexts,undefined);
  }finally{h.publish();h.lifetime.abort();}
});

test('S01 transient lock after scan capture resumes the original exact revision/ref',async()=>{
  const h=harness({partialBusy:true});
  try{
    h.call('NewClass');
    await eventually(()=>h.starts()===2);
    assert.deepEqual(h.requests[0],h.requests[1]);
    assert.equal(h.requests[1].action,'refresh');
    assert.equal(h.requests[1].ref,'b'.repeat(64));
    h.publish();
    await eventually(()=>h.state.agentContexts?.get(h.agent)?.completed.length===1);
    assert.equal(h.state.agentContexts.get(h.agent).completed[0].context.claims[0].id,'NewClass');
  }finally{h.publish();h.lifetime.abort();}
});

test('S01 refresh and import directives for the same revision share a flight',async()=>{
  const h=harness();
  try{
    const first=h.call('first');
    await h.ready;
    const second=h.call('second',new AbortController().signal,JSON.stringify({ok:true,partial:true,claims:[],maintenance:{action:'import',revision:'a'.repeat(40),scan:'c'.repeat(64)}}));
    assert.equal(first.maintenance.operation_id,second.maintenance.operation_id);
    assert.equal(h.starts(),1);
    h.publish();
    await eventually(()=>h.service.maintenanceStatus(root).length===0);
  }finally{h.publish();h.lifetime.abort();}
});
