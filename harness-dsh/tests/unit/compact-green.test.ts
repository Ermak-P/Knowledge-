import assert from 'node:assert/strict'
import {test} from 'node:test'
import {compactGreenDiagnosis,compactGreenEligible,groundedGreenInput,validateGroundedGreenDiagnosis} from '../../src/core/testing/test-review-policy.ts'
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

test('mixed GREEN defects require per-case evidence and only nominate defective test sources',()=>{
 const task={codingFiles:['App.cs'],testFiles:['Wrong.cs','Valid.cs'],criteria:[{id:'test',kind:'test'}]}
 const evidence={failed:3,failures:['wrong','valid','wrong-again'].map(identity=>({identity,name:identity,message:'same assertion message'}))}
 assert.equal(compactGreenEligible(task,evidence),false)
 const input=groundedGreenInput(evidence)
 const analysis=(id,classification,path)=>({failureIds:[id],diagnostic:'same assertion message',classification,criterionIds:['test'],anchors:[{path,line:1,excerpt:'test source'},{path:'App.cs',line:1,excerpt:'production source'}],repairPath:classification==='test-defect'?path:'',detail:'Observed source and requirement disagree'})
 const analyses=[analysis('F1','test-defect','Wrong.cs'),analysis('F2','production-defect','Valid.cs'),analysis('F3','test-defect','Wrong.cs')]
 const review={structured:{classification:'test-defect',detail:'Repair the oracle before production',analyses},observedPaths:['App.cs','Wrong.cs','Valid.cs']}
 const read=p=>p==='App.cs'?'production source':'test source'
 const result=validateGroundedGreenDiagnosis(task,evidence,input,review,read)
 assert.equal(result.error,undefined);assert.deepEqual(result.structured.repairPaths,['Wrong.cs']);assert.equal(result.structured.testIdentities.length,3)
 const invalid=structured=>validateGroundedGreenDiagnosis(task,evidence,input,{...review,structured},read)
 assert.ok(invalid({...review.structured,classification:'production-defect'}).error)
 assert.ok(invalid({...review.structured,analyses:analyses.slice(0,2)}).error)
 const uncertain=[...analyses.slice(0,2),analysis('F3','insufficient-evidence','Wrong.cs')]
 assert.ok(invalid({...review.structured,analyses:uncertain}).error)
 const blocked=invalid({...review.structured,classification:'insufficient-evidence',analyses:uncertain})
 assert.equal(blocked.error,undefined);assert.deepEqual(blocked.structured.repairPaths,[])
})
