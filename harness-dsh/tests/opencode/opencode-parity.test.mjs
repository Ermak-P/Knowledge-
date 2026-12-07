// Real repository and common orchestrator, OpenCode API and LLM doubles only.
// The file-only fixture is deliberately not a replacement for native RED/GREEN.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,rmSync,realpathSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {mountEngineeringCore} from '../../src/core/orchestration/mount-engineering.ts'
import {createOpenCodeEngineeringRuntime} from '../../src/adapters/opencode/engineering-runtime.mjs'
import {mockLibraries} from '../support/mock-libraries.ts'
import {compactFixture} from '../support/compact-plan-fixture.ts'
import {handoffJournal} from '../../src/core/ui/handoff-state.ts'
import {fakeOpenCode} from './opencode-runtime.test.mjs'

test('OpenCode full common workflow: six roles, real scoped filesystem, host acceptance',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-opencode-parity-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root});mkdirSync(join(root,'Src'));mkdirSync(join(root,'Tests'))
  let version=1;const roles=[]
  const libs=mockLibraries();libs.s.pathIgnorer=()=>()=>false;libs.s.computeFingerprint=()=>({available:true,tree:'tree-'+version})
  const plan={tasks:[{id:'one',objective:'write value',requirements:[{id:'R1',quote:'Implement value',description:'Implement value',kind:'behavior'}],codingFiles:['Src/value.txt'],testFiles:['Tests/probe.txt'],tdd:false,criteria:[{id:'exists',desc:'file exists',kind:'file',target:'Src/value.txt'},{id:'semantic',desc:'value implements request',kind:'review',target:'Src/value.txt',covers:['R1']}]}]}
  const f=fakeOpenCode(root,async({role,text,execute})=>{
    roles.push(role)
    if(role==='planning'){
      await assert.rejects(execute('harness_write',{file_path:'Src/value.txt',content:'forbidden'}),/denied|available/)
      const accepted=JSON.parse(await execute('harness_validate_plan',compactFixture(plan)))
      assert.equal(accepted.valid,true,JSON.stringify(accepted));return {planId:accepted.planId}
    }
    if(role==='verification'&&text.includes('INDEPENDENT READ-ONLY PLAN COVERAGE AUDIT'))return {verdict:'pass',detail:'Plan independently accepted'}
    if(role==='coding'){
      await assert.rejects(execute('harness_write',{file_path:'Tests/probe.txt',content:'forbidden'}),/scope|denied|authorized|assigned|available/i)
      await execute('harness_write',{file_path:'Src/value.txt',content:'implemented'});version++
      return {verdict:'pass',detail:'coded'}
    }
    if(role==='testing'){
      const accepted=JSON.parse(await execute('harness_register_testing_scope',{verdict:'pass',detail:'Selected probe',testFiles:['Tests/probe.txt'],testTarget:'',buildTargets:[]}))
      assert.equal(accepted.valid,true,JSON.stringify(accepted))
      await execute('harness_write',{file_path:'Tests/probe.txt',content:'test fixture'});version++
      return {verdict:'pass',detail:'tests inspected'}
    }
    if(role==='verification'){await execute('harness_read',{file_path:'Src/value.txt'});return {verdict:'pass',detail:'verified'}}
    if(role==='reviewing'){for(const file_path of ['Src/value.txt','Tests/probe.txt'])await execute('harness_read',{file_path});return {verdict:'pass',detail:'reviewed'}}
    throw Error('unexpected role '+role)
  })
  const runtime=createOpenCodeEngineeringRuntime(f.ctx,{workspace:root,trustedLocalExecution:true},{makeShell:()=>({})})
  // Only for this non-build fixture: no Windows process or OS sandbox claim.
  runtime.preflight=async()=>({status:'skipped',directories:[],mode:'fixture'})
  mountEngineeringCore(runtime,{workspace:root,readOnlyTools:[]},libs,()=>{throw Error('XML not needed')})
  await runtime.install()
  try{
    const event={sessionID:'root',tools:Object.fromEntries([...f.tools.keys()].map(k=>[k,{}])),system:[],options:{}}
    await f.hooks.get('session:context')(event)
    const result=JSON.parse((await f.tools.get('harness_run').execute({},{sessionID:'root',signal:new AbortController().signal})).content)
    assert.equal(result.status,'completed',JSON.stringify(result))
    assert.deepEqual(roles,['planning','verification','coding','testing','verification','reviewing'])
    assert.equal(f.removed(),roles.length)
    assert.equal(readFileSync(join(root,'Src/value.txt'),'utf8'),'implemented')
    assert.equal(readFileSync(join(root,'Tests/probe.txt'),'utf8'),'test fixture')
    assert.equal(existsSync(join(root,'.git','harness-dsh-run.lock')),false)
    assert.equal(handoffJournal.snapshot().runs[0].status,'completed')
  }finally{await runtime.dispose()}
})
