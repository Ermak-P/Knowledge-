import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { evaluatedFrameworks, evaluatedTestProject, bindTrxToProject, evaluatedCompileInputs, compileInputOverlap, compilerDiagnostics, scopedCompileRepair, testDiagnosticSummary, runCheck } from '../../src/dotnet/index.ts'
import { nunitDecimalCaseEdits } from '../../src/core/testing/tdd.ts'
import { publicApiFacts, compileOwner, friendAssemblyFacts, explicitApiModifierIssues, scaffoldDefaultStubIssues } from '../../src/dotnet/compiler/compile-routing.ts'
import { redRowKey } from '../../src/reprolab/red-verifier.ts'

test('no TRX keeps compiler diagnostics; only in-scope source errors permit repair',()=>{
  const text='Tests/CalculatorTests.cs(4,8): error CS0182: invalid attribute argument [Tests/Tests.csproj]\n'
  const errors=compilerDiagnostics(text,p=>p)
  assert.equal(errors.length,1);assert.equal(errors[0].code,'CS0182')
  assert.deepEqual(scopedCompileRepair(errors,['Tests/CalculatorTests.cs']),errors)
  assert.deepEqual(scopedCompileRepair(errors,['App/Program.cs']),[])
  assert.deepEqual(compilerDiagnostics(text+'error NU1301: package source unavailable',p=>p),[])
  assert.deepEqual(compilerDiagnostics('CSC : error CS0006: missing metadata',p=>p),[])
  assert.match(testDiagnosticSummary('Error: no fresh TRX results','infra_failure',undefined,1,text),/CS0182/)
  assert.match(testDiagnosticSummary('Error: no fresh TRX results','infra_failure',undefined,1,text),/exitCode=1/)
})

test('trusted check keeps actual compiler error despite noisy warnings and never repairs from truncated output',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-sdk-diagnostic-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'AppTests.csproj'),'<Project/>');writeFileSync(join(root,'Tests.cs'),'// fixture')
  const output=Array.from({length:20},(_,i)=>`AppTests.csproj : warning NU1900: Error occurred while getting package vulnerability data ${i} ${'x'.repeat(200)}`).join('\n')+'\n'+join(root,'Tests.cs')+'(2,1): error CS0182: invalid attribute'
  let truncated=false
  const ctx={shell:{resolve:x=>x,async execute(spec){assert.equal(spec.stdoutMaxBytes,256*1024);if(process.platform==='win32'){const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1];writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),'D')}return {result:async()=>({exitCode:1,timedOut:false,aborted:false,signal:null,stdout:{text:output,truncated},stderr:{text:''}})}}}}
  const fp=()=>({available:true,tree:'unchanged'}),compare=(a,b)=>a.tree===b.tree?'same':'different',signal=new AbortController().signal
  const check=()=>runCheck(ctx,{session:{}},root,{kind:'test',target:'AppTests.csproj'},fp,compare,()=>{throw Error('unexpected TRX')},signal)
  const result=await check();assert.equal(result.outcome,'unverified');assert.equal(result.classifier,'compile_failure');assert.match(result.summary,/CS0182/);assert.equal(result.compileErrors[0].path,'Tests.cs')
  truncated=true;const incomplete=await check();assert.equal(incomplete.outcome,'unverified');assert.equal(incomplete.classifier,'infra_failure');assert.match(incomplete.summary,/stdout truncated/);assert.equal(incomplete.compileErrors,undefined)
})


test('archive CS0117 is a test binding defect, not a missing public API',()=>{
  const source='namespace Calculator; public static class Calculator { public static int Run(TextReader input, TextWriter output) { throw new NotImplementedException(); } } public static class Program { public static void Main() {} }'
  const facts=publicApiFacts('Calculator/Program.cs',source)
  assert.equal(facts.length,2)
  assert.equal(facts[0].qualifiedName,'Calculator.Calculator')
  assert.deepEqual(facts[0].members,['Run'])
  const e=compilerDiagnostics("Calculator.UnitTests/CalculatorTests.cs(13,35): error CS0117: 'Calculator' does not contain a definition for 'Calculator'",p=>p)
  assert.equal(e[0].line,13);assert.equal(e[0].column,35)
  const route=compileOwner(e,facts,[{desc:'Calculator.Calculator.Run(TextReader, TextWriter)'}],()=> 'var exitCode = Calculator.Calculator.Run(reader, writer);')
  assert.equal(route.owner,'testing');assert.match(route.reason,/global::/)
  const absent=[{...e[0],message:"'Calculator' does not contain a definition for 'Missing'"}]
  assert.equal(compileOwner(absent,facts,[],()=> 'global::Calculator.Calculator.Missing();').owner,'testing')
  assert.deepEqual(compileOwner(absent,facts,[{desc:'Calculator.Calculator.Missing()'}],()=> 'global::Calculator.Calculator.Missing();').paths,['Calculator/Program.cs'])
})

test('archive CS5001 is repairable only through its unique located CS0028 in the same project',()=>{
  const file='IPM/Src/Backend/Calculator/Program.cs',project='IPM/Src/Backend/Calculator/Calculator.csproj'
  const warning=file+"(8,27): warning CS0028: 'Program.Main(string[], TextReader, TextWriter)' has the wrong signature to be an entry point ["+project+"]"
  const error="CSC : error CS5001: Program does not contain a static 'Main' method suitable for an entry point ["+project+"]"
  const parse=lines=>compilerDiagnostics(lines.join('\r\n'),p=>p)
  const rows=parse([warning,error,'Build FAILED.',warning,error])
  assert.equal(rows.length,1);assert.equal(rows[0].code,'CS5001');assert.equal(rows[0].relatedCode,'CS0028');assert.equal(rows[0].path,file);assert.equal(rows[0].line,8);assert.equal(rows[0].column,27)
  assert.deepEqual(scopedCompileRepair(rows,[file]),rows)
  assert.deepEqual(scopedCompileRepair(rows,['Other.cs']),[])
  assert.deepEqual(parse([error]),[])
  assert.deepEqual(parse([warning]),[])
  assert.deepEqual(parse([warning.replace('['+project+']','[Other.csproj]'),error]),[])
  assert.deepEqual(parse([warning,warning.replace(file,'Other.cs'),error]),[])
  assert.deepEqual(parse([warning,error,'error NU1301: unavailable']),[])
  assert.deepEqual(parse(['CSC : error CS0006: missing metadata']),[])
})

test('CS0122 archive identifies containing type accessibility and never fixes access by namespace qualification',()=>{
  const path='Calculator/Program.cs',test='Calculator.UnitTests/ProgramTests.cs',project='Calculator.UnitTests/Calculator.UnitTests.csproj'
  const source='namespace Calculator; internal class Program { public static void Main(string[] args) {} public static void Run(TextReader input, TextWriter output) { throw new NotImplementedException(); } }'
  const facts=publicApiFacts(path,source)
  assert.equal(facts[0].qualifiedName,'Calculator.Program')
  assert.equal(facts[0].access,'internal')
  assert.deepEqual(facts[0].methods,[{name:'Main',access:'public'},{name:'Run',access:'public'}])
  const requirements=[{kind:'review',target:path,desc:'public Program class exposes public static void Run(TextReader, TextWriter)'},{kind:'review',target:test,desc:'Exercise Run(TextReader, TextWriter) with valid input'}]
  const errors=[{path:test,line:32,code:'CS0122',message:"'Program' is inaccessible due to its protection level"}]
  const call=()=> 'global::Calculator.Program.Run(reader, writer);'
  assert.deepEqual(compileOwner(errors,facts,requirements,call).paths,[path])
  const frozen=requirements.map(c=>({...c,desc:c.desc.replace('public Program','internal Program')}))
  assert.equal(compileOwner(errors,facts,frozen,call).owner,'blocked')
  const member=publicApiFacts(path,source.replace('internal class','public class').replace('public static void Run','private static void Run'))
  assert.equal(member[0].methods.find(m=>m.name==='Run').access,'private')
  assert.equal(compileOwner(errors,member,requirements,call).owner,'coding')
  assert.equal(compileOwner(errors,facts,requirements,()=> 'Other.Program.Run(reader, writer);').owner,'testing')
  const wrong=[{path,source:'[assembly: InternalsVisibleTo("Other.Tests")]'}]
  assert.deepEqual(friendAssemblyFacts(wrong,'Calculator.UnitTests'),[])
  const candidates=friendAssemblyFacts([{path,source:'[assembly: System.Runtime.CompilerServices.InternalsVisibleTo("Calculator.UnitTests")]'}],'Calculator.UnitTests')
  assert.equal(candidates.length,1);assert.equal(candidates[0].kind,'attribute-candidate')
  assert.equal(compileOwner(errors,facts,requirements,call,candidates).owner,'blocked')
  assert.deepEqual(friendAssemblyFacts([{path:'Calculator/Calculator.csproj',source:'<Project><ItemGroup Condition="false"><InternalsVisibleTo Include="Calculator.UnitTests"/></ItemGroup></Project>'}],'Calculator.UnitTests'),[])
  assert.equal(friendAssemblyFacts([{path:'Calculator/Calculator.csproj',source:'<Project><ItemGroup><InternalsVisibleTo Include="Calculator.UnitTests"/></ItemGroup></Project>'}],'Calculator.UnitTests').length,1)
})


test('evaluated framework and assembly inventory blocks missing targets, foreign results and case aliases',()=>{
  const a='/workspace/Tests/bin/net8.0/Tests.dll',b='/workspace/Tests/bin/net10.0/Tests.dll'
  const project={targets:[{framework:'net8.0',source:a},{framework:'net10.0',source:b}],inputs:['Shared/Assertions.cs']}
  const row=source=>({source,name:'Case',method:'Fixture.Tests.Case',adapter:'executor://fixture',outcome:'Passed',message:''})
  const run=results=>({total:results.length,passed:results.length,failed:0,skipped:0,results,failures:[]})
  const canonical=x=>x
  assert.throws(()=>bindTrxToProject(run([row(a)]),project,canonical),/missing executed tests/)
  assert.throws(()=>bindTrxToProject(run([row(a),row('/unrelated/OtherTests.dll')]),project,canonical),/does not belong/)
  const bound=bindTrxToProject(run([row(a),row(b)]),project,canonical)
  assert.deepEqual(bound.results.map(r=>r.framework),['net8.0','net10.0'])
  assert.notEqual(redRowKey(bound.results[0]),redRowKey(bound.results[1]))
  assert.throws(()=>bindTrxToProject(run([row(a),row(a.toUpperCase()),row(b)]),project,x=>x===a.toUpperCase()?a:x),/duplicate canonical/)
  assert.throws(()=>bindTrxToProject(run([{...row(a),storage:b},row(b)]),project,canonical),/conflicting TRX storage/)
  const storage=a.toLowerCase(),rows=run([{...row(a),storage},row(b)])
  const withMissingStorage=bindTrxToProject(rows,project,x=>{if(x===storage)throw Object.assign(Error('missing'),{code:'ENOENT'});return x})
  assert.deepEqual(withMissingStorage.results,bound.results)
  const aliases=new Map(withMissingStorage.testAliases)
  assert.equal(aliases.get(storage),null)
  assert.deepEqual(bindTrxToProject(rows,project,x=>aliases.get(x)).results,bound.results)
  assert.throws(()=>bindTrxToProject(run([...rows.results,row(storage)]),project,x=>aliases.get(x)),/does not belong/)
  assert.throws(()=>bindTrxToProject(rows,project,canonical),/conflicting TRX storage/)
  assert.deepEqual(evaluatedFrameworks({Properties:{TargetFramework:'',TargetFrameworks:'net8.0;net10.0'}}),['net8.0','net10.0'])
  assert.deepEqual(evaluatedFrameworks({Properties:{TargetFramework:'',TargetFrameworks:'',TargetFrameworkVersion:'v4.7.1'}}),['legacy:v4.7.1'])
  assert.throws(()=>evaluatedFrameworks({Properties:{TargetFramework:'',TargetFrameworks:'net10.0;net10.0'}}),/ambiguous/)
})

test('actual filesystem: evaluated MSBuild Compile inputs include linked files and reject unknown or shared outputs',t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-evaluated-inputs-')));t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  mkdirSync(join(root,'Tests'));mkdirSync(join(root,'Shared'))
  for(const p of ['Tests/Tests.csproj','Tests/Tests.cs','Shared/Assertions.cs','a.dll','b.dll'])writeFileSync(join(root,p),'fixture')
  const project='Tests/Tests.csproj',inputs=['Shared/Assertions.cs','Tests/Tests.cs']
  const doc=(framework,binary)=>({Properties:{TargetFramework:framework,TargetPath:join(root,binary),IsTestProject:'True',MSBuildProjectFullPath:join(root,project)},Items:{Compile:inputs.map(p=>({FullPath:join(root,p)})),EmbeddedResource:[],AdditionalFiles:[],AnalyzerConfigFiles:[]}})
  const frameworks=['net8.0','net10.0']
  const good=evaluatedTestProject(root,frameworks,[doc(frameworks[0],'a.dll'),doc(frameworks[1],'b.dll')],undefined,project)
  assert.deepEqual(good.inputs,inputs)
  assert.equal(good.targets.length,2)
  assert.throws(()=>evaluatedTestProject(root,frameworks,[doc(frameworks[0],'a.dll'),doc(frameworks[1],'a.dll')]),/shared test assembly/)
  const unknown=doc(frameworks[0],'a.dll')
  unknown.Items.Compile.push({FullPath:join(root,'missing.cs')})
  assert.throws(()=>evaluatedTestProject(root,[frameworks[0]],[unknown]))
  const unrelated=doc(frameworks[0],'a.dll');unrelated.Properties.MSBuildProjectFullPath=join(root,'Shared','Assertions.cs')
  assert.throws(()=>evaluatedTestProject(root,[frameworks[0]],[unrelated],undefined,project),/another project/)
})

test('explicit static API contract in a file or review criterion detects instance substitution',()=>{
  const path='Calculator.cs',task={criteria:[{id:'api',kind:'file',target:path,desc:'Calculator.cs declares public static int Run(TextReader, TextWriter)'}]}
  const actual=publicApiFacts(path,'namespace Calculator; public class Calculator { public int Run(TextReader input, TextWriter output) => 0; }',true)
  assert.equal(explicitApiModifierIssues(task,actual).length,1)
  assert.equal(explicitApiModifierIssues(task,actual)[0].actual,'public instance')
  const correct=publicApiFacts(path,'namespace Calculator; public class Calculator { public static int Run(TextReader input, TextWriter output) => 0; }',true)
  assert.deepEqual(explicitApiModifierIssues(task,correct),[])
  const overloaded=publicApiFacts(path,'namespace Calculator; public class Calculator { public static int Run(TextReader input, TextWriter output) => 0; public int Run(string value) => 0; }',true)
  assert.deepEqual(explicitApiModifierIssues(task,overloaded),[])
})

test('new scaffold default success values cannot accidentally satisfy RED',()=>{
  const path='Calculator.cs'
  const task={criteria:[{kind:'review',target:path,desc:'public static decimal Calculate(decimal left, decimal right, char op); public static int Run(TextReader input, TextWriter output); public static int Main(string[] args)'}]}
  const source='public class Calculator { public static decimal Calculate(decimal left, decimal right, char op) { return 0m; } public static int Run(TextReader input, TextWriter output) => 0; public static int Main(string[] args) => Run(Console.In, Console.Out); public static int Unrelated() => 0; }'
  assert.deepEqual(scaffoldDefaultStubIssues(task,[{path,source}]).map(x=>x.member),['Calculate','Run'])
  const fixed=source.replace('return 0m;','throw new System.NotImplementedException();').replace('=> 0;','=> throw new System.NotImplementedException();')
  assert.deepEqual(scaffoldDefaultStubIssues(task,[{path,source:fixed}]),[])
  assert.deepEqual(scaffoldDefaultStubIssues({criteria:[]},[{path,source}]),[])
})
test('project facts use the supervised evaluator and refuse fallback on workspace drift',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-project-facts-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  execFileSync('git',['init','-q'],{cwd:root})
  writeFileSync(join(root,'App.csproj'),'<Project/>')
  const policy={mode:'danger-full-access'},session={},agent={session}
  let version=1,mode='success',calls=0
  const controller=new AbortController()
  const fp=()=>({available:true,tree:'v'+version})
  const ctx={sandboxPolicy:{resolve:()=>policy,registerWritableRoot(){throw Error('full access must not register grants')}},shell:{sandboxMode:'workspace-write',resolve:spec=>spec,async execute(spec){
    assert.equal(spec.sandboxPolicy,policy)
    assert.match(spec.command,/-getItem:ProjectReference,PackageReference/)
    assert.doesNotMatch(spec.command,/dotnet build|--logger trx/)
    calls++
    if(mode==='reject')throw Error('raw-secret shell rejection')
    if(mode==='abort')controller.abort()
    if(process.platform==='win32'){
      const control=spec.command.match(/& "[^"]+" "([^"]+)" \$PID/)[1]
      writeFileSync(join(control,'armed'),'A');writeFileSync(join(control,'done'),mode==='job-failed'?'E':'D')
    }
    if(mode==='race')version++
    const doc={Properties:{TargetFramework:'net10.0',TargetFrameworks:'',TargetFrameworkVersion:'v10.0',MSBuildProjectFullPath:join(root,'App.csproj'),OutputType:'Exe',IsTestProject:'false',ImplicitUsings:'enable',Nullable:'enable',LangVersion:'latest'},Items:{ProjectReference:[],PackageReference:[]}}
    return {result:async()=>({exitCode:['success','invalid-json'].includes(mode)?0:1,timedOut:mode==='timeout',aborted:false,signal:null,jobFailure:mode==='job-failed',stdout:{text:mode==='success'?JSON.stringify(doc):mode==='invalid-json'?'raw-secret Welcome to .NET\n'+JSON.stringify(doc):''},stderr:{text:mode==='success'?'':'SDK unavailable: raw-secret'}})}
  }}}
  const check=()=>runCheck(ctx,agent,root,{kind:'project-facts',target:'App.csproj'},fp,(a,b)=>a.tree===b.tree?'same':'different',()=>{throw Error('TRX not used')},controller.signal)
  const pass=await check();assert.equal(pass.outcome,'pass',pass.summary);assert.equal(pass.facts.variants[0].framework,'net10.0')
  mode='invalid-json';const invalid=await check();assert.equal(invalid.outcome,'unverified');assert.match(invalid.summary,/MSBUILD_JSON_INVALID/);assert.match(invalid.summary,/"firstRunBanner":true/);assert.doesNotMatch(JSON.stringify(invalid),/raw-secret/)
  mode='unsupported';const unavailable=await check();assert.equal(unavailable.advisoryFallbackSafe,true,unavailable.summary)
  assert.doesNotMatch(JSON.stringify(unavailable),/raw-secret/)
  mode='race';const race=await check();assert.equal(race.workspaceChanged,true,race.summary);assert.equal(race.advisoryFallbackSafe,undefined)
  for(mode of ['timeout','job-failed','reject','abort']){
    const blocked=await check()
    assert.equal(blocked.outcome,'unverified',mode)
    assert.equal(blocked.advisoryFallbackSafe,undefined,mode)
    assert.doesNotMatch(JSON.stringify(blocked),/raw-secret/)
  }
  assert.equal(calls,8)
})


test('large located compiler diagnostic inventories are complete before scope authorization',()=>{
  const source='Tests/Parameterized.cs'
  const rows=Array.from({length:1000},(_,i)=>source+'('+(i+1)+',15): error CS0182: An attribute argument must be a constant expression [Tests/T.csproj]')
  for(const n of [30,31,63,1000]){
    const text=rows.slice(0,n).join('\r\n')
    const parsed=compilerDiagnostics(text+'\r\n'+text,p=>p)
    assert.equal(parsed.length,n)
    assert.equal(scopedCompileRepair(parsed,[source]).length,n)
    assert.equal(scopedCompileRepair(compilerDiagnostics(text+'\nApp/Outside.cs(2,3): error CS0103: unknown name',p=>p),[source]).length,0)
    assert.deepEqual(compilerDiagnostics(text+'\nerror NU1301: source unavailable',p=>p),[])
  }
})

test('compiler-located NUnit decimal attribute recovery preserves exact rows and unaffected test methods',()=>{
  const source=[
    'using NUnit.Framework;',
    'class Tests {',
    '    [TestCase(2.5m, 3.5m, 6.0m)]',
    '    [TestCase(1m, 3m, 0.3333333333333333333333333333m)]',
    '    public void Value(decimal a, decimal b, decimal expected) {}',
    '    [TestCase(null)]',
    '    public void Null(string value) {}',
    '}'
  ].join('\r\n')
  const error={code:'CS0182',line:4}
  const edits=nunitDecimalCaseEdits(source,[error])
  assert.equal(edits.length,1)
  assert.equal(edits[0].caseCount,2)
  assert.match(edits[0].after,/TestCaseSource\(nameof\(HarnessCases_Value\)\)/)
  assert.match(edits[0].after,/new TestCaseData\(1m, 3m, 0\.3333333333333333333333333333m\)/)
  const changed=source.replace(edits[0].before,()=>edits[0].after)
  assert.ok(changed.includes('public void Value(decimal a, decimal b, decimal expected) {}'))
  assert.ok(changed.includes('[TestCase(null)]'))
  assert.ok(changed.includes('\r\n'))
  assert.equal(nunitDecimalCaseEdits(source,[{code:'CS0246',line:4}]).length,0)
  assert.equal(nunitDecimalCaseEdits(source.replace('6.0m)','6.0m, TestName = "named")'),[error]).length,0)
  assert.equal(nunitDecimalCaseEdits(source.replace('using NUnit.Framework;','using Xunit;'),[error]).length,0)
  assert.equal(nunitDecimalCaseEdits(source.replace('    [TestCase(2.5m','    [Category("unit")]\r\n    [TestCase(2.5m'),[{...error,line:5}]).length,0)
})

test('evaluated Compile inventory rejects shared source and validates project identity',()=>{
  const canonical=p=>p.toLowerCase()
  const doc=(project,paths)=>({Properties:{MSBuildProjectFullPath:project,TargetFramework:'net10.0'},Items:{Compile:paths.map(FullPath=>({FullPath}))}})
  const app=evaluatedCompileInputs(['net10.0'],[doc('App.csproj',['App.cs','Tests.cs'])],'App.csproj',canonical)
  const tests=evaluatedCompileInputs(['net10.0'],[doc('Tests.csproj',['tests.cs'])],'Tests.csproj',canonical)
  assert.deepEqual(compileInputOverlap(tests,app),['tests.cs'])
  assert.deepEqual(compileInputOverlap(['other.cs'],app),[])
  assert.throws(()=>evaluatedCompileInputs(['net10.0'],[doc('wrong.csproj',[])],'App.csproj',canonical),/identity/)
  assert.throws(()=>evaluatedCompileInputs(['net10.0'],[{Properties:{MSBuildProjectFullPath:'App.csproj',TargetFramework:'net10.0'},Items:{}}],'App.csproj',canonical),/missing evaluated Compile/)
})
