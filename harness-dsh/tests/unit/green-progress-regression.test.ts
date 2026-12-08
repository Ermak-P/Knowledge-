import assert from 'node:assert/strict'
import {test} from 'node:test'
import {literalProjectReferences,projectReferenceIssues} from '../../src/dotnet/discovery/project-facts.ts'
import {inspectTestSource} from '../../src/core/testing/test-quality.ts'
import {createTestingCheckProgress} from '../../src/core/testing/testing-author-policy.ts'
test('literal missing ProjectReference returns verified relative candidate before compilation',()=>{
 const project='Src/Tools/App.Tests/App.Tests.csproj',target='Src/Tools/App/App.csproj'
 const xml='<Project><ItemGroup><ProjectReference Include="..\\Tools\\App\\App.csproj" /></ItemGroup></Project>'
 const issues=projectReferenceIssues(project,xml,p=>p===target,[target])
 assert.equal(issues.length,1);assert.match(issues[0].detail,/verified candidate Include="..\\App\\App.csproj"/)
 assert.deepEqual(projectReferenceIssues(project,xml.replace('..\\Tools\\','..\\'),p=>p===target,[target]),[])
 assert.deepEqual(literalProjectReferences(project,'<Project><ItemGroup Condition="false"><ProjectReference Include="Missing.csproj"/></ItemGroup></Project>'),[])
})
test('changed GREEN failure permits real progress; identical failures are bounded',()=>{
 const p=createTestingCheckProgress(),v={kind:'test',outcome:'fail',classifier:'test_failure'}
 assert.equal(p.after('test','a',v,[{name:'one',cause:'green-failure:1'}],false),null)
 assert.equal(p.after('test','b',v,[{name:'two',cause:'green-failure:2'}],false),null)
 assert.equal(p.after('test','c',v,[{name:'two',cause:'green-failure:2'}],false),null)
 assert.match(p.after('test','d',v,[{name:'two',cause:'green-failure:2'}],false),/Repeated identical/)
 assert.equal(p.before('test','a',false).classifier,'unchanged_test_inputs')
})

test('console oracle must not require an uncontracted numeric-only line',()=>{
 const source="using NUnit.Framework;\n[Test]\npublic void ReportsResult(){\n Console.SetIn(new StringReader(\"1.5\\n-2\\n+\\n\"));\n var output = new StringWriter(); Console.SetOut(output);\n int exitCode = App.Main(Array.Empty<string>()); exitCode.Should().Be(0);\n decimal actual = output.ToString().Split('\\n', StringSplitOptions.RemoveEmptyEntries)\n .Select(line => line.Trim())\n .Select(line => decimal.TryParse(line, NumberStyles.Number, CultureInfo.InvariantCulture, out decimal value) ? value : decimal.MinValue)\n .Single(value => value != decimal.MinValue);\n actual.Should().Be(-0.5m); }"
 const inspect=(s,objective)=>inspectTestSource('Tests.cs',s,{testFramework:'nunit',objective}).filter(i=>i.kind==='overconstrained-console-parser')
 assert.equal(inspect(source,'Print the correct result').length,1)
 assert.deepEqual(inspect(source,'Print the result on a separate line.'),[])
 assert.deepEqual(inspect(source.replace('Console.SetOut(output);',''), 'Parse numeric records from a file'),[])
})
