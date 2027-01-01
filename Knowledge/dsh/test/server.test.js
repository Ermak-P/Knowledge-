import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { serverSettings, serverRpc, applyServer, initializeProject } from '../server.js';
import { createOutbox } from '../server-outbox.js';

test('server config binds trusted roots and rejects insecure remote URLs',()=>{
  const root=mkdtempSync(join(tmpdir(),'knowledge-server-test-'));
  try{
    assert.throws(()=>serverSettings({serverUrl:'http://example.com',serverProjects:{[root]:'p'}}),/HTTPS/);
    assert.throws(()=>serverSettings({serverUrl:'https://user:secret@example.com',serverProjects:{[root]:'p'}}),/HTTPS/);
    const options=serverSettings({serverUrl:'https://example.com/knowledge',serverProjects:{[root]:'p'}});
    assert.equal(options.url,'https://example.com/knowledge/v1/rpc');
    assert.equal(options.projects.size,1);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('durable outbox isolates identities and survives new instance',()=>{
  const root=mkdtempSync(join(tmpdir(),'knowledge-outbox-test-'));
  const tokenEnv='KNOWLEDGE_OUTBOX_TEST_TOKEN';
  try{
    process.env[tokenEnv]='one';
    const options=serverSettings({serverUrl:'http://localhost:8765',serverProjects:{[root]:'p'},serverSpoolDir:root,serverTokenEnv:tokenEnv});
    const row={id:'a'.repeat(64),project:'p',text:'Always use a synthetic convention.'};
    createOutbox(options).save(row);
    assert.deepEqual(createOutbox(options).records(),[row]);
    process.env[tokenEnv]='two';
    assert.deepEqual(createOutbox(options).records(),[]);
    process.env[tokenEnv]='one';
    createOutbox(options).acknowledge(row.id);
    assert.deepEqual(createOutbox(options).records(),[]);
    assert.throws(()=>createOutbox(options).save({...row,project:'other'}),/invalid delivery/);
  }finally{delete process.env[tokenEnv];rmSync(root,{recursive:true,force:true});}
});

test('quarantined receipts remain inspectable but never consume retry slots',()=>{
  const root=mkdtempSync(join(tmpdir(),'knowledge-outbox-failed-'));
  const tokenEnv='KNOWLEDGE_FAILED_TEST_TOKEN';
  try{
    process.env[tokenEnv]='one';
    const options=serverSettings({serverUrl:'http://localhost:8765',serverProjects:{[root]:'p'},serverSpoolDir:root,serverTokenEnv:tokenEnv});
    const outbox=createOutbox(options),rows=Array.from({length:9},(_,i)=>({id:String(i).repeat(64),project:'p',text:'Synthetic rule '+i}));
    for(const row of rows)outbox.save(row);
    outbox.defer(rows[0].id);
    assert.equal(outbox.records().at(-1).id,rows[0].id);
    for(const row of rows.slice(0,8))outbox.quarantine(row.id,'invalid-text');
    const restarted=createOutbox(options);
    assert.deepEqual(restarted.records(),[rows[8]]);
    assert.equal(restarted.failures().length,8);
    assert.ok(restarted.failures().every(v=>v.error==='invalid-text'));
    restarted.save(rows[0]);
    assert.deepEqual(restarted.records(),[rows[8]]);
    process.env[tokenEnv]='two';
    assert.deepEqual(restarted.failures(),[]);
  }finally{delete process.env[tokenEnv];rmSync(root,{recursive:true,force:true});}
});

test('RPC carries bearer, fails closed and does not redirect',async()=>{
  const root=mkdtempSync(join(tmpdir(),'knowledge-rpc-test-'));
  const tokenEnv='KNOWLEDGE_RPC_TEST_TOKEN';
  process.env[tokenEnv]='private-test';
  const requests=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push({authorization:req.headers.authorization,body:JSON.parse(Buffer.concat(chunks))});
    res.setHeader('Content-Type','application/json');
    if(requests.at(-1).body.action==='error'){res.statusCode=403;res.end('{"ok":false,"error":"forbidden"}');}
    else if(requests.at(-1).body.action==='redirect'){res.statusCode=302;res.setHeader('Location','/other');res.end();}
    else res.end('{"ok":true}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const options=serverSettings({serverUrl:'http://127.0.0.1:'+server.address().port,serverProjects:{[root]:'p'},serverTokenEnv:tokenEnv});
    assert.deepEqual(await serverRpc(options,'p','status',{}),{ok:true});
    assert.deepEqual(requests[0],{authorization:'Bearer private-test',body:{project:'p',action:'status',request:{}}});
    await assert.rejects(serverRpc(options,'p','error',{}),/forbidden/);
    await assert.rejects(serverRpc(options,'p','redirect',{}),/unavailable/);
    assert.equal(requests.length,3);
  }finally{
    delete process.env[tokenEnv];
    await new Promise(resolve=>server.close(resolve));
    rmSync(root,{recursive:true,force:true});
  }
});

test('semantic budget exhaustion is a successful partial result for DSH',async()=>{
  const tokenEnv='KNOWLEDGE_BUDGET_TEST_TOKEN';
  process.env[tokenEnv]='private-test';
  try{
    const options=serverSettings({serverUrl:'http://localhost:8765',serverProjects:{[process.cwd()]:'p'},serverTokenEnv:tokenEnv});
    const result={ok:true,result:'semantic-response-budget-exceeded',partial:true,symbols:[],next_action:'Increase max_bytes'};
    for(const action of ['symbols','impact','tests']){
      const value=await serverRpc(options,'p',action,{max_bytes:1024},undefined,async()=>new Response(JSON.stringify(result)));
      assert.deepEqual(value,result);
    }
  }finally{delete process.env[tokenEnv];}
});

test('remote mode requires mapped local workspace and never checks SQLite',async()=>{
  const root=mkdtempSync(join(tmpdir(),'knowledge-mapping-test-'));
  const other=mkdtempSync(join(tmpdir(),'knowledge-other-test-'));
  const session={id:'test'},agent={session},hooks={},commands={};
  let current=root,provider;
  const ctx={
    workingDirectory:{get:()=>current,host:()=>undefined},
    tools:{getAll:()=>[],include:p=>{provider=p;}},
    commands:{register:command=>{commands[command.name]=command;}},
    on:(name,fn)=>{hooks[name]=fn;},effect:()=>{},subagents:{rootOf:a=>a}
  };
  try{
    applyServer(ctx,{serverUrl:'http://127.0.0.1:8765',serverProjects:{[root]:'p'},semanticLearning:false});
    assert.equal(existsSync(join(root,'.knowledge')),false);
    assert.ok(provider.getAll(agent).length>=5);
    const capability=provider.get('mcp__knowledge__knowledge_capabilities',agent);
    const result=await capability.execute({}, {agent});
    assert.equal(JSON.parse(result.content[0].text).backend,'mssql-server');
    current=other;
    hooks['session/event'](session,{type:'workspace-root/change'});
    assert.equal(provider.getAll(agent).length,0);
    await assert.rejects(capability.execute({}, {agent}),/workspace changed/);
    assert.equal((await commands['knowledge-status'].handler({agent})).kind,'error');
  }finally{rmSync(root,{recursive:true,force:true});rmSync(other,{recursive:true,force:true});}
});

test('/knowledge-init provisions once, waits for source and Roslyn, then reports ready',async()=>{
  const root=mkdtempSync(join(tmpdir(),'knowledge-init-test-'));
  const commands={},session={id:'init'},agent={session};
  const ctx={workingDirectory:{get:()=>root,host:()=>undefined},
    tools:{getAll:()=>[],include:()=>{}},commands:{register:c=>{commands[c.name]=c;}},
    on:()=>{},effect:()=>{},subagents:{rootOf:a=>a}};
  const tokenEnv='KN_TEST_RUNTIME',initTokenEnv='KN_TEST_INIT';
  process.env[tokenEnv]='ordinary-token';process.env[initTokenEnv]='bootstrap-token';
  const received=[],source='a'.repeat(64),semantic='b'.repeat(64);
  let enrolled=false,ready=false;
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks));
    received.push({authorization:req.headers.authorization,body});
    res.setHeader('Content-Type','application/json');
    if(body.action==='initialize'&&!enrolled&&req.headers.authorization==='Bearer ordinary-token'){
      res.statusCode=400;res.end('{"ok":false,"error":"knowledge-schema-not-initialized"}');return;
    }
    let result;
    if(ready)result={ok:true,schema:9,state:'ready',files:12};
    else if(body.action==='initialize'){enrolled=true;result={ok:true,state:'pending',stage:'source',job:source};}
    else if(body.request.job===source)result={ok:true,state:'running',stage:'semantic',job:semantic};
    else{ready=true;result={ok:true,schema:9,state:'ready',files:12};}
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    applyServer(ctx,{serverUrl:'http://127.0.0.1:'+server.address().port,serverProjects:{[root]:'p'},serverTokenEnv:tokenEnv,serverInitTokenEnv:initTokenEnv});
    const result=await commands['knowledge-init'].handler({agent});
    assert.equal(result.kind,'success');
    assert.equal(JSON.parse(result.text).state,'ready');
    assert.deepEqual(received,[
      {authorization:'Bearer ordinary-token',body:{project:'p',action:'initialize',request:{}}},
      {authorization:'Bearer bootstrap-token',body:{project:'p',action:'initialize',request:{member_token:'ordinary-token'}}},
      {authorization:'Bearer ordinary-token',body:{project:'p',action:'initialize_status',request:{stage:'source',job:source}}},
      {authorization:'Bearer ordinary-token',body:{project:'p',action:'initialize_status',request:{stage:'semantic',job:semantic}}}
    ]);
    delete process.env[initTokenEnv];
    assert.equal((await commands['knowledge-init'].handler({agent})).kind,'success');
    assert.equal(received.length,5);
  }finally{delete process.env[tokenEnv];delete process.env[initTokenEnv];await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
});

test('initialization failure and cancellation cannot produce successful readiness',async()=>{
  const tokenEnv='KN_TEST_FAILURE_RUNTIME',initTokenEnv='KN_TEST_FAILURE_BOOTSTRAP';
  process.env[tokenEnv]='ordinary-token';
  const options={url:'http://127.0.0.1:8765/v1/rpc',tokenEnv,initTokenEnv,initTimeout:20000,timeout:5000};
  const job='c'.repeat(64),pending={ok:true,state:'pending',stage:'source',job};
  const response=value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
  let calls=0;
  try{
    await assert.rejects(initializeProject(options,'p',undefined,()=>true,async()=>{
      calls++;return response(calls===1?pending:{ok:true,state:'failed',stage:'source',job,last_error:'source-ref-unavailable'});
    },async()=>{}),/initialization failed.*source-ref-unavailable/);
    assert.equal(calls,2);
    calls=0;
    const controller=new AbortController();
    await assert.rejects(initializeProject(options,'p',controller.signal,()=>true,async()=>{
      calls++;return response(pending);
    },async()=>controller.abort()),/shared jobs continue/);
    assert.equal(calls,1);
    let bound=true;
    await assert.rejects(initializeProject(options,'p',undefined,()=>bound,async()=>response(pending),async()=>{bound=false;}),/workspace or credentials changed/);
  }finally{delete process.env[tokenEnv];delete process.env[initTokenEnv];}
});

test('retrieval diagnostics are optional and preserve the bounded RPC response',async()=>{
  const tokenEnv='KNOWLEDGE_RETRIEVAL_TEST_TOKEN';
  process.env[tokenEnv]='private-test';
  try{
    const options=serverSettings({serverUrl:'http://localhost:8765',serverProjects:{[process.cwd()]:'p'},serverTokenEnv:tokenEnv});
    const {default:catalog}=await import('../read-tools.json',{with:{type:'json'}});
    const properties=catalog.find(t=>t.name==='knowledge_context').inputSchema.properties;
    assert.equal(properties.retrieval_diagnostics.default,false);
    assert.equal(properties.expected_source_revision.type,'string');
    const req={task:'synthetic',retrieval_diagnostics:true,expected_source_revision:'a'.repeat(40)};
    const reply={ok:true,partial:true,claims:[],evidence:[],retrieval_diagnostics:{
      scope:'observed-retrieval-stages',counts:{no_sql_candidate:1},absence_not_proven:true}};
    const actual=await serverRpc(options,'p','context',req,undefined,async(_url,params)=>{
      assert.deepEqual(JSON.parse(params.body).request,req);
      return new Response(JSON.stringify(reply));
    });
    assert.deepEqual(actual,reply);
  }finally{delete process.env[tokenEnv];}
});
