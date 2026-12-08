import assert from 'node:assert/strict'
import {test} from 'node:test'
import {inspectTestSource} from '../../src/core/testing/test-quality.ts'
import {capturedConsoleStrings} from '../../src/dotnet/testing/console-oracle.ts'
const task={testFramework:'nunit',objective:'Console arithmetic application',requirements:[{quote:'Four arithmetic operations: addition (+), subtraction (-), multiplication (*), and division (/).',description:'Correct arithmetic results'},{quote:'Handle invalid input',description:'Print a clear error message'}]}
function source(expected='4.5',input='1.5\\n-2.5\\n+\\n',assertion='Contain',name='Main_ValidInput_PrintsResult'){
 return 'using NUnit.Framework;\n[Test]\npublic void '+name+'(){\n var stdOut = new MemoryStream();\n Console.SetIn(new StringReader("'+input+'"));\n Console.SetOut(new StreamWriter(stdOut) { AutoFlush = true });\n var exitCode = global::App.Program.Main(Array.Empty<string>());\n stdOut.Position = 0;\n var output = new StreamReader(stdOut).ReadToEnd();\n output.Should().'+assertion+'("'+expected+'");\n}'
}
const kinds=(s,t=task)=>inspectTestSource('Tests.cs',s,t).map(x=>x.kind)
test('observed stream-backed oracle independently detects wrong arithmetic and substring',()=>{
 const src=source()
 assert.equal(capturedConsoleStrings(src).length,1)
 assert.ok(kinds(src).includes('incorrect-arithmetic-oracle'))
 assert.ok(kinds(src).includes('numeric-substring'))
 assert.ok(!kinds(source('-1.0')).includes('incorrect-arithmetic-oracle'))
 assert.ok(!kinds(src,{...task,objective:'Round the result to specified precision'}).includes('incorrect-arithmetic-oracle'))
 assert.ok(!kinds(src.replace('Console.SetOut(new StreamWriter(stdOut) { AutoFlush = true });','')).includes('incorrect-arithmetic-oracle'))
 assert.ok(!kinds(src.replace('var output = new StreamReader(stdOut).ReadToEnd();','var output = new StreamReader(other).ReadToEnd();')).includes('incorrect-arithmetic-oracle'))
})
test('stream capture rejects prompt-only error assertion, not meaningful diagnostic',()=>{
 const src=source('','abc\\n2\\n+\\n','NotBeEmpty','Main_InvalidInput_PrintsError').replace('NotBeEmpty("")','NotBeEmpty()')
 assert.ok(kinds(src).includes('missing-observable-error'))
 assert.ok(!kinds(src.replace('NotBeEmpty()','Contain("invalid")')).includes('missing-observable-error'))
 assert.ok(!kinds(src,{...task,requirements:[]}).includes('missing-observable-error'))
})

test('process E2E assertions distinguish meaningful errors and numeric results from weak text checks',()=>{
 const error=source('','abc\\n2\\n+\\n','NotBeEmpty','Main_InvalidInput_PrintsError').replace('NotBeEmpty("")','NotBeEmpty()').replace('var output = new StreamReader(stdOut).ReadToEnd();','var output = await process.StandardOutput.ReadToEndAsync();')
 assert.ok(kinds(error).includes('missing-observable-error'))
 assert.ok(!kinds(error.replace('NotBeEmpty()','Contain("invalid")')).includes('missing-observable-error'))
 const exact=error.replace('NotBeEmpty()','Be("Invalid input provided")')
 assert.ok(kinds(exact).includes('exact-error-wording'))
 assert.ok(!kinds(exact,{...task,requirements:[{quote:'Print exact error message Invalid input provided'}]}).includes('exact-error-wording'))
 const numeric=source('12').replace('var output = new StreamReader(stdOut).ReadToEnd();','var output = await process.StandardOutput.ReadToEndAsync();')
 assert.ok(kinds(numeric).includes('numeric-substring'))
})
