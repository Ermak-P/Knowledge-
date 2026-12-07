import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,realpathSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openTddStore} from '../../src/core/testing/tdd-checkpoint-store.ts'
import {prepareFrozenTestProposal,proposalToolAllowed,frozenProposalMode,frozenProposalSchema,compactFrozenProposalSchema} from '../../src/core/testing/repair-proposal.ts'
import {assertDshSchema} from '../../src/core/orchestration/lifecycle.ts'
import {rolePrompt} from '../../src/engineering.ts'
import {greenDiagnosticInput} from '../../src/core/testing/test-review-policy.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
function setup(t){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-proposal-'))),workspace=join(base,'workspace')
  t.after(()=>rmSync(base,{recursive:true,force:true}));mkdirSync(workspace);mkdirSync(join(workspace,'Tests'));mkdirSync(join(workspace,'Src'))
  const testPath='Tests/CalcTests.cs',app='Src/Calc.cs',wrong='\uFEFF// original\r\nAssert.That(result, Is.EqualTo(6));\r\n',good='// original\nAssert.That(result, Is.EqualTo(5));\n'
  writeFileSync(join(workspace,testPath),wrong);writeFileSync(join(workspace,app),'throw new NotImplementedException();')
  const task={id:'calc',codingFiles:[app],testFiles:[testPath],criteria:[{id:'test',kind:'test',target:'Tests/CalcTests.csproj',desc:'2+3=5'}]},runId='run',commandHash=sha('command')
  const fresh=()=>({available:true,tree:sha([app,testPath].map(p=>readFileSync(join(workspace,p),'utf8')).join('\0'))}),compare=(a,b)=>a?.tree===b?.tree?'same':'different'
  const store=openTddStore(join(base,'store'),()=>{})
  const cp=store.capture({workspace,runId,taskId:task.id,closure:{qualified:false,identity:sha('observed')},observedOnly:true,paths:[app,testPath],externalInputs:[],commandHash,fresh})
  const red={valid:true,checkpoint:{checkpointHash:cp.checkpointHash,replayEligible:false},commandHash,workspaceFingerprint:fresh(),failureEvidence:{failed:1,groups:[{message:'stub',tests:[{name:'T'}]}]}}
  writeFileSync(join(workspace,app),'int Add(int a,int b)=>a+b;')
  const green={status:'fail',run:{fingerprint:fresh(),classifier:'test_failure',passed:0,failed:1,failures:[{name:'T',method:'Tests.CalcTests.T',adapter:'nunit',framework:'net10.0',source:'Tests.dll',message:'expected 6, actual 5'}]},failure:{signature:sha('failure'),classifier:'test_failure'}}
  const evidence=greenDiagnosticInput(green),review={structured:{classification:'test-defect',detail:'Incorrect expectation',criterionIds:['test'],testIdentities:evidence.failures.map(f=>f.identity),paths:[app,testPath]},observedPaths:[app,testPath],fingerprint:fresh(),producer:{agentId:'v',sessionId:'v'}}
  let calls=0
  const propose=async(extra,schema)=>{
    calls++
    assert.equal(extra.mode,frozenProposalMode)
    assert.deepEqual(extra.scope,{path:testPath,criterionIds:['test'],testIdentities:evidence.failures.map(f=>f.identity)})
    assert.equal(schema,frozenProposalSchema)
    assert.equal(extra.frozenSource,wrong)
    assert.equal(extra.requirements[0].desc,'2+3=5')
    assert.equal(extra.sourceSnapshots,undefined)
    return {structured:{verdict:'pass',detail:'Correct expected sum',...extra.scope,expectedRed:'The original stub throws',expectedGreen:'The implementation returns 5',replacement:good},producer:{agentId:'t',sessionId:'t'},fingerprint:fresh()}
  }
  const options={store,workspace,runId,state:{task,red},green,evidence,review,request:'Add two values',testProjects:['Tests/CalcTests.csproj'],fresh,compare,checkTdd:()=>readFileSync(join(workspace,testPath),'utf8')===wrong,assertOwned(){},signal:new AbortController().signal,propose}
  return {options,base,workspace,testPath,app,wrong,good,propose,calls:()=>calls}
}
test('frozen repair proposal preserves live files and stores exact bounded artifact outside workspace',async t=>{
  const x=setup(t),r=await prepareFrozenTestProposal(x.options)
  assert.equal(r.status,'unverified-proposal');assert.equal(x.calls(),1)
  assert.equal(readFileSync(join(x.workspace,x.testPath),'utf8'),x.wrong)
  const candidate=readFileSync(join(r.directory,'candidate.cs'),'utf8')
  assert.equal(candidate,'\uFEFF'+x.good.replaceAll('\n','\r\n'))
  const manifest=JSON.parse(readFileSync(join(r.directory,'manifest.json'),'utf8'))
  assert.equal(manifest.status,'unverified-proposal');assert.equal(manifest.candidateHash,sha(candidate));assert.equal(manifest.expectedHash,sha(x.wrong))
  assert.deepEqual(manifest.criterionIds,['test'])
  assert.deepEqual(manifest.testIdentities,x.options.review.structured.testIdentities)
  assert.throws(()=>x.options.store.materialize({checkpointHash:x.options.state.red.checkpoint.checkpointHash,workspace:x.workspace,stagingParent:x.base,verifyExternal:()=>true}),/not qualified/)
  await assert.rejects(()=>prepareFrozenTestProposal(x.options),/EEXIST/)
})
test('proposal rejects mismatched scope, requirement or test identities and extra fields',async t=>{
  const x=setup(t)
  for(const change of [{path:x.app},{criterionIds:['other']},{testIdentities:['guessed']},{expectedRed:''},{publish:true}]){
    await assert.rejects(()=>prepareFrozenTestProposal({...x.options,propose:async(...args)=>{
      const result=await x.propose(...args)
      return {...result,structured:{...result.structured,...change}}
    }}),/invalid frozen test proposal/)
  }
  assert.equal(readdirSync(join(x.base,'store','proposals')).length,0)
})
test('proposal refuses stale or non-independent diagnosis and out-of-scope source',async t=>{
  const x=setup(t)
  for(const change of [{review:{...x.options.review,producer:undefined}},{review:{...x.options.review,fingerprint:{available:true,tree:'stale'}}},{review:{...x.options.review,structured:{...x.options.review.structured,classification:'production-defect'}}},{review:{...x.options.review,structured:{...x.options.review.structured,paths:[x.app,'../Outside.cs']}}},{runId:'other'}])await assert.rejects(()=>prepareFrozenTestProposal({...x.options,...change}))
  assert.equal(x.calls(),0)
})
test('proposal refuses cancelled, same-source, shared verifier and changed workspace output',async t=>{
  const x=setup(t),controller=new AbortController();controller.abort()
  await assert.rejects(()=>prepareFrozenTestProposal({...x.options,signal:controller.signal}),/abort/i)
  await assert.rejects(()=>prepareFrozenTestProposal({...x.options,propose:async(...a)=>{const r=await x.propose(...a);return {...r,producer:x.options.review.producer}}}),/producer/)
  await assert.rejects(()=>prepareFrozenTestProposal({...x.options,propose:async(...a)=>{const r=await x.propose(...a);return {...r,structured:{...r.structured,replacement:x.wrong}}}}),/no source change/)
  await assert.rejects(()=>prepareFrozenTestProposal({...x.options,propose:async(...a)=>{const r=await x.propose(...a);writeFileSync(join(x.workspace,x.app),'concurrent edit');return r}}),/stale/)
  assert.equal(readFileSync(join(x.workspace,x.app),'utf8'),'concurrent edit');assert.equal(readFileSync(join(x.workspace,x.testPath),'utf8'),x.wrong)
  assert.equal(readdirSync(join(x.base,'store','proposals')).length,0)
})
test('frozen proposal schema and role expose no write, read, shell, MCP or check capability',()=>{
  assertDshSchema(frozenProposalSchema)
  assert.match(rolePrompt('testing',frozenProposalMode),/Only structured_output/)
  assert.equal(proposalToolAllowed('structured_output'),true)
  for(const name of ['read','glob','grep','write','edit','apply_patch','bash','pwsh','run_code','harness_run_check','mcp__knowledge__knowledge_context'])assert.equal(proposalToolAllowed(name),false)
})

test('independent diagnosis may cite several test sources but nominate only the proven defective file',async t=>{
  const x=setup(t),other='Tests/OtherTests.cs'
  writeFileSync(join(x.workspace,other),'// independent reference test')
  x.options.state.task.testFiles.push(other)
  const review={...x.options.review,observedPaths:[...x.options.review.observedPaths,other],structured:{...x.options.review.structured,paths:[...x.options.review.structured.paths,other],repairPaths:[x.testPath]}}
  const r=await prepareFrozenTestProposal({...x.options,review})
  assert.equal(r.status,'unverified-proposal')
  assert.equal(r.path,x.testPath)
  assert.equal(readFileSync(join(x.workspace,x.testPath),'utf8'),x.wrong)
  assert.equal(readFileSync(join(x.workspace,other),'utf8'),'// independent reference test')
  await assert.rejects(()=>prepareFrozenTestProposal({...x.options,review:{...review,structured:{...review.structured,repairPaths:[x.testPath,other]}}}),/exactly one/)
})


test('default observed-only compact proposal saves a candidate without checkpoint or live edits',async t=>{
  const x=setup(t)
  const state={...x.options.state,red:{...x.options.state.red,checkpoint:undefined,testPatchHash:sha(x.wrong)}}
  const options={...x.options,store:null,state,allowObserved:true,compact:true,propose:async(extra,schema)=>{
    assert.equal(schema,compactFrozenProposalSchema)
    assert.equal(extra.frozenSource,x.wrong)
    return {structured:{verdict:'pass',detail:'Correct the test oracle',replacement:x.good},producer:{agentId:'t',sessionId:'t'},fingerprint:x.options.fresh()}
  }}
  const result=await prepareFrozenTestProposal(options)
  t.after(()=>rmSync(result.directory,{recursive:true,force:true}))
  assert.equal(result.status,'unverified-proposal')
  const manifest=JSON.parse(readFileSync(join(result.directory,'manifest.json'),'utf8'))
  assert.equal(manifest.checkpointHash,null)
  assert.equal(manifest.observedOnly,true)
  assert.equal(manifest.frozenTestHash,state.red.testPatchHash)
  assert.equal(manifest.path,x.testPath)
  assert.equal(readFileSync(join(x.workspace,x.testPath),'utf8'),x.wrong)
  assert.equal(readFileSync(join(result.directory,'candidate.cs'),'utf8'),'\uFEFF'+x.good.replaceAll('\n','\r\n'))
  await assert.rejects(()=>prepareFrozenTestProposal({...options,checkTdd:()=>false}),/stale/)
  await assert.rejects(()=>prepareFrozenTestProposal({...options,propose:async(extra,schema)=>{
    const result=await options.propose(extra,schema)
    return {...result,structured:{...result.structured,path:x.app}}
  }}),/invalid compact/)
})
