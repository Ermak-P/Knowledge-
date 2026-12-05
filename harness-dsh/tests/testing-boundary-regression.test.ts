import assert from 'node:assert/strict'
import {test} from 'node:test'
import {assertionOwner,helperAssertionFindings} from '../src/test-assertion-boundary.ts'
import {declaredPublicApiIssues,publicApiFacts} from '../src/compile-routing.ts'
import {createTestingCheckProgress} from '../src/testing-author-policy.ts'
import {redFailureCause} from '../src/red-cause-policy.ts'

test('helper/setup assertions and ordinary infrastructure exceptions never qualify as RED',()=>{
  const source='[Test]\npublic void Executes() { Read().Should().Be(5); }\nprivate static int Read() { File.Exists(path).Should().BeTrue(); return 5; }\n[SetUp]\npublic void Init() { host.Should().NotBeNull(); }\n'
  assert.deepEqual(helperAssertionFindings(source).map(x=>x.kind),['assertion-in-test-helper','assertion-in-test-helper'])
  assert.equal(assertionOwner(source,2),'test')
  assert.equal(assertionOwner(source,3),'helper')
  const task={codingFiles:['App.cs'],testFiles:['Tests.cs']}
  const row={message:'NUnit.Framework.AssertionException: expected true',stackTrace:'at FluentAssertions.Primitives.BooleanAssertions.BeTrue()\nat Tests.Read() in C:/repo/Tests.cs:line 3\nat Tests.Executes() in C:/repo/Tests.cs:line 2'}
  assert.equal(redFailureCause(row,task,()=>source),'assertion-outside-test-method')
  assert.equal(redFailureCause({...row,stackTrace:'at FluentAssertions.Numeric.NumericAssertions.Be()\nat Tests.Executes() in C:/repo/Tests.cs:line 2'},task,()=>source),'fluent-assertion')
  assert.equal(redFailureCause({...row,message:'System.Exception: missing host'},task,()=>source),'unexpected-exception:System.Exception')
  assert.deepEqual(helperAssertionFindings(source.replace('File.Exists(path).Should().BeTrue();','if (!File.Exists(path)) throw new Exception("missing host");').replace('host.Should().NotBeNull();','if(host==null) throw new Exception("missing host");')),[])
})
test('process read before explicit start is a test helper defect',()=>{
  assert.equal(helperAssertionFindings('private static void Run(){ var output = process.StandardOutput; process.Start(); }')[0].kind,'process-read-before-start')
})

test('declared scaffold API requires a real public type and callable public member',()=>{
  const task={testApi:[{path:'App.cs',type:'App.Interaction',member:'Run'}]}
  const inspect=src=>declaredPublicApiIssues(task,publicApiFacts('App.cs',src))
  assert.equal(inspect('namespace App; internal class Interaction { public static void Run() {} }').length,1)
  assert.equal(inspect('namespace App; public class Interaction { private static void Run() {} }').length,1)
  assert.equal(inspect('namespace App; public class Interaction { public static void Other() {} }').length,1)
  assert.deepEqual(inspect('namespace App; public class Interaction { public static void Run() {} }'),[])
})

test('Testing prevents repeated failed source states, not distinct repairs',()=>{
  const p=createTestingCheckProgress()
  const value={kind:'test',outcome:'fail',classifier:'compile_failure',compileErrors:[{code:'CS0122',path:'Tests.cs',message:'inaccessible'}]}
  assert.equal(p.before('test','A',false),null)
  assert.equal(p.after('test','A',value),null)
  assert.equal(p.before('test','B',false),null)
  assert.equal(p.after('test','B',value),null)
  assert.equal(p.before('test','A',false).classifier,'unchanged_test_inputs')
  assert.equal(p.after('test','C',value),'Repeated identical runner defects across changed source states: test')
  assert.equal(p.before('build','A',false),null)
  const ok={kind:'test',outcome:'fail',classifier:'test_failure'}
  assert.equal(p.after('test','D',ok,[{name:'test1',cause:'not-implemented'}]),null)
  assert.equal(p.before('test','D',false),null)
  assert.equal(p.before('test','D',true).classifier,'unchanged_test_inputs')
})
