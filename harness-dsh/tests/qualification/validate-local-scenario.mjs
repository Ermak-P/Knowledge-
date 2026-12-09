import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import * as xml from 'fast-xml-parser'
import { createTrxParser, summarizeTrx } from '../../src/dotnet/index.ts'
import { runQualificationProcess } from './qualification-process.mjs'

const scenarios={
  Calculator:[
    ['10|+|5',0,15],['-2.5|+|0.25',0,-2.25],['4|-|9',0,-5],['-4|*|2.5',0,-10],['5|/|2',0,2.5],
    ['5|/|0',1,/division by zero/i],['abc|+|5',1,/invalid input/i],['3|%|2',1,/invalid input/i],['2|+',1,/invalid input/i]
  ],
  Orders:[
    [' widget |10.00|3',0,{name:'widget',unitPrice:10,quantity:3,total:27}],
    ['widget|10|2',0,{name:'widget',unitPrice:10,quantity:2,total:20}],
    ['widget|1.25|4',0,{name:'widget',unitPrice:1.25,quantity:4,total:4.5}],
    ['widget|1000|1',0,{name:'widget',unitPrice:1000,quantity:1,total:1000}],
    ['widget|1000.01|1',1,/invalid order/i],['|10|2',1,/invalid order/i],['widget|0|2',1,/invalid order/i],
    ['widget|10|-1',1,/invalid order/i],['widget|foo|3',1,/invalid order/i],['widget|2|3|extra',1,/invalid order/i]
  ]
}
const [scenario,workspace,output,project,...testProjects]=process.argv.slice(2)
assert(Object.hasOwn(scenarios,scenario)&&workspace&&output&&project&&testProjects.length,
  'Usage: node tests/qualification/validate-local-scenario.mjs Calculator|Orders WORKSPACE DIAGNOSTICS APP.csproj TEST.csproj [...]')
const root=realpathSync.native(workspace),destination=realpathSync.native(output)
const withinRoot=path=>{
  const local=relative(root,path)
  return !isAbsolute(local)&&local!=='..'&&!local.startsWith('..'+sep)
}
assert(statSync(root).isDirectory()&&statSync(destination).isDirectory()&&!withinRoot(destination),'Diagnostics must be outside the disposable workspace')
const inTreeProject=path=>{
  const file=realpathSync.native(resolve(root,path))
  assert(withinRoot(file)&&/\.csproj$/i.test(file)&&statSync(file).isFile(),'Expected an in-workspace C# project: '+path)
  return file
}
const app=inTreeProject(project),tests=[...new Set(testProjects.map(inTreeProject))]
assert(!tests.includes(app),'Supply a test project distinct from the application')
const artifacts=mkdtempSync(join(destination,scenario+'-validation-'))
const report={scenario,project:relative(root,app),status:'BLOCKED',checks:[]}
const env={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',MSBUILDDISABLENODEREUSE:'1',DOTNET_CLI_UI_LANGUAGE:'en-US'}
function run(name,args,input){
  const start=performance.now()
  const result=runQualificationProcess('dotnet',args,{cwd:root,env,input,encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024,windowsHide:true})
  const diagnostic={name,exitCode:result.status,elapsedMs:Math.round(performance.now()-start),...(result.controlDirectory?{controlDirectory:result.controlDirectory}:{})}
  report.checks.push(diagnostic)
  writeFileSync(join(artifacts,name+'.stdout.log'),result.stdout??'')
  writeFileSync(join(artifacts,name+'.stderr.log'),result.stderr??'')
  if(result.error||result.cleanupUnverified)throw Error(name+': '+String(result.error??'process cleanup unconfirmed'))
  return result
}

try{
  assert.equal(run('build',['build',app,'--nologo']).status,0,'Application build failed')
  const parse=createTrxParser(xml)
  tests.forEach((path,index)=>{
    const results=join(artifacts,'trx-'+(index+1));mkdirSync(results)
    assert.equal(run('tests-'+(index+1),['test',path,'--nologo','--results-directory',results,'--logger','trx']).status,0,'Test execution failed: '+relative(root,path))
    const {total,passed}=summarizeTrx(readdirSync(results).filter(file=>file.endsWith('.trx')).map(file=>parse(readFileSync(join(results,file),'utf8'))),{requireIdentity:true})
    assert(total>0&&passed===total,'Expected executed passing tests for '+relative(root,path))
    report.checks.at(-1).passedTests=passed
  })
  scenarios[scenario].forEach(([input,exit,expected],index)=>{
    const label='cli-'+(index+1),result=run(label,['run','--no-build','--project',app],input+'\n')
    assert.equal(result.status,exit,label+' unexpected exit for '+input)
    if(expected instanceof RegExp)assert.match(result.stdout+'\n'+result.stderr,expected,label+' missing error diagnostic')
    else if(typeof expected==='number'){
      const actual=result.stdout.trim()
      assert.match(actual,/^-?\d+(?:\.\d+)?$/,label+' must print one decimal number')
      assert.equal(Number(actual),expected,label+' incorrect calculation')
    }else assert.deepEqual(JSON.parse(result.stdout),expected,label+' incorrect order JSON')
  })
  report.status='PASS'
}catch(error){report.reason=error.message;process.exitCode=1}
finally{
  writeFileSync(join(artifacts,'validation.json'),JSON.stringify(report,null,2))
  console.log(JSON.stringify({artifacts,...report},null,2))
}
