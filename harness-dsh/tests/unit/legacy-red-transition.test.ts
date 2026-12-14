import assert from 'node:assert/strict'
import {test} from 'node:test'
import {reviewableRedTransitions,resumedInventoryIssue,compactRegisteredTestingPayload} from '../../src/core/orchestration/pre-red-coordination.ts'
const key=name=>JSON.stringify(['source','storage','adapter','net10.0','Calc.Tests.'+name,name])
const old=[{key:key('Registered'),outcome:'Passed'},{key:key('Other'),outcome:'Passed'}]
const next=[{key:key('Registered'),outcome:'Failed'},old[1]]
const path='Tests/RegistryTests.cs'
const source="namespace Calc; public class Tests { public void Registered() { symbols.Should().Contain('+'); }\npublic void Other() { Assert.That(true); } }"
const edited=source.replace("Contain('+')","Contain('%')")
test('changed legacy case is provisional and bound to unique assigned method',()=>{
 const transitions=reviewableRedTransitions(old,next,[{path,source}],()=>edited)
 assert.equal(transitions.length,1);assert.equal(transitions[0].path,path)
 assert.ok(resumedInventoryIssue(old,next))
 assert.equal(resumedInventoryIssue(old,next,transitions.map(t=>t.key)),null)
 assert.ok(resumedInventoryIssue(old,[next[0]],transitions.map(t=>t.key)))
})
test('unchanged, ambiguous and unrelated methods cannot authorize transitions',()=>{
 for(const sources of [[{path,source}],[{path,source},{path:'Other.cs',source}]]){
  const result=reviewableRedTransitions(old,next,sources,()=>sources.length===1?source:edited)
  assert.deepEqual(result,[])
 }
 assert.deepEqual(reviewableRedTransitions(old,next,[{path,source}],()=>source.replace('true','false')),[])
 assert.deepEqual(reviewableRedTransitions(old,next,[{path,source:source.replace('class Tests','class Unrelated')}],()=>edited.replace('class Tests','class Unrelated')),[])
})
test('compact prompt retains authoritative scope and requirements without raw rows',()=>{
 const payload={task:{requirements:[{quote:'Add modulo'}],testFiles:[path]},request:'Add modulo',baseline:{comparable:true,failures:['Registered'],recoveryFailures:[{message:'stack'}]},baselineFailureRows:[{message:'stack'}],publicApiFacts:[{path:'App/Registry.cs',name:'Register'}],confirmedProjectConventions:[{path:'App/App.csproj',properties:[{property:'TargetFramework',literal:'net10.0'}]}],referencePaths:['a','a'],extensionFindings:[{path}]}
 const compact=compactRegisteredTestingPayload(payload)
 assert.deepEqual(compact.task,payload.task);assert.equal(compact.request,payload.request)
 assert.equal(compact.baseline.failureCount,1);assert.equal(compact.baseline.recovery,true)
 assert.equal(compact.baselineFailureRows,undefined);assert.equal(compact.baseline.recoveryFailures,undefined)
 assert.deepEqual(compact.publicApiFacts,payload.publicApiFacts)
 assert.deepEqual(compact.confirmedProjectConventions,payload.confirmedProjectConventions)
 assert.deepEqual(compact.referencePaths,['a']);assert.deepEqual(compact.extensionFindings,payload.extensionFindings)
})
