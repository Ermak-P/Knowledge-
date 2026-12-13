import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
import assert from 'node:assert/strict'

export function mockTestBinary(root){
  const source=join(root,'Fixture.Tests.dll')
  writeFileSync(source,'fixture assembly placeholder')
  return source
}
export function mockProjectEvaluation(spec,root){
  if(!spec.command.includes('-getProperty:'))return null
  assert.match(spec.command,/\bmsbuild\b/)
  if(process.platform==='win32'){
    const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1]
    writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),'D')
  }
  const doc={Properties:{TargetFramework:'net10.0',TargetFrameworks:'',TargetFrameworkVersion:'v10.0',TargetPath:join(root,'Fixture.Tests.dll'),IsTestProject:'true',MSBuildProjectFullPath:join(root,'AppTests.csproj')},Items:{Compile:[],EmbeddedResource:[],AdditionalFiles:[],AnalyzerConfigFiles:[]}}
  return {result:async()=>({exitCode:0,timedOut:false,aborted:false,signal:null,stdout:{text:JSON.stringify(doc)},stderr:{text:''}})}
}
