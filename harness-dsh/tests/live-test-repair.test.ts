import assert from 'node:assert/strict'
import {test} from 'node:test'
import {diagnosedRepairPaths,liveRepairAuthorized,repairedInventoryIssue,liveTestRepairMode} from '../src/live-test-repair.ts'
const state={red:{valid:true},task:{testFiles:['Tests.cs'],codingFiles:['App.cs']}},review={structured:{classification:'test-defect',paths:['Tests.cs','App.cs'],repairPaths:['Tests.cs']},producer:{agentId:'v',sessionId:'v'},observedPaths:['Tests.cs','App.cs']}
test('only diagnosed test source may be thawed, never production or another task freeze',()=>{
 assert.deepEqual(diagnosedRepairPaths(state,[state],review,false),['Tests.cs'])
 assert.deepEqual(diagnosedRepairPaths(state,[state,{red:{valid:true},task:{testFiles:['Tests.cs']}}],review,false),[])
 assert.deepEqual(diagnosedRepairPaths(state,[state],{...review,structured:{...review.structured,repairPaths:['App.cs']}},false),[])
 assert.deepEqual(diagnosedRepairPaths(state,[state],{...review,observedPaths:['App.cs']},false),[])
 const permit={active:true,state,red:state.red,paths:['Tests.cs']},a={role:'testing',mode:liveTestRepairMode,state,run:{liveTestRepair:permit},liveRepair:permit}
 assert.equal(liveRepairAuthorized(a,'Tests.cs'),true)
 assert.equal(liveRepairAuthorized({...a,role:'coding'},'Tests.cs'),false)
 assert.equal(liveRepairAuthorized(a,'App.cs'),false)
 permit.active=false;assert.equal(liveRepairAuthorized(a,'Tests.cs'),false)
})
test('repair cannot remove, rename or skip existing executed cases',()=>{
 const old={classifier:'test_failure',results:[{name:'a',outcome:'Failed'},{name:'b',outcome:'Passed'}]},good={classifier:'test_pass',outcome:'pass',failed:0,passed:2,results:[{name:'b',outcome:'Passed'},{name:'a',outcome:'Passed'}]},id=r=>r.name
 assert.equal(repairedInventoryIssue(old,good,id),null)
 assert.ok(repairedInventoryIssue(old,{...good,results:[{name:'a',outcome:'Passed'}]},id))
 assert.ok(repairedInventoryIssue(old,{...good,results:[{name:'a',outcome:'Passed'},{name:'c',outcome:'Passed'}]},id))
 assert.ok(repairedInventoryIssue(old,{...good,results:[{name:'a',outcome:'Passed'},{name:'b',outcome:'NotExecuted'}]},id))
})
