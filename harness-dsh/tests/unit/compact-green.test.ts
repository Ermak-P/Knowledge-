import assert from 'node:assert/strict'
import {test} from 'node:test'
import {compactGreenDiagnosis,compactGreenEligible} from '../../src/core/testing/test-review-policy.ts'
test('compact GREEN binds actual criterion, identities and source lines without copied IDs',()=>{
 const task={codingFiles:['App.cs'],testFiles:['Tests.cs'],criteria:[{id:'test',kind:'test'},{id:'review',kind:'review'}]}
 const evidence={failed:1,failures:[{identity:'actual-case',name:'ConsoleTest',message:'Sequence contains no matching element'}]}
 const output={classification:'test-defect',detail:'Parser rejects concatenated prompt and result.',locations:[{path:'App.cs',line:1},{path:'Tests.cs',line:1}],repairPath:'Tests.cs'}
 const observedPaths=['App.cs','Tests.cs'],read=p=>p==='App.cs'?'Console.Write("prompt");':'var v=output.Split().Single();'
 const r=compactGreenDiagnosis(task,evidence,{structured:output,observedPaths},read)
 assert.equal(r.error,undefined);assert.deepEqual(r.structured.criterionIds,['test']);assert.deepEqual(r.structured.testIdentities,['actual-case']);assert.equal(r.structured.anchors[0].excerpt,'Console.Write("prompt");')
 assert.ok(compactGreenDiagnosis(task,evidence,{structured:output,observedPaths:['App.cs']},read).error)
 assert.ok(compactGreenDiagnosis(task,evidence,{structured:{...output,repairPath:'Other.cs'},observedPaths},read).error)
 assert.ok(compactGreenDiagnosis(task,evidence,{structured:{...output,locations:[{path:'App.cs',line:99},{path:'Tests.cs',line:1}]},observedPaths},read).error)
 assert.equal(compactGreenEligible({...task,criteria:[...task.criteria,{id:'test2',kind:'test'}]},evidence),false)
})
