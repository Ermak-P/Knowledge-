import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createAgentProgress,agentUsage,projectConventionFacts,recoverableAgentStop,roleOutputLimits,defaultAgentTextLimit} from '../../src/core/recovery/agent-progress.ts'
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

test('split deliberation markers are counted once; a settled tool clears the continuous streak',()=>{
  const stops=[],m=createAgentProgress('coding',r=>stops.push(r),{textLimit:10000,repetitionLimit:2})
  frame(m,'reasoning-delta','x'.repeat(2048)+' let ')
  frame(m,'reasoning-delta','me')
  frame(m,'reasoning-delta',' think')
  assert.deepEqual(stops,[])
  m.tool('read',true,'a')
  frame(m,'reasoning-delta','x'.repeat(2048)+' let ')
  frame(m,'reasoning-delta','me')
  assert.deepEqual(stops,[])
  frame(m,'reasoning-delta',' let me')
  assert.deepEqual(stops,['repetitive deliberation'])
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
    null,{type:'assistant/message'},{type:'tool/result',data:{usage:{inputTokens:999}}},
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
  assert.equal(projectConventionFacts('X.csproj',null),null)
  assert.equal(projectConventionFacts('X.csproj','x'.repeat(65537)),null)
  assert.equal(projectConventionFacts('X.csproj','<!-- <TargetFramework>net10.0</TargetFramework> -->'),null)
  const xml='<Project><TargetFramework Condition="false">net8.0</TargetFramework><PackageReference Include="xunit" Version="2.9.0" /><PackageReference Include="PrivatePackage" Version="secret" /><RestoreSources>private-feed</RestoreSources></Project>'
  const result=projectConventionFacts('X.csproj',xml)
  assert.equal(result.path,'X.csproj')
  assert.deepEqual(result.properties,[{property:'TargetFramework',literal:'net8.0'}])
  assert.deepEqual(result.packages,[{kind:'PackageReference',name:'xunit',versionLiteral:'2.9.0'}])
  assert.match(result.qualification,/Literal source facts/)
  assert.doesNotMatch(JSON.stringify(result),/PrivatePackage|secret|private-feed/)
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

test('agent progress distinguishes tool arguments from text, tracks repeated deliberation and stops once',()=>{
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
  const loop=[],n=createAgentProgress('coding',r=>loop.push(r))
  n.frame({type:'start'})
  for(let i=0;i<24;i++){
    n.frame({type:'chunk',chunk:{type:'text-delta',text:'Let '}})
    n.frame({type:'chunk',chunk:{type:'text-delta',text:'me reconsider this. '+ 'x'.repeat(100)+' '}})
  }
  assert.deepEqual(loop,['repetitive deliberation'])
})

test('agent token telemetry reports only settled provider usage and bounded project facts',()=>{
  const u=agentUsage([{type:'assistant/message',data:{usage:{inputTokens:10,outputTokens:20,cacheReadTokens:5}}},{type:'assistant/attempt',data:{usage:{inputTokens:15,outputTokens:4}}},{type:'user/message',data:{usage:{outputTokens:100}}}])
  assert.deepEqual(u,{inputTokens:25,outputTokens:24,cacheReadTokens:5,cacheWriteTokens:0,settledAttempts:2,unmeasuredAttempts:0,logicalInputTokens:30})
  const f=projectConventionFacts('Tests/Example.csproj','<Project><!-- <TargetFramework>net1.0</TargetFramework> --><TargetFramework>net10.0</TargetFramework><PackageReference Include="NUnit" Version="4.0"/><PackageReference Include="Secret" Version="1"/><RestoreSources>secret-url</RestoreSources></Project>')
  assert.deepEqual(f.properties,[{property:'TargetFramework',literal:'net10.0'}])
  assert.deepEqual(f.packages,[{kind:'PackageReference',name:'NUnit',versionLiteral:'4.0'}])
  assert.doesNotMatch(JSON.stringify(f),/secret-url|net1\.0|Secret/)
  assert.equal(projectConventionFacts('NuGet.Config','<secret/>'),null)
})
