import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync,realpathSync,symlinkSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {acquireWorkspaceLock} from '../../src/core/workspace/workspace-lock.ts'
import {createCheckEvidence,evidenceBase} from '../../src/core/evidence/check-evidence.ts'
import {probeNativeSandbox,existingProbeDirectory,probeDirectoryBatches} from '../../src/core/workspace/sandbox-preflight.ts'
import {executeWindowsJob,msbuildEvaluationArgs,WindowsJobCleanupError} from '../../src/dotnet/process/windows-job.ts'

function fixture(t){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-safety-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return root
}
test('a replaced owner token or missing owner cannot release another workspace lock',t=>{
  const root=fixture(t)
  execFileSync('git',['init','-q'],{cwd:root})
  const lock=acquireWorkspaceLock(root),owner=join(lock.path,'owner.json')
  const original=readFileSync(owner,'utf8')
  writeFileSync(owner,JSON.stringify({...JSON.parse(original),token:'different-owner'}))
  assert.throws(()=>lock.assertOwned(),/ownership lost/)
  assert.throws(()=>lock.release(),/ownership lost/)
  assert.equal(existsSync(lock.path),true)
  rmSync(owner)
  assert.throws(()=>lock.release())
  assert.equal(existsSync(lock.path),true)
  writeFileSync(owner,original)
  lock.release();lock.release()
  assert.equal(existsSync(lock.path),false)
})

test('lock is scoped to the real Git worktree rather than the shared Git directory',t=>{
  const root=fixture(t),repo=join(root,'repo'),other=join(root,'other')
  mkdirSync(repo);execFileSync('git',['init','-q'],{cwd:repo})
  execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','initial'],{cwd:repo})
  execFileSync('git',['worktree','add','--detach',other,'HEAD'],{cwd:repo})
  const first=acquireWorkspaceLock(repo),second=acquireWorkspaceLock(other)
  assert.notEqual(first.path,second.path)
  first.assertOwned();second.assertOwned()
  first.release();second.assertOwned();second.release()
})

test('diagnostic provenance, truncation flags, and omission stay explicit',t=>{
  const root=fixture(t),workspace=join(root,'workspace'),base=join(root,'outside')
  mkdirSync(workspace);mkdirSync(base)
  const project={project:{targets:[{framework:'net10.0',source:'fixture.dll'}],inputs:['Tests/Tests.cs']},aliases:[['fixture.dll','fixture.dll']]}
  const trx=join(root,'file.trx');writeFileSync(trx,'fixture')
  const collector=createCheckEvidence(evidenceBase(workspace,base),{maxBytes:10000,maxChecks:1})
  const result=collector.capture({criterion:{kind:'test',target:'Tests.csproj'},shell:{exitCode:1,aborted:true,timedOut:true,stdout:{text:'text',truncated:true},stderr:{text:'error',truncated:true}},files:[trx,join(root,'missing.trx'),base],summary:'x'.repeat(5000),reused:true,project})
  assert.equal(result.status,'partial')
  const manifest=JSON.parse(readFileSync(join(result.directory,'manifest.json'),'utf8'))
  assert.equal(manifest.projectProvenance,true);assert.equal(manifest.aborted,true);assert.equal(manifest.timedOut,true)
  assert.equal(manifest.stdoutTruncated,true);assert.equal(manifest.stderrTruncated,true);assert.equal(manifest.reused,true)
  assert.equal(manifest.summary.length,4000);assert.deepEqual(manifest.omitted,['result-002.trx','result-003.trx'])
  const bytes=readFileSync(join(result.directory,'test-project.json'))
  assert.deepEqual(JSON.parse(bytes.toString('utf8')),project)
  assert.equal(manifest.entries.find(e=>e.name==='test-project.json').sha256,createHash('sha256').update(bytes).digest('hex'))
  assert.equal(collector.capture({criterion:{kind:'file',target:'A.cs'}}).status,'limit')
  const limited=createCheckEvidence(base,{maxBytes:1})
  const partial=limited.capture({criterion:{kind:'test',target:'Tests.csproj'},project})
  const omission=JSON.parse(readFileSync(join(partial.directory,'manifest.json'),'utf8'))
  assert.equal(partial.status,'partial');assert.ok(omission.omitted.includes('test-project.json'))
  assert.equal(existsSync(join(partial.directory,'test-project.json')),false)
})

test('sandbox directory resolution refuses escapes, junctions and files',t=>{
  const root=fixture(t),workspace=join(root,'workspace'),outside=join(root,'outside')
  mkdirSync(workspace);mkdirSync(outside)
  writeFileSync(join(workspace,'file'),'fixture')
  symlinkSync(outside,join(workspace,'alias'),process.platform==='win32'?'junction':'dir')
  assert.throws(()=>existingProbeDirectory(workspace,'../outside'),/outside workspace/)
  assert.throws(()=>existingProbeDirectory(workspace,'file'),/unsafe directory/)
  assert.throws(()=>existingProbeDirectory(workspace,'alias/missing'),/unsafe directory/)
  assert.equal(existingProbeDirectory(workspace,'new/deep'),workspace)
  assert.throws(()=>probeDirectoryBatches(['x'.repeat(1600)]),/too long/)
  assert.deepEqual(probeDirectoryBatches([]),[])
  const dirs=Array.from({length:13},(_,i)=>'short'+i)
  assert.deepEqual(probeDirectoryBatches(dirs).map(x=>x.length),[12,1])
})

test('sandbox preflight has independent vetoes even with a correct success marker',async t=>{
  const root=fixture(t),agent={session:{}},policy={mode:'workspace-write'}
  const signal=new AbortController().signal
  let calls=0
  const ctx={sandboxPolicy:{resolve:()=>policy},shell:{sandboxMode:'workspace-write',resolve:x=>x,async execute(){throw Error('not configured')}}}
  for(const flags of [{exitCode:1},{aborted:true},{timedOut:true},{signal:'SIGTERM'},{sandbox:{denied:true}},{sandbox:{runnerFailed:true}}]){
    ctx.shell.execute=async request=>{
      calls++;assert.equal(request.sandboxPolicy,policy)
      const marker=request.command.match(/DSH-PREFLIGHT-[a-f0-9-]+/)[0]
      return {result:async()=>({exitCode:0,stdout:{text:marker},...flags})}
    }
    await assert.rejects(()=>probeNativeSandbox(ctx,agent,root,signal,[],'win32'),/preflight failed/)
  }
  ctx.sandboxPolicy.resolve=()=>undefined
  await assert.rejects(()=>probeNativeSandbox(ctx,agent,root,signal,[],'win32'),/policy missing/)
  ctx.sandboxPolicy.resolve=()=>({mode:'danger-full-access'})
  assert.equal((await probeNativeSandbox(ctx,agent,root,signal,[],'win32')).status,'skipped')
  assert.equal(calls,6)
  await assert.rejects(()=>probeNativeSandbox(ctx,agent,root,AbortSignal.abort(),[],'win32'))
})

test('Windows job protocol rejects malformed completion and failed cancellation writes',async t=>{
  for(const marker of ['','DD','X']){
    const dir=fixture(t)
    const request={command:'fixture',workdir:dir,timeoutMs:1000,signal:new AbortController().signal}
    const shell={resolve:x=>x,async execute(){
      writeFileSync(join(dir,'armed'),'A');writeFileSync(join(dir,'done'),marker)
      return {result:async()=>({exitCode:0})}
    }}
    await assert.rejects(()=>executeWindowsJob(shell,request,dir,10),WindowsJobCleanupError)
    assert.ok(existsSync(join(dir,'cancel')))
  }
  const dir=fixture(t),request={command:'fixture',workdir:dir,timeoutMs:1000,signal:new AbortController().signal}
  const shell={resolve:x=>x,async execute(){
    writeFileSync(join(dir,'armed'),'A')
    // Remove the dedicated fixture directory so the cancellation marker write fails.
    rmSync(dir,{recursive:true,force:true})
    return {result:async()=>({exitCode:0})}
  }}
  await assert.rejects(()=>executeWindowsJob(shell,request,dir,10),/cancellation marker failed/)
})

test('MSBuild evaluation accepts bounded framework values but never arbitrary switches',()=>{
  const quote=p=>JSON.stringify(p)
  for(const value of ['net10.0','net8.0-windows','net472']){
    const args=msbuildEvaluationArgs(quote,value)
    assert.ok(args.includes(JSON.stringify('-p:TargetFramework='+value)))
    assert.match(args,/-getProperty:TargetFramework,TargetFrameworks/)
    assert.match(args,/-getItem:Compile/)
  }
  assert.doesNotMatch(msbuildEvaluationArgs(quote,undefined),/-p:TargetFramework=/)
  for(const value of ['','net10.0;other','net10.0 /t:Build','-bad','x'.repeat(81)])assert.throws(()=>msbuildEvaluationArgs(quote,value),/unsupported/)
})
