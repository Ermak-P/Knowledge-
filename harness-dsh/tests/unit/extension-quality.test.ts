import assert from 'node:assert/strict'
import {test} from 'node:test'
import {extensionContract,extensionTestFindings} from '../../src/core/testing/extension-quality.ts'
const task={requirements:[{quote:'Adding a new operation, such as modulo (%), must not require modifying expression parsing logic.',description:'Extensible registered operations'}]}
const source=`public void Operations_ContainsExactlyFourRegisteredOperations() {
 var symbols = CalculatorEngine.Operations.Select(o => o.Symbol).ToArray();
 symbols.Should().BeEquivalentTo(new[] { '+', '-', '*', '/' });
 symbols.Distinct().Count().Should().Be(4);
}
public void Parse_UnsupportedOperator_Throws() {
 Action act = () => ExpressionParser.Parse("10%3");
 act.Should().Throw<ArgumentException>();
}`;
test('extension contract detects archived closed registry and future-symbol assertions',()=>{
 assert.deepEqual(extensionTestFindings(source,task).map(x=>x.kind),['extension-closed-registry','extension-fixed-count','extension-future-symbol'])
 assert.deepEqual(extensionTestFindings(source,{objective:'Verify exactly four operations'}),[])
})
test('required membership, uniqueness and still unsupported symbol remain allowed',()=>{
 const fixed=source.replace("BeEquivalentTo(new[] { '+', '-', '*', '/' })","Contain(new[] { '+', '-', '*', '/' })").replace('Distinct().Count().Should().Be(4)','Should().OnlyHaveUniqueItems()').replace('10%3','10@3')
 assert.deepEqual(extensionTestFindings(fixed,task),[])
 assert.deepEqual(extensionTestFindings(source.replace('CalculatorEngine.Operations.Select(o => o.Symbol)','SomeOtherValues'),task).map(x=>x.kind),['extension-future-symbol'])
})
test('explicit addition of an operation identifies its old negative case',()=>{
 assert.deepEqual(extensionContract({objective:'Extend the existing Calculator by adding the modulo (%) operation.'}),{enabled:true,symbols:['%']})
})

 test('explicit fixed cardinality is not specific to a four-operation registry',()=>{
  for(const count of ['three','six','12','42']){
    const closed={objective:'The registry is extensible in general, but this request requires exactly '+count+' registered operations.'}
    // An explicit extensibility requirement still dominates, as before.
    assert.equal(extensionContract(closed).enabled,true)
    const exact={objective:'Add a new operation and verify exactly '+count+' registered operations.'}
    assert.equal(extensionContract(exact).enabled,false)
    assert.deepEqual(extensionTestFindings(source,exact),[])
  }
  assert.equal(extensionContract({objective:'An extensible registry initially has exactly six operations.'}).enabled,true)
  assert.equal(extensionContract({objective:'Ensure extensibility with exactly six registered operations.'}).enabled,true)
  assert.equal(extensionContract({objective:'Add a new operation; initially exactly six registered operations.'}).enabled,true)
 })
