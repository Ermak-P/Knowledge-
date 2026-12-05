import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createScaffoldTransaction} from '../src/scaffold-transaction.ts'
import {requirementTrace} from '../src/requirement-trace.ts'
import {sdkFailureDiagnostics,compileInventoryDiagnosis} from '../src/dotnet.ts'
import {createAgentProgress} from '../src/agent-progress.ts'
import {failureClass} from '../src/run-failure.ts'

test('trace links exact requirements to actual criteria; rejects omitted references and generic TDD command',()=>{
  const request='Store records atomically. Reject duplicate identifiers.'
  const plan=[{id:'storage',tdd:true,criteria:[{id:'atomic',kind:'review',coverage:'behavior'},{id:'reject',kind:'review',coverage:'behavior'},{id:'test',kind:'test'}]}]
  const row=(quote,criterionId)=>({quote,kind:'behavior',criteria:[{taskId:'storage',criterionId}]})
  const audit={verdict:'pass',detail:'compared request',requirements:[row('Store records atomically.','atomic'),row('Reject duplicate identifiers.','reject')]}
  assert.equal(requirementTrace(request,plan,audit)[0].requirements.length,2)
  assert.throws(()=>requirementTrace(request,plan,{...audit,requirements:[row('invented','atomic')]}),/non-verbatim/)
  assert.throws(()=>requirementTrace(request,plan,{...audit,requirements:[row('Store records atomically.','test')]}),/observable/)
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
    tx.begin(path,path);writeFileSync(join(root,path),content);tx.settle(path,true)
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
  tx.begin('App.cs','a');writeFileSync(file,'partial');tx.settle('a',false)
  assert.equal(tx.rollback().status,'conflict');assert.equal(readFileSync(file,'utf8'),'partial')
  const committed=createScaffoldTransaction(root,['App.cs'],()=>{})
  committed.begin('App.cs','b');writeFileSync(file,'valid');committed.settle('b',true);committed.commit()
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
