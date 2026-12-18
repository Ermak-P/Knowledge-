import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,realpathSync,mkdirSync,linkSync,symlinkSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createScaffoldTransaction,scaffoldRepairDecision,expectedScaffoldBytes,writeOwnedExistingFile} from '../../src/core/workspace/scaffold-transaction.ts'
import {validateFormalPlan} from '../../src/core/planning/plan-validator.ts'
import {sdkFailureDiagnostics,compileInventoryDiagnosis} from '../../src/dotnet/index.ts'
import {createAgentProgress} from '../../src/core/recovery/agent-progress.ts'
import {failureClass} from '../../src/core/recovery/run-failure.ts'
import {prepareRed} from '../../src/core/orchestration/prepare-red.ts'

test('execution contract rejects fabricated quotes, review-only behavior and unknown requirement links',()=>{
  const request='Store records atomically. Reject duplicate identifiers.'
  const task={id:'storage',objective:'Store records',codingFiles:['App/Store.cs'],testFiles:['Tests/StoreTests.cs'],tdd:true,requirements:[
    {id:'R1',quote:'Store records atomically.',description:'Atomic',kind:'behavior'},
    {id:'R2',quote:'Reject duplicate identifiers.',description:'Reject duplicate',kind:'behavior'}
  ],criteria:[{id:'test',kind:'test',target:'Tests/Tests.csproj',desc:'Verify both behaviors',covers:['R1','R2']}]}
  const validate=t=>validateFormalPlan({tasks:[t]},{request,requireRequirements:true})
  assert.equal(validate(task).valid,true)
  for(const [bad,code] of [
    [{...task,requirements:[{...task.requirements[0],quote:'invented'},task.requirements[1]]},'PLAN_REQUIREMENT_QUOTE'],
    [{...task,criteria:[{...task.criteria[0],covers:['R1']},{id:'review',kind:'review',target:'App/Store.cs',desc:'Review duplicates',covers:['R2']}]},'PLAN_REQUIREMENT_LINK'],
    [{...task,criteria:[{...task.criteria[0],covers:['R1','missing']}]},'PLAN_REQUIREMENT_LINK']
  ])assert.ok(validate(bad).diagnostics.some(d=>d.code===code))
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


test('task-local rollback checks every captured file before any restoration',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'coding-rollback-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  writeFileSync(join(root,'App.cs'),'pre-Coding bytes')
  writeFileSync(join(root,'Other.cs'),'existing user bytes')
  const tx=createScaffoldTransaction(root,['App.cs','Other.cs','New.cs'],()=>{},{captureAll:true})
  tx.begin('App.cs','a',{name:'write',args:{content:'implementation'}});writeFileSync(join(root,'App.cs'),'implementation');tx.settle('a',true)
  tx.begin('New.cs','b',{name:'write',args:{content:'new'}});writeFileSync(join(root,'New.cs'),'new');tx.settle('b',true)
  tx.assertRestorable()
  writeFileSync(join(root,'Other.cs'),'concurrent user edit')
  assert.throws(()=>tx.assertRestorable(),/rollback conflict/)
  assert.equal(readFileSync(join(root,'App.cs'),'utf8'),'implementation')
  assert.equal(readFileSync(join(root,'Other.cs'),'utf8'),'concurrent user edit')
  assert.equal(existsSync(join(root,'New.cs')),true)
})

test('scaffold total tool budget does not treat ordinary failed discovery as a separate stop',()=>{
  const stopped=[],monitor=createAgentProgress('coding',r=>stopped.push(r),{detectRepetition:false,toolLimit:32})
  for(let i=0;i<10;i++)monitor.tool('read',false,'optional-file-'+i)
  assert.deepEqual(stopped,[])
  for(let i=0;i<22;i++)monitor.tool('read',true,'source-'+i)
  assert.deepEqual(stopped,['tool call budget exceeded'])
})


test('scaffold GREEN regression is repaired before commit, without Testing or prior writes',async()=>{
  const path='App/Calculator.cs',testPath='Tests/ScaffoldTests.cs'
  const state={task:{id:'next',tdd:true,codingFiles:[path],testFiles:[],criteria:[]}}
  const signal=new AbortController().signal,events=[],stop=Error('qualified baseline reached')
  const diagnostic={classifier:'compile_failure',compileErrors:[{path:testPath,code:'CS0426',message:'Program not found in Calculator'}]}
  let revision=0
  const host={
    scaffoldPaths:()=>[path],beginScaffold:()=>events.push('begin'),
    scaffoldRepairDigest:()=>String(revision),friendGrantDigest:()=>'',scaffoldCheck:async()=>({outcome:'pass'}),
    scaffoldGreen:async()=>{events.push('green');return revision===1?{status:'fail',reason:'Previous GREEN: CS0426',diagnostic}:{status:'pass'}},
    commitScaffold:()=>events.push('commit'),
    baseline:async()=>{events.push('baseline');throw stop}
  }
  const child=async(role,_state,extra)=>{
    assert.equal(role,'coding');assert.equal(extra.mode,'scaffold');assert.deepEqual(extra.writablePaths,[path])
    if(revision===1){assert.equal(extra.scaffoldRepair,true);assert.match(extra.repair,/CS0426/);assert.match(extra.repair,/Never edit tests/)}
    revision++;events.push('coding')
    return {structured:{verdict:'pass'}}
  }
  await assert.rejects(prepareRed(state,{host,signal,progress:()=>{},check:()=>{},child}),error=>error===stop)
  assert.deepEqual(events,['begin','coding','green','coding','green','commit','baseline'])
})
test('unverified scaffold GREEN never grants repair, commits, or starts Testing',async()=>{
  const state={task:{id:'next',tdd:true,codingFiles:['App/New.cs'],testFiles:[],criteria:[]}}
  let activations=0
  const host={
    scaffoldPaths:()=>state.task.codingFiles,beginScaffold:()=>{},scaffoldCheck:async()=>({outcome:'pass'}),
    scaffoldGreen:async()=>({status:'blocked',reason:'test process cleanup unconfirmed'}),
    commitScaffold:()=>assert.fail('commit'),baseline:()=>assert.fail('baseline')
  }
  await assert.rejects(prepareRed(state,{host,signal:new AbortController().signal,progress:()=>{},child:async()=>{activations++;return {structured:{verdict:'pass'}}}}),/cleanup unconfirmed/)
  assert.equal(activations,1)
})
