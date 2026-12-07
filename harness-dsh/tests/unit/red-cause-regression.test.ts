import assert from 'node:assert/strict'
import {test} from 'node:test'
import {redFailureCause} from '../../src/core/testing/red-cause-policy.ts'
import {createAgentProgress} from '../../src/core/recovery/agent-progress.ts'
import {inspectTestSource} from '../../src/core/testing/test-quality.ts'

const task={codingFiles:['src/Service.cs'],testFiles:['tests/ServiceTests.cs'],objective:'Report invalid input as a console error message',criteria:[]}
const prod='at App.Service.Run() in C:\\Repo\\src\\Service.cs:line 7'
const testFrame='at App.ServiceTests.Run() in C:\\Repo\\tests\\ServiceTests.cs:line 12'
const header='Test method App.ServiceTests.Run threw exception: \n'
test('MSTest runner envelope and reflection inner failure preserve production provenance',()=>{
  const row={message:header+'System.NotImplementedException: stub',stackTrace:prod+'\n'+testFrame}
  assert.equal(redFailureCause(row,task),'not-implemented')
  assert.equal(redFailureCause({...row,stackTrace:testFrame+'\n'+prod},task),'not-implemented-outside-production')
  const reflected={message:header+'System.Reflection.TargetInvocationException: wrapper ---> System.NotImplementedException: stub',stackTrace:prod+'\n--- End of inner exception stack trace ---\n'+testFrame}
  assert.equal(redFailureCause(reflected,task),'not-implemented')
  assert.equal(redFailureCause({...reflected,stackTrace:testFrame+'\n--- End of inner exception stack trace ---\n'+prod},task),'not-implemented-outside-production')
  assert.notEqual(redFailureCause({...reflected,stackTrace:prod},task),'not-implemented')
  assert.notEqual(redFailureCause({...reflected,message:header+'System.InvalidOperationException: wrapper ---> System.NotImplementedException: stub'},task),'not-implemented')
  assert.notEqual(redFailureCause({...row,message:'random message\nSystem.NotImplementedException: stub'},task),'not-implemented')
  assert.notEqual(redFailureCause({...row,diagnosticTruncated:true},task),'not-implemented')
})
test('repeated discovery observations across different queries halt; edits reset observations',()=>{
  const stops=[],m=createAgentProgress('testing',r=>stops.push(r))
  for(let i=0;i<4;i++){m.tool('read',true,'same observation');m.tool('grep',true,'different '+i)}
  assert.deepEqual(stops,['repeated identical read observation'])
  const safe=[],n=createAgentProgress('testing',r=>safe.push(r))
  for(let i=0;i<8;i++){n.tool('read',true,'same');n.tool('edit',true)}
  assert.deepEqual(safe,[])
})
test('nested discarded console capture and weak helper-based error assertions are detected',()=>{
  const source='using Microsoft.VisualStudio.TestTools.UnitTesting;\n'+
    'private static int Run(string input) { var inner = new StringWriter(); var previous = Console.Out; try { Console.SetOut(inner); return App.Run(input); } finally { Console.SetOut(previous); } }\n'+
    'private static string Capture(string input, out int exitCode) { var outer = new StringWriter(); var previous = Console.Out; try { Console.SetOut(outer); exitCode = Run(input); } finally { Console.SetOut(previous); } return outer.ToString(); }\n'+
    '[TestMethod]\npublic void InvalidInput_PrintsError() { var output = Capture("bad", out var exit); output.Should().NotBeEmpty(); }\n'
  const findings=inspectTestSource('tests/ServiceTests.cs',source,task)
  assert.ok(findings.some(f=>f.kind==='shadowed-console-capture'))
  assert.ok(findings.some(f=>f.kind==='missing-observable-error'))
  const fixed=source.replace('exitCode = Run(input);','exitCode = App.Run(input);').replace('NotBeEmpty()','Contain("invalid")')
  assert.ok(!inspectTestSource('tests/ServiceTests.cs',fixed,task).some(f=>['shadowed-console-capture','missing-observable-error'].includes(f.kind)))
})
