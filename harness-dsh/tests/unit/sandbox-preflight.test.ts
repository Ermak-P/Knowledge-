import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sandboxProbeDirectories,sandboxProbeCommand,probeNativeSandbox,probeDirectoryBatches} from '../../src/core/workspace/sandbox-preflight.ts'
test('native preflight tests existing ancestors, preserves scope, and rejects missing marker',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-preflight-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'Src','Tools','TestResults'),{recursive:true})
  const plan=[{codingFiles:['Src/Tools/Calculator/Program.cs'],testFiles:[],criteria:[]}]
  assert.deepEqual(sandboxProbeDirectories(root,plan),[root,join(root,'Src','Tools'),join(root,'Src','Tools','TestResults')])
  assert.match(sandboxProbeCommand(["C:\\O'Brien\\probe"],'marker'),/O''Brien/)
  const signal=new AbortController().signal,policy={fixture:true}
  const agent={session:{}}
  let calls=0
  const ctx={sandboxPolicy:{resolve:()=>policy},shell:{sandboxMode:'workspace-write',resolve:r=>r,async execute(r){
    calls++;assert.equal(r.sandboxPolicy,policy);assert.equal(r.signal,signal)
    assert.match(r.command,/CreateNew/)
    return {result:async()=>({exitCode:125,stderr:{text:'DSH sandbox preflight filesystem access failed: '+join(root,'Src','Tools','TestResults')+'; Access is denied'}})}
  }}}
  await assert.rejects(()=>probeNativeSandbox(ctx,agent,root,signal,plan,'win32'),/filesystem access failed.*Access is denied/)
  assert.equal(calls,1)
  ctx.shell.execute=async()=>({result:async()=>({exitCode:0,stdout:{text:''}})})
  await assert.rejects(()=>probeNativeSandbox(ctx,agent,root,signal,plan,'win32'),/no success marker/)
  ctx.shell.execute=async r=>({result:async()=>({exitCode:0,stdout:{text:r.command.match(/DSH-PREFLIGHT-[a-f0-9-]+/)[0]}})})
  assert.equal((await probeNativeSandbox(ctx,agent,root,signal,plan,'win32')).status,'pass')
  assert.equal((await probeNativeSandbox(ctx,agent,root,signal,plan,'linux')).status,'skipped')
})

test('preflight batches preserve order and bound command inputs',()=>{
  const dirs=Array.from({length:35},(_,i)=>'C:/workspace/'+i+'/'+('p'.repeat(100)))
  const batches=probeDirectoryBatches(dirs)
  assert.deepEqual(batches.flat(),dirs)
  assert.ok(batches.every(b=>b.length<=12&&b.reduce((n,p)=>n+p.length*2+100,0)<=3000))
})
