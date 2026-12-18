// Real Git/filesystem in Node; native DSH services and external libraries are doubles.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, existsSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { projectRoot } from '../../src/dotnet/index.ts'
import {assertKnownEngineeringSettings} from '../../src/core/orchestration/config.ts'
import {readOnlyRole,canCheck,redDiagnosticTool,canReadRedDiagnostic} from '../../src/core/orchestration/role-policy.ts'
import { mountEngineering, testingTaskView, childReasoningOptions, inject, rolePrompt, reserveCodingCheck, maskRootAgentTools, formatHarnessSummary, readOnlyToolNames, frozenTestPath, registerRootRoutingSection, concludeRootIfSupported, planAuditToolAllowed, restrictPlanAuditTools } from '../../src/engineering.ts'
import { planAuditEvidence } from '../../src/core/planning/planning-boundary.ts'
import { mockLibraries } from '../support/mock-libraries.ts'
import { handoffJournal } from '../../src/core/ui/handoff-state.ts'
import { roleOutputLimits, createAgentProgress } from '../../src/core/recovery/agent-progress.ts'
import { installEngineeringObservers } from '../../src/core/orchestration/engineering-observers.ts'
import { createExecutionPlanHost, installPlanValidation } from '../../src/core/orchestration/execution-plan-host.ts'

async function exerciseHost(mount,root,libs,files,signal,config={}){
  let version=1,seq=0,disposed=0,checks=0,testingActivations=0
  const guards=[],listeners=new Map(),tools=new Map(),roles=[]
  const parent={id:'root',options:{provider:'fixture',model:'model'},session:{id:'root',header:{cwd:root},snapshotEvents:()=>[{type:'turn/start',seq:1},{type:'user/message',seq:2,data:{source:{kind:'user'},content:[{type:'text',text:'Implement value'}]}}]}}
  const agents=new Map([[parent.id,parent]])
  libs.s.pathIgnorer=()=>()=>false
  libs.s.computeFingerprint=()=>({available:true,tree:'tree-'+version})
  const exec=(agent,name,args={})=>({agent,name,arguments:args,callId:'call-'+(++seq),signal})
  const deny=(a,n,args={})=>{const call=exec(a,n,args);const reasons=guards.map(g=>g(call)).filter(Boolean);if(reasons.length)console.log('[fixture-guard]',n,JSON.stringify(args),String(reasons[0]));return reasons.length>0}
  const emit=(call,value)=>{for(const l of listeners.get('tools/result')??[])l(call,{isError:false,value})}
  const ctx={
    agents:{get:id=>agents.get(id)},shell:{},
    llm:{async resolveModelInfo(provider,id){assert.equal(provider,'fixture');assert.equal(id,'model');return {provider,id,name:id,...(config.fixtureNoReasoning?{}:{reasoning:{efforts:[{id:'off',name:'Off'}]}})}}},
    on(name,listener){if(!listeners.has(name))listeners.set(name,[]);listeners.get(name).push(listener)},
    effect:register=>register(),
    tools:{guard(fn){guards.push(fn);return ()=>{}},register(def){tools.set(def.name,def);return ()=>{}}},
    subagents:{rootOf:()=>parent,async startActivation(spec){
      const role=spec.label.split(' ').at(-1);roles.push(role)
      const planAudit=role==='verification'&&spec.prompt[0].text.includes('INDEPENDENT READ-ONLY PLAN COVERAGE AUDIT')
      const payload=JSON.parse(spec.prompt[0].text.split('\n').at(-1))
      if(role==='coding'||role==='testing'){
        assert.equal(payload.request,undefined,'audited scoped authors receive their assigned contract')
        assert.ok(payload.task.requirements.some(requirement=>requirement.quote==='Implement value'))
      }else assert.equal(payload.request,'Implement value','independent roles retain the original request')
      if(role!=='planning'&&role!=='reviewing')assert.match(spec.prompt[0].text,/Work within assigned scope/)
      const shown=handoffJournal.snapshot().runs[0]
      assert.equal(shown.steps.at(-1).role,role)
      assert.equal(shown.steps.at(-1).id,spec.childId)
      assert.equal(shown.steps.at(-1).status,'running')
      assert.equal(spec.provider,'spawn');assert.equal(spec.delivery,'caller');assert.equal(spec.parent,parent)
      assert.deepEqual(spec.agentOptions,{...(config.fixtureNoReasoning||config.subagentReasoningEffort==='inherit'?{}:{reasoningEffort:'off'}),maxTokens:config.roleOutputLimits?.[role]??roleOutputLimits[role]})
      const child={id:spec.childId,session:{id:spec.childId,header:{cwd:root}}};agents.set(child.id,child)
      for(const name of ['bash','pwsh','run_code','apply_patch','update_goal','subagent','workflow','mcp__knowledge__knowledge_submit_candidates'])assert.equal(deny(child,name),true,role+' '+name)
      assert.equal(deny(child,'mcp__knowledge__knowledge_context'),planAudit)
      assert.equal(deny(child,'mcp__knowledge__knowledge_capabilities'),planAudit,role+' capability discovery')
      let structured
      if(role==='planning'){
        // The live activation must not be interrupted by repetition alone.
        for(const l of listeners.get('agent/assistant-stream')??[])l({agent:child,frame:{type:'chunk',chunk:{type:'reasoning-delta',text:'The source and the expected result are consistent on every path. '.repeat(32)}}})
        assert.equal(spec.signal.aborted,false)
        if(config.readOnlyTools?.includes('lsp')&&roles.filter(r=>r==='planning').length===1){
          const args={operation:'hover',file_path:'Src/Example.cs',line:1,character:1}
          assert.equal(deny(child,'lsp',args),false)
          assert.equal(deny(child,'lsp',{...args,file_path:'../Example.cs'}),true)
          assert.equal(deny(child,'lsp',{...args,file_path:'.git/config'}),true)
          assert.equal(deny(child,'lsp',{...args,file_path:'Src/obj/generated.cs'}),true)
          assert.equal(deny(child,'lsp',{...args,file_path:'Src/value.txt'}),true)
          emit(exec(child,'lsp',args),{kind:'hover',hover:null})
          assert.equal(deny(child,'lsp',args),true)
          assert.equal(deny(child,'lsp',{...args,file_path:join(root,'Src','Example.cs')}),true)
        }else if(!config.readOnlyTools?.includes('lsp'))assert.equal(deny(child,'lsp',{file_path:'Src/Example.cs'}),true)
        assert.equal(deny(child,'write',{file_path:'Src/value.txt'}),true)
        structured={tasks:[{objective:'write value',requirements:[{quote:'Implement value',expected:'Implement value',kind:'behavior'}],codingFiles:['Src/value.txt'],testRoots:['Tests'],sharedFiles:[],context:'value implements request'}]}
      }else if(role==='coding'){
        assert.equal(deny(child,'write',{file_path:'Src/value.txt'}),false)
        if(config.fixtureHardlink){
          const alias=join(root,'Src','value.txt'),test=join(root,'Tests','probe.txt')
          writeFileSync(test,'unchanged test input')
          linkSync(test,alias)
          assert.equal(deny(child,'write',{file_path:'Src/value.txt'}),true)
          assert.equal(deny(child,'edit',{file_path:'Src/value.txt'}),true)
          assert.equal(readFileSync(test,'utf8'),'unchanged test input')
          rmSync(alias)
        }
        for(const p of ['Tests/probe.txt','../escape.txt','Src/other.txt'])assert.equal(deny(child,'edit',{file_path:p}),true)
        assert.equal(deny(child,'write',{file_path:'Src/value.txt',sandbox_permissions:'require_escalated'}),true)
        files.write('Src/value.txt','implemented');version++
        const read=exec(child,'read',{file_path:'Src/value.txt'});emit(read,files.read('Src/value.txt'))
        assert.equal(deny(child,'read',{file_path:'Src/value.txt'}),true)
        assert.equal(deny(child,'read',{file_path:join(root,'Src','value.txt')}),true,'same absolute path is not another discovery')
        assert.equal(deny(child,'harness_run_check',{criterion_id:'review'}),true,'semantic criterion cannot reach controlled execution')
        emit(exec(child,'edit',{file_path:'Src/value.txt'}),'edited')
        assert.equal(deny(child,'read',{file_path:'Src/value.txt'}),false)
        structured={verdict:'pass',detail:'coded'}
      }else if(role==='testing'){
        testingActivations++
        if(config.fixtureScopeStop&&testingActivations===1){
          const args={pattern:'*.csproj',path:'Tests'}
          assert.equal(deny(child,'glob',args),false)
          emit(exec(child,'glob',args),'No existing test project')
          return {childId:child.id,result:Promise.resolve({stopReason:'max-tokens'}),async dispose(){disposed++;agents.delete(child.id)}}
        }
        if(testingActivations===1||config.fixtureScopeStop&&testingActivations===2){
          if(config.fixtureScopeStop){
            assert.equal(disposed,4)
            assert.equal(payload.priorSuccessfulDiscovery[0].value,'No existing test project')
            assert.equal(deny(child,'glob',{pattern:'*.csproj',path:'Tests'}),true)
          }
          assert.match(spec.prompt[0].text,/Register scope using harness_register_testing_scope before edits or checks/)
          assert.equal(deny(child,'write',{file_path:'Tests/probe.txt'}),true)
          assert.equal(deny(child,'harness_run_check',{criterion_id:'file'}),true)
          assert.equal(deny(child,'structured_output',{verdict:'pass',detail:'not registered'}),true)
          const invalid=exec(child,'harness_register_testing_scope',{verdict:'pass',detail:'Outside root',testFiles:['Src/value.txt'],testTarget:'',buildTargets:[]})
          assert.equal(deny(child,invalid.name,invalid.arguments),false)
          assert.equal(JSON.parse(await tools.get(invalid.name).execute(invalid.arguments,invalid)).valid,false)
          assert.equal(deny(child,'write',{file_path:'Tests/probe.txt'}),true)
          const call=exec(child,'harness_register_testing_scope',{verdict:'pass',detail:'Selected probe',testFiles:['Tests/probe.txt'],testTarget:'',buildTargets:[]})
          const result=JSON.parse(await tools.get(call.name).execute(call.arguments,call))
          assert.equal(result.valid,true,JSON.stringify(result));assert.equal(result.baseline.comparable,true)
          assert.equal(deny(child,call.name,call.arguments),true,'accepted scope cannot be replaced')
        }
        if(config.fixtureAgentStop&&testingActivations===1){
          files.write('Tests/probe.txt','partial test fixture');version++
          if(config.fixtureAgentStop==='agent-no-progress'){
            for(const l of listeners.get('agent/assistant-stream')??[])l({agent:child,frame:{type:'start'}})
            for(const l of listeners.get('agent/assistant-stream')??[])l({agent:child,frame:{type:'chunk',chunk:{type:'text-delta',index:0,text:'x'.repeat(8193)}}})
            assert.equal(spec.signal.aborted,true)
            assert.equal(deny(child,'write',{file_path:'Tests/probe.txt'}),true)
          }
          if(config.fixtureAgentStop==='error')child.session.ownEvents=()=>[{type:'turn/end',data:{reason:{kind:'error',error:{code:'NETWORK_ERROR',message:'provider temporarily unreachable'}}}}]
          const stopReason=config.fixtureAgentStop==='invalid-structured-output'?'completed':config.fixtureAgentStop==='agent-no-progress'?'cancelled':config.fixtureAgentStop
          return {childId:child.id,result:Promise.resolve({stopReason}),async dispose(){disposed++;agents.delete(child.id)}}
        }
        if(config.fixtureAgentStop){assert.equal(testingActivations,2);assert.equal(disposed,4);assert.match(spec.prompt[0].text,/agentRecovery.*objective/);if(config.fixtureAgentStop==='error')assert.match(spec.prompt[0].text,/provider temporarily unreachable/);assert.equal(files.read('Tests/probe.txt'),'partial test fixture')}
        assert.equal(deny(child,'edit',{file_path:'Src/value.txt'}),true)
        assert.equal(deny(child,'write',{file_path:'Tests/probe.txt'}),false)
        files.write('Tests/probe.txt','test fixture');version++
        if(config.fixtureAgentStop)child.session.ownEvents=()=>[{type:'assistant/message',data:{usage:{inputTokens:512,outputTokens:1,cacheReadTokens:60000}}}]
        structured={verdict:'pass',detail:'tests inspected',expectedFailures:[]}
      }else if(planAudit){
        assert.equal(deny(child,'write',{file_path:'Src/value.txt'}),true)
        assert.equal(deny(child,'read',{file_path:'Src/value.txt'}),false)
        assert.equal(deny(child,'grep',{pattern:'value',path:'Src'}),false)
        assert.equal(deny(child,'glob',{pattern:'*.txt',path:'Src'}),false)
        assert.equal(deny(child,'edit',{file_path:'Src/value.txt'}),true)
        assert.equal(deny(child,'harness_run_check',{criterion_id:'file'}),true)
        assert.equal(deny(child,'harness_validate_plan',{}),true)
        structured={verdict:'pass',detail:'Plan independently accepted'}
        assert.equal(deny(child,'structured_output',{verdict:'pass',findings:[],requirements:[]}),true,'old response format must be corrected by Verification')
        assert.equal(deny(child,'structured_output',{verdict:'pass',findings:[{detail:'uncovered behavior'}]}),true,'pass cannot contain a finding')
        assert.equal(deny(child,'structured_output',structured),false)
      }else if(role==='verification'){
        assert.equal(deny(child,'harness_run_check',{criterion_id:'file'}),true)
        assert.equal(deny(child,'write',{file_path:'Src/value.txt'}),true)
        emit(exec(child,'read',{file_path:'Src/value.txt'}),files.read('Src/value.txt'))
        structured={verdict:'pass',detail:'verified'}
      }else if(role==='reviewing'){
        assert.equal(deny(child,'edit',{file_path:'Src/value.txt'}),true)
        for(const p of ['Src/value.txt','Tests/probe.txt'])emit(exec(child,'read',{file_path:p}),files.read(p))
        structured={verdict:'pass',detail:'reviewed'}
      }else throw Error('unexpected role')
      if(role==='planning'){const draft=structured;assert.equal(deny(child,'structured_output',{planId:'p1'}),true);const call=exec(child,'harness_validate_plan',draft);const value=await tools.get(call.name).execute(call.arguments,call);const accepted=JSON.parse(value);assert.equal(accepted.valid,true,value);emit(call,value);assert.equal(deny(child,'structured_output',draft),true);assert.equal(deny(child,'structured_output',{planId:'wrong'}),true);structured={planId:accepted.planId};assert.equal(deny(child,'structured_output',structured),false)}
      return {childId:child.id,result:Promise.resolve({stopReason:'completed',structured}),async dispose(){disposed++;agents.delete(child.id)}}
    }}
  }
  const {fixtureNoReasoning,fixtureHardlink,fixtureAgentStop,fixtureScopeStop,...runtimeConfig}=config
  mount(ctx,{workspace:root,readOnlyTools:['mcp__knowledge__knowledge_context'],...runtimeConfig},libs,()=>{throw Error('XML not needed')})
  assert.equal(deny(parent,'write',{file_path:'Src/value.txt'}),true)
  assert.equal(deny(parent,'harness_run'),false)
  for(const name of ['read','glob','grep','mcp__knowledge__knowledge_context'])assert.equal(deny(parent,name),true,name+' must route to Planning')
  assert.equal(deny(parent,'mcp__knowledge__knowledge_capabilities'),true)
  assert.equal(deny(parent,'ask_user_question'),true)
  const tool=tools.get('harness_run')
  const result=JSON.parse(await tool.execute({},exec(parent,'harness_run')))
  assert.equal(result.status,'completed',result.reason)
  if(config.fixtureAgentStop){const usage=result.recovery.find(r=>r.restarts===1);assert.equal(usage.tokens,513);assert.equal(usage.cacheReadTokens,60000)}
  assert.equal(roles.join(','),config.fixtureAgentStop||config.fixtureScopeStop?'planning,verification,coding,testing,testing,verification,reviewing':'planning,verification,coding,testing,verification,reviewing')
  assert.equal(disposed,config.fixtureAgentStop||config.fixtureScopeStop?7:6);assert.equal(checks,0)
  assert.equal(result.plan[0].requirements[0].quote,'Implement value')
  const shown=handoffJournal.snapshot().runs[0]
  assert.equal(shown.status,'completed')
  assert.deepEqual(shown.steps.map(s=>s.role),roles)
  assert.equal(shown.steps.every(s=>s.endedAt!==null),true)
  assert.equal(files.read('Src/value.txt'),'implemented');assert.equal(files.read('Tests/probe.txt'),'test fixture')
  for(const name of ['read','glob','grep','pwsh','ask_user_question','harness_run','mcp__knowledge__knowledge_capabilities'])assert.equal(deny(parent,name),true,name+' must stop after result')
  await assert.rejects(()=>tool.execute({},exec(parent,'harness_run')))
  return result
}
export { exerciseHost }
test('Knowledge capability discovery works before a task without allowing other MCP operations',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-discovery-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  for(const config of [{},{readOnlyTools:[]},{readOnlyTools:['mcp__knowledge__knowledge_context']}]){
    let guard
    const parent={id:'root',session:{id:'root',header:{cwd:root}}}
    const ctx={
      agents:{get:id=>id===parent.id?parent:undefined},
      subagents:{rootOf:()=>parent},
      on(){},effect:register=>register(),
      tools:{guard(fn){guard=fn;return ()=>{}},register(){return ()=>{}}}
    }
    mountEngineering(ctx,{workspace:root,...config},mockLibraries(),()=>{throw Error('XML not needed')})
    const check=(name,agent=parent)=>guard({agent,name,arguments:{}})
    assert.equal(check('mcp__knowledge__knowledge_capabilities'),undefined)
    assert.equal(check('harness_run'),undefined)
    for(const name of ['mcp__knowledge__knowledge_submit_candidates','mcp__knowledge__knowledge_scan','mcp__knowledge__knowledge_confluence','mcp__other__knowledge_capabilities','mcp__knowledge__knowledge_capabilities_extra','write','pwsh']){
      assert.match(check(name),/outside the assigned role or frozen task scope/,name)
    }
    assert.equal(check('mcp__knowledge__knowledge_context')===undefined,!!config.readOnlyTools?.length)
    assert.match(check('mcp__knowledge__knowledge_capabilities',{...parent}),/unknown agent/)
  }
})

test('native service doubles: guard, reserved identity, evidence capture, disposal and final acceptance',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-host-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root});mkdirSync(join(root,'Src'));mkdirSync(join(root,'Tests'))
  assert.equal(projectRoot(root),realpathSync.native(root))
  await exerciseHost(mountEngineering,root,mockLibraries(),{write:(p,v)=>writeFileSync(join(root,p),v),read:p=>readFileSync(join(root,p),'utf8')},new AbortController().signal,{fixtureHardlink:true,readOnlyTools:['mcp__knowledge__knowledge_context','lsp']})
})

test('repository root accepts equivalent Windows spelling and rejects nested directories', t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-root-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'nested'))
  assert.equal(projectRoot(root),realpathSync.native(root))
  assert.throws(()=>projectRoot(join(root,'nested')), /workspace must be repository root/)
  if(process.platform==='win32'){
    assert.equal(projectRoot(root.replaceAll('\\','/')),realpathSync.native(root))
    const alternate=root.replace(/^[A-Za-z]:/,d=>d[0]===d[0].toUpperCase()?d.toLowerCase():d.toUpperCase())
    assert.equal(projectRoot(alternate).toLowerCase(),realpathSync.native(root).toLowerCase())
  }
})

test('handoff terminal states follow actual cancellation and failed native cleanup',async t=>{
  for(const outcome of ['cancelled','cleanup-failure'])await t.test(outcome,async t=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-ending-')))
    t.after(()=>rmSync(root,{recursive:true,force:true}))
    execFileSync('git',['init','-q'],{cwd:root})
    const abort=new AbortController(),tools=new Map()
    const parent={id:'root',session:{id:'root',header:{cwd:root},snapshotEvents:()=>[{type:'turn/start',seq:1},{type:'user/message',seq:2,data:{source:{kind:'user'},content:[{type:'text',text:'Implement value'}]}}]}}
    const ctx={
      agents:{get:id=>id===parent.id?parent:undefined},shell:{},on(){},effect:register=>register(),
      tools:{guard(){return ()=>{}},register(def){tools.set(def.name,def);return ()=>{}}},
      subagents:{rootOf:()=>parent,async startActivation(spec){
        if(outcome==='cancelled')abort.abort()
        return {childId:spec.childId,result:Promise.resolve({stopReason:'completed',structured:{tasks:[]}}),async dispose(){if(outcome==='cleanup-failure')throw Error('native cleanup failed')}}
      }}
    }
    const libs=mockLibraries();libs.s.pathIgnorer=()=>()=>false;libs.s.computeFingerprint=()=>({available:true,tree:'constant'})
    mountEngineering(ctx,{workspace:root},libs,()=>{throw Error('XML not needed')})
    const execute=()=>tools.get('harness_run').execute({},{agent:parent,signal:abort.signal})
    if(outcome==='cleanup-failure')await assert.rejects(execute,/teardown failed/)
    else assert.equal(JSON.parse(await execute()).status,'cancelled')
    assert.equal(existsSync(join(root,'.git','harness-dsh-run.lock')),outcome==='cleanup-failure')
    const shown=handoffJournal.snapshot().runs[0]
    assert.equal(shown.status,outcome==='cancelled'?'cancelled':'blocked')
    assert.equal(shown.steps.length,1)
    assert.equal(shown.steps[0].status,outcome==='cancelled'?'cancelled':'blocked')
    assert.notEqual(shown.steps[0].endedAt,null)
  })
})

for(const [protectedFile,mode] of [[false,'always'],[true,'always'],[true,'auto'],[true,undefined]])test('plan acceptance and exact protected scope (protected='+protectedFile+', mode='+(mode??'default')+')',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-interactive-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root});mkdirSync(join(root,'Src'))
  const libs=mockLibraries();libs.s.pathIgnorer=()=>()=>false
  let version=1,seq=0,request='',unavailable=false
  libs.s.computeFingerprint=()=>unavailable?{available:false,tree:null,reason:'budget'}:{available:true,tree:'tree-'+version}
  const tools=new Map(),guards=[],roles=[],agents=new Map()
  const parent={id:'root',session:{id:'root',header:{cwd:root},snapshotEvents:()=>[{type:'turn/start',seq:seq-1},{type:'user/message',seq,data:{source:{kind:'user'},content:[{type:'text',text:request}]}}]}}
  agents.set(parent.id,parent)
  const ctx={agents:{get:id=>agents.get(id)},shell:{},on(){},effect:fn=>fn(),
    tools:{guard(fn){guards.push(fn);return ()=>{}},register(def){tools.set(def.name,def);return ()=>{}}},
    subagents:{rootOf:()=>parent,async startActivation(spec){
      const role=spec.label.split(' ').at(-1);roles.push(role)
      const child={id:spec.childId,session:{id:spec.childId,header:{cwd:root}}};agents.set(child.id,child)
      if(protectedFile){
        const denied=guards.some(g=>!!g({agent:child,name:'write',arguments:{file_path:'App.sln'}}))
        assert.equal(denied,role!=='coding')
        assert.equal(guards.some(g=>!!g({agent:child,name:'write',arguments:{file_path:'Other.sln'}})),true)
      }
      let structured=role==='planning'?{tasks:[{objective:'create value',requirements:[{quote:request,expected:'Create value',kind:'structural'}],codingFiles:['Src/value.txt',...(protectedFile?['App.sln']:[])],testRoots:[],sharedFiles:[]}]}:role==='verification'?{verdict:'pass',detail:'Plan independently accepted'}:{verdict:'blocked',detail:'intentional coding failure'}
      if(role==='planning'){const call={agent:child,name:'harness_validate_plan',arguments:structured,signal:spec.signal,callId:'plan-check'};const accepted=JSON.parse(await tools.get(call.name).execute(call.arguments,call));assert.equal(accepted.valid,true);structured={planId:accepted.planId}}
      return {childId:spec.childId,result:Promise.resolve({stopReason:'completed',structured}),async dispose(){agents.delete(child.id)}}
    }}}
  mountEngineering(ctx,{workspace:root,...(mode?{planApproval:mode}:{})},libs,()=>{throw Error('XML not needed')})
  const exec=()=>({agent:parent,name:'harness_run',arguments:{},signal:new AbortController().signal})
  const invoke=async text=>{seq+=2;request=text;return JSON.parse(await tools.get('harness_run').execute({},exec()))}
  const proposed=await invoke('Create value')
  if(mode!=='always'){
    assert.equal(proposed.status,'blocked',proposed.reason)
    assert.match(proposed.reason,/intentional coding failure/)
    assert.equal(proposed.approvalCommand,undefined)
    assert.deepEqual(roles,['planning','verification','coding'])
    assert.equal(proposed.plan[0].tdd,false)
    return
  }
  assert.equal(proposed.status,'awaiting_plan_approval')
  assert.deepEqual(proposed.protectedFiles,protectedFile?['App.sln']:[])
  assert.equal(handoffJournal.snapshot().runs[0].status,'awaiting_plan_approval')
  assert.deepEqual(roles,['planning','verification'])
  assert.deepEqual(proposed.plan[0].codingFiles,['Src/value.txt',...(protectedFile?['App.sln']:[])])
  assert.equal(proposed.plan[0].architectureOnly,true);assert.deepEqual(proposed.plan[0].criteria,[])
  const waiting=await invoke('Unrelated user request')
  assert.equal(waiting.status,'awaiting_plan_approval')
  assert.deepEqual(waiting.plan,proposed.plan)
  assert.equal(waiting.approvalCommand,proposed.approvalCommand)
  assert.deepEqual(roles,['planning','verification'])
  assert.equal((await invoke(proposed.approvalCommand)).status,'blocked')
  assert.deepEqual(roles,['planning','verification','coding'])
  for(const name of ['read','grep','glob','pwsh','skill'])assert(guards.some(g=>g({...exec(),name})),name+' must not continue a blocked run')
  seq+=2;request='Explain the previous failure'
  assert(guards.every(g=>!g({...exec(),name:'grep'})))
  seq-=2;request=proposed.approvalCommand
  assert(guards.some(g=>g({...exec(),name:'harness_run'})))
  assert(guards.some(g=>g({...exec(),name:'ask_user_question'})))
  assert.equal((await invoke(proposed.approvalCommand)).status,'blocked')
  assert.deepEqual(roles,['planning','verification','coding'])
  const proposed2=await invoke('Create value again')
  assert.equal(proposed2.status,'awaiting_plan_approval')
  version++
  assert.equal((await invoke(proposed2.approvalCommand)).status,'blocked')
  assert.deepEqual(roles,['planning','verification','coding','planning','verification'])
  unavailable=true
  const failure=await invoke('Create another value')
  assert.equal(failure.status,'blocked')
  assert.equal(failure.failureClass,'fingerprint-timeout')
  assert.deepEqual(roles,['planning','verification','coding','planning','verification'])
})

test('engineering settings reject removed switches and typos before mounting',()=>{
  for(const obsolete of ['requirementAudit','testQualityMode','compactReviews']){
    for(const value of [true,false,'blocking','advisory'])assert.throws(()=>assertKnownEngineeringSettings({workspace:'repo',[obsolete]:value}),new RegExp('unknown engineering settings: '+obsolete))
  }
  assert.throws(()=>assertKnownEngineeringSettings({workspace:'repo',fingerprintStratgey:'auto'}),/unknown engineering settings/)
  assert.doesNotThrow(()=>assertKnownEngineeringSettings({workspace:'repo',trustedLocalExecution:true,opencodeAgents:{planning:'planner'},presets:{planning:'standard'},fingerprintMetrics:true}))
})

test('invalid fingerprint strategy is rejected at mount',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-strategy-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  assert.throws(()=>mountEngineering({}, {workspace:root,fingerprintStrategy:'typo'},mockLibraries(),()=>{}),/invalid fingerprintStrategy/)
})

test('explicit legacy fingerprint strategy works through the host lifecycle',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-legacy-strategy-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root});mkdirSync(join(root,'Src'));mkdirSync(join(root,'Tests'))
  await exerciseHost(mountEngineering,root,mockLibraries(),{write:(p,v)=>writeFileSync(join(root,p),v),read:p=>readFileSync(join(root,p),'utf8')},new AbortController().signal,{fingerprintStrategy:'legacy',subagentReasoningEffort:'inherit'})
})

// Regression for the path shape and protected solution entry observed in the
// greenfield Calculator Planning failure. No live SDK is needed before approval.
for(const mode of ['always','auto',undefined])test('Windows Calculator architecture selects TDD and honors acceptance mode '+(mode??'default'),async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-calculator-plan-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'IPM','Src'),{recursive:true})
  writeFileSync(join(root,'IPM','Src','Ipm.sln'),'Microsoft Visual Studio Solution File, Format Version 12.00\nGlobal\nEndGlobal\n')
  const rootPlan={
    objective:'Create Calculator with signed decimals, invalid input and four operations',
    requirements:[{quote:'Create a new C# console application named Calculator.',expected:'Create calculator',kind:'structural'},{quote:'Support decimal and negative numbers and handle invalid input.',expected:'Handle signed decimal and invalid input',kind:'behavior'}],
    codingFiles:['IPM/Src/Tools/Calculator/Calculator.csproj','IPM/Src/Tools/Calculator/Calculator.cs','IPM/Src/Tools/Calculator/Program.cs'],
    testRoots:['IPM/Src/Tools/Calculator.UnitTests'],
    sharedFiles:['IPM/Src/Ipm.sln'],
    context:'Review both project registrations and console parsing and output'
  }
  const libs=mockLibraries();libs.s.pathIgnorer=()=>()=>false
  let fingerprintCalls=0
  libs.s.computeFingerprint=()=>++fingerprintCalls===1?{available:false,tree:null,reason:'budget'}:{available:true,tree:'constant'}
  const roles=[],tools=new Map(),guards=[],agents=new Map()
  const request='Create a new C# console application named Calculator. Support decimal and negative numbers and handle invalid input.'
  const parent={id:'root',session:{id:'root',header:{cwd:root},snapshotEvents:()=>[{type:'turn/start',seq:1},{type:'user/message',seq:2,data:{source:{kind:'user'},content:[{type:'text',text:request}]}}]}}
  agents.set(parent.id,parent)
  const ctx={agents:{get:id=>agents.get(id)},shell:{},on(){},effect:fn=>fn(),
    tools:{guard(fn){guards.push(fn);return ()=>{}},register(def){tools.set(def.name,def);return ()=>{}}},
    subagents:{rootOf:()=>parent,async startActivation(spec){
      const role=spec.label.split(' ').at(-1);roles.push(role)
      if(role==='verification')return {childId:spec.childId,result:Promise.resolve({stopReason:'completed',structured:{verdict:'pass',detail:'The public API and test scope cover the requested behavior.'}}),async dispose(){}}
      if(role==='coding'){
        assert.notEqual(mode,'always')
        assert.match(spec.prompt[0].text,/SCAFFOLD ONLY/)
        assert.match(spec.prompt[0].text,/"tdd":true/)
        return {childId:spec.childId,result:Promise.resolve({stopReason:'completed',structured:{verdict:'blocked',detail:'intentional scaffold stop'}}),async dispose(){}}
      }
      assert.equal(role,'planning')
      // The architecture validator, not exact prompt wording, is the behavioral contract.
      const child={id:spec.childId,session:{id:spec.childId,header:{cwd:root}}}
      agents.set(child.id,child)
      const check=async args=>{return JSON.parse(await tools.get('harness_validate_plan').execute(args,{agent:child,name:'harness_validate_plan',arguments:args,signal:spec.signal,callId:'plan-check'}))}
      const draft={tasks:[rootPlan]}
      const proposed={tasks:[{...draft.tasks[0],testRoots:['IPM/Src/Tools/Calculator/Tests']}]}
      const rejected=await check(proposed)
      assert.equal(rejected.valid,false);assert.match(JSON.stringify(rejected.diagnostics),/PLAN_TEST_ROOT/)
      const accepted=await check(draft);assert.equal(accepted.valid,true,JSON.stringify(accepted))
      return {childId:spec.childId,result:Promise.resolve({stopReason:'completed',structured:{planId:accepted.planId}}),async dispose(){agents.delete(child.id)}}

    }}}
  mountEngineering(ctx,{workspace:root,...(mode?{planApproval:mode}:{})},libs,()=>{throw Error('XML not needed')})
  const exec={agent:parent,name:'harness_run',arguments:{},signal:new AbortController().signal}
  assert(guards.some(g=>g({...exec,name:'glob'})))
  const outcome=JSON.parse(await tools.get('harness_run').execute({},exec))
  if(mode!=='always'){
    assert.equal(outcome.status,'blocked',outcome.reason)
    assert.match(outcome.reason,/intentional scaffold stop/)
    assert.deepEqual(roles,['planning','verification','coding'])
    assert.equal(outcome.approvalCommand,undefined)
    assert.equal(outcome.plan[0].tdd,true)
    assert.equal(readFileSync(join(root,'IPM','Src','Ipm.sln'),'utf8'),'Microsoft Visual Studio Solution File, Format Version 12.00\nGlobal\nEndGlobal\n')
    return
  }
  assert.equal(outcome.status,'awaiting_plan_approval',outcome.reason)
  assert.deepEqual(roles,['planning','verification'])
  assert.equal(fingerprintCalls,5,'one failed snapshot, one recovery and two read-only activation pairs')
  assert.equal(outcome.planningMetrics.selfChecks,2)
  assert.equal(outcome.planningMetrics.rejectedSelfChecks,1)
  assert.deepEqual(outcome.protectedFiles,['IPM/Src/Ipm.sln'])
  assert.equal(outcome.plan[0].tdd,true)
  assert.deepEqual(outcome.plan[0].testFiles,[])
  assert.deepEqual(outcome.plan[0].criteria,[])
  assert.deepEqual(outcome.plan[0].testRoots,['IPM/Src/Tools/Calculator.UnitTests'])
  assert.deepEqual(outcome.plan[0].sharedFiles,['IPM/Src/Ipm.sln'])
  assert(outcome.plan[0].codingFiles.every(p=>!p.includes('\\')))
  assert(outcome.plan[0].testFiles.every(p=>!p.includes('\\')))
  assert(outcome.plan[0].criteria.every(c=>!c.target.includes('\\')))
  assert.equal(readFileSync(join(root,'IPM','Src','Ipm.sln'),'utf8'),'Microsoft Visual Studio Solution File, Format Version 12.00\nGlobal\nEndGlobal\n')
})


test('child reasoning off uses advertised capability on the exact live parent route',async()=>{
  const signal=new AbortController().signal
  const parent={options:{provider:'old',model:'old'},session:{requestHeader:()=>({config:{provider:'llama-local',model:'Qwen.gguf'}})}}
  let calls=0
  const ctx={llm:{async resolveModelInfo(provider,model,actualSignal){
    calls++;assert.equal(provider,'llama-local');assert.equal(model,'Qwen.gguf');assert.equal(actualSignal,signal)
    return {provider,id:model,name:model}
  }}}
  assert.deepEqual(await childReasoningOptions(ctx,parent,'off',signal),{})
  assert.equal(calls,1)
  assert.deepEqual(await childReasoningOptions(ctx,parent,'inherit',signal),{})
  assert.equal(calls,1)
  ctx.llm.resolveModelInfo=async()=>({reasoning:{efforts:[{id:'low',name:'Low'}]}})
  assert.deepEqual(await childReasoningOptions(ctx,parent,'off',signal),{})
  ctx.llm.resolveModelInfo=async()=>({reasoning:{efforts:[{id:'off',name:'Off'}]}})
  assert.deepEqual(await childReasoningOptions(ctx,parent,'off',signal),{agentOptions:{reasoningEffort:'off'}})
  assert.deepEqual(await childReasoningOptions({},parent,'off',signal),{})
  ctx.llm.resolveModelInfo=async()=>{throw Error('metadata unavailable')}
  await assert.rejects(()=>childReasoningOptions(ctx,parent,'off',signal),/metadata unavailable/)
})

test('engineering declares Cordis LLM service used for route capability resolution',()=>{assert.ok(inject.includes('llm'))})

test('every role has a real instruction string, including the wildcard guidance',()=>{
  for(const role of ['planning','coding','testing','verification','reviewing'])assert.doesNotMatch(rolePrompt(role),/^NaN|^undefined/)
  assert.match(rolePrompt('planning'),/^Plan only;/);assert.match(rolePrompt('planning'),/No algorithms, test design, edits or builds/);assert.match(rolePrompt('planning'),/only testRoots for Testing/)
  assert.throws(()=>rolePrompt('unknown'),/invalid Harness role instructions/)
})

test('Coding supports only scaffold, implementation and repair; Refactoring is a separate role',()=>{
  const scaffold=rolePrompt('coding','scaffold'),implementation=rolePrompt('coding','implementation'),repair=rolePrompt('coding','repair')
  assert.match(scaffold,/SCAFFOLD ONLY/);assert.match(scaffold,/do not implement requested behavior/)
  assert.match(implementation,/IMPLEMENTATION PHASE/);assert.doesNotMatch(implementation,/SCAFFOLD ONLY|do not implement requested behavior/)
  assert.match(repair,/REPAIR PHASE/);assert.match(repair,/repairEvidence/);assert.doesNotMatch(repair,/SCAFFOLD ONLY/)
  assert.throws(()=>rolePrompt('coding','refactor'),/invalid Harness role instructions/)
  assert.equal(readOnlyRole('coding','refactor'),true)
  assert.equal(canCheck({role:'coding',mode:'refactor',state:{}}),false)
  assert.throws(()=>rolePrompt('refactoring','implementation'),/invalid Harness role instructions/)
  assert.throws(()=>rolePrompt('coding','unknown'),/invalid Harness role instructions/)
})

test('Testing instructions specify required outcomes and scoped repair without framework tutorials',()=>{
  for(const mode of ['RED','RED-repair']){
    const prompt=rolePrompt('testing',mode)
    assert.match(prompt,/minimal, correct tests/)
    assert.match(prompt,/Preserve valid existing cases and assertions/)
    assert.doesNotMatch(prompt,/TestCaseSource|Assembly\.Location|Cartesian/)
    assert.match(prompt,/structured_output/)
  }
  assert.match(rolePrompt('testing','RED-repair'),/Repair only supplied test defects/)
  assert.match(rolePrompt('coding','scaffold'),/compile-ready/)
  assert.match(rolePrompt('coding','scaffold'),/accessible across assemblies/)
})

test('Coding diagnostic budget is bounded per activation and counts cached requests',()=>{
  const a={checkCalls:0,testCalls:0}
  for(let i=0;i<4;i++)assert.equal(reserveCodingCheck(a,'test'),true)
  assert.equal(reserveCodingCheck(a,'test'),false)
  for(let i=0;i<4;i++)assert.equal(reserveCodingCheck(a,'build'),true)
  assert.equal(reserveCodingCheck(a,'file'),false)
  assert.deepEqual(a,{checkCalls:8,testCalls:4})
  assert.equal(reserveCodingCheck({checkCalls:0,testCalls:0},'test'),true)
  assert.match(rolePrompt('verification'),/No edits or deterministic checks/)
})


test('Testing mode prompts remain separate and prompt useful writes before exhaustive design',()=>{
  const red=rolePrompt('testing','RED'),repair=rolePrompt('testing','RED-repair'),contract=rolePrompt('testing','RED-contract')
  assert.doesNotMatch(red,/write the assigned csproj first/)
  assert.match(red,/Build must pass; new failures must be production NotImplementedException or genuine FluentAssertions failures/)
  assert.match(repair,/preserve every valid case and assertion/i)
  assert.doesNotMatch(repair,/write the assigned csproj first/)
  assert.match(contract,/Read-only/)
  assert.doesNotMatch(contract,/write the assigned csproj first/)
  assert.match(rolePrompt('testing','test and assess coverage'),/non-TDD checks must pass/)
})

for(const stop of ['max-tokens','agent-no-progress','invalid-structured-output','error','aborted'])test('host restarts interrupted Testing once after disposal: '+stop,async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-agent-recovery-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Src'));mkdirSync(join(root,'Tests'))
  await exerciseHost(mountEngineering,root,mockLibraries(),{write:(p,v)=>writeFileSync(join(root,p),v),read:p=>readFileSync(join(root,p),'utf8')},new AbortController().signal,{fixtureAgentStop:stop,agentTextLimit:8192,recoveryLimits:{maxRecoveryTokens:512}})
})

test('Testing retains unchanged pre-registration discovery after max-tokens and then registers scope',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'harness-dsh-scope-recovery-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Src'));mkdirSync(join(root,'Tests'))
  await exerciseHost(mountEngineering,root,mockLibraries(),{write:(p,v)=>writeFileSync(join(root,p),v),read:p=>readFileSync(join(root,p),'utf8')},new AbortController().signal,{fixtureScopeStop:true,roleOutputLimits:{testing:65536},subagentReasoningEffort:'inherit'})
})

test('Planning and scaffold distinguish placement, API accessibility and legal entry point',()=>{
  const planning=rolePrompt('planning'),scaffold=rolePrompt('coding','scaffold')
  assert.match(planning,/repo-relative forward-slash paths/)
  assert.match(planning,/separate sibling production\/test project directories/)
  assert.match(planning,/accessible API across assemblies/)
  assert.match(planning,/legal entry point/)
  assert.match(planning,/independently verifiable tasks in dependency order/)
  const audit=rolePrompt('verification','plan-coverage')
  assert.match(audit,/unnecessarily combined independent TDD tasks/)
  for(const prompt of [planning,audit]){
    assert.match(prompt,/compile-ready scaffold in its first task/)
    assert.match(prompt,/Required behavior-free stubs are valid scaffolding/)
  }
  assert.match(audit,/mandatory Testing even when the user did not request tests/)
  assert.match(audit,/without being repeated in task requirements/)
  assert.match(audit,/Do not reject a valid plan in favor of an alternative design/)
  for(const prompt of [planning,audit]){
    assert.match(prompt,/not every future type/)
    assert.match(prompt,/whole selected test project must pass at GREEN/)
    assert.match(prompt,/one coherent recovery increment/)
  }
  assert.match(rolePrompt('verification','test-coverage'),/not behavior deferred to remainingArchitecture/)
  assert.match(rolePrompt('testing','RED'),/If all required tests already pass, return blocked/)
  assert.match(planning,/All new C# classes are public/)
  assert.doesNotMatch(planning,/testApi/)
  assert.doesNotMatch(scaffold,/testApi/)
  assert.match(scaffold,/public, including Program/)
  assert.match(scaffold,/legal executable entry point/)
  assert.match(scaffold,/return blocked with the exact criterion/)
  assert.match(scaffold,/No test edits/)
})
test('all role prompts are bounded and independent of the Calculator example',()=>{
  for(const [role,mode] of [['planning'],['coding','scaffold'],['coding','implementation'],['coding','repair'],['refactoring','refactor'],['testing','RED'],['testing','RED-repair'],['testing','RED-contract'],['verification','test-coverage'],['verification','green-diagnosis'],['reviewing']]){
    const prompt=rolePrompt(role,mode)
    assert.ok(prompt.length<3500,role+'/'+mode+' '+prompt.length)
    assert.doesNotMatch(prompt,/Calculator|TextReader|AllowLeadingSign/)
  }
})

test('root tool mask hides todo_write and list_agents independently, preserves harness_run, and restores masks',()=>{
  for(const local of [null,'list_agents','todo_write']){
    const visible=new Set(['harness_run','read','list_agents','todo_write','pwsh','bash','write','edit'])
    const agent={ctx:{tools:{restrict:({deny})=>{const name=deny[0];if(name===local)throw Error('scope-local tool');visible.delete(name);return ()=>visible.add(name)}}}}
    const ctx={tools:{getAll:()=>[...visible].map(name=>({name}))}}
    const undo=maskRootAgentTools(ctx,agent)
    assert.equal(visible.has('harness_run'),true);assert.equal(visible.has('read'),true)
    assert.equal(visible.has('list_agents'),local==='list_agents')
    assert.equal(visible.has('todo_write'),local==='todo_write')
    for(const name of ['pwsh','bash'])assert.equal(visible.has(name),false)
    for(const name of ['write','edit'])assert.equal(visible.has(name),true)
    undo()
    assert.equal(visible.has('list_agents'),true);assert.equal(visible.has('todo_write'),true)
    for(const name of ['pwsh','bash','write','edit'])assert.equal(visible.has(name),true)
  }
})

test('Coding repair retains the confirmed defect, behavior and frozen-test boundary',()=>{
  const prompt=rolePrompt('coding','repair')
  assert.match(prompt,/confirmed production defects in repairEvidence/)
  assert.match(prompt,/preserve correct behavior/)
  assert.match(prompt,/Preserve frozen tests/)
  assert.match(prompt,/independent diagnosis/)
  assert.doesNotMatch(prompt,/sourceHints|repairHints/)
})


test('failed trusted TDD diagnostic latches the Coding check budget',()=>{
  const a={checkCalls:1,testCalls:1,greenCheckFailed:true}
  for(const kind of ['build','test','file'])assert.equal(reserveCodingCheck(a,kind),false)
  assert.equal(a.checkCalls,1);assert.equal(a.testCalls,1)
  const running={checkCalls:1,testCalls:1,greenCheckRunning:true}
  for(const kind of ['build','test','file'])assert.equal(reserveCodingCheck(running,kind),false)
  running.greenCheckRunning=false;assert.equal(reserveCodingCheck(running,'build'),true)
})


test('host summary does not confuse fingerprint checks with recovery attempts',()=>{
  const summary=formatHarnessSummary({status:'blocked',failedStage:'red-compile-repair',fingerprint:{attempts:14},recovery:[{taskId:'calculator',attempts:3,restarts:1,tokens:50770}]})
  assert.match(summary,/Fingerprint checks: 14 \(not recovery attempts\)/)
  assert.match(summary,/Recovery calculator: 3 attempts; 1 agent restarts; 50770 accounted tokens/)
})

test('planning correction excludes external discovery',()=>{
 const definitions=['read','glob','grep','mcp__knowledge__knowledge_capabilities','mcp__example__search','write','harness_run_check'].map(name=>({name}))
 assert.deepEqual(readOnlyToolNames(definitions,new Set(['mcp__example__search']),false,false,true),['read','glob','grep'])
})


test('frozen test inputs remain protected across tasks and Windows aliases',()=>{
  const states=[{task:{testFiles:['Tests/A.cs']},red:{valid:true,testProject:{inputs:['Shared/Linked.cs']}}},{task:{testFiles:['Tests/B.cs']},red:{valid:false}}]
  assert.equal(frozenTestPath(states,'Tests/A.cs',false),true)
  assert.equal(frozenTestPath(states,'shared/linked.cs',true),true)
  assert.equal(frozenTestPath(states,'shared/linked.cs',false),false)
  assert.equal(frozenTestPath(states,'Tests/B.cs',true),false)
})

test('native root routing section applies to root only and conclusion is capability based',()=>{
 let section,disposed=false,calls=0
 const agent={session:{id:'root'},ctx:{systemPrompt:{section(value){section=value;return ()=>{disposed=true}}}}}
 const undo=registerRootRoutingSection(agent)
 assert.match(section.text({session:{id:'root'}}),/FIRST tool call must be harness_run/)
 assert.equal(section.text({session:{id:'child'}}),'')
 undo();assert.equal(disposed,true)
 assert.equal(registerRootRoutingSection({session:{id:'root'}}),undefined)
 const exec={concludeTurn(){calls++}}
 assert.equal(concludeRootIfSupported(exec,'awaiting_plan_approval'),'disabled-or-nonterminal')
 assert.equal(concludeRootIfSupported(exec,'completed',false),'disabled-or-nonterminal')
 assert.equal(concludeRootIfSupported({},'blocked'),'native-unavailable')
 assert.equal(concludeRootIfSupported(exec,'blocked'),'native-requested')
 assert.equal(calls,1)
 assert.equal(concludeRootIfSupported({concludeTurn(){throw Error('unsupported')}},'completed'),'native-request-failed')
})

test('Testing receives only executable build/test IDs without losing semantic requirements',()=>{
  const task={criteria:[{id:'build',kind:'build'},{id:'test',kind:'test'},{id:'review',kind:'review'},{id:'file',kind:'file'}],requirements:[{id:'R1',kind:'behavior'}]}
  const view=testingTaskView(task)
  assert.deepEqual(view.criteria.map(c=>c.id),['build','test'])
  assert.deepEqual(view.nonExecutableCriteria.map(c=>c.kind),['review','file'])
  assert.ok(view.nonExecutableCriteria.every(c=>!Object.hasOwn(c,'id')))
  const coding=testingTaskView(task,'coding','implementation')
  assert.deepEqual(coding.criteria.map(c=>c.id),['build','test','file'])
  assert.deepEqual(coding.nonExecutableCriteria,[{kind:'review'}])
  assert.deepEqual(testingTaskView(task,'coding','scaffold').criteria.map(c=>c.id),['build'])
  assert.deepEqual(view.requirements,task.requirements)
  assert.equal(task.criteria.length,4)
})


test('plan audit visibility and guard allow only source discovery and disposition',()=>{
  const globals=['read','grep','glob','read_image','write','edit','bash','pwsh','harness_run_check','harness_validate_plan','mcp__knowledge__knowledge_context','mcp__knowledge__knowledge_capabilities']
  const make=()=>{
    let visible=[...globals,'structured_output']
    const agent={ctx:{tools:{restrict({allow}){visible=[...globals.filter(n=>allow.includes(n)),'structured_output']}}}}
    return {agent,ctx:{tools:{getAll:()=>visible.map(name=>({name}))}},names:()=>visible}
  }
  const audit=make()
  restrictPlanAuditTools(audit.ctx,audit.agent)
  assert.deepEqual(audit.names(),['read','grep','glob','structured_output'])
  for(const name of [...globals,'structured_output','unknown_tool'])assert.equal(planAuditToolAllowed(name),audit.names().includes(name))
  const leaked=make()
  leaked.ctx.tools.getAll=()=>[...leaked.names(),'local_mutation'].map(name=>({name}))
  assert.throws(()=>restrictPlanAuditTools(leaked.ctx,leaked.agent),error=>error instanceof Error&&error.message.includes('local_mutation'))
})

test('plan audit retains all kinds of successful discovery with arguments and bounded excerpts',()=>{
  const rows=[...Array.from({length:15},(_,i)=>({name:'read',args:{file_path:'File'+i+'.cs',offset:1},value:'x'.repeat(1800)})),{name:'glob',args:{pattern:'*.csproj',path:'Src'},value:'App.csproj'},{name:'grep',args:{pattern:'class Program',path:'Src'},value:'Program.cs:1:public class Program'}]
  const evidence=planAuditEvidence(rows)
  assert.equal(evidence.length,12)
  assert.deepEqual(evidence.find(r=>r.tool==='glob').args,{pattern:'*.csproj',path:'Src'})
  assert.equal(evidence.find(r=>r.tool==='grep').excerpt,'Program.cs:1:public class Program')
  assert.equal(evidence[0].excerpt.length,1200)
  assert.equal(evidence[0].truncated,true)
  assert.equal(evidence.find(r=>r.tool==='glob').truncated,false)
  assert.equal(evidence.filter(r=>r.tool==='read').length,10)
  assert.match(rolePrompt('planning'),/overriding existing conventions/)
  assert.match(rolePrompt('verification','plan-coverage'),/overriding existing conventions/)
  assert.ok(rolePrompt('planning').length<2200)
})


test('Coding allows distinct ordinary checks but retains a finite budget and handoff stop',()=>{
  const a={role:'coding',mode:'implementation',state:{task:{criteria:[{kind:'test'},{kind:'build'}]}},checkCalls:0,testCalls:0}
  for(let i=0;i<12;i++)assert.equal(reserveCodingCheck(a,'test'),true)
  assert.equal(reserveCodingCheck(a,'test'),false)
  assert.equal(reserveCodingCheck(a,'build'),true)
  a.codingProgressStopped=true
  assert.equal(reserveCodingCheck(a,'build'),false)
})

test('live RED prompt uses the tested role contract and one current registration inventory',async()=>{
  const {buildActivationPrompt}=await import('../../src/core/orchestration/activation-prompt.ts')
  const task={id:'a',objective:'Implement requested behavior',tdd:true,codingFiles:['Src/App.csproj','Src/App.cs'],testFiles:[],sharedFiles:[],criteria:[{id:'build',kind:'build',target:'Src/App.csproj'}],requirements:[{id:'R1',quote:'Implement',description:'required behavior',kind:'behavior'}]}
  const state={task,architecturePending:{...task,testRoots:['Tests']}}
  const run={planningReferences:[],projectPaths:['Src/App.csproj'],testProjects:[],discoveredFacts:[],approvedControls:new Set()}
  let inventories=0,conflictReads=0
  const prompt=buildActivationPrompt({role:'testing',state,extra:{mode:'RED',task},run,root:process.cwd(),request:'Implement',a:{role:'testing',mode:'RED',state,authorChecks:new Map()},reusable:[],compactDiscovery:{observations:[]},tdd:{apiFacts:()=>[],friendFacts:()=>[]},confirmedConventions:()=>[],controlConventions:()=>[],existingTestHints:()=>{inventories++;return [{project:'Tests/Tests.csproj',sources:['Tests/Existing.cs']}]},extensionFindings:()=>{conflictReads++;return []}})
  assert.ok(prompt.startsWith(rolePrompt('testing','RED')))
  assert.match(prompt,/Register scope using harness_register_testing_scope before edits or checks/)
  assert.match(prompt,/Work within assigned scope/)
  const payload=JSON.parse(prompt.split('\n').at(-1))
  assert.equal(payload.request,undefined)
  assert.equal(payload.existingTestSources[0].sources[0],'Tests/Existing.cs')
  assert.equal(inventories,1);assert.equal(conflictReads,1)
})

test('GREEN review uses one failure inventory and no raw stacks in either prompt',async()=>{
  const {buildActivationPrompt}=await import('../../src/core/orchestration/activation-prompt.ts')
  const failures=Array.from({length:40},(_,i)=>({identity:JSON.stringify(['test.dll','net10.0','Method','Case '+i]),name:'Case '+i,message:'actual failure diagnostic '.repeat(20),stackTrace:'real stack '+i}))
  const diagnosticInventory=failures.map((f,i)=>({id:'F'+(i+1),identity:f.identity,name:f.name,diagnostic:f.message,truncated:false}))
  const actualGreenFailures={failed:failures.length,passed:1,classifier:'test_failure',failures}
  const run={planningReferences:[],projectPaths:[],testProjects:[],discoveredFacts:[],approvedControls:new Set()}
  const extra={mode:'green-diagnosis',compactDiagnosis:true,actualGreenFailures,diagnosticInventory}
  const args={role:'verification',extra,run,root:process.cwd(),request:'Original request',a:{},reusable:[],confirmedConventions:()=>[],controlConventions:()=>[]}
  const compact=buildActivationPrompt(args),grounded=buildActivationPrompt({...args,extra:{...extra,compactDiagnosis:false}})
  const read=p=>JSON.parse(p.split('\n').at(-1))
  assert.deepEqual(read(compact).actualGreenFailures.failures,failures.map(({stackTrace,...f},i)=>({...f,id:'F'+(i+1)})))
  assert.equal(read(compact).diagnosticInventory,undefined)
  assert.deepEqual(read(grounded).diagnosticInventory,diagnosticInventory)
  assert.equal(read(grounded).actualGreenFailures.failures,undefined)
  assert.deepEqual(extra.diagnosticInventory,diagnosticInventory)
  assert.deepEqual(extra.actualGreenFailures,actualGreenFailures)
  assert.doesNotMatch(compact,/real stack/)
  assert.doesNotMatch(grounded,/real stack/)
})
test('registered compact RED carries current scoped project and API facts without rediscovering test scope',async()=>{
  const {buildActivationPrompt}=await import('../../src/core/orchestration/activation-prompt.ts')
  const task={id:'a',objective:'Implement requested behavior',tdd:true,codingFiles:['Src/App.csproj'],testFiles:['Tests/Tests.csproj'],criteria:[{id:'build',kind:'build',target:'Src/App.csproj'}],requirements:[{id:'R1',quote:'Implement',description:'required behavior',kind:'behavior'}]}
  const state={task,autoTestingScope:true,registrationBaseline:{comparable:true,failures:['T']}}
  const run={planningReferences:[],projectPaths:[],testProjects:[],discoveredFacts:[],approvedControls:new Set()}
  const forbidden=()=>{throw Error('test scope discovery was repeated')}
  const facts=[{path:'Src/App.csproj',properties:[{property:'TargetFramework',literal:'net10.0'}],packages:[]}]
  const api=[{path:'Src/Api.cs',name:'Run'}]
  const p=buildActivationPrompt({role:'testing',state,extra:{mode:'RED',task},run,root:process.cwd(),request:'Implement',a:{role:'testing',mode:'RED',state,authorChecks:new Map()},reusable:[],tdd:{apiFacts:()=>api,friendFacts:()=>[]},confirmedConventions:()=>facts,controlConventions:()=>[],existingTestHints:forbidden,extensionFindings:forbidden})
  const payload=JSON.parse(p.split('\n').at(-1))
  assert.equal(payload.registeredScope,true);assert.equal(payload.baseline.failureCount,1)
  assert.deepEqual(payload.confirmedProjectConventions,facts)
  assert.deepEqual(payload.publicApiFacts,api)
  assert.deepEqual(payload.task.requirements,task.requirements)
})

test('Testing and Coding can read retained D6 without another runner call; ids cannot cross activations',async()=>{
  const {registerEngineeringTools}=await import('../../src/core/orchestration/engineering-tools.ts')
  const {renderAuthorCheck}=await import('../../src/core/orchestration/author-check-feedback.ts')
  const registered=new Map(),assignments=new Map(),controller=new AbortController(),signal=controller.signal
  const runtime={registerTool:(definition,options)=>registered.set(definition.name,{definition,options})}
  registerEngineeringTools({runtime,assignment:agent=>assignments.get(agent.id),controlledCheck:()=>{throw Error('diagnostic read must never run a check')}})
  const {definition,options}=registered.get(redDiagnosticTool)
  const read=(id,args)=>definition.execute(args,{agent:{id},signal})
  const task={id:'a',tdd:true,codingFiles:[],testFiles:[],criteria:[]}
  const value={kind:'test',outcome:'fail',classifier:'test_failure',failed:8,passed:1,failures:Array.from({length:8},(_,i)=>({name:'Case '+i,message:'Expected '+i+' actual '+(i+1),stackTrace:'stack '+i}))}
  value.results=value.failures
  const c={id:'test',kind:'test'}
  for(const [role,mode] of [['testing','RED'],['coding','implementation']]){
    const a={role,mode,state:{task},run:{signal},attemptSignal:signal,authorRevision:0}
    assignments.set(role,a)
    assert.equal(options.when({agent:{id:role}}),true)
    await assert.rejects(()=>read(role,{id:'D6'}),/Unknown or superseded/)
    const rendered=renderAuthorCheck({a,c,value,guardedTddTest:role==='coding',causes:value.failures.map(()=>({cause:'fluent-assertion'}))})
    assert.ok(rendered.length<4000)
    const summary=JSON.parse(rendered).observedTests
    assert.equal(summary.diagnostics[5].id,'D6')
    assert.doesNotMatch(rendered,/stack 5/)
    const detail=JSON.parse(await read(role,{id:'D6'}))
    assert.equal(detail.message,value.failures[5].message);assert.equal(detail.stackTrace,'stack 5')
    assert.equal(detail.checkId,1);assert.equal(detail.inputsEdited,false)
    a.authorRevision++
    assert.equal(JSON.parse(await read(role,{id:'D6'})).inputsEdited,true)
    renderAuthorCheck({a,c,value,causes:value.failures.map(()=>({cause:'fluent-assertion'}))})
    await assert.rejects(()=>read(role,{id:'D6'}),/Unknown or superseded/)
    assert.equal(JSON.parse(await read(role,{id:'D14'})).checkId,2)
  }
  await assert.rejects(()=>read('other',{id:'D14'}),/outside active/)
  assert.equal(canReadRedDiagnostic({role:'planning',state:{task}}),false)
  assert.equal(canReadRedDiagnostic({role:'verification',mode:'plan-coverage',state:{task}}),false)
  const review={role:'verification',mode:'green-diagnosis',state:{task},run:{signal},attemptSignal:signal,redDiagnostics:new Map([['F1',value.failures[0]]])}
  assignments.set('review',review)
  assert.equal(JSON.parse(await read('review',{id:'F1'})).stackTrace,'stack 0')
  await assert.rejects(()=>read('review',{id:'D14'}),/Unknown or superseded/)
  controller.abort()
  await assert.rejects(()=>read('review',{id:'F1'}),/outside active/)
})
test('test minimalism is required by author and coverage reviewer without restricting coverage',()=>{
 for(const [role,mode] of [['testing','RED'],['testing','RED-repair'],['verification','test-coverage']]){
   const prompt=rolePrompt(role,mode)
   assert.match(prompt,role==='verification'?/test coverage and correctness/:/minimal, correct tests/)
   assert.match(prompt,role==='verification'?/Verify oracles independently/:/Preserve valid existing cases and assertions/)
   assert.doesNotMatch(prompt,/Cartesian|TestCaseSource|Assembly\.Location/)
 }
})

test('dependent architecture reuses its earlier production and frozen test project without write grants to old tests',async t=>{
  const {validateArchitecture}=await import('../../src/core/planning/architecture-plan.ts')
  const {createExecutionPlanHost}=await import('../../src/core/orchestration/execution-plan-host.ts')
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-shared-plan-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'App'));mkdirSync(join(root,'Tests'))
  const app='App/App.csproj',firstSource='App/First.cs',secondSource='App/Second.cs'
  const target='Tests/Tests.csproj',firstTest='Tests/FirstTests.cs',secondTest='Tests/SecondTests.cs'
  const request='First. Second.'
  const task=(objective,codingFiles)=>({objective,codingFiles,testRoots:['Tests'],sharedFiles:[],requirements:[{quote:objective,expected:objective,kind:'behavior'}]})
  const checked=validateArchitecture({tasks:[task('First.',[app,firstSource]),task('Second.',[secondSource])]},{request})
  assert.equal(checked.valid,true,JSON.stringify(checked))
  const architecture=checked.plan
  const snapshot={available:true,tree:'current'}
  const run={approvedArchitectureSnapshot:snapshot,projectPaths:[],testProjects:[],book:{tasks:new Map()},sharedSeals:new Map()}
  const host=createExecutionPlanHost({root,run,request,baseline:new Map(),fresh:()=>snapshot,assertUnchanged:(_run,before,after)=>assert.equal(before,after),readReviewSource:p=>readFileSync(join(root,p),'utf8'),existingTestHints:()=>[],extensionFindings:()=>[],qualifyExecutionContracts:async({tasks})=>({valid:true,plan:tasks})})
  const provisional=await host.beginArchitectureExecution(architecture)
  assert.deepEqual(provisional.map(s=>s.criteria.filter(c=>c.kind==='build').map(c=>c.target)),[[app],[app]])
  assert.deepEqual(run.projectPaths,[app])
  writeFileSync(join(root,app),'<Project/>')
  writeFileSync(join(root,firstSource),'first')
  const proposal=testFiles=>({verdict:'pass',detail:'Exact test scope',testFiles,testTarget:target,buildTargets:[app]})
  const first=await host.prepareExecutionTask(architecture[0],proposal([firstTest]),[],architecture,snapshot)
  assert.equal(first.valid,true,JSON.stringify(first))
  assert.ok(first.task.testFiles.includes(target))
  await host.acceptPlan([first.task])
  assert.ok(run.projectPaths.includes(target))
  writeFileSync(join(root,target),'<Project/>')
  writeFileSync(join(root,firstTest),'first test')
  const owner={task:first.task,red:{valid:true,testProject:{targets:[],inputs:[firstTest]}},greenPassed:true}
  run.book.tasks.set(first.task.id,owner)
  const select=files=>host.prepareExecutionTask(architecture[1],proposal(files),[first.task],architecture,snapshot)
  const second=await select([secondTest])
  assert.equal(second.valid,true,JSON.stringify(second))
  assert.deepEqual(second.task.testFiles,[secondTest])
  assert.equal(second.task.criteria.find(c=>c.kind==='test').target,target)
  assert.equal((await select([firstTest])).valid,false)
  assert.equal((await select([target,secondTest])).valid,false)
  writeFileSync(join(root,secondTest),'pre-existing unauthorized test')
  assert.equal((await select([secondTest])).valid,false)
  rmSync(join(root,secondTest))
  owner.greenPassed=false
  assert.equal((await select([secondTest])).valid,false)
  owner.greenPassed=true
  owner.red.semanticCompilation={compilerProvenance:true}
  assert.equal((await select([secondTest])).valid,false)
})

test('distinct empty native searches are progress, repeated identical queries still stop',()=>{
  for(const name of ['glob','grep']){
    const stops=[],monitor=createAgentProgress('coding',r=>stops.push(r))
    const assignment={role:'coding',mode:'scaffold',run:{},monitor,toolResults:0,discoveryResults:0,discoveryChars:0,discovery:new Set()}
    let observe
    installEngineeringObservers({runtime:{aroundTool(){},onAssistantFrame(){},onToolResult(fn){observe=fn}},assignment:()=>assignment})
    let callId=0
    const query=(path,pattern)=>observe({agent:{id:'coding'},name,callId:String(++callId),arguments:{path,pattern}},{isError:false,content:[{type:'text',text:'No files found'}]})
    for(const [path,pattern] of [['Calculator','*.cs'],['Calculator','*'],['Src','Directory.Build.*'],['Src/Tools','Directory.Build.*']])query(path,pattern)
    assert.deepEqual(stops,[])
    for(let i=0;i<3;i++)query('Src/Tools','Directory.Build.*')
    assert.deepEqual(stops,['repeated identical read observation'])
    assert.equal(assignment.authorFailure,undefined)
    // A missing call identity must not settle a nonexistent shared mutation.
    observe({agent:{id:'coding'},name,arguments:{path:'Other',pattern:'*.cs'}},{isError:false,content:[{type:'text',text:'No files found'}]})
    assert.equal(assignment.authorFailure,undefined)
  }
})

test('Host replan prepends immutable accepted architecture and rematerializes only the unaccepted tasks',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-replan-host-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  for(const p of ['App','Tests'])mkdirSync(join(root,p))
  for(const path of ['App/A.cs','App/B.cs','App/C.cs','App/App.csproj','Tests/Tests.csproj','Tests/BTests.cs'])writeFileSync(join(root,path),'fixture')
  const lock={assertOwned(){}},signal=new AbortController().signal
  let tree='baseline',refreshed=0
  const fresh=()=>({available:true,tree})
  const run={checks:new Set(),book:{tasks:new Map(),drain:async()=>{}},scaffoldTransactions:new Map(),codingTransactions:new Map(),sharedSeals:new Map(),assertShared(){},projectPaths:['App/App.csproj','Tests/Tests.csproj'],testProjects:['Tests/Tests.csproj'],approvedArchitectureSnapshot:fresh(),approvedControls:new Set(),discoveredFacts:[]}
  const request='Implement all parts'
  installPlanValidation({run,lock,root,request,tddMode:'auto',preparePlan:r=>r,readReviewSource:p=>readFileSync(join(root,p),'utf8')})
  const raw=(name)=>({objective:'Implement '+name,codingFiles:['App/'+name+'.cs'],testRoots:['Tests'],sharedFiles:[],requirements:[{quote:request,expected:'Implement '+name,kind:'behavior'}]})
  const old=run.validateArchitecture({tasks:['A','B','C'].map(raw)},false)
  assert.equal(old.valid,true,JSON.stringify(old.diagnostics))
  const previous=old.plan
  const first={task:previous[0],red:{valid:true},greenPassed:true,lastAcceptedSnapshot:fresh()}
  const current={task:{...previous[1],testFiles:['Tests/BTests.cs']},red:null}
  const last={task:previous[2],red:null}
  for(const s of [first,current,last])run.book.tasks.set(s.task.id,s)
  const conflict={path:'App/C.cs',testTarget:'Tests/Tests.csproj',testName:'C',reason:'Existing RED crosses task boundary',fingerprint:fresh()}
  const host=createExecutionPlanHost({run,signal,root,lock,request,fresh,assertUnchanged(_run,before,after){assert.equal(before?.tree,after?.tree,'stale snapshot')},log(){},baseline:new Map(),readReviewSource:p=>readFileSync(join(root,p),'utf8'),existingTestHints:()=>[],extensionFindings:()=>[],refreshTestSourceInventory:()=>{refreshed++},checkFrozenTdd:()=>true})
  const context=await host.prepareReplan(previous,1,current,conflict)
  assert.deepEqual(context.acceptedArchitecture,[previous[0]])
  assert.equal(refreshed,1)
  assert.deepEqual(context.requiredPlanReads,['App/C.cs','Tests/BTests.cs'])
  const merged={...raw('B'),objective:'Implement B and C',codingFiles:['App/B.cs','App/C.cs'],requirements:[{quote:request,expected:'Implement B\nImplement C',kind:'behavior'}]}
  const proposed=run.validateArchitecture({tasks:[merged]},false)
  assert.equal(proposed.valid,true,JSON.stringify(proposed.diagnostics))
  assert.deepEqual(proposed.plan[0],previous[0])
  assert.equal(proposed.plan.length,2)
  assert.deepEqual(host.validateDraft({tasks:proposed.plan}).plan,proposed.plan)
  for(const invalid of [{...merged,codingFiles:[...merged.codingFiles,'App/Extra.cs']},{...merged,requirements:raw('B').requirements}]){
    const checked=run.validateArchitecture({tasks:[invalid]},false)
    assert.equal(checked.valid,false);assert.equal(checked.diagnostics[0].code,'PLAN_REPLAN_SCOPE')
  }
  tree='external-change'
  await assert.rejects(host.acceptReplan(proposed.plan,fresh()),/stale snapshot/)
  tree='baseline'
  const replacement=await host.acceptReplan(proposed.plan,fresh())
  assert.equal(replacement.length,1);assert.equal(replacement[0].id,'task-2')
  assert.deepEqual(replacement[0].codingFiles,['App/B.cs','App/C.cs'])
  assert.equal(run.book.tasks.get('task-1'),first)
  assert.equal(run.replan,undefined)
  assert.equal(run.replanTestScope.target,'Tests/Tests.csproj')
  const wrong=await host.prepareExecutionTask(proposed.plan[1],{verdict:'pass',detail:'wrong project',testFiles:['Tests/BTests.cs'],testTarget:'Tests/Other.csproj',buildTargets:['App/App.csproj']},[],proposed.plan,fresh())
  assert.equal(wrong.valid,false)
  assert.match(wrong.diagnostics.map(d=>d.reason).join(' '),/original failing test project|test project/i)
})

test('approved structural increments qualify mandatory builds without test scope, including a project owned by a prior increment',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-structural-plan-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  const app='App/App.csproj',request='Create project. Declare API. Implement behavior.'
  const tasks=[
    {objective:'Create project',codingFiles:[app],testRoots:[],sharedFiles:[],requirements:[{quote:'Create project.',expected:'Project exists',kind:'structural'}]},
    {objective:'Declare API',codingFiles:['App/Api.cs'],testRoots:[],sharedFiles:[],requirements:[{quote:'Declare API.',expected:'Public API exists',kind:'structural'}]},
    {objective:'Implement behavior',codingFiles:['App/Implementation.cs'],testRoots:['Tests'],sharedFiles:[],requirements:[{quote:'Implement behavior.',expected:'Behavior implemented',kind:'behavior'}]}
  ]
  const snapshot={available:true,tree:'current'},fresh=()=>snapshot,lock={assertOwned(){}}
  const run={approvedArchitectureSnapshot:snapshot,approvedControls:new Set([app]),projectPaths:[],testProjects:[],book:{tasks:new Map()},sharedSeals:new Map(),discoveredFacts:[]}
  installPlanValidation({run,lock,root,request,tddMode:'auto',preparePlan:r=>r,readReviewSource:p=>readFileSync(join(root,p),'utf8')})
  const validated=run.validateArchitecture({tasks},false)
  assert.equal(validated.valid,true,JSON.stringify(validated))
  const host=createExecutionPlanHost({root,run,request,baseline:new Map(),fresh,assertUnchanged:(_run,before,after)=>assert.equal(before,after),readReviewSource:p=>readFileSync(join(root,p),'utf8'),existingTestHints:()=>[],extensionFindings:()=>[],qualifyExecutionContracts:async raw=>run.validateExecutionContracts(raw)})
  const plan=await host.beginArchitectureExecution(validated.plan)
  assert.deepEqual(plan.map(t=>t.tdd),[false,false,true])
  assert.deepEqual(plan.map(t=>t.criteria.map(c=>c.kind)),[['build','review'],['build','review'],['build']])
  assert.deepEqual(plan.map(t=>t.criteria.find(c=>c.kind==='build').target),[app,app,app])
  assert.deepEqual(plan[1].criteria.find(c=>c.kind==='review').covers,['R1'])
  const bypass={...plan[1],requirements:[{...plan[1].requirements[0],kind:'behavior'}]}
  assert.equal(run.validateExecutionContracts({tasks:[bypass]}).valid,false)
  const noReview={...plan[1],criteria:plan[1].criteria.filter(c=>c.kind!=='review')}
  assert.equal(run.validateExecutionContracts({tasks:[noReview]}).valid,false)
})
