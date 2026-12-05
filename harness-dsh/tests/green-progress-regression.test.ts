import assert from 'node:assert/strict'
import {test} from 'node:test'
import {literalProjectReferences,projectReferenceIssues} from '../src/project-facts.ts'
import {createTestingCheckProgress} from '../src/testing-author-policy.ts'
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
