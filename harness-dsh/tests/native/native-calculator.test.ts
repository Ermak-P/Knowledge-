import { copyOfflineDotnetFixture } from '../fixtures/offline-dotnet.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as xml from 'fast-xml-parser'
import { createTrxParser, summarizeTrx } from '../../src/dotnet/index.ts'
import { nunitVersions } from '../fixtures/nunit-offline.ts'
import {Script,mountRuntime,pass,output,planningSteps,scopeSelection} from '../fixtures/native-runtime.ts'

for(const scaffoldBroken of [false,true])test('qualification: greenfield multi-class Calculator, mixed TRX identities, plan correction and full lifecycle'+(scaffoldBroken?' with scaffold compile repair':''), {timeout:600000,skip:process.env.DSH_DOTNET_ACCEPTANCE!=='1'},async t=>{
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'dsh-qualify-calculator-')))
  const root=join(tmp,'workspace'),evidence=process.env.DSH_QUALIFICATION_EVIDENCE?mkdtempSync(join(process.env.DSH_QUALIFICATION_EVIDENCE,'calculator-')):join(tmp,'evidence')
  mkdirSync(root);if(!process.env.DSH_QUALIFICATION_EVIDENCE)mkdirSync(evidence)
  copyOfflineDotnetFixture(root)
  // New projects do not have committed lock files yet. Disable locked restore
  // only in this disposable fixture; the offline feed and pinned versions remain.
  const props=join(root,'Directory.Build.props')
  writeFileSync(props,readFileSync(props,'utf8').replace('<RestoreLockedMode>true</RestoreLockedMode>','<RestoreLockedMode>false</RestoreLockedMode>').replace('<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>','<RestorePackagesWithLockFile>false</RestorePackagesWithLockFile>'))
  execFileSync('git',['init','-q'],{cwd:root})
  const ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(tmp,{recursive:true,force:true})}})
  const harness=await mountRuntime(ctx,tmp)
  const app='Calculator/Calculator.csproj',source='Calculator/Program.cs',engine='Calculator/Engine.cs',project='CalculatorTests/CalculatorTests.csproj',testSource='CalculatorTests/CalculatorTests.cs'
  mkdirSync(join(root,'Calculator'));mkdirSync(join(root,'CalculatorTests'))
  const testPackages=Object.entries(nunitVersions).map(([name,version])=>'<PackageReference Include="'+name+'" Version="['+version+']" />').join('')
  const fixtureProject='<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><ProjectReference Include="../Calculator/Calculator.csproj" />'+testPackages+'</ItemGroup></Project>'
  const appXml='<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType></PropertyGroup></Project>'
  const stub='namespace Qualification; public static class Program { public static int Main(string[] args) => Run(System.Console.In, System.Console.Out); public static int Run(System.IO.TextReader input, System.IO.TextWriter output) => throw new System.NotImplementedException(); }'
  const implementation='namespace Qualification; public static class Program { public static int Main(string[] args) => Run(System.Console.In, System.Console.Out); public static int Run(System.IO.TextReader input, System.IO.TextWriter output) { var a=input.ReadLine(); var op=input.ReadLine(); var b=input.ReadLine(); if(!decimal.TryParse(a,System.Globalization.NumberStyles.Number,System.Globalization.CultureInfo.InvariantCulture,out var left)||!decimal.TryParse(b,System.Globalization.NumberStyles.Number,System.Globalization.CultureInfo.InvariantCulture,out var right)){output.WriteLine("Invalid number");return 1;} if(op=="/"&&right==0){output.WriteLine("Division by zero");return 1;} decimal result; try {result=op switch {"+"=>Engine.Add(left,right),"-"=>left-right,"*"=>left*right,"/"=>left/right,_=>throw new System.ArgumentException()};} catch(System.ArgumentException){output.WriteLine("Unsupported operation");return 1;} output.WriteLine(result.ToString(System.Globalization.CultureInfo.InvariantCulture)); return 0; } }'
  const engineStub='namespace Qualification; public static class Engine { public static decimal Add(decimal left, decimal right) => throw new System.NotImplementedException(); }'
  const engineImpl='namespace Qualification; public static class Engine { public static decimal Add(decimal left, decimal right) => left + right; }'
  const tests=[
    'using NUnit.Framework; using System.IO; namespace Qualification.Tests;',
    'public class CalculatorTests {',
    '[TestCase("2","+","3","5")] [TestCase("5","-","2","3")] [TestCase("3","*","4","12")] [TestCase("8","/","2","4")]',
    'public void Operations(string left,string op,string right,string expected) { var writer=new StringWriter(); Assert.That(global::Qualification.Program.Run(new StringReader(left+"\\n"+op+"\\n"+right+"\\n"),writer), Is.Zero); Assert.That(writer.ToString().Trim(), Is.EqualTo(expected)); }',
    '[Test] public void EngineAdds() { Assert.That(global::Qualification.Engine.Add(2m,3m), Is.EqualTo(5m)); }',
    '[Test] public void InvalidInput() { var writer=new StringWriter(); Assert.That(global::Qualification.Program.Run(new StringReader("abc\\n+\\n2\\n"),writer), Is.EqualTo(1)); Assert.That(writer.ToString().Trim(), Is.EqualTo("Invalid number")); }',
    '[Test] public void DivisionByZero() { var writer=new StringWriter(); Assert.That(global::Qualification.Program.Run(new StringReader("1\\n/\\n0\\n"),writer), Is.EqualTo(1)); Assert.That(writer.ToString().Trim(), Is.EqualTo("Division by zero")); }',
    '[Test] public void UnsupportedOperation() { var writer=new StringWriter(); Assert.That(global::Qualification.Program.Run(new StringReader("1\\n?\\n2\\n"),writer), Is.EqualTo(1)); Assert.That(writer.ToString().Trim(), Is.EqualTo("Unsupported operation")); }','}'
  ].join('\n')
  const quotes=['Create a console calculator','+, -, *, /','error messages for bad input','unsupported operator','division by zero']
  const requirements=quotes.map((quote,i)=>({quote,expected:quote,kind:i===0?'structural':'behavior'}))
  const plan={objective:'Create a C# console calculator',requirements,codingFiles:[app,source,engine],testRoots:['CalculatorTests'],sharedFiles:[],
    context:'public static int Main(string[] args) delegates to public static int Qualification.Program.Run(TextReader input, TextWriter output)\npublic static decimal Qualification.Engine.Add(decimal left, decimal right)\nDirectly test Qualification.Program.Run(TextReader, TextWriter) for all four operations and specified errors'}
  const bad={...plan,context:plan.context.replace('Main(string[] args)','Main(string[] args, TextReader input, TextWriter output)')}
  const scopes=[scopeSelection([project,testSource],project,[app],'nunit')]
  const write=(file_path,content)=>['write',{file_path,content}]
  const read=file_path=>['read',{file_path}]
  const check=criterion_id=>['harness_run_check',{criterion_id}]
  const script=new Script([
    ['harness_run',{}],...planningSteps([bad],scopes),output({verdict:'rework',detail:'The proposed executable Main signature is invalid. Separate the testable helper.'}),...planningSteps([plan],scopes),
    output(pass),
    write(app,appXml),write(source,scaffoldBroken?stub.replace('Run(System.Console.In, System.Console.Out);','"invalid";'):stub),write(engine,engineStub),check('build'),
    ...scaffoldBroken?[read(source),write(source,stub),check('build')]:[],output(pass),
    write(project,fixtureProject),write(testSource,tests),check('build'),check('test'),output(pass),
    // Independent read-only test review follows actual RED, before Coding.
    read(source),read(engine),read(testSource),output(pass),
    read(source),read(engine),write(source,implementation),write(engine,engineImpl),check('build'),check('test'),output(pass),
    read(source),read(engine),output({verdict:'pass',detail:'Program owns console interaction and Engine owns addition. The assigned sources are already small and cohesive.'}),
    read(app),read(source),read(engine),read(testSource),output(pass),
    // Final Reviewing must inspect all changed planned files, including both new projects.
    read(app),read(project),read(source),read(engine),read(testSource),output({...pass,issues:[]})
  ])
  ctx.llm.registerAdapter(['script'],script)
  const results=[],registrations=[],testChecks=[],failedBuilds=[]
  ctx.on('tools/result',(exec,result)=>{
    if(exec.name==='harness_run')results.push(result)
    if(exec.name==='harness_register_testing_scope')registrations.push({id:String(exec.agent.id),result})
    if(exec.name==='harness_run_check'&&exec.arguments?.criterion_id==='test')testChecks.push(String(exec.agent.id))
    if(exec.name==='harness_run_check'&&exec.arguments?.criterion_id==='build'&&typeof result.value==='string'){
      const run=JSON.parse(result.value)
      if(run.outcome==='fail')failedBuilds.push(run)
    }
  })
  await ctx.plugin(Loader)
  await ctx.loader.create({name:new URL('../../src/engineering.ts',import.meta.url).href,config:{workspace:root,checkEvidenceDirectory:evidence,fingerprintStrategy:process.env.DSH_FINGERPRINT_STRATEGY??'auto',presets:{planning:null,coding:null,testing:null,refactoring:null,verification:null,reviewing:null}}})
  await ctx.loader.await()
  const parent=await harness.create('calculator-qualification-root',{provider:'script',model:'script'},{cwd:root})
  parent.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text:'Create a console calculator with +, -, *, / and error messages for bad input, unsupported operator and division by zero.'}]}))
  await parent.whenIdle()
  assert.equal(results.length,1)
  assert.equal(results[0].isError,false,JSON.stringify(results[0]))
  const result=JSON.parse(results[0].value)
  assert.equal(result.status,'completed',JSON.stringify(result))
  assert.equal(result.planningMetrics.corrections,1)
  assert.equal(registrations.length,1)
  assert.equal(registrations[0].result.isError,false)
  assert.ok(testChecks.includes(registrations[0].id),'same Testing activation registers scope and runs RED')
  assert.ok(testChecks.some(id=>id!==registrations[0].id),'Coding runs its own GREEN test check')
  assert.equal(failedBuilds.some(run=>run.compileErrors?.some(error=>error.code==='CS0029'&&error.path===source)),scaffoldBroken,'expected exact scaffold compiler diagnostic')
  assert.deepEqual(result.tasks,[{id:'task-1',attempts:1,tdd:true,redVerified:true,currentRedVerified:true,refactoring:'no-change',verification:'pass',review:'pass'}])
  assert.equal(script.steps.length,0)
  assert.equal(readFileSync(join(root,source),'utf8'),implementation)
  assert.equal(readFileSync(join(root,engine),'utf8'),engineImpl)
  assert.equal(readFileSync(join(root,testSource),'utf8'),tests)
  const parse=createTrxParser(xml)
  const runs=readdirSync(evidence).map(run=>join(evidence,run))
  const checks=runs.flatMap(run=>readdirSync(run).filter(check=>/^\d{4}$/.test(check)).map(check=>join(run,check)))
  const evidenceFor=phase=>{
    for(const folder of checks){
      const manifest=JSON.parse(readFileSync(join(folder,'manifest.json'),'utf8'))
      const entries=manifest.entries.filter(e=>e.name.endsWith('.trx'))
      if(manifest.criterion.target===project&&manifest.phase===phase&&entries.length)return summarizeTrx(entries.map(e=>parse(readFileSync(join(folder,e.name),'utf8'))),{requireIdentity:true})
    }
    assert.fail('missing raw Calculator '+phase+' evidence')
  }
  const red=evidenceFor('test_failure'),green=evidenceFor('test_pass')
  assert.deepEqual([red.total,red.failed,red.skipped,green.total,green.passed,green.skipped],[8,8,0,8,8,0])
  const identities=run=>run.results.map(row=>JSON.stringify([row.method,row.name])).sort()
  assert.deepEqual(identities(red),identities(green))
  assert.ok(runs.some(run=>readdirSync(run).some(file=>/^red-contract-\d+\.json$/.test(file)&&JSON.parse(readFileSync(join(run,file),'utf8')).result.valid)),'missing independently verified RED contract')
})
