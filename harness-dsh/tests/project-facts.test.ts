import assert from 'node:assert/strict'
import {test} from 'node:test'
import {selectProjectFactPaths,projectFactsFromEvaluation} from '../src/project-facts.ts'

test('project facts are bounded and use existing relevant projects only',()=>{
 const paths=['Src/Backend/Alpha.csproj','Src/Tools/Example/Example.csproj','Src/Tools/Example.Tests/Example.Tests.csproj']
 assert.deepEqual(selectProjectFactPaths('Create a new console application',paths,[paths[2]]),paths.slice(1))
 assert.deepEqual(selectProjectFactPaths('Fix Alpha',paths,[paths[2]]),[paths[0]])
 assert.deepEqual(selectProjectFactPaths('Unrelated request',paths,[paths[2]]),[])
})
const doc=(framework)=>({Properties:{MSBuildProjectFullPath:'/repo/Tests/T.csproj',TargetFramework:framework,OutputType:'Library',IsTestProject:'true',ImplicitUsings:'enable',Nullable:'enable',RestoreSources:'secret-url'},Items:{ProjectReference:[{FullPath:'/repo/App/App.csproj'},{FullPath:'/external/X.csproj'}],PackageReference:[{Identity:'NUnit',Version:'4.2.0',PrivateAssets:'secret'},{Identity:'Microsoft.NET.Test.Sdk'},{Identity:'X',Version:'https://secret.invalid'}]}})
const normalize=p=>{if(!p.startsWith('/repo/'))throw Error('external');return p.slice(6)}
test('facts retain inner framework identity and only selected safe properties/items',()=>{
 const r=projectFactsFromEvaluation('Tests/T.csproj',['net8.0','net10.0'],[doc('net8.0'),doc('net10.0')],normalize)
 assert.equal(r.variants.length,2)
 assert.deepEqual(r.variants[1].testFrameworks,['nunit'])
 assert.deepEqual(r.variants[0].references,['App/App.csproj'])
 assert.equal(r.variants[0].externalReferences,1)
 assert.doesNotMatch(JSON.stringify(r),/secret|\/external|PrivateAssets/)
 assert.throws(()=>projectFactsFromEvaluation('Other.csproj',['net8.0'],[doc('net8.0')],normalize),/identity/)
 assert.throws(()=>projectFactsFromEvaluation('Tests/T.csproj',['net10.0'],[doc('net8.0')],normalize),/identity/)
})
