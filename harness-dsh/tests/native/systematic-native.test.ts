// Real native test execution, not a mock of the compiler, test runner or store.
// Only disposable, known fixture repositories are used. Publication targets a fixture.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,mkdirSync,realpathSync,readFileSync,writeFileSync,existsSync,rmSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join,relative,sep} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createHash,randomUUID} from 'node:crypto'
import {Context} from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import LocalBash from '@deepseek-ai/dsh-bash-local'
import LocalPowerShell from '@deepseek-ai/dsh-pwsh-local'
import * as stalegreen from 'stalegreen'
import * as xml from 'fast-xml-parser'
import {copyOfflineDotnetFixture} from '../fixtures/offline-dotnet.ts'
import {runCheck,createWorkspaceFingerprint,createTrxParser,gitFiles,hashFiles} from '../../src/dotnet/index.ts'
import {acquireWorkspaceLock} from '../../src/core/workspace/workspace-lock.ts'
import {createCheckEvidence,evidenceBase} from '../../src/core/evidence/check-evidence.ts'
import {openTddStore} from '../../src/core/testing/tdd-checkpoint-store.ts'
import {validateReplay,canonical,mintDefectProof} from '../../src/core/testing/systematic-tdd-policy.ts'
import {controlledTestRepair} from '../../qualification/experimental/controlled-test-repair.ts'
import {publishSingleTestFile} from '../../src/core/testing/test-publication.ts'
import {runQualificationProcess} from '../../scripts/qualification-process.mjs'
import {EvidenceBook} from '../../src/core/orchestration/lifecycle.ts'
import * as verification from '@bpc-oss/dsh-verification'
import * as evidenceLib from '@bpc-oss/dsh-evidence'
import {verifyRed} from '../../src/reprolab/red-verifier.ts'
import {verifyGreen} from '../../src/reprolab/green-verifier.ts'
import {redMismatch} from '../../src/core/testing/tdd.ts'
import {scenarios,negativeControls,productionSource,testSource as xunitTestSource,propertySource as xunitPropertySource,nunitTestSource,nunitPropertySource} from '../../qualification/systematic-tdd/scenarios.mjs'
import {nunitOfflineSettings,initializeNunitFixture,verifyNunitPackages} from '../fixtures/nunit-offline.ts'
import {qualifyStryker} from '../fixtures/stryker-qualification.ts'
import {buildNativeTasks,nativePublishArgs} from '../fixtures/native-tasks.ts'
const nunit=process.env.DSH_SYSTEMATIC_FRAMEWORK==='nunit'
const publish=process.env.DSH_SYSTEMATIC_PUBLISH==='1'
if(publish&&process.platform!=='win32')throw Error('native atomic publication qualification requires Windows')
const testSource=nunit?nunitTestSource:xunitTestSource,propertySource=nunit?nunitPropertySource:xunitPropertySource

const sha=data=>createHash('sha256').update(data).digest('hex')
const git=(cwd,...args)=>execFileSync('git',args,{cwd,timeout:30000,windowsHide:true,stdio:'pipe'})
const testPath='ArithmeticTests/SystematicTests.cs',target='ArithmeticTests/ArithmeticTests.csproj'
const criterion={id:'contract',kind:'test',target}
const commandHash=sha(canonical(criterion))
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
const feed=fileURLToPath(new URL('../../vendor/nuget/',import.meta.url))
function feedInputs(){
  const files=readdirSync(feed).filter(n=>n.endsWith('.nupkg')).sort()
  assert.ok(files.length>0,'missing fixture offline feed')
  return files.map(n=>({id:'nuget:'+n,sha256:sha(readFileSync(join(feed,n)))}))
}
async function replayScenario(t,s,ctx,baseInputs,nunitSettings,helper,stop){
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-systematic-'+s.id+' ')))
  const root=join(base,'workspace'),stagingParent=join(base,'replay'),storeDir=join(base,'store')
  mkdirSync(root);mkdirSync(stagingParent)
  let lock,cleanupConfirmed=true,publicationUncertain=false
  t.after(()=>{if(cleanupConfirmed&&!publicationUncertain){lock?.release();rmSync(base,{recursive:true,force:true})}else{stop.value=true;t.diagnostic((cleanupConfirmed?'Publication uncertain':'Cleanup unconfirmed')+'; retained fixture '+base)}})
  const removeStage=dir=>{
    if(!cleanupConfirmed)throw Error('native replay teardown is unconfirmed')
    assert.equal(dir,realpathSync.native(dir))
    assert.equal(dirname(dir),stagingParent)
    assert.match(basename(dir),/^harness-red-/)
    rmSync(dir,{recursive:true,force:true})
    assert.equal(existsSync(dir),false,'isolated replay directory was not removed')
  }
  copyOfflineDotnetFixture(root)
  let packages=[]
  if(nunitSettings){try{packages=initializeNunitFixture(root,nunitSettings)}catch(error){if(error.cleanupUnverified)cleanupConfirmed=false;throw error}}
  const externalInputs=[...baseInputs,...packages.map(({id,sha256})=>({id,sha256}))].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)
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
  const store=openTddStore(storeDir,lock.assertOwned)
  const capture=(work,fp,taskId)=>store.capture({workspace:work,runId:s.id,taskId,closure:{qualified:true,identity:sha(canonical({fixture:s.id,files,externalInputs}))},paths:files,externalInputs,commandHash,fresh:fp})
  // This closure declaration is limited to these authored fixtures and the
  // checked-in offline feed. It is not a qualification of arbitrary MSBuild.
  const baseline=await check(root,fresh)
  actual(baseline.result,'test_failure')
  const expectedFailures=failureInventory(root,baseline.result)
  assert.ok(expectedFailures.length&&expectedFailures.every(id=>JSON.parse(id)[3]==='SystematicQualification.ContractTests.Contract'))
  const contract=(work,result)=>({testIdentities:resultInventory(work,result),expectedFailures,criterionIds:['contract'],commandHash})
  const oldContract=contract(root,baseline.result)
  const preRed=capture(root,fresh,'contract')
  const baselineState=snapshot(root,files)
  writeFileSync(join(root,subject),productionSource(s.implementation))
  const failedGreen=await check(root,fresh)
  actual(failedGreen.result,'test_failure')
  const current=capture(root,fresh,'contract')
  const originalState=snapshot(root,files),originalFingerprint=fresh()
  const verifyExternal=items=>canonical(items)===canonical(externalInputs)&&canonical(feedInputs())===canonical(externalInputs.filter(e=>e.id.startsWith('nuget:')))&&verifyNunitPackages(packages)
  const book=new EvidenceBook({v:verification,e:evidenceLib,s:stalegreen},fresh)
  const state=book.add({id:'contract',objective:s.requirement,codingFiles:[subject],testFiles:[testPath],tdd:true,criteria:[{...criterion,desc:s.requirement}]},s.id,'fixture',[{kind:'user-message',eventRef:'fixture:1',seq:1,text:s.requirement}])
  const captureReceipt=value=>book.capture({taskId:state.task.id,role:'host',agentId:'fixture',sessionId:'fixture'},{callId:randomUUID(),name:'harness_run_check',arguments:{criterion_id:criterion.id},isError:false,value})
  await captureReceipt(failedGreen.result)
  const evidenceArtifacts=[
    {id:'actual-failed-green',sha256:sha(JSON.stringify(failedGreen.result))},
    {id:'requirement',sha256:sha(s.requirement)},
    {id:'pre-red',sha256:preRed.checkpointHash}
  ]
  const live=()=>({runId:s.id,taskId:'contract',testContractId:sha(canonical(oldContract)),checkpointId:preRed.checkpointHash,checkpointHash:preRed.checkpointHash,frozenTestHash:sha(readFileSync(join(root,testPath))),commandHash,workspaceFingerprint:fresh().tree,verifierIdentity:'fixture-independent-oracle',testingIdentity:'fixture-defective-test-author',codingIdentity:'fixture-correct-implementation-author',independentVerifier:true,criterionIds:['contract'],failedIdentities:failureInventory(root,failedGreen.result),testPaths:[testPath],productionPaths:[subject],evidenceArtifacts})
  const proof=mintDefectProof(live(),{evidenceType:'requirement-contradiction',criterionIds:['contract'],testIdentities:live().failedIdentities,authorizedPaths:[testPath],justification:s.requirement},{proofId:randomUUID(),now:Date.now(),ttlMs:20*60*1000},sha)
  let control,candidate,controlFresh,candidateFresh,compilation,repeatRed,repeatGreen,negativeMs
  const receipt=(kind,key,evidence,extra)=>({kind,candidateHash:key,evidenceHash:sha(JSON.stringify(evidence)),verified:true,...extra})
  const candidateHash=()=>sha(readFileSync(join(candidate,testPath)))
  const assertScope=()=>{
    equalOutside(control,baselineState,[testPath]);equalOutside(candidate,originalState,[testPath])
    equalOutside(root,originalState)
    assert.equal(stalegreen.compareFingerprints(originalFingerprint,fresh()),'same')
    assert.equal(sha(readFileSync(join(control,testPath))),candidateHash())
    assert.equal(verifyExternal(externalInputs),true,'external replay dependencies changed')
  }
  const adapter={
    qualified:true, // ONLY the known synthetic fixture closure.
    async stage(){
      control=store.materialize({checkpointHash:preRed.checkpointHash,workspace:root,stagingParent,verifyExternal,signal:t.signal}).staging
      candidate=store.materialize({checkpointHash:current.checkpointHash,workspace:root,stagingParent,verifyExternal,signal:t.signal}).staging
      for(const dir of [control,candidate]){
        git(dir,'init','-q')
        assert.equal(existsSync(join(dir,removed)),false)
        assert.equal(readFileSync(join(dir,newFile),'utf8'),'namespace SystematicFixture; public static class NewlyCreated { public const int Offset = 3; }')
      }
      equalOutside(control,baselineState);equalOutside(candidate,originalState)
      controlFresh=freshOf(control);candidateFresh=freshOf(candidate)
      return {isolated:true,checkpointHash:preRed.checkpointHash}
    },
    async repair(_staging,paths){
      assert.deepEqual(paths,[testPath])
      for(const dir of [control,candidate])writeFileSync(join(dir,testPath),testSource(s,true))
      assertScope()
      return {candidateHash:candidateHash(),paths}
    },
    async analyze(_staging,key){
      compilation=await check(control,controlFresh,'build',{semanticAnalysis:true})
      assert.equal(compilation.result.outcome,'pass',compilation.result.summary)
      assert.ok(compilation.result.semanticCompilation?.outputs?.digest,'prepared compilation receipt missing')
      assertScope();assert.equal(candidateHash(),key)
      return receipt('semantic',key,compilation.result,{status:'pass'})
    },
    async red(_staging,key){
      repeatRed=await check(control,controlFresh,'test',{preparedCompilation:compilation.result})
      actual(repeatRed.result,'test_failure')
      assert.match(repeatRed.result.failures[0].message,/NotImplementedException|method or operation is not implemented/i)
      const testPatchHash=hashFiles(control,[testPath,target,'Directory.Build.props','NuGet.Config','ArithmeticTests/packages.lock.json'])
      const verified=verifyRed({testPatchHash,commandHash,fixFrozen:false,classifier:{kind:repeatRed.result.classifier,matchedTests:repeatRed.result.results.map(r=>r.name),summary:repeatRed.result.summary,fingerprint:sha(canonical(repeatRed.result.failures))}})
      assert.equal(verified.verdict,'valid_red')
      assert.equal(validateReplay(oldContract,contract(control,repeatRed.result)),null)
      assertScope()
      return receipt('red',key,repeatRed.result,{status:'valid_red',checkpointHash:preRed.checkpointHash,contract:contract(control,repeatRed.result),testPatchHash,redFingerprint:verified.fingerprint,failedTestIdentities:failureInventory(control,repeatRed.result)})
    },
    async negative(_staging,key,issuedProof){
      const mutation=negativeControls[s.id]
      assert.ok(mutation,'Host requirement-derived control required')
      const {staging:mutant}=store.materialize({checkpointHash:current.checkpointHash,workspace:root,stagingParent,verifyExternal,signal:t.signal})
      try{
        git(mutant,'init','-q')
        writeFileSync(join(mutant,testPath),readFileSync(join(candidate,testPath)))
        const mutationBytes=productionSource(mutation),mutantHash=sha(mutationBytes)
        assert.notEqual(mutantHash,originalState[subject])
        writeFileSync(join(mutant,subject),mutationBytes)
        const {result,elapsedMs}=await check(mutant,freshOf(mutant))
        negativeMs=elapsedMs
        actual(result,'test_failure')
        assert.equal(sha(readFileSync(join(mutant,testPath))),key)
        assert.equal(sha(readFileSync(join(mutant,subject))),mutantHash)
        equalOutside(mutant,originalState,[subject,testPath])
        assertScope()
        return receipt('negative',key,{result,mutantHash},{status:'valid_red',mutantHash,contract:contract(mutant,result),criterionIds:issuedProof.criterionIds,failedTestIdentities:failureInventory(mutant,result)})
      }finally{
        removeStage(mutant)
      }
    },
    async review(_staging,key,{red,negative,green}){
      // Independent, authored fixture oracle, NOT a mock model approval.
      assert.equal(readFileSync(join(control,testPath),'utf8'),testSource(s,true),s.requirement)
      assert.equal(readFileSync(join(candidate,testPath),'utf8'),testSource(s,true),s.requirement)
      assert.equal(validateReplay(oldContract,red.contract),null)
      assertScope()
      const binding={redEvidenceHash:red.evidenceHash,negativeEvidenceHash:negative.evidenceHash,greenEvidenceHash:green.evidenceHash}
      return receipt('review',key,{requirement:s.requirement,test:testSource(s,true),...binding},{status:'pass',...binding,independent:true,requirementsPreserved:true,assertionsPreserved:true})
    },
    async green(_staging,key){
      repeatGreen=await check(candidate,candidateFresh)
      actual(repeatGreen.result,'test_pass')
      assert.equal(validateReplay(oldContract,contract(candidate,repeatGreen.result)),null)
      const redHash=hashFiles(control,[testPath,target,'Directory.Build.props','NuGet.Config','ArithmeticTests/packages.lock.json'])
      assert.equal(verifyGreen({red:{testPatchHash:redHash,commandHash,fingerprint:sha(canonical(repeatRed.result.failures))},green:{testPatchHash:hashFiles(candidate,[testPath,target,'Directory.Build.props','NuGet.Config','ArithmeticTests/packages.lock.json']),commandHash,classifier:{kind:repeatGreen.result.classifier,matchedTests:repeatGreen.result.results.map(r=>r.name),summary:repeatGreen.result.summary,fingerprint:null}}}).verdict,'valid_green')
      assertScope()
      return receipt('green',key,repeatGreen.result,{status:'valid_green',contract:contract(candidate,repeatGreen.result)})
    },
    async prepare(_staging,data){
      assertScope()
      const artifact={version:1,fixture:s.id,checkpoint:preRed.checkpointHash,path:testPath,previousHash:proof.frozenTestHash,candidateHash:data.candidateHash,content:readFileSync(join(candidate,testPath),'utf8'),red:data.red.evidenceHash,negative:data.negative.evidenceHash,review:data.review.evidenceHash,green:data.green.evidenceHash}
      const text=canonical(artifact)
      writeFileSync(join(base,'prepared-repair.json'),text,{flag:'wx'})
      return {candidateHash:data.candidateHash,artifactHash:sha(text),liveWorkspaceUnchanged:true}
    },
    async publish(_staging,data){
      assertScope()
      const journalParent=store.publicationDirectory()
      helper.assertUnchanged()
      return publishSingleTestFile({workspace:root,staging:candidate,path:testPath,authorizedPaths:data.authorizedPaths,expectedHash:proof.frozenTestHash,candidateHash:data.candidateHash,expectedWorkspace:data.expectedWorkspace,journalParent,proofId:sha(proof.proofId),signal:t.signal,assertOwned:lock.assertOwned,fresh,compare:stalegreen.compareFingerprints,bindIntent:data.bindIntent,
        async invalidate(){return await book.invalidateAfterTestRepair()===1&&(await book.evaluateInitial(state)).status==='blocked'},
        async replace(args){
          const native=runQualificationProcess('dotnet',nativePublishArgs(helper,args),{cwd:root,encoding:'utf8',timeout:30000,maxBuffer:1024*1024,windowsHide:true})
          if(native.cleanupUnverified)cleanupConfirmed=false
          if(native.error||native.status!==0||!native.stdout.includes('HARNESS_REPLACED_AND_BACKED_UP')){publicationUncertain=true;throw Error('native publication failed; retain fixture: '+String(native.stdout??'').slice(-4000)+' '+String(native.stderr??'').slice(-2000)+' '+String(native.error??''))}
          helper.assertUnchanged()
          return {verified:true}
        },
        async verifyPublished(snapshot){
          const live=await check(root,fresh)
          actual(live.result,'test_pass')
          assert.equal(validateReplay(oldContract,contract(root,live.result)),null)
          if(stalegreen.compareFingerprints(snapshot,live.result.fingerprint)!=='same')return false
          await captureReceipt(live.result)
          return (await book.evaluate(state)).status==='pass'
        }})
    },
    async dispose(){removeStage(control);removeStage(candidate)}
  }
  const prepared=await controlledTestRepair({adapter,store,proof,oldContract,live,hash:sha,signal:t.signal,defectSignature:sha(canonical([s.id,s.requirement])),mode:publish?'publish':'prepare-only'})
  if(prepared.manualRecovery)publicationUncertain=true
  const expectedStatus=publish?'published':'prepared'
  assert.equal(prepared.status,expectedStatus,prepared.reason)
  const [repairRecord]=store.inspect(s.id,'contract')
  assert.equal(repairRecord.terminal.status,expectedStatus)
  assert.equal(repairRecord.lastPhase,'settled')
  assert.equal(repairRecord.candidateHash,prepared.candidateHash)
  if(retained)writeFileSync(join(retained.directory,'repair-evidence.json'),JSON.stringify({scenario:s.id,qualification:'security-unqualified',candidateHash:prepared.candidateHash,checkpointHash:preRed.checkpointHash,...repairRecord}),{flag:'wx'})
  assert.equal(store.pendingRepairs(root).length,0)
  if(publish){
    equalOutside(root,originalState,[testPath])
    assert.equal(sha(readFileSync(join(root,testPath))),prepared.candidateHash)
    if(retained)writeFileSync(join(retained.directory,'publication-receipt.json'),
      readFileSync(join(store.publicationDirectory(),sha(proof.proofId),'receipt.json')),{flag:'wx'})
  }else equalOutside(root,originalState)
  assert.deepEqual(readdirSync(stagingParent),[],'protocol left replay inputs behind')
  if(s.property||s.id==='calculator'&&process.env.DSH_STRYKER_EXE){
    candidate=store.materialize({checkpointHash:current.checkpointHash,workspace:root,stagingParent,verifyExternal,signal:t.signal}).staging
    git(candidate,'init','-q')
    writeFileSync(join(candidate,testPath),testSource(s,true))
    candidateFresh=freshOf(candidate)
  }
  if(s.id==='calculator'&&process.env.DSH_STRYKER_EXE){
    try{t.diagnostic(JSON.stringify(qualifyStryker({candidate,green:repeatGreen.result,scope:[subject],toolPath:process.env.DSH_STRYKER_EXE,diagnostic:m=>t.diagnostic(m)})))}catch(error){if(error.cleanupUnverified){cleanupConfirmed=false;throw error}t.diagnostic('Optional Stryker unverified: '+String(error))}
    equalOutside(root,originalState,publish?[testPath]:[])
  }
  // Requirement-derived deterministic property checks, separate from the
  // frozen repair contract. They do not authorize a repair or change a suite.
  if(s.property){
    const propertyFile=join(candidate,'ArithmeticTests','Properties.cs')
    const fscheck=nunitSettings?.versions?.['FsCheck.NUnit']
    const generated=fscheck&&['calculator','json'].includes(s.id)
    const predicate=s.id==='calculator'?'(int a, int b) => Subject.Run(a,b) == unchecked(a+b)':'(int value) => Subject.Run(value) == value'
    // NUnit sees a parameterless method. FsCheck supplies the generated
    // arguments to the returned property, so NUnit1027 stays enabled.
    const source=generated?'using SystematicFixture; namespace SystematicQualification; [NUnit.Framework.TestFixture] public class RequirementProperties { [FsCheck.NUnit.Property(MaxTest=100)] public FsCheck.Property Property() => FsCheck.Fluent.Prop.ForAll('+predicate+'); }':propertySource(s)
    writeFileSync(propertyFile,source)
    const property=await check(candidate,candidateFresh)
    assert.equal(property.result.classifier,'test_pass',property.result.summary)
    assert.ok(property.result.results.some(r=>r.method==='SystematicQualification.RequirementProperties.Property'))
    if(generated){
      // The same generated property must kill a known incorrect implementation.
      // Use a deterministic always-wrong arithmetic mutant, not a tautology.
      const sourcePath=join(candidate,subject),original=readFileSync(sourcePath,'utf8')
      writeFileSync(sourcePath,productionSource(s.id==='calculator'?'public static int Run(int a, int b) => unchecked(a+b+1);':'public static int Run(int value) => unchecked(value+1);'))
      const negative=await check(candidate,candidateFresh)
      assert.equal(negative.result.classifier,'test_failure',negative.result.summary)
      assert.ok(negative.result.failures.some(r=>r.method==='SystematicQualification.RequirementProperties.Property'))
      writeFileSync(sourcePath,original)
      t.diagnostic('FsCheck.NUnit '+fscheck+' property pass and known mutant rejected')
    }
  }
  t.diagnostic(JSON.stringify({scenario:s.id,baselineRedMs:baseline.elapsedMs,failedGreenMs:failedGreen.elapsedMs,preRedCompilationMs:compilation.elapsedMs,repeatedRedMs:repeatRed.elapsedMs,negativeMs,repeatedGreenMs:repeatGreen.elapsedMs,originalUntouched:!publish,scope:publish?'synthetic native replay and atomic fixture publication':'synthetic native replay; no live publication'}))
}

test('systematic TDD: actual '+(nunit?'NUnit':'xUnit')+' DSH SDK/TRX replay for six .NET task types', {timeout:24*60*1000},async t=>{
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  await ctx.plugin(LocalSubprocess)
  if(process.platform==='win32')await ctx.plugin(LocalPowerShell,process.env.DSH_ACCEPTANCE_PWSH_PATH?{pwshPath:process.env.DSH_ACCEPTANCE_PWSH_PATH}:undefined)
  else await ctx.plugin(LocalBash)
  const externalInputs=feedInputs(),nunitSettings=nunit?nunitOfflineSettings():undefined
  if(nunitSettings)t.diagnostic(JSON.stringify({nunitVersions:nunitSettings.versions}))
  const stop={value:false}
  let helper
  if(publish){
    const helperBase=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-native-task-helper-')))
    t.after(()=>{if(!stop.value)rmSync(helperBase,{recursive:true,force:true});else t.diagnostic('Retained native helper '+helperBase)})
    try{helper=buildNativeTasks(helperBase)}catch(error){if(error.cleanupUnverified)stop.value=true;throw error}
  }
  for(const s of scenarios){
    if(stop.value)throw Error('Previous publication or process cleanup uncertain; further native scenarios stopped')
    await t.test(s.id,{timeout:4*60*1000},sub=>replayScenario(sub,s,ctx,externalInputs,nunitSettings,helper,stop))
  }
})
