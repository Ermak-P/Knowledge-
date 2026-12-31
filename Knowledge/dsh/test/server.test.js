import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { serverSettings, serverRpc, applyServer } from '../server.js';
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

test('/knowledge-init uses the separate operator token and requests schema initialization',async()=>{
  const root=mkdtempSync(join(tmpdir(),'knowledge-init-test-'));
  const commands={},session={id:'init'},agent={session};
  const ctx={workingDirectory:{get:()=>root,host:()=>undefined},
    tools:{getAll:()=>[],include:()=>{}},commands:{register:c=>{commands[c.name]=c;}},
    on:()=>{},effect:()=>{},subagents:{rootOf:a=>a}};
  const tokenEnv='KN_TEST_RUNTIME',initTokenEnv='KN_TEST_INIT';
  process.env[tokenEnv]='ordinary-token';process.env[initTokenEnv]='bootstrap-token';
  const received=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    received.push({authorization:req.headers.authorization,body:JSON.parse(Buffer.concat(chunks))});
    res.setHeader('Content-Type','application/json');res.end('{"ok":true,"schema":8,"state":"initialized"}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    applyServer(ctx,{serverUrl:'http://127.0.0.1:'+server.address().port,serverProjects:{[root]:'p'},serverTokenEnv:tokenEnv,serverInitTokenEnv:initTokenEnv});
    assert.equal((await commands['knowledge-init'].handler({agent})).kind,'success');
    assert.deepEqual(received,[{authorization:'Bearer bootstrap-token',body:{project:'p',action:'initialize',request:{}}}]);
    delete process.env[initTokenEnv];
    assert.equal((await commands['knowledge-init'].handler({agent})).kind,'error');
    assert.equal(received.length,1);
  }finally{delete process.env[tokenEnv];delete process.env[initTokenEnv];await new Promise(resolve=>server.close(resolve));rmSync(root,{recursive:true,force:true});}
});
