import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createAgentProgress,agentUsage,projectConventionFacts,recoverableAgentStop,roleOutputLimits,defaultAgentTextLimit} from '../../src/core/recovery/agent-progress.ts'
import {installEngineeringObservers} from '../../src/core/orchestration/engineering-observers.ts'
import {createFingerprintRecovery} from '../../src/core/recovery/fingerprint-recovery.ts'

const frame=(monitor,type,text)=>monitor.frame({type:'chunk',chunk:{type,text}})

test('default role budgets allow long useful output and retain a bounded watchdog',()=>{
  assert.deepEqual(roleOutputLimits,{planning:32768,coding:32768,testing:16384,refactoring:16384,verification:16384,reviewing:16384})
  assert.equal(defaultAgentTextLimit,131072)
  const stops=[],m=createAgentProgress('planning',r=>stops.push(r))
  frame(m,'reasoning-delta','x'.repeat(65536))
  frame(m,'text-delta','y'.repeat(65535))
  assert.deepEqual(stops,[])
  frame(m,'text-delta','z')
  assert.deepEqual(stops,['continuous text/reasoning budget exceeded'])
})
test('watchdog handles missing frames, separate stream kinds, and resets only after tool settlement',()=>{
  const stops=[],m=createAgentProgress('planning',r=>stops.push(r),{textLimit:10})
  m.frame(null);m.frame({type:'end'});m.frame({type:'chunk'});m.frame({type:'start'})
  frame(m,'text-delta','1234')
  m.frame({type:'chunk',chunk:{type:'tool-call-delta',argumentsDelta:'123456789012'}})
  m.frame({type:'chunk',chunk:{type:'tool-call-delta'}})
  frame(m,'reasoning-delta','12345')
  frame(m,'reasoning-delta',undefined)
  frame(m,'other','ignored')
  assert.deepEqual(stops,[])
  frame(m,'text-delta','0')
  assert.deepEqual(stops,['continuous text/reasoning budget exceeded'])
  frame(m,'text-delta','still running')
  assert.equal(stops.length,1)
  m.tool('edit',true);m.tool('read',false);m.tool('write',true)
  m.frame({type:'start'})
  const stats=m.stats()
  assert.equal(stats.role,'planning')
  assert.equal(stats.attempts,1)
  assert.equal(stats.textChars,5)
  assert.equal(stats.reasoningChars,5)
  assert.equal(stats.toolArgumentChars,12)
  assert.equal(stats.peakContinuous,10)
  assert.equal(stats.frames,7)
  assert.equal(stats.toolResults,3)
  assert.equal(stats.successfulTools,2)
  assert.equal(stats.failedTools,1)
  assert.equal(stats.writes,2)
})

test('repeated conversational phrases in distinct reasoning or text do not stop useful work',()=>{
  for(const [role,type] of [['planning','reasoning-delta'],['coding','text-delta']]){
    const stops=[],m=createAgentProgress(role,r=>stops.push(r))
    m.frame({type:'start'})
    for(let i=0;i<40;i++){
      frame(m,type,'Let ')
      frame(m,type,'me inspect dependency '+i+'. Actually, I need to check its framework and public API before deciding the contract. ')
    }
    assert.ok(m.stats().peakContinuous>2048)
    assert.deepEqual(stops,[])
    m.tool('read',true,'verified project')
    assert.deepEqual(stops,[])
    assert.equal(m.stats().toolResults,1)
  }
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
test('new model attempt resets text but not repeated settled tool failures',()=>{
  const stops=[],m=createAgentProgress('testing',r=>stops.push(r),{textLimit:8})
  for(let i=0;i<2;i++){
    m.frame({type:'start'})
    frame(m,'text-delta','1234567')
    m.tool('read',false,'same')
  }
  assert.deepEqual(stops,[])
  m.frame({type:'start'});m.tool('read',false,'same')
  assert.deepEqual(stops,['repeated identical tool failure'])
  assert.equal(m.stats().peakActionStreak,3)
  assert.equal(m.stats().attempts,3)
})

test('token statistics ignore untrusted event types and malformed usage fields',()=>{
  assert.deepEqual(agentUsage(undefined),{inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,settledAttempts:0,unmeasuredAttempts:0,logicalInputTokens:0})
  assert.deepEqual(agentUsage([
    null,{type:'assistant/message'},{type:'tool/result',data:{usage:{inputTokens:999}}},{type:'user/message',data:{usage:{outputTokens:100}}},
    {type:'assistant/attempt',data:{usage:{inputTokens:12,outputTokens:-1,cacheReadTokens:Infinity,cacheWriteTokens:'100'}}},
    {type:'assistant/message',data:{usage:{inputTokens:5,outputTokens:7,cacheReadTokens:3,cacheWriteTokens:2}}}
  ]),{inputTokens:17,outputTokens:7,cacheReadTokens:3,cacheWriteTokens:2,settledAttempts:2,unmeasuredAttempts:2,logicalInputTokens:22})
  for(const reason of ['max-tokens','agent-no-progress'])assert.equal(recoverableAgentStop(reason),true)
  for(const reason of ['cancelled','infra_failure','error',undefined])assert.equal(recoverableAgentStop(reason),false)
  assert.equal(Object.isFrozen(roleOutputLimits),true)
})

test('one settled provider call is counted once even if it has embedded usage, and retries are counted',()=>{
  const usage={inputTokens:20,outputTokens:10,cacheReadTokens:40,cacheWriteTokens:5,totalTokens:75}
  const stream=[{type:'chunk',chunk:{type:'usage',usage}}]
  const measured=agentUsage([{type:'assistant/message',data:{usage,stream}},{type:'assistant/attempt',data:{stream}}])
  assert.equal(measured.logicalInputTokens,130)
  assert.equal(measured.outputTokens,20)
  assert.equal(measured.unmeasuredAttempts,0)
})

test('project convention hints are source-attributed, bounded and do not disclose unrelated package configuration',()=>{
  assert.equal(projectConventionFacts('README.md','<TargetFramework>net10.0</TargetFramework>'),null)
  assert.equal(projectConventionFacts('NuGet.Config','<secret/>'),null)
  assert.equal(projectConventionFacts('X.csproj',null),null)
  assert.equal(projectConventionFacts('X.csproj','x'.repeat(65537)),null)
  assert.equal(projectConventionFacts('X.csproj','<!-- <TargetFramework>net10.0</TargetFramework> -->'),null)
  const xml='<Project><!-- <TargetFramework>net1.0</TargetFramework> --><TargetFramework Condition="false">net8.0</TargetFramework><PackageReference Include="xunit" Version="2.9.0" /><PackageReference Include="PrivatePackage" Version="secret" /><RestoreSources>private-feed</RestoreSources></Project>'
  const result=projectConventionFacts('X.csproj',xml)
  assert.equal(result.path,'X.csproj')
  assert.deepEqual(result.properties,[{property:'TargetFramework',literal:'net8.0'}])
  assert.deepEqual(result.packages,[{kind:'PackageReference',name:'xunit',versionLiteral:'2.9.0'}])
  assert.match(result.qualification,/Literal source facts/)
  assert.doesNotMatch(JSON.stringify(result),/PrivatePackage|secret|private-feed|net1\.0/)
  const many='<Project>'+ '<Nullable>enable</Nullable>'.repeat(20)+'<PackageVersion Include="NUnit" />'.repeat(20)+'</Project>'
  const bounded=projectConventionFacts('Directory.Build.props',many)
  assert.equal(bounded.properties.length,12);assert.equal(bounded.packages.length,12)
  assert.equal('versionLiteral' in bounded.packages[0],false)
})

test('fingerprint recovery never accepts when ownership is lost immediately before a retry',()=>{
  let checks=0,computations=0
  const recovery=createFingerprintRecovery(()=>{computations++;return {available:false,tree:null,retryableTimeout:true,reason:'budget'}},()=>{if(++checks===3)throw Error('owner lost')},10,100)
  const result=recovery.fresh(['./Tests'])
  assert.equal(result.available,false);assert.match(result.reason,/owner lost/)
  assert.equal(computations,1)
  assert.equal(recovery.state().retries,0)
})

test('fingerprint recovery discards a successful snapshot if the second ownership check fails',()=>{
  let checks=0,calls=0
  const recovery=createFingerprintRecovery(()=>{calls++;return calls===1?{available:false,tree:null,retryableTimeout:true}:{available:true,tree:'new'}},()=>{if(++checks===5)throw Error('cancelled')},10,100)
  const result=recovery.fresh()
  assert.equal(result.available,false);assert.match(result.reason,/cancelled/)
  assert.equal(calls,2);assert.equal(recovery.state().retries,1)
  assert.equal(recovery.state().recovered,false)
  assert.equal(recovery.state().effectiveBudgetMs,10)
})

test('agent progress distinguishes tool arguments from text, resets on tool settlement and stops once',()=>{
  const stops=[],m=createAgentProgress('testing',r=>stops.push(r),{textLimit:8192})
  const frame=(type,text)=>m.frame({type:'chunk',chunk:{type,text,argumentsDelta:text}})
  m.frame({type:'start'})
  frame('tool-call-delta','x'.repeat(20000))
  assert.equal(stops.length,0)
  frame('text-delta','a'.repeat(4096))
  m.tool('write',true)
  frame('reasoning-delta','b'.repeat(4096))
  assert.equal(stops.length,0)
  frame('text-delta','c'.repeat(4096))
  assert.deepEqual(stops,['continuous text/reasoning budget exceeded'])
  frame('text-delta','x'.repeat(8192))
  assert.equal(stops.length,1)
  assert.equal(m.stats().writes,1);assert.equal(m.stats().toolArgumentChars,20000)
})
