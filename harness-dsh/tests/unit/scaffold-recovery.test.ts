import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,realpathSync,mkdirSync,linkSync,symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createScaffoldTransaction,scaffoldRepairDecision,expectedScaffoldBytes,writeOwnedExistingFile} from '../../src/core/workspace/scaffold-transaction.ts'
import {requirementTrace} from '../../src/core/planning/requirement-trace.ts'
import {sdkFailureDiagnostics,compileInventoryDiagnosis} from '../../src/dotnet/index.ts'
import {createAgentProgress} from '../../src/core/recovery/agent-progress.ts'
import {failureClass} from '../../src/core/recovery/run-failure.ts'

test('trace links exact requirements to actual criteria; rejects omitted references and generic TDD command',()=>{
  const request='Store records atomically. Reject duplicate identifiers.'
  const plan=[{id:'storage',tdd:true,criteria:[{id:'atomic',kind:'review',coverage:'behavior'},{id:'reject',kind:'review',coverage:'behavior'},{id:'test',kind:'test'}]}]
  const row=(quote,criterionId)=>({quote,kind:'behavior',criteria:[{taskId:'storage',criterionId}]})
  const audit={verdict:'pass',detail:'compared request',requirements:[row('Store records atomically.','test'),row('Reject duplicate identifiers.','test')]}
  assert.equal(requirementTrace(request,plan,audit)[0].requirements.length,2)
  assert.throws(()=>requirementTrace(request,plan,{...audit,requirements:[row('invented','atomic')]}),/non-verbatim/)
  assert.throws(()=>requirementTrace(request,plan,{...audit,requirements:[row('Store records atomically.','atomic')]}),/executable test check/)
  assert.throws(()=>requirementTrace(request,plan,{...audit,requirements:[row('Store records atomically.','missing')]}),/unknown/)
  assert.throws(()=>requirementTrace(request,plan,{...audit,verdict:'rework',detail:'Missing duplicate behavior'}),/Missing duplicate/)
})
test('failed scaffold restores only settled owned writes and preserves later changes',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'scaffold-rollback-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  writeFileSync(join(root,'App.csproj'),'original')
  writeFileSync(join(root,'User.cs'),'user before')
  const tx=createScaffoldTransaction(root,['App.csproj','New.cs','User.cs'],()=>{})
  for(const [path,content] of [['App.csproj','bad setting'],['New.cs','new'],['User.cs','agent edit']]){
    tx.begin(path,path,{name:'write',args:{content}});writeFileSync(join(root,path),content);tx.settle(path,true)
  }
  writeFileSync(join(root,'User.cs'),'later user edit')
  const result=tx.rollback()
  assert.equal(result.status,'conflict')
  assert.deepEqual(result.restored.sort(),['App.csproj','New.cs'])
  assert.equal(readFileSync(join(root,'App.csproj'),'utf8'),'original')
  assert.equal(existsSync(join(root,'New.cs')),false)
  assert.equal(readFileSync(join(root,'User.cs'),'utf8'),'later user edit')
})
test('uncertain failed mutation is not rolled back; committed files remain',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'scaffold-rollback-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=join(root,'App.cs');writeFileSync(file,'before')
  const tx=createScaffoldTransaction(root,['App.cs'],()=>{})
  assert.throws(()=>tx.begin('Other.cs','x'),/scope/)
  tx.begin('App.cs','a',{name:'write',args:{content:'partial'}});writeFileSync(file,'partial');tx.settle('a',false)
  assert.equal(tx.rollback().status,'conflict');assert.equal(readFileSync(file,'utf8'),'partial')
  const committed=createScaffoldTransaction(root,['App.cs'],()=>{})
  committed.begin('App.cs','b',{name:'write',args:{content:'valid'}});writeFileSync(file,'valid');committed.settle('b',true);committed.commit()
  assert.equal(committed.rollback().status,'not-needed');assert.equal(readFileSync(file,'utf8'),'valid')
})
test('generated-source errors stay diagnostic, not authorization; duplicate inventory is explicit',()=>{
  const line='App/obj/Debug/App.AssemblyInfo.cs(1,2): error CS0579: Duplicate attribute [App/App.csproj]'
  const rows=sdkFailureDiagnostics(line+'\n'+line+'\nwarning NU1900: feed unavailable')
  assert.equal(rows.length,1);assert.equal(rows[0].code,'CS0579')
  const result=compileInventoryDiagnosis('App/App.csproj',['App/Main.cs','App/Child/obj/Child.AssemblyInfo.cs','App/Main.cs'])
  assert.deepEqual(result.generated,['App/Child/obj/Child.AssemblyInfo.cs'])
  assert.deepEqual(result.repeated,['App/Main.cs'])
  assert.equal(failureClass('Error: Scaffold check compile_failure: '+line),'csharp-compilation-failed')
})
test('different unsuccessful calls do not evade phase budget',()=>{
  const stopped=[],monitor=createAgentProgress('coding',r=>stopped.push(r),{toolLimit:32,failureLimit:3})
  for(let i=0;i<3;i++)monitor.tool('read',false,String(i))
  assert.deepEqual(stopped,['failed tool budget exceeded'])
})

test('scaffold repair never grants project-property changes after a compiler failure',()=>{
  assert.deepEqual(scaffoldRepairDecision({outcome:'fail',compileErrors:[{path:'App/obj/AssemblyInfo.cs',code:'CS0579'}]},['App/App.csproj','App/Main.cs']),{writablePaths:[],handoff:true})
  assert.deepEqual(scaffoldRepairDecision({outcome:'fail',compileErrors:[{path:'App/Main.cs',code:'CS1002'}]},['App/App.csproj','App/Main.cs']),{writablePaths:['App/Main.cs'],handoff:false})
  assert.deepEqual(scaffoldRepairDecision({outcome:'fail',compileErrors:[{path:'App/Main.cs'},{path:'App/App.csproj'}]},['App/App.csproj','App/Main.cs']),{writablePaths:[],handoff:true})
  assert.deepEqual(scaffoldRepairDecision({outcome:'pass'},['App/App.csproj']),{writablePaths:[],handoff:false})
})
test('concurrent change during successful write is not falsely attributed to agent',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'scaffold-rollback-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=join(root,'App.cs');writeFileSync(file,'before')
  const tx=createScaffoldTransaction(root,['App.cs'],()=>{})
  tx.begin('App.cs','a',{name:'write',args:{content:'agent'}})
  writeFileSync(file,'concurrent user edit')
  tx.settle('a',true)
  assert.equal(tx.rollback().status,'conflict')
  assert.equal(readFileSync(file,'utf8'),'concurrent user edit')
})
test('known edit content is matched exactly and ambiguous replacements are rejected',()=>{
  const original={bytes:Buffer.from('before\r\nold\r\nafter')}
  const edit={name:'edit',args:{old_string:'before\nold',new_string:'before\nnew'}}
  assert.ok(expectedScaffoldBytes(original,edit).some(x=>x.toString()==='before\r\nnew\r\nafter'))
  assert.deepEqual(expectedScaffoldBytes({bytes:Buffer.from('old old')},{name:'edit',args:{old_string:'old',new_string:'new'}}),[])
})

test('canonical workspace aliases do not relax scaffold hardlink or junction protection',t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'scaffold-path-identity-')))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const root=join(base,'workspace'),outside=join(base,'outside')
  mkdirSync(root);mkdirSync(outside)
  writeFileSync(join(root,'App.cs'),'before')
  writeFileSync(join(outside,'Other.cs'),'protected')
  linkSync(join(outside,'Other.cs'),join(root,'Hard.cs'))
  const hard=createScaffoldTransaction(root,['Hard.cs'],()=>{})
  assert.throws(()=>hard.begin('Hard.cs','a',{name:'write',args:{content:'unsafe'}}),/unsafe scaffold/)
  assert.throws(()=>writeOwnedExistingFile(root,'Hard.cs',Buffer.from('protected'),Buffer.from('unsafe'),()=>{}),/unsafe scaffold/)
  symlinkSync(outside,join(root,'Redirect'),process.platform==='win32'?'junction':'dir')
  const redirect=createScaffoldTransaction(root,['Redirect/Other.cs'],()=>{})
  assert.throws(()=>redirect.begin('Redirect/Other.cs','b',{name:'write',args:{content:'unsafe'}}),/symlink|junction/)
  assert.equal(readFileSync(join(outside,'Other.cs'),'utf8'),'protected')
  const alias=join(base,'alias')
  symlinkSync(root,alias,process.platform==='win32'?'junction':'dir')
  const verified=createScaffoldTransaction(realpathSync(alias),['App.cs'],()=>{})
  verified.begin('App.cs','c',{name:'write',args:{content:'changed'}})
  writeFileSync(join(root,'App.cs'),'changed');verified.settle('c',true)
  assert.equal(verified.rollback().status,'restored')
  assert.equal(readFileSync(join(root,'App.cs'),'utf8'),'before')
})
