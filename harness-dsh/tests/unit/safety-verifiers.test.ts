import assert from 'node:assert/strict'
import {test} from 'node:test'
import {verifyRed,redExpectationError,resolveRedSelectors,redRowKey,proposeClassSelectorCorrection} from '../../src/reprolab/red-verifier.ts'
import {verifyGreen} from '../../src/reprolab/green-verifier.ts'
import {verifyRegression} from '../../src/reprolab/regression-verifier.ts'

const kinds=['test_failure','test_pass','not_discovered','infra_failure','timed_out','cancelled','spawn_failed','crashed']
const classifier=(kind,fingerprint=null)=>({kind,matchedTests:[],summary:'fixture',fingerprint})
for(const kind of kinds)for(const fingerprint of [null,'failure-hash'])for(const fixFrozen of [false,true]){
  test('RED truth table: '+JSON.stringify([kind,fingerprint,fixFrozen]),()=>{
    const result=verifyRed({testPatchHash:'tests',commandHash:'command',fixFrozen,classifier:classifier(kind,fingerprint)})
    const accepted=kind==='test_failure'&&fingerprint!==null&&!fixFrozen
    assert.equal(result.verdict,accepted?'valid_red':'insufficient')
    assert.equal(result.fingerprint,fingerprint)
    assert.equal(result.reasons.includes('fix_present'),fixFrozen)
  })
}
for(const kind of kinds)for(const testsChanged of [false,true])for(const commandChanged of [false,true]){
  test('GREEN truth table: '+JSON.stringify([kind,testsChanged,commandChanged]),()=>{
    const result=verifyGreen({red:{testPatchHash:'tests',commandHash:'command',fingerprint:'red'},green:{testPatchHash:testsChanged?'different':'tests',commandHash:commandChanged?'different':'command',classifier:classifier(kind)}})
    const accepted=kind==='test_pass'&&!testsChanged&&!commandChanged
    assert.equal(result.verdict,accepted?'valid_green':'insufficient')
    assert.equal(result.reasons.includes('hash_mismatch'),testsChanged||commandChanged)
  })
}
for(const ran of [false,true])for(const comparable of [false,true])for(const failures of [[],['known'],['new'],['known','new']]){
  test('regression truth table: '+JSON.stringify([ran,comparable,failures]),()=>{
    const result=verifyRegression({baseline:{ran,failures:['known']},candidate:{comparable,failures}})
    const comparableRun=ran&&comparable
    const newFailures=comparableRun?failures.filter(x=>x!=='known'):[]
    assert.deepEqual(result,{verdict:!comparableRun?'inconclusive':newFailures.length?'regression':failures.length?'pass_with_baseline_failures':'pass',newFailures})
  })
}

test('RED intent has exact inclusive size boundaries and rejects malformed selectors',()=>{
  const entry={name:'N.T.Case',message:'expected'}
  for(const n of [1,256])assert.equal(redExpectationError(Array.from({length:n},(_,i)=>({...entry,name:'Case'+i}))),null)
  assert.match(redExpectationError(Array.from({length:257},(_,i)=>({...entry,name:'Case'+i}))),/256/)
  for(const invalid of [null,undefined,{},[],[null],[{...entry,name:''}],[{...entry,name:'x'.repeat(1001)}]])assert.notEqual(redExpectationError(invalid),null)
  for(const caseCount of [0,-1,1.5,1025,NaN,Infinity,'2'])assert.match(redExpectationError([{...entry,caseCount}]),/caseCount/)
  for(const caseCount of [1,1024])assert.equal(redExpectationError([{...entry,caseCount}]),null)
  assert.match(redExpectationError([{...entry,name:'Case',caseCount:2}]),/fully qualified/)
  assert.match(redExpectationError([entry,entry]),/duplicate/)
  assert.match(redExpectationError([{...entry,caseCount:1}],['old']),/clean baseline/)
})

test('RED recovery accounts for all historical failures and requires actual diagnostic evidence',()=>{
  const expected=[{name:'a',message:'known'},{name:'b',message:'known'}]
  const recovered=expected.map(x=>({...x,message:'prefix known suffix'}))
  assert.equal(redExpectationError(expected,['a','b'],recovered),null)
  assert.match(redExpectationError(expected,['a','b'],[]),/trusted failure evidence/)
  assert.match(redExpectationError([expected[0]],['a','b'],recovered),/every unique/)
  assert.match(redExpectationError(expected,['a'],recovered),/separate tasks/)
  assert.match(redExpectationError(expected,['a','a','b'],recovered),/every unique/)
  assert.equal(redExpectationError(expected,['a','b'],[{...recovered[0],message:'other'},recovered[1]]),null)
  assert.match(redExpectationError(expected,['a','b'],[{...recovered[0],message:''},recovered[1]]),/trusted failure evidence/)
})

test('RED selectors are exact, order-independent and cannot overlap or silently lose rows',()=>{
  const rows=[{name:'case(1)',method:'N.T.Case'},{name:'case(2)',method:'N.T.Case'},{name:'other',method:'N.T.Other'}]
  const selected=resolveRedSelectors([{name:'N.T.Case',caseCount:2},{name:'N.T.Other'}],rows)
  assert.deepEqual(selected.selected.map(x=>x.indexes),[[0,1],[2]])
  assert.match(resolveRedSelectors([{name:'N.T.Case'}],rows).reason,/ambiguous/)
  assert.match(resolveRedSelectors([{name:'N.T.Case',caseCount:1}],rows).reason,/inventory mismatch/)
  assert.match(resolveRedSelectors([{name:'N.T.Case',caseCount:2},{name:'case(1)'}],rows).reason,/overlapping/)
  assert.match(resolveRedSelectors([{name:'case(1)'},{name:'N.T.Case',caseCount:2}],rows).reason,/overlapping/)
  assert.deepEqual(resolveRedSelectors([{name:'Case'}],rows).selected[0].indexes,[])
  const collision=[...rows,{name:'N.T.Other',method:'N.T.X'}]
  assert.match(resolveRedSelectors([{name:'N.T.Other'}],collision).reason,/ambiguous/)
  for(const order of [rows,[...rows].reverse()]){
    const result=resolveRedSelectors([{name:'N.T.Case',caseCount:2}],order)
    assert.deepEqual(result.selected[0].indexes.map(i=>order[i].name).sort(),['case(1)','case(2)'])
  }
})

test('test identity cannot collide when changing one provenance field or embedding delimiters',()=>{
  const row={source:'a.dll',storage:'a.dll',adapter:'executor://a',framework:'net8.0',method:'N.T.Case',name:'case'}
  for(const field of Object.keys(row)){
    assert.notEqual(redRowKey(row),redRowKey({...row,[field]:row[field]+'|,"'}),field)
    const missing={...row};delete missing[field]
    assert.notEqual(redRowKey(row),redRowKey(missing),field)
  }
  assert.equal(redRowKey(row),redRowKey({...row,outcome:'Passed',message:'not identity'}))
  assert.notEqual(redRowKey({...row,method:'a|b',name:'c'}),redRowKey({...row,method:'a',name:'b|c'}))
})

test('class selector correction preserves parameterized and explicit failed tests',()=>{
  const row=(name,method)=>({name,method,outcome:'Failed'})
  const rows=[
    row('sum(1)','Calc.Tests.Arithmetic.Sum'),
    row('sum(2)','Calc.Tests.Arithmetic.Sum'),
    row('difference','Calc.Tests.Arithmetic.Difference'),
    row('other','Calc.Tests.Control.Other')
  ]
  const expected=[{name:'Calc.Tests.Arithmetic',caseCount:3},{name:'other'}]
  assert.deepEqual(proposeClassSelectorCorrection(expected,rows,rows).expectedFailures,[
    {name:'Calc.Tests.Arithmetic.Difference'},
    {name:'Calc.Tests.Arithmetic.Sum',caseCount:2},
    {name:'other'}
  ])
  assert.equal(proposeClassSelectorCorrection(null,rows,rows),null)
  assert.equal(proposeClassSelectorCorrection(expected,rows,rows.slice(1)),null)
  assert.equal(proposeClassSelectorCorrection([...expected,{name:'sum(1)'}],rows,rows),null)
  assert.equal(proposeClassSelectorCorrection([...expected,{name:'missing'}],rows,rows),null)
})
