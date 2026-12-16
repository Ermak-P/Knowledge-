import { sameOwnedRollbackContent, workspaceChangedPaths } from '../../src/dotnet/workspace-fingerprint.ts'
import { irrelevantPlanAuditPaths,outsidePlanAuditScope,createRunFingerprintService } from '../../src/core/workspace/run-fingerprint-service.ts'
import { createScaffoldTransaction } from '../../src/core/workspace/scaffold-transaction.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, statSync, utimesSync, linkSync, realpathSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { gitFiles, testInputFiles, runCheck, gitContainsPath, createWorkspaceFingerprint, describeSealChanges, describeFingerprintDifference, describeInputChanges } from '../../src/dotnet/index.ts'
import { sealedPathMembership } from '../../src/dotnet/workspace-fingerprint.ts'
import { hashFiles } from '../../src/dotnet/discovery/workspace-paths.ts'
import * as stalegreen from 'stalegreen'

test('targeted Git path selection and seal distinguish ignored inputs from authorized paths',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh seal '));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'.gitignore'),'hidden.cs\nignored.txt\npackages/\nlocal/\n')
  writeFileSync(join(root,'ignored.txt'),'ignored non-project input')
  writeFileSync(join(root,'tracked.cs'),'initial');execFileSync('git',['add','.'],{cwd:root})
  writeFileSync(join(root,'untracked.cs'),'new')
  assert.equal(gitContainsPath(root,'tracked.cs'),true)
  assert.equal(gitContainsPath(root,'untracked.cs'),true)
  assert.equal(gitContainsPath(root,'missing.cs'),false)
  const literal='[literal].txt'
  writeFileSync(join(root,literal),'literal');writeFileSync(join(root,'l.txt'),'not a match')
  writeFileSync(join(root,'deleted.cs'),'tracked then deleted')
  execFileSync('git',['add','deleted.cs'],{cwd:root});rmSync(join(root,'deleted.cs'))
  const requested=['tracked.cs','untracked.cs','missing.cs','ignored.txt',literal,'deleted.cs']
  const expected=['tracked.cs','untracked.cs',literal,'deleted.cs'].sort()
  assert.deepEqual(gitFiles(root,requested).sort(),expected)
  assert.deepEqual(gitFiles(root,[...requested,...Array.from({length:129},(_,i)=>'absent-'+i+'.txt')]).sort(),expected)
  assert.deepEqual(gitFiles(root,[]),[])
  assert.deepEqual(gitFiles(root,[literal]),[literal])
  let metrics
  const stub={pathIgnorer:ignore=>p=>ignore.includes(p),computeFingerprint:()=>({available:true,tree:'stub'})}
  const fresh=createWorkspaceFingerprint(root,stub,5000,m=>{metrics=m})
  const initial=fresh()
  assert.equal(initial.available,true,initial.reason)
  for(const path of ['tracked.cs','untracked.cs','missing.cs','ignored.txt'])assert.equal(sealedPathMembership(root,initial,path),gitContainsPath(root,path))
  assert.equal(sealedPathMembership(root,structuredClone(initial),'tracked.cs'),undefined)
  assert.equal(sealedPathMembership(tmpdir(),initial,'tracked.cs'),undefined)
  const signal=new AbortController().signal,compare=(a,b)=>a.tree===b.tree?'same':'different'
  const check=target=>runCheck({shell:{}},{session:{}},root,{kind:'file',target},fresh,compare,undefined,signal)
  assert.equal((await check('tracked.cs')).outcome,'pass')
  assert.equal((await check('untracked.cs')).outcome,'pass')
  assert.equal((await check('missing.cs')).outcome,'fail')
  const ignored=await check('ignored.txt')
  assert.equal(ignored.outcome,'unverified')
  assert.match(ignored.summary,/outside the fingerprint scope/)
  assert.ok(metrics.sealGitCommands>0&&metrics.sealGitCommands<=4,'Git command budget: '+metrics.sealGitCommands)
  assert.equal(metrics.sealIndexParseReuses,1,'identical fresh Git records parsed only once per computation')
  assert.equal(metrics.sealIndexHashBatches,1)
  const warm=fresh([],6000)
  assert.equal(warm.available,true,warm.reason)
  assert.equal(metrics.budgetMs,6000)
  assert.ok(metrics.sealInventoryReuses>0,'unchanged membership should be reused')
  assert.equal(warm.tree,initial.tree)
  assert.ok(metrics.sealGitCommands>0&&metrics.sealGitCommands<=4,'Git command budget: '+metrics.sealGitCommands)
  const scoped=fresh(['untracked.cs'])
  assert.equal(scoped.available,true,scoped.reason);assert.notEqual(scoped.tree,warm.tree)
  assert.equal(workspaceChangedPaths(warm,scoped,[],true),undefined,'a different exclusion scope is not comparable')
  assert.equal(workspaceChangedPaths(scoped,fresh(['untracked.cs'])),undefined,'scoped differences need explicit qualification')
  assert.deepEqual(workspaceChangedPaths(scoped,fresh(['untracked.cs']),[],true),[])
  assert.equal(sealedPathMembership(root,scoped,'tracked.cs'),undefined)
  assert.equal(fresh().tree,warm.tree)
  assert.ok(metrics.sealInventoryReuses>=2,'returning to a prior scope reuses both inventories after fresh enumeration')
  assert.equal(fresh(['untracked.cs']).tree,scoped.tree)
  assert.ok(metrics.sealInventoryReuses>=2)
  // A fresh check must still detect content changes despite membership reuse.
  writeFileSync(join(root,'untracked.cs'),'changed')
  const changed=fresh()
  assert.equal(changed.available,true,changed.reason)
  assert.notEqual(changed.tree,warm.tree)
  writeFileSync(join(root,'new.cs'),'new input')
  const added=fresh()
  assert.equal(sealedPathMembership(root,added,'new.cs'),true)
  rmSync(join(root,'new.cs'))
  assert.equal(sealedPathMembership(root,fresh(),'new.cs'),false)
  assert.equal(fresh([],0).available,false)
  assert.throws(()=>hashFiles(root,['tracked.cs'],undefined,{check:()=>{},maxBytes:1}),/byte budget exceeded/)
  assert.throws(()=>hashFiles(root,['tracked.cs'],undefined,{check:()=>{throw Error('budget expired')},maxBytes:100}),/budget expired/)
  for(const path of ['hidden.cs','packages/Microsoft.Bcl.AsyncInterfaces.11.0.1/buildTransitive/net461/Microsoft.Bcl.AsyncInterfaces.targets','local/build.props']){
    const before=fresh(),file=join(root,path)
    mkdirSync(join(file,'..'),{recursive:true})
    writeFileSync(file,'ignored input')
    assert.equal(gitContainsPath(root,path),false)
    const present=fresh()
    assert.equal(present.available,true,present.reason)
    assert.notEqual(present.tree,before.tree)
    assert.equal(present.tree,fresh().tree)
    assert.equal(sealedPathMembership(root,present,path),false)
    assert.equal((await check(path)).outcome,'unverified')
    const outside=fresh(['./'+path])
    writeFileSync(file,'changed input')
    const changed=fresh()
    assert.equal(changed.available,true,changed.reason)
    assert.notEqual(changed.tree,present.tree)
    assert.notEqual(fresh(['./'+path]).tree,outside.tree)
    assert.equal(sameOwnedRollbackContent(present,changed),false)
    const racing={...stub,computeFingerprint:()=>{writeFileSync(file,'racing input');return {available:true,tree:'stub'}}}
    assert.equal(createWorkspaceFingerprint(root,racing,5000)().available,false)
    rmSync(file)
    assert.equal(fresh().tree,before.tree)
  }
  execFileSync('git',['update-index','--assume-unchanged','tracked.cs'],{cwd:root})
  assert.equal(fresh().available,false)
  let calls=0
  const result=await runCheck({shell:{}},{session:{}},root,{kind:'file',target:'tracked.cs'},()=>{calls++;return {available:true,tree:'stub'}},()=> 'same',undefined,AbortSignal.abort())
  assert.equal(result.outcome,'unverified')
  assert.equal(result.fingerprint.available,false)
  assert.equal(calls,1)
})

test('fingerprint resolves a root alias without allowing descendant path escapes',t=>{
  const parent=mkdtempSync(join(tmpdir(),'dsh fingerprint alias '))
  t.after(()=>rmSync(parent,{recursive:true,force:true}))
  const root=join(parent,'actual'),alias=join(parent,'alias')
  mkdirSync(root)
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'tracked.cs'),'initial')
  execFileSync('git',['add','.'],{cwd:root})
  symlinkSync(root,alias,process.platform==='win32'?'junction':'dir')
  const stub={pathIgnorer:()=>()=>false,computeFingerprint:()=>({available:true,tree:'stub'})}
  const actual=createWorkspaceFingerprint(root,stub)()
  const viaAlias=createWorkspaceFingerprint(alias,stub)()
  assert.equal(actual.available,true,actual.reason)
  assert.equal(viaAlias.available,true,viaAlias.reason)
  assert.equal(viaAlias.tree,actual.tree)
  if(process.platform!=='win32'){
    symlinkSync(join(root,'tracked.cs'),join(root,'linked.cs'),'file')
    const escaped=createWorkspaceFingerprint(alias,stub)()
    assert.equal(escaped.available,false)
    assert.match(escaped.reason,/not a regular in-tree file/)
  }
})

for(const strategy of ['native','combined','parallel','directory'])test(strategy+' NTFS seal rejects hidden changes, aliases, hardlink writes and concurrent edits', {
  skip:process.platform!=='win32'||process.arch!=='x64'
},t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh native seal '));t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3,retryDelay:50}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'.gitignore'),'hidden.cs\n')
  mkdirSync(join(root,'src'));const file=join(root,'src','tracked.cs')
  writeFileSync(file,'aaaa')
  execFileSync('git',['add','.'],{cwd:root})
  const stub={pathIgnorer:()=>()=>false,computeFingerprint:()=>({available:true,tree:'stub'})}
  const fresh=createWorkspaceFingerprint(root,stub,60000,undefined,{strategy})
  const baseline=fresh();assert.equal(baseline.available,true,baseline.reason)
  assert.equal(fresh().tree,baseline.tree)
  const stamp=statSync(file)
  writeFileSync(file,'bbbb');utimesSync(file,stamp.atime,stamp.mtime)
  const changed=fresh();assert.equal(changed.available,true,changed.reason);assert.notEqual(changed.tree,baseline.tree)
  const hard=join(root,'src','hard.cs');linkSync(file,hard)
  const linked=fresh();assert.equal(linked.available,true,linked.reason)
  writeFileSync(hard,'cccc');utimesSync(hard,stamp.atime,stamp.mtime)
  assert.notEqual(fresh().tree,linked.tree)
  const racing={...stub,computeFingerprint:()=>{writeFileSync(file,'dddd');return {available:true,tree:'stub'}}}
  assert.equal(createWorkspaceFingerprint(root,racing,60000,undefined,{strategy})().available,false)
  const hidden=join(root,'hidden.cs')
  writeFileSync(hidden,'ignored')
  const present=fresh()
  assert.equal(present.available,true,present.reason)
  assert.equal(sealedPathMembership(root,present,'hidden.cs'),false)
  assert.equal(fresh().tree,present.tree)
  writeFileSync(hidden,'changed')
  assert.notEqual(fresh().tree,present.tree)
  const hiddenRace={...stub,computeFingerprint:()=>{writeFileSync(hidden,'racing!');return {available:true,tree:'stub'}}}
  assert.equal(createWorkspaceFingerprint(root,hiddenRace,60000,undefined,{strategy})().available,false)
  rmSync(hidden)
  execFileSync('git',['update-index','--skip-worktree','src/tracked.cs'],{cwd:root})
  assert.equal(fresh().available,false)
  execFileSync('git',['update-index','--no-skip-worktree','src/tracked.cs'],{cwd:root})
  // A tracked file beneath a directory replaced with a junction must not pass.
  rmSync(join(root,'src'),{recursive:true,force:true})
  mkdirSync(join(root,'outside'));writeFileSync(join(root,'outside','tracked.cs'),'aaaa')
  symlinkSync(join(root,'outside'),join(root,'src'),'junction')
  const escaped=fresh();assert.equal(escaped.available,false);assert.match(escaped.reason,/not a regular in-tree file|index state/)
})

test('directory batching preserves native handle metadata and rejects case and short-name aliases',{
  skip:process.platform!=='win32'||process.arch!=='x64'
},t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh native differential ')));t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'source folder'))
  const a=join(root,'source folder','Long filename.cs'),b=join(root,'source folder','hard.cs')
  writeFileSync(a,'initial');linkSync(a,b)
  const helper=fileURLToPath(new URL('../../src/native/workspace-seal-win-x64-v3.exe',import.meta.url))
  const run=(paths,mode)=>spawnSync(helper,[root,...(mode?[mode]:[])],{input:Buffer.from(paths.join('\0')+'\0'),timeout:30000,windowsHide:true})
  assert.equal(execFileSync(helper,['--version'],{encoding:'utf8',windowsHide:true}).trim(),'dsh-workspace-seal-v3')
  const paths=['source folder/Long filename.cs','source folder/hard.cs','source folder/missing.cs']
  const native=run(paths,undefined),combined=run(paths,'combined'),directory=run(paths,'directory')
  assert.equal(native.status,0,String(native.stderr))
  assert.equal(combined.status,0,String(combined.stderr))
  assert.equal(directory.status,0,String(directory.stderr))
  assert.deepEqual(combined.stdout,native.stdout)
  assert.deepEqual(directory.stdout,native.stdout)
  const alias=run(['source folder/LONG FILENAME.CS'],'directory')
  assert.notEqual(alias.status,0,'existing case alias must fail closed')
})

test('Windows workspace seals reject read-data denial on an otherwise unchanged tracked file',{
  skip:process.platform!=='win32'||process.arch!=='x64'
},t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh unreadable input '));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const path=join(root,'Denied.cs')
  execFileSync('git',['init','-q'],{cwd:root,windowsHide:true})
  writeFileSync(path,'class Denied {}')
  execFileSync('git',['add','Denied.cs'],{cwd:root,windowsHide:true})
  const sid=execFileSync('whoami.exe',['/user','/fo','csv','/nh'],{encoding:'utf8',windowsHide:true}).match(/\bS-1-[\d-]+\b/)?.[0]
  assert(sid,'unable to identify the Windows test principal')
  const acl=(operation,rights='')=>execFileSync('icacls.exe',[path,operation,'*'+sid+rights],{windowsHide:true})
  acl('/deny',':(RD)')
  try{
    assert.throws(()=>readFileSync(path),/EACCES|EPERM/)
    for(const strategy of ['legacy','native','directory']){
      const result=createWorkspaceFingerprint(root,stalegreen,60000,undefined,{strategy})()
      assert.equal(result.available,false,strategy+' accepted an unreadable file')
      assert.match(result.reason,/EACCES|EPERM|open file.*Win32 5|relative open failed/)
    }
  }finally{
    acl('/remove:d')
  }
})

test('fingerprint metrics identify failed content phase and preserve fail-closed outcome',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh fingerprint diagnostics '));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'tracked.cs'),'value');execFileSync('git',['add','.'],{cwd:root})
  let metrics
  const stub={pathIgnorer:()=>()=>false,computeFingerprint:()=>({available:false,tree:null,reason:'budget'})}
  const result=createWorkspaceFingerprint(root,stub,5000,m=>{metrics=m},{strategy:'legacy'})()
  assert.equal(result.available,false);assert.equal(result.retryableTimeout,true)
  assert.equal(metrics.stage,'content');assert.equal(metrics.operation,'stalegreen')
  assert.equal(metrics.requestedStrategy,'legacy');assert.equal(metrics.sealStrategy,'legacy');assert.equal(metrics.budgetMs,5000)
  assert.equal(metrics.reason,'budget');assert.equal(metrics.available,false)
  assert(metrics.totalMs>=0);assert(metrics.remainingMs>=0)
})

test('targeted test inventory equals the full Git inventory for tracked, deleted, renamed, ignored and untracked inputs',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-test-inventory-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true})
  git('init','-q')
  const files=['Root.cs','Tests/A.cs','src/SomeTest/Case.cs','src/MoreTESTS/More.cs','src/Other/Check.cs','src/Other/ProjectTests.csproj','src/Other/Sibling.data','src/Another/Case.cs','src/Arbitrary/Directory.Build.custom','Directory.Packages.props','src/global.json','src/Settings.RUNSETTINGS','.gitignore','src/Tools/CandidateTests.csproj','src/Tools/Notes.txt','src/Ünit/Check.cs']
  for(const p of files){mkdirSync(join(root,...p.split('/').slice(0,-1)),{recursive:true});writeFileSync(join(root,p),p==='.gitignore'?'ignored/\n':'input')}
  git('add','--all')
  rmSync(join(root,'Tests','A.cs'))
  mkdirSync(join(root,'src','FreshTests'),{recursive:true});writeFileSync(join(root,'src','FreshTests','New.cs'),'new')
  mkdirSync(join(root,'ignored','Tests'),{recursive:true});writeFileSync(join(root,'ignored','Tests','No.cs'),'ignored')
  writeFileSync(join(root,'src','Other','New.data'),'new')
  git('mv','src/MoreTESTS/More.cs','src/MoreTESTS/Renamed.cs')
  for(const projects of [['src/Other/ProjectTests.csproj'],['RootTests.csproj'],['src/Ünit/ProjectTests.csproj'],[]]){
    assert.deepEqual(testInputFiles(root,projects).sort(),testInputFiles(root,projects,{full:true}).sort())
  }
  const inventory=testInputFiles(root,['src/Other/ProjectTests.csproj'])
  assert.ok(inventory.includes('Tests/A.cs'));assert.ok(inventory.includes('src/FreshTests/New.cs'));assert.ok(inventory.includes('src/Other/New.data'));assert.ok(!inventory.includes('ignored/Tests/No.cs'))
  for(const roots of [['src/Another'],['src/Ünit']]){
    const beforeRegistration=testInputFiles(root,[],{roots}).sort()
    assert.ok(beforeRegistration.includes(roots[0]+'/'+(roots[0]==='src/Another'?'Case.cs':'Check.cs')))
    assert.deepEqual(testInputFiles(root,[roots[0]+'/PendingTests.csproj'],{roots}).sort(),beforeRegistration)
    assert.deepEqual(beforeRegistration,testInputFiles(root,[],{roots,full:true}).sort())
  }
})


test('fingerprint diagnostics distinguish test content, file inventory and native metadata changes',()=>{
  const before=new Map([['Tests/A.cs','a'],['Tests/B.cs','b'],['Tests/Missing.cs','missing']])
  const after=new Map([['Tests/A.cs','c'],['Tests/Missing.cs','d']])
  assert.equal(describeInputChanges(before,after),'3 path(s): content changed: Tests/A.cs; removed: Tests/B.cs; added: Tests/Missing.cs')
  const a=Buffer.alloc(128),b=Buffer.alloc(128)
  b.writeBigUInt64LE(7n,48) // write time only
  assert.equal(describeSealChanges({strategy:'directory',paths:['A.cs','B.cs'],records:a},{strategy:'directory',paths:['A.cs','C.cs'],records:b}),'3 path(s): metadata changed (write time): A.cs; removed: B.cs; added: C.cs')
  assert.equal(describeSealChanges({strategy:'legacy',paths:['A.cs'],records:['old']},{strategy:'legacy',paths:['A.cs'],records:['new']}),'1 path(s): metadata changed: A.cs')
  assert.equal(describeSealChanges({strategy:'directory',paths:['A.cs','B.cs'],records:a},{strategy:'directory',paths:['A.cs','B.cs'],records:Buffer.from(a)}),'')
  assert.match(describeFingerprintDifference({available:true,tree:'old'},{available:false,reason:'budget exhausted'}),/fingerprint unavailable: budget exhausted/)
})

test('workspace seal diagnostics distinguish additions removals and metadata with bounded reporting',()=>{
 const before={strategy:'legacy',paths:['a.cs','b.cs','gone.cs'],records:['1','2','3']}
 const after={strategy:'legacy',paths:['a.cs','b.cs','new.cs'],records:['1','4','5']}
 assert.equal(describeSealChanges(before,after,2),'3 path(s): metadata changed: b.cs; removed: gone.cs; more omitted')
 assert.equal(describeSealChanges(before,after,5),'3 path(s): metadata changed: b.cs; removed: gone.cs; added: new.cs')
})

test('real Git fingerprints distinguish membership, file content and metadata changes',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-fingerprint-evidence-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root})
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000)
  git('init','-q')
  const empty=fresh(),source=join(root,'Calculator.cs')
  writeFileSync(source,'class Calculator {}')
  const untracked=fresh()
  assert.match(describeFingerprintDifference(empty,untracked),/added untracked: Calculator\.cs/)
  git('add','Calculator.cs')
  const tracked=fresh()
  assert.equal(stalegreen.compareFingerprints(untracked,tracked),'different')
  assert.match(describeFingerprintDifference(untracked,tracked),/content digest unchanged; .*Git membership changed \(untracked to tracked\): Calculator\.cs/)
  utimesSync(source,new Date('2026-01-01'),new Date('2026-01-01'))
  const touched=fresh()
  assert.match(describeFingerprintDifference(tracked,touched),/content digest unchanged; .*metadata changed.*Calculator\.cs/)
  writeFileSync(source,'class DifferentCalculator {}')
  assert.match(describeFingerprintDifference(touched,fresh()),/content digest changed; .*metadata changed.*Calculator\.cs/)
})

test('actual Fingerprint distinguishes staged blobs even when dirty worktree bytes stay identical',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-index-fingerprint-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(args,input=undefined)=>execFileSync('git',args,{cwd:root,input,encoding:'utf8',windowsHide:true})
  git(['init','-q'])
  const source=join(root,'Example.cs')
  writeFileSync(source,'first staged value')
  git(['add','Example.cs'])
  writeFileSync(source,'unchanged dirty worktree value')
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000)
  const before=fresh()
  assert.equal(before.available,true,before.reason)
  const blob=git(['hash-object','-w','--stdin'],'second staged value').trim()
  const stage=()=>git(['update-index','--cacheinfo','100644,'+blob+',Example.cs'])
  stage()
  const after=fresh()
  assert.equal(after.available,true,after.reason)
  assert.notEqual(after.tree,before.tree)
  assert.match(describeFingerprintDifference(before,after),/Git index changed.*Example\.cs/)
  git(['add','Example.cs'])
  const interrupted=createWorkspaceFingerprint(root,{
    ...stalegreen,computeFingerprint(...args){const result=stalegreen.computeFingerprint(...args);stage();return result}
  },60000)()
  assert.equal(interrupted.available,false)
  assert.match(interrupted.reason,/workspace changed during fingerprint: .*Git index changed/)
})

test('actual Fingerprint rejects concurrent external edits and tracks creation, rename and deletion',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-concurrent-input-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root,windowsHide:true})
  const source=join(root,'Example.cs'),renamed=join(root,'Renamed.cs')
  const scan=createWorkspaceFingerprint(root,stalegreen,60000)
  const empty=scan()
  writeFileSync(source,'before')
  const created=scan()
  assert.match(describeFingerprintDifference(empty,created),/added untracked: Example\.cs/)
  renameSync(source,renamed)
  const moved=scan()
  assert.match(describeFingerprintDifference(created,moved),/removed untracked: Example\.cs; added untracked: Renamed\.cs/)
  const conflict=createWorkspaceFingerprint(root,{
    ...stalegreen,computeFingerprint(...args){
      const result=stalegreen.computeFingerprint(...args)
      execFileSync(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],'after!')",renamed],{windowsHide:true})
      return result
    }
  },60000)()
  assert.equal(conflict.available,false)
  assert.match(conflict.reason,/workspace changed during fingerprint/)
  rmSync(renamed)
  assert.equal(scan().tree,empty.tree)
  const short=createWorkspaceFingerprint(root,stalegreen,1)()
  assert.equal(short.available,false)
  assert.equal(short.retryableTimeout,true)
})

test('workspace Fingerprint rejects a working-tree file symlink',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-fingerprint-symlink-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root,windowsHide:true})
  writeFileSync(join(root,'Target.cs'),'class Target {}')
  try{
    symlinkSync(join(root,'Target.cs'),join(root,'Alias.cs'),'file')
  }catch(error){
    if(process.platform==='win32'&&['EPERM','EACCES'].includes(error.code))return t.skip('creating file symlinks requires Developer Mode or elevation')
    throw error
  }
  const result=createWorkspaceFingerprint(root,stalegreen,60000)()
  assert.equal(result.available,false)
  assert.match(result.reason,/not a regular in-tree file/)
})


 test('shared receipt factory admits only trusted outcome classes with usable fingerprints',async()=>{
  const {createCheckReceipt}=await import('../../src/contracts/execution-contract.ts')
  const criterion={kind:'test',id:'test',target:'Tests.csproj'},value={kind:'test',outcome:'pass',classifier:'test_pass',fingerprint:{available:true,tree:'fresh'}}
  assert.equal(createCheckReceipt(criterion,value).criterion,JSON.stringify(criterion))
  for(const patch of [{cleanupIncomplete:true},{outcome:'unverified'},{classifier:'infra_failure'},{fingerprint:{available:true,tree:''}},{kind:'build'}])assert.equal(createCheckReceipt(criterion,{...value,...patch}),undefined)
 })


test('owned source rollback restores RED content without accepting stale metadata or a staged change',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'harness-owned-rollback-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:'pipe'})
  git('init','-q')
  const file=join(root,'App.cs')
  writeFileSync(file,'original scaffold')
  git('add','App.cs')
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000,undefined,{strategy:'legacy'})
  const before=fresh()
  assert.equal(before.available,true,before.reason)
  const tx=createScaffoldTransaction(root,['App.cs'],()=>{},{captureAll:true})
  tx.begin('App.cs','a',{name:'write',args:{content:'correct implementation'}})
  writeFileSync(file,'correct implementation')
  tx.settle('a',true)
  const changed=fresh()
  assert.equal(changed.available,true,changed.reason)
  assert.equal(sameOwnedRollbackContent(before,changed),false)
  tx.assertRestorable()
  assert.equal(tx.rollback().status,'restored')
  const restored=fresh()
  assert.equal(restored.available,true,restored.reason)
  assert.equal(readFileSync(file,'utf8'),'original scaffold')
  assert.equal(sameOwnedRollbackContent(before,restored),true)
  assert.notEqual(stalegreen.compareFingerprints(before,restored),'same')
  assert.equal(sameOwnedRollbackContent({...before},restored),false)
  writeFileSync(file,'staged different content');git('add','App.cs');writeFileSync(file,'original scaffold')
  assert.equal(sameOwnedRollbackContent(before,fresh()),false)
})

test('plan audit tolerates only unobserved non-build paths outside the architecture',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-plan-mobility-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true})
  git('init','-q');git('config','user.email','test@example.invalid');git('config','user.name','Test')
  mkdirSync(join(root,'Unrelated'));mkdirSync(join(root,'Calculator'))
  writeFileSync(join(root,'Unrelated','README.md'),'old')
  writeFileSync(join(root,'Other.slnf'),'old')
  writeFileSync(join(root,'Calculator','Program.cs'),'class Program {}')
  git('add','.');git('commit','-qm','initial')
  const fresh=createWorkspaceFingerprint(root,stalegreen,60000)
  const plan=[{codingFiles:['Calculator/Program.cs'],testRoots:['Calculator.Tests'],sharedFiles:['Main.sln']}]
  const queries=[{name:'glob',args:{path:root,pattern:'*.sln'}},{name:'grep',args:{path:'Calculator',pattern:'Program'}}]
  const before=fresh()
  git('switch','-c','feature/calculator')
  const branch=fresh()
  assert.equal(stalegreen.compareFingerprints(before,branch),'same','branch name alone is not a workspace change')
  writeFileSync(join(root,'Unrelated','README.md'),'new documentation')
  utimesSync(join(root,'Other.slnf'),new Date('2020-01-01'),new Date('2020-01-01'))
  const after=fresh(),paths=workspaceChangedPaths(branch,after)
  assert.deepEqual(paths,['Other.slnf','Unrelated/README.md'])
  assert.deepEqual(workspaceChangedPaths(branch,after,['Other.slnf']),['Unrelated/README.md'])
  assert.equal(irrelevantPlanAuditPaths(root,paths,plan,queries),true)
  assert.equal(irrelevantPlanAuditPaths(root,paths,plan,[...queries,{name:'read',args:{file_path:'Unrelated/README.md'}}]),false)
  assert.equal(irrelevantPlanAuditPaths(root,paths,plan,[...queries,{name:'glob',args:{pattern:'*.md'}}]),false)
  assert.equal(irrelevantPlanAuditPaths(root,['Calculator/README.md'],plan,queries),false)
  assert.equal(irrelevantPlanAuditPaths(root,['Directory.Build.props'],plan,queries),false)
  assert.equal(irrelevantPlanAuditPaths(root,['Other/Dependency.cs'],plan,queries),false)
  assert.equal(outsidePlanAuditScope(root,['Other/Dependency.cs'],plan,queries),true)
  assert.equal(outsidePlanAuditScope(root,['Calculator/Program.cs'],plan,queries),false)
  assert.equal(outsidePlanAuditScope(root,['Directory.Build.props'],plan,queries),false)
  assert.equal(outsidePlanAuditScope(root,['Other/Other.csproj'],plan,queries),false)
  assert.equal(irrelevantPlanAuditPaths(root,['AGENTS.md'],plan,queries),false)
  assert.equal(irrelevantPlanAuditPaths(root,workspaceChangedPaths(structuredClone(branch),after),plan,queries),false)
  // Keep the strict comparison for execution receipts, even for documentation.
  assert.equal(stalegreen.compareFingerprints(branch,after),'different')
  writeFileSync(join(root,'Calculator','Program.cs'),'class Changed {}')
  assert.equal(irrelevantPlanAuditPaths(root,workspaceChangedPaths(branch,fresh()),plan,queries),false)
  assert.deepEqual(workspaceChangedPaths(branch,fresh(),['Calculator/Program.cs']),['Other.slnf','Unrelated/README.md'])
  git('add','Calculator/Program.cs')
  assert.equal(workspaceChangedPaths(branch,fresh(),['Calculator/Program.cs']),undefined,'an owned worktree path never grants index mutation')
})

test('pre-execution confirmation is single-candidate, fail-closed and never accepts task changes',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-workspace-confirm-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true})
  git('init','-q')
  mkdirSync(join(root,'App'));mkdirSync(join(root,'Other'))
  writeFileSync(join(root,'App','Program.cs'),'class Program {}')
  writeFileSync(join(root,'Other','Dependency.cs'),'class Old {}')
  git('add','.')
  const scan=createWorkspaceFingerprint(root,stalegreen,60000)
  const before=scan()
  writeFileSync(join(root,'Other','Dependency.cs'),'class New {}')
  const candidate=scan()
  assert.ok(before.available&&candidate.available)
  const signal=new AbortController().signal
  let requests=0,decision='rejected',current=candidate
  const run={id:'workspace-test',signal,lock:{assertOwned(){}},fingerprintRecovery:{fresh:()=>current},confirmWorkspaceChange:async reason=>{
    requests++
    assert.match(reason,/Other\/Dependency\.cs/)
    return decision
  }}
  const {reconcilePlanWorkspace,assertUnchanged}=createRunFingerprintService({root,s:stalegreen,runs:new Map([['workspace-test',run]]),budgetMs:60000,config:{}})
  const scope={plan:[{codingFiles:['App/Program.cs']}],queries:[]}
  await assert.rejects(reconcilePlanWorkspace(run,before,candidate,'planning',scope),/confirmation rejected/)
  assert.equal(requests,1)
  decision='allowed-once'
  assert.equal(await reconcilePlanWorkspace(run,before,candidate,'planning',scope),candidate)
  assert.equal(requests,2)
  assert.throws(()=>assertUnchanged(run,before,candidate,'RED'),/workspace changed/)
  writeFileSync(join(root,'Other','Dependency.cs'),'class Later {}')
  current=scan()
  await assert.rejects(reconcilePlanWorkspace(run,before,candidate,'planning',scope),/after confirmation workspace changed/)
  assert.equal(requests,3)
  writeFileSync(join(root,'App','Program.cs'),'class Changed {}')
  await assert.rejects(reconcilePlanWorkspace(run,before,scan(),'planning',scope),/workspace changed/)
  assert.equal(requests,3)
})
