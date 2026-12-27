import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createReadPool,POOLED_READ_TOOLS} from '../read-pool.js';

// Deterministic transport: an engineering frame can be held indefinitely,
// independently of the context worker and the managed one-shot fallbacks.
// The real Python protocol and MCP equality are covered in test_k40_k41.
function harness(options={}) {
  const calls=[],lifetime=new AbortController();
  const subprocess={spawn(spec){
    const worker=spec.argv.includes('--worker'),root=spec.argv[spec.argv.indexOf('--root')+1];
    let ended;const done=new Promise(resolve=>{ended=resolve;});
    const stdout=new EventEmitter(),stdin=new EventEmitter(),call={worker,root,terminated:false};
    calls.push(call);
    const value=request=>JSON.stringify({ok:true,tool:request.tool,root,args:request.arguments});
    stdin.write=(input,encoding,callback)=>{
      const frame=JSON.parse(input);call.request=frame.request;
      call.finish=()=>stdout.emit('data',Buffer.from(JSON.stringify({id:frame.id,response:value(frame.request)})+'\n'));
      callback?.();if(!frame.request.arguments.hold)queueMicrotask(call.finish);
    };
    if(!worker){
      call.request=JSON.parse(spec.stdio.stdin.data);
      ended({exitCode:0});
    }
    return {stdin,stdout,done,terminate(){call.terminated=true;ended({exitCode:0});},
      waitForExit:async()=>true,
      collected:{stdout:{readFrom:()=>({text:value(call.request),lossy:false})},stderr:{readFrom:()=>({text:''})}}};
  }};
  const pool=createReadPool(subprocess,{python:'/python',persistentReads:true,readWorkerIdleMs:60000,
    readTimeoutMs:1000,...options},lifetime.signal);
  return {pool,calls,lifetime};
}
const signal=()=>new AbortController().signal;

test('K40 four independent callers: held gaps cannot queue context, another read or another root',async()=>{
  const {pool,calls}=harness();
  try{
    const controller=new AbortController(),slow=pool.read('/one','knowledge_gaps',{hold:true},controller.signal);
    // Attach rejection handler immediately, independently of other callers.
    const rejected=assert.rejects(slow,/cancel only gaps/);
    const [context,dictionary,otherRoot]=await Promise.all([
      pool.read('/one','knowledge_context',{task:'Widget'},signal()),
      pool.read('/one','knowledge_dictionary',{},signal()),
      pool.read('/two','knowledge_overlay',{},signal())
    ]);
    assert.equal(JSON.parse(context).root,'/one');
    assert.equal(JSON.parse(dictionary).tool,'knowledge_dictionary');
    assert.equal(JSON.parse(otherRoot).root,'/two');
    assert.equal(calls.length,4);
    assert.equal(calls.find(c=>c.request.tool==='knowledge_dictionary').worker,false);
    assert.equal(calls.find(c=>c.request.tool==='knowledge_overlay').worker,true);
    controller.abort(Error('cancel only gaps'));await rejected;
    assert.equal(calls[0].terminated,true);assert.equal(calls[1].terminated,false);
    await pool.read('/one','knowledge_context',{task:'another'},signal());
    assert.equal(calls.length,4,'context should reuse its own worker');
    await pool.read('/one','knowledge_dictionary',{},signal());
    await pool.read('/one','knowledge_overlay',{},signal());
    assert.equal(calls.length,5,'engineering should reuse its replacement worker');
    await pool.read('/one','knowledge_capabilities',{},signal());
    assert.equal(calls.at(-1).worker,false,'non-allowlisted tools must use one-shot MCP');
  }finally{await pool.dispose();}
});

test('K40 timeout retires only its worker, and the next request starts a clean lane',async()=>{
  const {pool,calls}=harness({readTimeoutMs:30});
  const keepAlive=setInterval(()=>{},100);
  try{
    const timed=assert.rejects(pool.read('/one','knowledge_gaps',{hold:true},signal()),/timed out|timeout/i);
    await pool.read('/one','knowledge_context',{task:'Widget'},signal());
    await timed;
    assert.equal(calls[0].terminated,true);assert.equal(calls[1].terminated,false);
    await pool.read('/one','knowledge_gaps',{},signal());
    assert.equal(calls.length,3);
  }finally{clearInterval(keepAlive);await pool.dispose();}
});

test('K40 pool has bounded resident ranges and never shares workers across roots',async()=>{
  const {pool,calls}=harness();
  try{
    for(let i=0;i<6;i++)await pool.read('/root'+i,'knowledge_dictionary',{},signal());
    assert.equal(calls.filter(c=>c.worker&&!c.terminated).length,4);
    assert.equal(calls.filter(c=>c.terminated).length,2);
    assert.equal(POOLED_READ_TOOLS.size,13);
    for(const c of calls)assert.match(c.root,/^\/root\d$/);
  }finally{await pool.dispose();}
});
