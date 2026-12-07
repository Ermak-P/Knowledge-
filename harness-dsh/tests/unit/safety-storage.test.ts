import assert from 'node:assert/strict'
import {test} from 'node:test'
import {execFile,execFileSync} from 'node:child_process'
import {existsSync,mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {acquireWorkspaceLock} from '../../src/core/workspace/workspace-lock.ts'
import {createWorkspaceCheckTemp} from '../../src/dotnet/process/workspace-check-temp.ts'
import {createCheckEvidence,evidenceBase} from '../../src/core/evidence/check-evidence.ts'

function fixture(t,git=false){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-storage-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  if(git)execFileSync('git',['init','-q'],{cwd:root})
  return root
}
const lockModule=new URL('../../src/core/workspace/workspace-lock.ts',import.meta.url).href

test('simultaneous independent processes have exactly one workspace-lock winner',async t=>{
  const root=fixture(t,true)
  const program=`import {acquireWorkspaceLock} from ${JSON.stringify(lockModule)};
    try {const lock=acquireWorkspaceLock(process.argv[1]);lock.assertOwned();console.log('won')}
    catch(e){if(!String(e).includes('already locked'))throw e;console.log('blocked');process.exitCode=7}`
  // Wait for every child to settle before inspecting or removing the fixture.
  const results=await Promise.all(Array.from({length:6},()=>new Promise(resolve=>{
    execFile(process.execPath,['--experimental-strip-types','--input-type=module','-e',program,root],{encoding:'utf8',timeout:15000},(error,stdout,stderr)=>resolve({error,stdout,stderr}))
  })))
  const winners=results.filter(r=>!r.error&&r.stdout.trim()==='won')
  assert.equal(winners.length,1,JSON.stringify(results))
  assert.equal(results.filter(r=>r.error?.code===7&&r.stdout.trim()==='blocked').length,5,JSON.stringify(results))
  const owner=JSON.parse(readFileSync(join(root,'.git','harness-dsh-run.lock','owner.json'),'utf8'))
  assert.equal(typeof owner.token,'string');assert.ok(owner.token.length>0)
  assert.throws(()=>acquireWorkspaceLock(root),/already locked/)
})

test('stale age and malformed owner metadata never grant workspace ownership',t=>{
  const root=fixture(t,true),lock=acquireWorkspaceLock(root),owner=join(lock.path,'owner.json')
  const original=readFileSync(owner,'utf8'),past=new Date('2000-01-01T00:00:00Z')
  utimesSync(owner,past,past);utimesSync(lock.path,past,past)
  assert.throws(()=>acquireWorkspaceLock(root),/already locked/)
  writeFileSync(owner,'{broken json')
  assert.throws(()=>lock.assertOwned(),SyntaxError)
  assert.throws(()=>lock.release(),SyntaxError)
  assert.equal(readFileSync(owner,'utf8'),'{broken json')
  writeFileSync(owner,original);lock.release()
  const successor=acquireWorkspaceLock(root)
  lock.release() // old released handle cannot affect a new owner
  successor.assertOwned();successor.release()
})

test('scratch falls back to root ignored directory when local candidates are unsafe',t=>{
  const root=fixture(t,true),app=join(root,'App'),outside=fixture(t)
  mkdirSync(app);writeFileSync(join(app,'App.csproj'),'<Project/>')
  writeFileSync(join(root,'.gitignore'),'TestResults/\nobj/\n')
  symlinkSync(outside,join(app,'TestResults'),process.platform==='win32'?'junction':'dir')
  writeFileSync(join(app,'obj'),'not a directory')
  const scratch=createWorkspaceCheckTemp(root,'App/App.csproj')
  assert.equal(dirname(scratch),join(root,'TestResults'))
  assert.deepEqual(readFileSync(join(app,'obj'),'utf8'),'not a directory')
  assert.equal(existsSync(join(outside,scratch.split(/[\\/]/).at(-1))),false)
})

test('scratch rejects all unsafe candidates and non-Git project without creating output',t=>{
  const root=fixture(t,true),app=join(root,'App')
  mkdirSync(app);writeFileSync(join(app,'App.csproj'),'<Project/>')
  writeFileSync(join(root,'.gitignore'),'TestResults/\nobj/\n')
  for(const p of [join(app,'TestResults'),join(root,'TestResults'),join(app,'obj')])writeFileSync(p,'sentinel')
  assert.equal(createWorkspaceCheckTemp(root,'App/App.csproj'),null)
  for(const p of [join(app,'TestResults'),join(root,'TestResults'),join(app,'obj')])assert.equal(readFileSync(p,'utf8'),'sentinel')
  const nonrepo=fixture(t);writeFileSync(join(nonrepo,'App.csproj'),'<Project/>')
  assert.throws(()=>createWorkspaceCheckTemp(nonrepo,'App.csproj'),/cannot validate Git-ignored/)
  assert.equal(existsSync(join(nonrepo,'TestResults')),false)
})

test('evidence directory validation resolves aliases before deciding containment',t=>{
  const root=fixture(t),workspace=join(root,'workspace'),sibling=join(root,'workspace-other'),alias=join(root,'alias')
  mkdirSync(workspace);mkdirSync(sibling)
  symlinkSync(workspace,alias,process.platform==='win32'?'junction':'dir')
  assert.throws(()=>evidenceBase(workspace,alias),/outside the workspace/)
  assert.equal(evidenceBase(workspace,sibling),sibling)
  const file=join(root,'file');writeFileSync(file,'sentinel')
  assert.throws(()=>evidenceBase(workspace,file),/outside the workspace/)
  assert.equal(createCheckEvidence(null),null)
})

const criterion={id:'test',kind:'test',target:'Tests.csproj'}
const manifestOf=result=>JSON.parse(readFileSync(join(result.directory,'manifest.json'),'utf8'))

test('diagnostic retention counts UTF-8 bytes and stops at an exact byte budget',t=>{
  const root=fixture(t),collector=createCheckEvidence(root,{maxBytes:4,maxChecks:5})
  const result=collector.capture({criterion,shell:{exitCode:0,stdout:{text:'éé'}}})
  assert.equal(result.status,'saved')
  assert.equal(statSync(join(result.directory,'stdout.txt')).size,4)
  assert.deepEqual(collector.stats(),{checks:1,bytes:4})
  assert.equal(manifestOf(result).entries.find(x=>x.name==='stdout.txt').bytes,4)
  assert.equal(collector.capture({criterion}).status,'limit')
  assert.deepEqual(collector.stats(),{checks:1,bytes:4})
})

test('diagnostic retention caps report count and records each omitted artifact',t=>{
  const root=fixture(t),source=join(root,'result.trx');writeFileSync(source,'a')
  const collector=createCheckEvidence(root,{maxBytes:100,maxChecks:2})
  const result=collector.capture({criterion,files:Array(101).fill(source)})
  const manifest=manifestOf(result)
  assert.equal(result.status,'partial');assert.equal(manifest.entries.length,100)
  assert.deepEqual(manifest.omitted,['additional TRX files'])
  assert.equal(existsSync(join(result.directory,'result-101.trx')),false)
  assert.equal(collector.capture({criterion}).status,'limit')
  assert.equal(collector.stats().bytes,100)
})

test('retained RED contract refuses oversized data and respects its independent count limit',t=>{
  const root=fixture(t),collector=createCheckEvidence(root,{maxBytes:2*1024*1024,maxChecks:1})
  const contract={firstCheck:0,lastCheck:1,taskId:'task',expected:[],baselineFailures:[],baselineRows:[],result:{valid:false,reason:'x'.repeat(1024*1024)}}
  collector.contract(contract)
  const first=join(collector.directory,'red-contract-0001.json')
  assert.equal(existsSync(first),false);assert.equal(collector.stats().bytes,0)
  collector.contract({...contract,result:{valid:false,reason:'RED missing'}})
  assert.ok(existsSync(first));assert.equal(JSON.parse(readFileSync(first,'utf8')).result.valid,false)
  const bytes=collector.stats().bytes
  collector.contract({...contract,result:{valid:true,reason:'different'}})
  assert.equal(existsSync(join(collector.directory,'red-contract-0002.json')),false)
  assert.equal(collector.stats().bytes,bytes)
})
