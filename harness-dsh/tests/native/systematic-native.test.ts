// Real native test execution, not a mock of the compiler, test runner or store.
// Only disposable, known fixture repositories are used.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,realpathSync,readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,sep} from 'node:path'
import {createHash} from 'node:crypto'
import {Context} from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import LocalBash from '@deepseek-ai/dsh-bash-local'
import LocalPowerShell from '@deepseek-ai/dsh-pwsh-local'
import * as stalegreen from 'stalegreen'
import * as xml from 'fast-xml-parser'
import {copyOfflineDotnetFixture} from '../fixtures/offline-dotnet.ts'
import {runCheck,createWorkspaceFingerprint,createTrxParser,gitFiles} from '../../src/dotnet/index.ts'
import {acquireWorkspaceLock} from '../../src/core/workspace/workspace-lock.ts'
import {createCheckEvidence,evidenceBase} from '../../src/core/evidence/check-evidence.ts'
import {redMismatch} from '../../src/core/testing/tdd.ts'
import {scenarios,negativeControls,productionSource,testSource as xunitTestSource,propertySource as xunitPropertySource,nunitTestSource,nunitPropertySource} from '../../tests/fixtures/systematic-tdd/scenarios.mjs'
import {nunitOfflineSettings,initializeNunitFixture,verifyNunitPackages} from '../fixtures/nunit-offline.ts'
import {qualifyStryker} from '../fixtures/stryker-qualification.ts'
const nunit=process.env.DSH_SYSTEMATIC_FRAMEWORK==='nunit'
const testSource=nunit?nunitTestSource:xunitTestSource,propertySource=nunit?nunitPropertySource:xunitPropertySource

const sha=data=>createHash('sha256').update(data).digest('hex')
const git=(cwd,...args)=>execFileSync('git',args,{cwd,timeout:30000,windowsHide:true,stdio:'pipe'})
const testPath='ArithmeticTests/SystematicTests.cs',target='ArithmeticTests/ArithmeticTests.csproj'
const criterion={id:'contract',kind:'test',target}
const resultInventory=(root,r)=>r.results.map(x=>JSON.stringify([relative(root,x.source).split(sep).join('/'),x.framework,x.adapter,x.method,x.name])).sort()
const failureInventory=(root,r)=>resultInventory(root,{results:r.failures})
const actual=(r,kind)=>{
  assert.equal(r.classifier,kind,r.summary)
  assert.ok(r.fingerprint?.available&&r.fingerprint.tree,r.summary)
  assert.equal(r.skipped,0)
  assert.equal(r.total,r.results.length)
  assert.equal(r.results.filter(x=>x.method==='SystematicQualification.ContractTests.Contract').length,1)
  assert.equal(r.results.filter(x=>x.method==='SystematicQualification.ContractTests.Preserve'&&x.outcome==='Passed').length,1)
  if(kind==='test_failure'){
    assert.equal(r.failed,1)
    assert.equal(r.failures[0].method,'SystematicQualification.ContractTests.Contract')
    assert.equal(redMismatch([{name:'SystematicQualification.ContractTests.Contract'}],[],r,[]),null)
  }
}
function freshOf(root){return createWorkspaceFingerprint(root,stalegreen,60000)}
function snapshot(root,files){return Object.fromEntries(files.map(p=>[p,existsSync(join(root,p))?sha(readFileSync(join(root,p))):null]))}
function equalOutside(root,expected,except=[]){
  for(const [p,h] of Object.entries(expected)){
    if(except.includes(p))continue
    assert.equal(existsSync(join(root,p))?sha(readFileSync(join(root,p))):null,h,'snapshot drift: '+p)
  }
  assert.ok(gitFiles(root).every(p=>Object.hasOwn(expected,p)||except.includes(p)),'unexpected source input')
}
async function liveScenario(t,s,ctx,nunitSettings,stop){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-systematic-'+s.id+' ')))
  const root=join(base,'workspace')
  mkdirSync(root)
  let lock,cleanupConfirmed=true
  t.after(()=>{if(cleanupConfirmed){lock?.release();rmSync(base,{recursive:true,force:true})}else{stop.value=true;t.diagnostic('Cleanup unconfirmed; retained fixture '+base)}})
  copyOfflineDotnetFixture(root)
  let packages=[]
  if(nunitSettings){try{packages=initializeNunitFixture(root,nunitSettings)}catch(error){if(error.cleanupUnverified)cleanupConfirmed=false;throw error}}
  const removed='App/Removed.cs',newFile='App/NewlyCreated.cs',subject='App/Subject.cs'
  writeFileSync(join(root,removed),'namespace SystematicFixture; public class Removed {}')
  writeFileSync(join(root,subject),'namespace SystematicFixture; public class Initial {}')
  // Replace old arithmetic tests, but preserve their actual locked project and
  // checked-in package graph. Git must remember the later deletion.
  rmSync(join(root,'ArithmeticTests','SumTests.cs'),{force:true})
  writeFileSync(join(root,testPath),testSource(s,false))
  git(root,'init','-q');git(root,'add','-A')
  lock=acquireWorkspaceLock(root)
  writeFileSync(join(root,subject),productionSource(s.scaffold))
  writeFileSync(join(root,newFile),'namespace SystematicFixture; public static class NewlyCreated { public const int Offset = 3; }')
  rmSync(join(root,removed))
  const props=join(root,'Directory.Build.props')
  writeFileSync(props,readFileSync(props,'utf8').replace('</Project>','<PropertyGroup><DefineConstants>$(DefineConstants);HARNESS_DIRTY_INPUT</DefineConstants></PropertyGroup></Project>'))
  const files=gitFiles(root).sort()
  assert.ok(files.includes(removed)&&files.includes(newFile),'dirty/deleted/untracked inventory missing')
  const fresh=freshOf(root)
  const retained=createCheckEvidence(evidenceBase(root,process.env.DSH_QUALIFICATION_EVIDENCE))
  if(retained)t.diagnostic('TRX evidence: '+retained.directory)
  const check=async(work,fp,kind='test',extra={})=>{
    const start=performance.now()
    const result=await runCheck(ctx,{session:{}},work,{...criterion,kind,...extra},fp,stalegreen.compareFingerprints,createTrxParser(xml),t.signal,120000,()=>{cleanupConfirmed=false},undefined,retained?.capture)
    if(result.cleanupIncomplete)cleanupConfirmed=false
    return {result,elapsedMs:Math.round(performance.now()-start)}
  }
  const baseline=await check(root,fresh)
  actual(baseline.result,'test_failure')
  const originalInventory=resultInventory(root,baseline.result)
  const originalFailures=failureInventory(root,baseline.result)
  const before=snapshot(root,files)
  const run=async kind=>{
    const observed=await check(root,fresh)
    actual(observed.result,kind)
    assert.deepEqual(resultInventory(root,observed.result),originalInventory)
    if(kind==='test_failure')assert.deepEqual(failureInventory(root,observed.result),originalFailures)
    equalOutside(root,before,[subject,testPath])
    return observed
  }
  writeFileSync(join(root,subject),productionSource(s.implementation))
  const failedGreen=await run('test_failure')
  writeFileSync(join(root,subject),productionSource(s.scaffold))
  writeFileSync(join(root,testPath),testSource(s,true))
  const correctedRed=await run('test_failure')
  assert.match(correctedRed.result.failures[0].message,/NotImplementedException|method or operation is not implemented/i)
  writeFileSync(join(root,subject),productionSource(negativeControls[s.id]))
  const negative=await run('test_failure')
  writeFileSync(join(root,subject),productionSource(s.implementation))
  const green=await run('test_pass')
  assert.equal(readFileSync(join(root,testPath),'utf8'),testSource(s,true))
  if(nunitSettings)assert.ok(verifyNunitPackages(packages))
  if(s.id==='calculator'&&process.env.DSH_STRYKER_EXE){
    try{t.diagnostic(JSON.stringify(qualifyStryker({candidate:root,green:green.result,scope:[subject],toolPath:process.env.DSH_STRYKER_EXE,diagnostic:m=>t.diagnostic(m)})))}catch(error){if(error.cleanupUnverified){cleanupConfirmed=false;throw error}t.diagnostic('Optional Stryker unverified: '+String(error))}
  }
  // Requirement-derived deterministic property checks, separate from the
  // frozen repair contract. They do not authorize a repair or change a suite.
  if(s.property){
    const propertyFile=join(root,'ArithmeticTests','Properties.cs')
    const fscheck=nunitSettings?.versions?.['FsCheck.NUnit']
    const generated=fscheck&&['calculator','json'].includes(s.id)
    const predicate=s.id==='calculator'?'(int a, int b) => Subject.Run(a,b) == unchecked(a+b)':'(int value) => Subject.Run(value) == value'
    // NUnit sees a parameterless method. FsCheck supplies the generated
    // arguments to the returned property, so NUnit1027 stays enabled.
    const source=generated?'using SystematicFixture; namespace SystematicQualification; [NUnit.Framework.TestFixture] public class RequirementProperties { [FsCheck.NUnit.Property(MaxTest=100)] public FsCheck.Property Property() => FsCheck.Fluent.Prop.ForAll('+predicate+'); }':propertySource(s)
    writeFileSync(propertyFile,source)
    const property=await check(root,fresh)
    assert.equal(property.result.classifier,'test_pass',property.result.summary)
    assert.ok(property.result.results.some(r=>r.method==='SystematicQualification.RequirementProperties.Property'))
    if(generated){
      // The same generated property must kill a known incorrect implementation.
      // Use a deterministic always-wrong arithmetic mutant, not a tautology.
      const sourcePath=join(root,subject),original=readFileSync(sourcePath,'utf8')
      writeFileSync(sourcePath,productionSource(s.id==='calculator'?'public static int Run(int a, int b) => unchecked(a+b+1);':'public static int Run(int value) => unchecked(value+1);'))
      const negative=await check(root,fresh)
      assert.equal(negative.result.classifier,'test_failure',negative.result.summary)
      assert.ok(negative.result.failures.some(r=>r.method==='SystematicQualification.RequirementProperties.Property'))
      writeFileSync(sourcePath,original)
      t.diagnostic('FsCheck.NUnit '+fscheck+' property pass and known mutant rejected')
    }
  }
  t.diagnostic(JSON.stringify({scenario:s.id,baselineRedMs:baseline.elapsedMs,failedGreenMs:failedGreen.elapsedMs,correctedRedMs:correctedRed.elapsedMs,negativeMs:negative.elapsedMs,greenMs:green.elapsedMs,scope:'live disposable fixture RED/GREEN and negative control'}))
}

test('systematic TDD: actual '+(nunit?'NUnit':'xUnit')+' DSH SDK/TRX checks for six .NET task types', {timeout:24*60*1000},async t=>{
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  await ctx.plugin(LocalSubprocess)
  if(process.platform==='win32')await ctx.plugin(LocalPowerShell,process.env.DSH_ACCEPTANCE_PWSH_PATH?{pwshPath:process.env.DSH_ACCEPTANCE_PWSH_PATH}:undefined)
  else await ctx.plugin(LocalBash)
  const nunitSettings=nunit?nunitOfflineSettings():undefined
  if(nunitSettings)t.diagnostic(JSON.stringify({nunitVersions:nunitSettings.versions}))
  const stop={value:false}
  for(const s of scenarios){
    if(stop.value)throw Error('Previous process cleanup uncertain; further native scenarios stopped')
    await t.test(s.id,{timeout:4*60*1000},sub=>liveScenario(sub,s,ctx,nunitSettings,stop))
  }
})
