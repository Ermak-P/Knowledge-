import assert from 'node:assert/strict'
import {test} from 'node:test'
import {recoverOriginalRequest,isResumeRequest,existingTestSourceHints,createScopeRejectionTracker} from '../../src/core/orchestration/resume-contract.ts'
const original='Create calculator with decimal support and a Number class.'
const plan=[{architectureOnly:true,requirements:[{quote:'decimal support'},{quote:'Number class'}]}]
const blocked={status:'blocked',runId:'r1',failedStage:'red-verification',runtimeOptions:{requirementAudit:true},plan}
const turn=(n,seq,request,result)=>[
 {type:'turn/start',seq,data:{turn:n}},
 {type:'user/message',seq:seq+1,data:{source:{kind:'user'},content:[{type:'text',text:request}]}},
 {type:'tool/call',seq:seq+2,data:{turn:n,callId:'c'+n,name:'harness_run'}},
 {type:'tool/result',seq:seq+3,data:{turn:n,message:{toolCallId:'c'+n,source:{kind:'tool',callId:'c'+n},content:[{type:'text',text:JSON.stringify(result)}]}}}]
test('resume follows original direct request and original audited plan across a failed continuation',()=>{
 const events=[...turn(1,1,original,blocked),...turn(2,10,'Continue the previously interrupted Calculator implementation. Preserve the original requirements.',{...blocked,runId:'r2',plan:[{architectureOnly:true,requirements:[{quote:'Preserve the original requirements'}]}]})]
 const recovered=recoverOriginalRequest(events,30,'session')
 assert.equal(recovered.request,original);assert.deepEqual(recovered.plan,plan);assert.equal(recovered.basis[0].seq,2);assert.equal(recovered.previousRunId,'r2')
 assert.equal(isResumeRequest('RESUME'),true);assert.equal(isResumeRequest('Continue by adding modulo'),false)
})
test('resume rejects completed or unmatched history, and does not trust model text',()=>{
 assert.ok(recoverOriginalRequest(turn(1,1,original,{status:'completed'}),10,'s').reason)
 assert.ok(recoverOriginalRequest(turn(1,1,original,blocked).filter(e=>e.type!=='tool/call'),10,'s').reason)
 assert.ok(recoverOriginalRequest(turn(1,1,'RESUME',blocked),10,'s').reason)
})
test('resume does not cross interrupted, malformed or compacted-away run evidence',()=>{
 const older=turn(1,1,original,blocked)
 const newer=turn(2,10,'A different task',{...blocked,runId:'r2'})
 const incomplete=newer.slice(0,-1)
 const malformed=newer.map(e=>e.type==='tool/result'?{...e,data:{...e.data,message:{...e.data.message,content:[{type:'text',text:'not a Host result'}]}}}:e)
 const withoutUser=newer.filter(e=>e.type!=='user/message')
 const forged=newer.map(e=>e.type==='tool/result'?{...e,data:{...e.data,message:{...e.data.message,source:{kind:'assistant'}}}}:e)
 for(const history of [incomplete,malformed,withoutUser,forged]){
   assert.ok(recoverOriginalRequest([...older,...history],30,'s').reason)
   assert.ok(recoverOriginalRequest([...older,...history,...turn(3,20,'RESUME',blocked)],30,'s').reason)
 }
 const current=turn(3,20,'A new explicit task',{...blocked,runId:'r3'})
 assert.equal(recoverOriginalRequest([...older,...incomplete,...current],30,'s').request,'A new explicit task')
 // The in-flight invocation for the current direct user turn is beyond the
 // recovery boundary; it must not invalidate its own predecessor.
 assert.equal(recoverOriginalRequest([...older,...turn(2,10,'RESUME',blocked)],11,'s').request,original)
})
test('scope rejection detects same diagnosed field across changing attempts',()=>{
 const g=createScopeRejectionTracker(),d=[{code:'TEST_SCOPE',path:'testFiles',reason:'missing sources'}]
 assert.equal(g.reject(d).exhausted,false);assert.equal(g.reject([{code:'OTHER',path:'x',reason:'bad'}]).exhausted,false);assert.equal(g.reject(d).exhausted,false);assert.equal(g.reject(d).exhausted,true)
 const h=createScopeRejectionTracker();for(let i=0;i<7;i++)assert.equal(h.reject([{code:'X'+i}]).exhausted,false);assert.equal(h.reject([{code:'X8'}]).exhausted,true)
})
test('test source hints stay within one exact nonnested project',()=>{
 const task={testRoots:['Tests'],codingFiles:['App/Program.cs']}
 assert.deepEqual(existingTestSourceHints(task,['Tests/Unit/Unit.csproj','App/App.csproj'],['Tests/Unit/A.cs','Tests/Unit/B.cs','Tests/Unit/obj/Fake.cs','App/Program.cs','Other/X.cs'],p=>!p.includes('/obj/')), [{project:'Tests/Unit/Unit.csproj',sources:['Tests/Unit/A.cs','Tests/Unit/B.cs']}])
 assert.deepEqual(existingTestSourceHints(task,['Tests/Unit/Unit.csproj','Tests/Unit/Nested/Nested.csproj'],['Tests/Unit/A.cs','Tests/Unit/Nested/B.cs'],()=>true),[{project:'Tests/Unit/Nested/Nested.csproj',sources:['Tests/Unit/Nested/B.cs']}])
})

test('explicit resume discards a proven incompatible saved architecture, not the original user request',()=>{
  const reason='Error: TDD baseline unavailable: Existing RED crosses task boundary: Parse fails in later-owned App/Parser.cs.'
  const conflict={...blocked,failureClass:'invalid-plan-scope',reason}
  for(const events of [turn(1,1,original,conflict),[...turn(1,1,original,blocked),...turn(2,10,'RESUME',conflict)]]){
    const result=recoverOriginalRequest(events,30,'s')
    assert.equal(result.request,original)
    assert.equal(result.plan,undefined)
    assert.equal(result.planConflict,reason)
    assert.equal(result.basis[0].seq,2)
  }
  assert.deepEqual(recoverOriginalRequest(turn(1,1,original,{...blocked,failureClass:'invalid-plan-scope',reason:'unrelated scope error'}),30,'s').plan,plan)
})
