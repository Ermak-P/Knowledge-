// Real native test execution, not a mock of the compiler, test runner or store.
// Only disposable, known fixture repositories are used. No live repair publication.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,realpathSync,readFileSync,writeFileSync,existsSync,rmSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash} from 'node:crypto'
import {Context} from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import LocalBash from '@deepseek-ai/dsh-bash-local'
import LocalPowerShell from '@deepseek-ai/dsh-pwsh-local'
import * as stalegreen from 'stalegreen'
import * as xml from 'fast-xml-parser'
import {copyOfflineDotnetFixture} from './fixtures/offline-dotnet.ts'
import {runCheck,createWorkspaceFingerprint,createTrxParser,gitFiles,hashFiles} from '../src/dotnet.ts'
import {acquireWorkspaceLock} from '../src/workspace-lock.ts'
import {openTddStore} from '../src/tdd-checkpoint-store.ts'
import {validateReplay,canonical} from '../src/systematic-tdd-policy.ts'
import {verifyRed} from '../src/reprolab/red-verifier.ts'
import {verifyGreen} from '../src/reprolab/green-verifier.ts'
import {redMismatch} from '../src/tdd.ts'
import {scenarios,productionSource,testSource,propertySource} from '../qualification/systematic-tdd/scenarios.mjs'

const sha=data=>createHash('sha256').update(data).digest('hex')
const git=(cwd,...args)=>execFileSync('git',args,{cwd,timeout:30000,windowsHide:true,stdio:'pipe'})
const testPath='ArithmeticTests/SystematicTests.cs',target='ArithmeticTests/ArithmeticTests.csproj'
const criterion={id:'contract',kind:'test',target}
const commandHash=sha(canonical(criterion))
const resultInventory=(root,r)=>r.results.map(x=>JSON.stringify([relative(root,x.source).split(sep).join('/'),x.framework,x.adapter,x.method,x.name])).sort()
const contract=(root,r)=>({testIdentities:resultInventory(root,r),expectedFailures:['SystematicQualification.ContractTests.Contract'],criterionIds:['contract'],commandHash})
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
const feed=fileURLToPath(new URL('../vendor/nuget/',import.meta.url))
function feedInputs(){
  const files=readdirSync(feed).filter(n=>n.endsWith('.nupkg')).sort()
  assert.ok(files.length>0,'missing fixture offline feed')
  return files.map(n=>({id:'nuget:'+n,sha256:sha(readFileSync(join(feed,n)))}))
}
async function replayScenario(t,s,ctx,externalInputs){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-systematic-'+s.id+' ')))
  const root=join(base,'workspace'),stagingParent=join(base,'replay'),storeDir=join(base,'store')
  mkdirSync(root);mkdirSync(stagingParent)
  let lock,cleanupConfirmed=true
  t.after(()=>{if(cleanupConfirmed){lock?.release();rmSync(base,{recursive:true,force:true})}else t.diagnostic('Cleanup unconfirmed; retained fixture '+base)})
  copyOfflineDotnetFixture(root)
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
  const check=async(work,fp,kind='test',extra={})=>{
    const start=performance.now()
    const result=await runCheck(ctx,{session:{}},work,{...criterion,kind,...extra},fp,stalegreen.compareFingerprints,createTrxParser(xml),new AbortController().signal,120000,()=>{cleanupConfirmed=false})
    if(result.cleanupIncomplete)cleanupConfirmed=false
    return {result,elapsedMs:Math.round(performance.now()-start)}
  }
  const store=openTddStore(storeDir,lock.assertOwned)
  const capture=(work,fp,taskId)=>store.capture({workspace:work,runId:s.id,taskId,closure:{qualified:true,identity:sha(canonical({fixture:s.id,files,externalInputs}))},paths:files,externalInputs,commandHash,fresh:fp})
  // This closure declaration is limited to these authored fixtures and the
  // checked-in offline feed. It is not a qualification of arbitrary MSBuild.
  const baseline=await check(root,fresh)
  actual(baseline.result,'test_failure')
  const oldContract=contract(root,baseline.result)
  const preRed=capture(root,fresh,'pre-red')
  const baselineState=snapshot(root,files)
  writeFileSync(join(root,subject),productionSource(s.implementation))
  const failedGreen=await check(root,fresh)
  actual(failedGreen.result,'test_failure')
  const current=capture(root,fresh,'candidate')
  const originalState=snapshot(root,files),originalFingerprint=fresh()
  const verifyExternal=items=>canonical(items)===canonical(externalInputs)&&canonical(feedInputs())===canonical(externalInputs.filter(e=>e.id.startsWith('nuget:')))
  const control=store.materialize({checkpointHash:preRed.checkpointHash,workspace:root,stagingParent,verifyExternal}).staging
  const candidate=store.materialize({checkpointHash:current.checkpointHash,workspace:root,stagingParent,verifyExternal}).staging
  for(const dir of [control,candidate]){
    git(dir,'init','-q')
    assert.equal(existsSync(join(dir,removed)),false)
    assert.equal(readFileSync(join(dir,newFile),'utf8'),'namespace SystematicFixture; public static class NewlyCreated { public const int Offset = 3; }')
  }
  equalOutside(control,baselineState)
  equalOutside(candidate,originalState)
  for(const dir of [control,candidate])writeFileSync(join(dir,testPath),testSource(s,true))
  const controlFresh=freshOf(control),candidateFresh=freshOf(candidate)
  const compilation=await check(control,controlFresh,'build',{semanticAnalysis:true})
  assert.equal(compilation.result.outcome,'pass',compilation.result.summary)
  assert.ok(compilation.result.semanticCompilation?.outputs?.digest,'prepared compilation receipt missing')
  const repeatRed=await check(control,controlFresh,'test',{preparedCompilation:compilation.result})
  actual(repeatRed.result,'test_failure')
  const testPatchHash=hashFiles(control,[testPath,target,'Directory.Build.props','NuGet.Config','ArithmeticTests/packages.lock.json'])
  const red=verifyRed({testPatchHash,commandHash,fixFrozen:false,classifier:{kind:repeatRed.result.classifier,matchedTests:repeatRed.result.results.map(r=>r.name),summary:repeatRed.result.summary,fingerprint:sha(canonical(repeatRed.result.failures))}})
  assert.equal(red.verdict,'valid_red')
  assert.equal(validateReplay(oldContract,contract(control,repeatRed.result)),null)
  // Deterministic independent fixture review: compare with the separately
  // authored requirement and expected corrected assertion, not a passing run.
  assert.equal(readFileSync(join(control,testPath),'utf8'),testSource(s,true),s.requirement)
  assert.equal(readFileSync(join(candidate,testPath),'utf8'),testSource(s,true),s.requirement)
  equalOutside(control,baselineState,[testPath])
  equalOutside(candidate,originalState,[testPath])
  const repeatGreen=await check(candidate,candidateFresh)
  actual(repeatGreen.result,'test_pass')
  assert.equal(validateReplay(oldContract,contract(candidate,repeatGreen.result)),null)
  assert.equal(verifyGreen({red:{testPatchHash,commandHash,fingerprint:red.fingerprint},green:{testPatchHash:hashFiles(candidate,[testPath,target,'Directory.Build.props','NuGet.Config','ArithmeticTests/packages.lock.json']),commandHash,classifier:{kind:repeatGreen.result.classifier,matchedTests:repeatGreen.result.results.map(r=>r.name),summary:repeatGreen.result.summary,fingerprint:null}}}).verdict,'valid_green')
  equalOutside(root,originalState)
  equalOutside(control,baselineState,[testPath])
  equalOutside(candidate,originalState,[testPath])
  assert.equal(stalegreen.compareFingerprints(originalFingerprint,fresh()),'same')
  // Requirement-derived deterministic property checks, separate from the
  // frozen repair contract. They do not authorize a repair or change a suite.
  if(s.property){
    writeFileSync(join(candidate,'ArithmeticTests','Properties.cs'),propertySource(s))
    const property=await check(candidate,candidateFresh)
    assert.equal(property.result.classifier,'test_pass',property.result.summary)
    assert.ok(property.result.results.some(r=>r.method==='SystematicQualification.RequirementProperties.Property'))
  }
  t.diagnostic(JSON.stringify({scenario:s.id,baselineRedMs:baseline.elapsedMs,failedGreenMs:failedGreen.elapsedMs,preRedCompilationMs:compilation.elapsedMs,repeatedRedMs:repeatRed.elapsedMs,repeatedGreenMs:repeatGreen.elapsedMs,originalUntouched:true,scope:'synthetic native replay; no live publication'}))
}

test('systematic TDD: actual DSH SDK/TRX replay for five .NET task types', {timeout:20*60*1000},async t=>{
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  await ctx.plugin(LocalSubprocess)
  await ctx.plugin(process.platform==='win32'?LocalPowerShell:LocalBash)
  const externalInputs=feedInputs()
  for(const s of scenarios)await t.test(s.id,{timeout:4*60*1000},sub=>replayScenario(sub,s,ctx,externalInputs))
})
