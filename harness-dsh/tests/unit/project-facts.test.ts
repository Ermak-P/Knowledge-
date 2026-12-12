import assert from 'node:assert/strict'
import {test} from 'node:test'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,writeFileSync,realpathSync,rmSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createExecutionContractQualification,initializeProjectFacts} from '../../src/core/orchestration/project-discovery-service.ts'
import {createProjectFactPathNormalizer} from '../../src/dotnet/discovery/project-fact-paths.ts'
import {selectProjectFactPaths,projectFactsFromEvaluation,applyKnownProjectFacts,nearestProjectControls,existingTestFactTargets,verifiedTestIdentity,needsTestIdentityRestore,testIdentityDiagnostic} from '../../src/dotnet/discovery/project-facts.ts'

test('project facts are bounded and use existing relevant projects only',()=>{
 const paths=['Src/Backend/Alpha.csproj','Src/Tools/Example/Example.csproj','Src/Tools/Example.Tests/Example.Tests.csproj']
 assert.deepEqual(selectProjectFactPaths('Create a new console application',paths,[paths[2]]),paths.slice(1))
 assert.deepEqual(selectProjectFactPaths('Fix Alpha',paths,[paths[2]]),[paths[0]])
 assert.deepEqual(selectProjectFactPaths('Unrelated request',paths,[paths[2]]),[])
})
const doc=(framework)=>({Properties:{MSBuildProjectFullPath:'/repo/Tests/T.csproj',TargetFramework:framework,OutputType:'Library',IsTestProject:'true',ImplicitUsings:'enable',Nullable:'enable',LangVersion:'secret-token',RestoreSources:'secret-url'},Items:{ProjectReference:[{FullPath:'/repo/App/App.csproj'},{FullPath:'/external/X.csproj'}],PackageReference:[{Identity:'NUnit',Version:'4.2.0',PrivateAssets:'secret'},{Identity:'Microsoft.NET.Test.Sdk'},{Identity:'X',Version:'https://secret.invalid'}]}})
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

test('known unchanged test project supplies framework without altering original plan or new projects',()=>{
 const fact=projectFactsFromEvaluation('Tests/T.csproj',['net8.0'],[doc('net8.0')],normalize)
 const task={id:'a',objective:'change behavior',testFiles:['Tests/A.cs'],criteria:[{kind:'test',target:'Tests/T.csproj'}]},raw={tasks:[task]}
 assert.equal(applyKnownProjectFacts(raw,[fact]).tasks[0].testFramework,'nunit')
 assert.equal(task.testFramework,undefined)
 assert.throws(()=>applyKnownProjectFacts({tasks:[{...task,testFramework:'mstest'}]},[fact]),/evaluates to nunit/)
 const newProject={...task,criteria:[{kind:'test',target:'New/New.Tests.csproj'}]}
 assert.deepEqual(applyKnownProjectFacts({tasks:[newProject]},[fact]).tasks[0],newProject)
 const explicitProjectChange={...task,testFramework:'mstest',testFiles:['Tests/A.cs','Tests/T.csproj']}
 assert.deepEqual(applyKnownProjectFacts({tasks:[explicitProjectChange]},[fact]).tasks[0],explicitProjectChange)
})

test('nearest controls for new projects reuse only relevant ancestor catalogues',()=>{
 const known=new Set(['Directory.Build.props','Directory.Packages.props','Src/Tests/Directory.Packages.props','Elsewhere/Directory.Packages.props'])
 const actual=nearestProjectControls(['Src/App/New.csproj','Src/Tests/New.Tests/New.Tests.csproj','../Escape.csproj','C:/Outside.csproj'],p=>known.has(p))
 assert.deepEqual(actual,['Directory.Build.props','Directory.Packages.props','Src/Tests/Directory.Packages.props'])
})


test('only exact existing planned test projects are qualified; name is not proof',()=>{
 const plan=[{criteria:[{kind:'test',target:'Quality/Checks.csproj'},{kind:'build',target:'App/App.csproj'}],testFiles:['Quality/Checks.csproj','Quality/New.csproj']}]
 assert.deepEqual(existingTestFactTargets(plan,['Quality/Checks.csproj','App/App.csproj','Other/Other.Tests.csproj']),['Quality/Checks.csproj'])
 assert.equal(verifiedTestIdentity({source:'msbuild-evaluation',variants:[{isTestProject:true},{isTestProject:true}]}),true)
 assert.equal(verifiedTestIdentity({source:'msbuild-evaluation',variants:[{isTestProject:true},{isTestProject:false}]}),false)
 assert.equal(verifiedTestIdentity({source:'guess',variants:[{isTestProject:true}]}),false)
})

test('execution qualification validates new projects once but still strictly qualifies existing targets',async()=>{
 const newTarget='New/New.Tests.csproj',existing='Quality/Checks.csproj'
 const raw={tasks:[{criteria:[{kind:'test',target:newTarget}],testFiles:[newTarget]}]}
 const validations=[],evaluations=[]
 const run={projectPaths:[existing],discoveredFacts:[],validateExecutionContracts(input,defer){
   validations.push(defer);return {valid:true,plan:input.tasks}
 }}
 const snapshot={available:true,tree:'current'}
 const qualifiedProjectFacts=new Map()
 const qualify=createExecutionContractQualification({run,fresh:()=>snapshot,assertUnchanged(){},qualifiedProjectFacts,s:{compareFingerprints:(a,b)=>a.tree===b.tree?'same':'different'},evaluateProjectFact:async(target,readSnapshot,identity)=>{
   evaluations.push([target,identity]);assert.equal(readSnapshot(),snapshot)
   return {outcome:'pass',fingerprint:snapshot,facts:{source:'msbuild-evaluation',variants:[{isTestProject:true,testFrameworks:['nunit']}]}}
 }})
 assert.deepEqual(await qualify(raw,snapshot,true),{valid:true,plan:raw.tasks})
 assert.deepEqual(validations,[true]);assert.deepEqual(evaluations,[])
 const existingRaw={tasks:[{criteria:[{kind:'test',target:existing}],testFiles:[existing],testFramework:'nunit'}]}
 assert.equal((await qualify(existingRaw,snapshot,true)).valid,true)
 assert.deepEqual(validations,[true,true,false]);assert.deepEqual(evaluations,[[existing,true]])
 assert.equal((await qualify(existingRaw,snapshot,true)).valid,true)
 assert.deepEqual(evaluations,[[existing,true]])
 assert.deepEqual(validations,[true,true,false,true,false])
})

test('verified discovery avoids repeated MSBuild qualification only while its fingerprint is current',async()=>{
 const target='Tests/Checks.csproj',evaluations=[]
 let snapshot={available:true,tree:'one'}
 const fact={project:target,source:'msbuild-evaluation',variants:[{isTestProject:true,testFrameworks:['nunit']}]}
 const run={projectPaths:[target],testProjects:[target],validateExecutionContracts(raw){return {valid:true,plan:raw.tasks}}}
 const signal=new AbortController().signal
 const s={compareFingerprints:(a,b)=>a.tree===b.tree?'same':'different'}
 const fresh=()=>snapshot,assertUnchanged=(_run,a,b)=>assert.equal(a.tree,b.tree)
 const {qualifiedProjectFacts,evaluateProjectFact}=await initializeProjectFacts({run,approved:false,config:{discoveredFacts:true},request:'Fix Checks',root:'/repo',parent:{},runtime:{async runCheck(_agent,_root,criterion,readSnapshot){
   evaluations.push(criterion.qualifyTestIdentity);return {outcome:'pass',fingerprint:readSnapshot(),facts:fact}
 }},signal,s,timeoutMs:30000,fresh,assertUnchanged,log(){}})
 assert.deepEqual(evaluations,[false])
 const qualify=createExecutionContractQualification({run,fresh,assertUnchanged,qualifiedProjectFacts,evaluateProjectFact,s})
 const raw={tasks:[{testFiles:['Tests/A.cs'],criteria:[{kind:'test',target}],testFramework:'nunit'}]}
 assert.equal((await qualify(raw,snapshot,true)).valid,true)
 assert.deepEqual(evaluations,[false])
 snapshot={available:true,tree:'two'}
 assert.equal((await qualify(raw,snapshot,true)).valid,true)
 assert.deepEqual(evaluations,[false,true])
})

test('pre-restore test SDK evidence permits a single qualification restore, not acceptance',()=>{
 const variant={framework:'net10.0',isTestProject:false,packages:[{name:'Microsoft.NET.Test.Sdk'},{name:'NUnit'}],testFrameworks:['nunit']}
 const fact={source:'msbuild-evaluation',variants:[variant]}
 assert.equal(needsTestIdentityRestore(fact),true);assert.equal(verifiedTestIdentity(fact),false)
 assert.deepEqual(testIdentityDiagnostic(fact),[{framework:'net10.0',isTestProject:false,testFrameworks:['nunit'],hasTestSdk:true}])
 assert.equal(needsTestIdentityRestore({...fact,variants:[{...variant,packages:[]}]}),false)
 assert.equal(needsTestIdentityRestore({...fact,variants:[variant,{...variant,testFrameworks:[]}]}),false)
 const restored={...fact,variants:[{...variant,isTestProject:true}]}
 assert.equal(needsTestIdentityRestore(restored),false);assert.equal(verifiedTestIdentity(restored),true)
})


test('evaluated project paths require a real Git-scoped project inside the canonical workspace',t=>{
  const tmp=realpathSync.native(mkdtempSync(join(tmpdir(),'harness discovery vérification ')))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const root=join(tmp,'workspace'),app=join(root,'App')
  mkdirSync(app,{recursive:true})
  execFileSync('git',['init','-q',root])
  writeFileSync(join(app,'App.csproj'),'<Project/>')
  writeFileSync(join(root,'.gitignore'),'Ignored.csproj\n')
  writeFileSync(join(root,'Ignored.csproj'),'<Project/>')
  writeFileSync(join(tmp,'Outside.csproj'),'<Project/>')
  const normalize=createProjectFactPathNormalizer(root)
  assert.equal(normalize(join(app,'App.csproj')),'App/App.csproj')
  assert.throws(()=>normalize('App/App.csproj'),/not absolute/)
  assert.throws(()=>normalize(join(app,'Missing.csproj')),/cannot be resolved/)
  assert.throws(()=>normalize(join(root,'Ignored.csproj')),/outside sealed workspace scope/)
  assert.throws(()=>normalize(join(tmp,'Outside.csproj')),/outside approved root/)
  // Ordinary POSIX directory symlinks are available without elevated privileges.
  // Windows junction and Unicode MSBuild handling are covered by native qualification.
  if(process.platform!=='win32'){
    const alias=join(root,'Alias');symlinkSync(app,alias,'dir')
    assert.throws(()=>normalize(join(alias,'App.csproj')),/unsafe/)
  }
})
