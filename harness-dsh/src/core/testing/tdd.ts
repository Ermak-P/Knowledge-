import {sameOwnedRollbackContent} from '../../dotnet/workspace-fingerprint.ts'
import { verifyRed, redExpectationError, resolveRedSelectors, redRowKey, observedRedSelectors } from '../../reprolab/red-verifier.ts'
import { verifyGreen } from '../../reprolab/green-verifier.ts'
import { verifyRegression } from '../../reprolab/regression-verifier.ts'
import { existsSync, statSync, readFileSync } from 'node:fs'
import { publicApiFacts, compileOwner, friendAssemblyFacts, explicitApiModifierIssues, scaffoldDefaultStubIssues } from '../../dotnet/compiler/compile-routing.ts'
import { inspectAssignedTests } from './test-quality.ts'
import {productionAssertionFindings} from './test-assertion-boundary.ts'
import { resolve } from 'node:path'
import { testInputFiles, gitContainsPath, hashFiles, isTestPath, isControlFile, scopedCompileRepair, safePath, describeFingerprintDifference, describeInputChanges } from '../../dotnet/index.ts'
import {PlanScopeError} from '../planning/planning-boundary.ts'
import {verifyObservedInputs} from '../../dotnet/compiler/observed-input-seal.ts'
import {compilerDependencyDrift} from '../../dotnet/compiler/compiler-provenance.ts'
import {buildRedEvidence,validateRedRows} from '../evidence/red-evidence.ts'
import {resumedInventoryIssue,reviewableRedTransitions,futureRedScopeIssue} from '../orchestration/pre-red-coordination.ts'

import {hash,failureDigest,identityFields,resultNames,methodInventory,classifier,redMismatch,greenFailure,greenFailureReason} from './tdd-diagnostics.ts'
import {preservesTestInventory as includesResults} from './test-result-inventory.ts'
import {nunitDecimalCaseEdits} from '../recovery/compile-repair.ts'
import {frozenTestEvidence} from '../orchestration/role-policy.ts'
import {recoveryRoute} from '../recovery/recovery-policy.ts'
export {redMismatch,greenFailure,greenFailureReason} from './tdd-diagnostics.ts'
export {nunitDecimalCaseEdits} from '../recovery/compile-repair.ts'

export function tddController(root,testProjects,check,fingerprint,compare,semanticCheck=undefined,{redCausePolicy=undefined,compileIsolation=undefined,verifyShared=undefined,retainRedDiagnostics=undefined,otherTasks=()=>[],testRoots=()=>[],additiveSolutions=()=>[]}={}){
  const testCriterion=s=>s.task.criteria.find(c=>c.kind==='test')
  const frozenResults=e=>e.results??e.redResults??[],frozenCases=e=>e.caseInventory??e.redCaseInventory??[]
  const completePass=run=>run?.classifier==='test_pass'&&run.outcome==='pass'&&run.exitCode===0&&!run.cleanupIncomplete&&run.fingerprint?.available&&run.fingerprint.tree&&Array.isArray(run.results)&&run.results.length>0&&run.results.every(r=>typeof r.name==='string'&&r.name.trim()&&r.outcome==='Passed')&&new Set(methodInventory(run)).size===run.results.length&&run.passed===run.results.length&&run.failed===0&&run.skipped===0&&Array.isArray(run.failures)&&!run.failures.length
  const pathKey=p=>process.platform==='win32'?p.toLowerCase():p
  const inventories=new WeakMap(),regressionAttested=new Map()
  const testDigest=(s,project,snapshot)=>{
    const delegated=new Set(additiveSolutions().map(pathKey))
    if(delegated.size){if(!verifyShared)throw Error('shared solution seal verifier unavailable');verifyShared()}
    const contract=[...s.task.testFiles,testCriterion(s)?.target,...(project?.inputs??[])].filter(Boolean)
    const candidates=[...testInputFiles(root,testProjects,{roots:testRoots()}),...(s.task.sharedFiles??[])]
    const stable=candidates.filter(p=>!delegated.has(pathKey(p)))
    return hashFiles(root,[...stable,...contract],snapshot)
  }
  const frozenDigest=(s,red,pendingAdditions=[])=>{
    const before=inventories.get(s)
    const now=before?.hash===red.testPatchHash?new Map():undefined
    const current=testDigest(s,red.testProject,now)
    if(!now||current===red.testPatchHash)return current
    const protectedPaths=new Set([...s.task.testFiles,testCriterion(s).target,...(red.testProject?.inputs??[]),
      ...(red.semanticCompilation?.observedInputs?.entries??[]).filter(e=>e.id.startsWith('workspace:')).map(e=>e.id.slice('workspace:'.length))].map(pathKey))
    // Keep the entire original test inventory. Accept a different path only
    // when another task owns it and its exact current bytes have a frozen RED.
    const attested=new Map()
    for(const task of otherTasks(s)){
      const evidence=inventories.get(task)
      const seal=frozenTestEvidence(task)
      if(!seal||evidence?.hash!==seal.testPatchHash)continue
      for(const path of task.task.testFiles){
        const verified=evidence.files.get(path)
        if(verified&&verified!=='missing'&&!isControlFile(path)&&!protectedPaths.has(pathKey(path)))attested.set(path,verified)
      }
    }
    for(const path of new Set([...before.files.keys(),...now.keys()])){
      if(before.files.get(path)===now.get(path))continue
      // During an audited pre-freeze replan only, permit exact newly added
      // unaccepted test sources, never changes to a prior frozen input.
      if(pendingAdditions.includes(path)&&!protectedPaths.has(pathKey(path))&&!isControlFile(path)&&/\.cs$/i.test(path)&&(!before.files.has(path)||before.files.get(path)==='missing')&&now.has(path)&&now.get(path)!=='missing')continue
      // Only a Host-qualified append-only regression RED can supersede an
      // existing evaluated test source. Its exact bytes remain frozen.
      if(regressionAttested.has(path)&&regressionAttested.get(path)===now.get(path))continue
      if(!attested.has(path)||attested.get(path)!==now.get(path))return current
    }
    return red.testPatchHash
  }
  const sameProject=(a,b)=>hash(a??null)===hash(b??null)
  const sameTarget=(a,b)=>pathKey(testCriterion(a)?.target??'')===pathKey(testCriterion(b)?.target??'')
  // Project identity and every original evaluated input remain immutable.
  const additiveProject=(before,after,allowed)=>!!before&&!!after&&hash(before.targets)===hash(after.targets)&&before.inputs.every(p=>after.inputs.includes(p))&&after.inputs.every(p=>before.inputs.includes(p)||allowed.has(p))
  const attestedProjectSources=s=>new Set(otherTasks(s).filter(task=>frozenTestEvidence(task)&&sameTarget(task,s)&&inventories.get(task)?.hash===frozenTestEvidence(task).testPatchHash).flatMap(task=>task.task.testFiles.filter(p=>/\.cs$/i.test(p)&&frozenTestEvidence(task).testProject?.inputs.includes(p))))
  const frozenInputsCurrent=(owner,pending=[])=>{
    const seal=frozenTestEvidence(owner)
    return owner.greenPassed&&hash(testCriterion(owner))===seal.commandHash&&frozenDigest(owner,seal,pending)===seal.testPatchHash
  }
  const preservesSharedProject=(owner,run,pending=[])=>{
    const seal=frozenTestEvidence(owner)
    return additiveProject(seal.testProject,run.testProject,new Set([...attestedProjectSources(owner),...pending.filter(p=>/\.cs$/i.test(p))]))&&includesResults(methodInventory(run),frozenCases(seal))&&includesResults(resultNames(run),frozenResults(seal))
  }
  const checkDiagnostic=(run,target)=>({
    classifier:run.classifier??'infra_failure',outcome:run.outcome,exitCode:run.exitCode??null,testTarget:target,
    summary:String(run.summary??run.classifier??'unverified').slice(0,1500),
    ...(run.compileErrors?.length?{compileErrors:run.compileErrors}:{}),
    ...(run.sdkDiagnostics?.length?{sdkDiagnostics:run.sdkDiagnostics}:{}),
    ...(run.classifier==='test_failure'?greenFailure(run):{})
  })
  const diagnosticReason=d=>d.classifier+': '+(d.compileErrors?.length?d.compileErrors.slice(0,3).map(e=>e.path+':'+e.line+' '+e.code+' '+e.message).join('; '):d.classifier==='test_failure'?greenFailureReason(d):d.summary)
  const conflict=(s,project)=>{const writable=new Set(s.task.codingFiles.map(pathKey));return project?.inputs?.find(p=>writable.has(pathKey(p)))}
  const production=s=>{
    // The only extra excluded path is a byte-sealed, add-only solution
    // registration. Without the independent host verifier, fail closed.
    const shared=s.task.sharedFiles??[]
    if(shared.length){if(!verifyShared)throw Error('shared solution seal verifier unavailable');verifyShared()}
    return fingerprint([...s.task.testFiles,...shared].map(p=>'./'+p))
  }
  const inspect=s=>inspectAssignedTests(root,s.task.testFiles,s.task)
  const quality=inspect
  const readSource=p=>{try{const target=resolve(root,safePath(root,p,'hash'));return existsSync(target)&&statSync(target).size<=131072?readFileSync(target,'utf8'):null}catch{return null}}
  const apiFacts=s=>s.task.codingFiles.filter(p=>/\.cs$/i.test(p)).flatMap(p=>publicApiFacts(p,readSource(p)))
  const friendFacts=s=>{
    const project=testCriterion(s)?.target
    if(!project)return []
    const testXml=readSource(project)
    const names=[...String(testXml??'').matchAll(/<AssemblyName>\s*([^<]+)\s*<\/AssemblyName>/gi)].map(m=>m[1].trim())
    // Inherited MSBuild properties are not evaluated here. A declared
    // assembly name or conventional project basename is only a candidate.
    if(names.length>1||names.some(n=>!/^[\w.-]+$/.test(n)))return []
    const assembly=names[0]??project.split('/').at(-1).replace(/\.csproj$/i,'')
    return friendAssemblyFacts(s.task.codingFiles.map(path=>({path,source:readSource(path)})),assembly)
  }
  // No repair may silently introduce a friend grant, even if a later
  // compiler invocation would accept it. Compare literal mentions, not an
  // evaluated assembly configuration; unrecognized syntax remains compiler territory.
  const friendGrantDigest=s=>hash(s.task.codingFiles.filter(p=>/\.(cs|csproj|props|targets)$/i.test(p)).map(path=>[path,(readSource(path)??'').split(/\r?\n/).filter(l=>/InternalsVisibleTo/i.test(l))]))
  const modifierIssues=s=>explicitApiModifierIssues(s.task,s.task.codingFiles.filter(p=>/\.cs$/i.test(p)).flatMap(p=>publicApiFacts(p,readSource(p),true)))
  const routeCompile=(s,errors)=>compileOwner(errors,apiFacts(s),s.task.criteria.filter(c=>c.kind==='review'),(p,line)=>readSource(p)?.split(/\r?\n/)[line-1],friendFacts(s))
  return {
    quality,
    apiFacts,
    friendFacts,
    friendGrantDigest,
    productionQualityIssues:s=>s.task.codingFiles.filter(p=>/\.(cs|csproj)$/i.test(p)).flatMap(p=>productionAssertionFindings(p,readSource(p))),
    modifierIssues,
    scaffoldStubIssues:(s,paths)=>scaffoldDefaultStubIssues(s.task,paths.filter(p=>/\.cs$/i.test(p)).map(path=>({path,source:readSource(path)}))),
    routeCompile,
    compileRepairSuggestions(s,errors){
      if(s.task.testFramework!=='nunit')return []
      const paths=[...new Set(errors.filter(e=>e.code==='CS0182').map(e=>e.path))]
      const eligible=s.task.testFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&isTestPath(p,testProjects))
      return paths.filter(p=>eligible.includes(p)).flatMap(path=>nunitDecimalCaseEdits(readSource(path),errors.filter(e=>e.path===path)).map(edit=>({path,...edit}))).slice(0,32)
    },
    codingInputDigest:s=>hashFiles(root,s.regressionCodingPaths??s.task.codingFiles),
    testSourceDigest:s=>hashFiles(root,s.task.testFiles.filter(p=>/\.cs$/i.test(p))),
    checkTdd(s,red,pendingAdditions=[]){return frozenDigest(s,red,pendingAdditions)===red.testPatchHash&&hash(testCriterion(s))===red.commandHash},
    productionBaselineCurrent(s,base){return !!base?.productionFingerprint?.available&&compare(base.productionFingerprint,production(s))==='same'},
    rebaseAfterOwnedRollback(s,base){
      const current=production(s)
      if(!sameOwnedRollbackContent(base?.productionFingerprint,current))throw Error('restored production inputs do not match original RED baseline')
      return {...base,productionFingerprint:current}
    },
    correctedRedSelectors(base,expected){
      const rows=base.baselineFailureRows??[],inventory=base.baselineInventory??[]
      if(!base.resumeAuthorGuard||!rows.length||!inventory.length)return expected
      return rows.map(row=>({name:row.name})).sort((a,b)=>a.name.localeCompare(b.name))
    },
    // Check each previously accepted suite once before committing new scaffold
    // writes. A compile failure may have no TRX; it is evidence of a regression,
    // never permission to alter the earlier frozen tests.
    async scaffoldGreen(s,signal){
      const groups=new Map()
      for(const owner of otherTasks(s).filter(t=>frozenTestEvidence(t))){
        const target=testCriterion(owner)?.target
        if(!target)return {status:'blocked',reason:'Previous GREEN test target unavailable'}
        const key=pathKey(target)
        if(!groups.has(key))groups.set(key,[])
        groups.get(key).push(owner)
      }
      for(const owners of groups.values()){
        const owner=owners[0],criterion=testCriterion(owner)
        if(signal.aborted||owners.some(t=>!frozenInputsCurrent(t)))return {status:'blocked',reason:'Previous GREEN frozen test inputs changed: '+criterion.target}
        const run=await check(owner,criterion,signal)
        const diagnostic=checkDiagnostic(run,criterion.target)
        const stable=!signal.aborted&&!run.cleanupIncomplete&&run.fingerprint?.available&&run.fingerprint.tree&&owners.every(t=>frozenInputsCurrent(t))
        if(stable&&completePass(run)&&owners.every(t=>preservesSharedProject(t,run)))continue
        const known=[...s.task.codingFiles,...owners.flatMap(t=>[...t.task.codingFiles,...(frozenTestEvidence(t).testProject?.inputs??[])])]
        const compiler=run.classifier==='compile_failure'&&Number.isInteger(run.exitCode)&&run.exitCode!==0&&scopedCompileRepair(run.compileErrors,known).length>0&&run.compileErrors.every(e=>/^CS\d+$/.test(e.code)&&typeof e.message==='string'&&e.message.trim())
        const failedTests=run.classifier==='test_failure'&&run.outcome==='fail'&&Number.isInteger(run.exitCode)&&run.exitCode!==0&&owners.every(t=>preservesSharedProject(t,run))&&!observedRedSelectors(run).reason
        return {status:stable&&(compiler||failedTests)?'fail':'blocked',reason:'Previous GREEN after scaffold: '+criterion.target+'; '+diagnosticReason(diagnostic),diagnostic}
      }
      return {status:'pass'}
    },
    async baseline(s,signal){
      const target=testCriterion(s).target
      // A genuinely new, declared test project has no historical tests. Do
      // not confuse a deleted/ignored or failing existing project with this case.
      if(!signal.aborted&&s.task.testFiles.includes(target)&&!existsSync(resolve(root,target))&&!gitContainsPath(root,target))return {comparable:true,newProject:true,failures:[],productionFingerprint:production(s)}
      const beforeTestHash=testDigest(s),baselineCommandHash=hash(testCriterion(s))
      // Retain original assigned existing sources only for qualification of
      // already satisfied behavior. Changed originals must be reviewable.
      let sourceBudget=64000
      const originalTestSources=s.task.testFiles.filter(p=>existsSync(resolve(root,p))).map(path=>{
        const digest=hashFiles(root,[path]),source=/\.cs$/i.test(path)?readSource(path):null
        const bytes=typeof source==='string'?Buffer.byteLength(source):Infinity
        if(bytes<=sourceBudget){sourceBudget-=bytes;return {path,digest,source}}
        return {path,digest}
      })
      const run=await check(s,testCriterion(s),signal)
      const failures=run.failures??[],baselineTestHash=testDigest(s,run.testProject)
      const earlier=otherTasks(s).filter(task=>frozenTestEvidence(task)&&sameTarget(task,s))
      const pending=s.replanTestFiles??[]
      const compileErrors=!signal.aborted&&run.classifier==='compile_failure'&&run.fingerprint?.available&&run.fingerprint.tree&&!run.cleanupIncomplete&&beforeTestHash===testDigest(s)&&baselineCommandHash===hash(testCriterion(s))?scopedCompileRepair(run.compileErrors,s.task.testFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&isTestPath(p,testProjects))):[]
      const frozenCurrent=earlier.every(task=>frozenInputsCurrent(task,pending))
      if(!frozenCurrent||earlier.some(task=>{
        const seal=frozenTestEvidence(task),priorPassed=new Set((run.results??[]).filter(r=>r.outcome==='Passed').map(redRowKey))
        const preserveEarlier=run.classifier==='test_pass'||pending.length>0&&run.classifier==='test_failure'&&frozenCases(seal).length>0&&frozenCases(seal).every(id=>priorPassed.has(id))
        return !preserveEarlier||!preservesSharedProject(task,run,pending)
      })){
        const diagnostic=checkDiagnostic(run,target)
        // Preserve the actual reason before the shared-project inventory gate
        // returns. Only current, assigned test sources may enter compile repair.
        return {comparable:false,failures:failures.map(f=>f.name),reason:'Shared test project baseline must preserve every previous GREEN test and evaluated input; '+(!frozenCurrent?'frozen input or command changed; ':'')+diagnosticReason(diagnostic),diagnostic,productionFingerprint:production(s),...(frozenCurrent&&compileErrors.length?{compileErrors,compileRoute:routeCompile(s,compileErrors)}:{})}
      }
      const recovery=run.classifier==='test_failure'&&!signal.aborted&&beforeTestHash===testDigest(s)&&baselineCommandHash===hash(testCriterion(s))&&failures.length>0&&failures.length<=256&&new Set(failures.map(f=>f.name)).size===failures.length&&failures.every(f=>typeof f.name==='string'&&f.name.length<=1000&&typeof f.message==='string'&&f.message.trim())
      if(recovery){
        const issue=futureRedScopeIssue(s.task,otherTasks(s).filter(t=>!frozenTestEvidence(t)&&!(t.attempts>0)).map(t=>t.task),failures)
        if(issue)return {comparable:false,failures:failures.map(f=>f.name),reason:issue.reason,productionFingerprint:production(s),...(run.fingerprint?.available&&run.fingerprint.tree?{planConflict:{...issue,fingerprint:run.fingerprint,testTarget:target}}:{})}
      }
      let resumeAuthorGuard
      if(recovery&&s.resumeTestAuthoring===true&&!s.resumeAuthorRefresh){
        const paths=s.task.testFiles.filter(p=>/\.cs$/i.test(p)),sources=paths.map(path=>({path,source:readSource(path)}))
        if(sources.every(row=>row.source!==null)&&sources.reduce((n,row)=>n+Buffer.byteLength(row.source),0)<=65536){
          resumeAuthorGuard={sources,inventory:(run.results??[]).map(r=>({key:redRowKey(r),outcome:r.outcome})),outsideHash:hashFiles(root,[...testInputFiles(root,testProjects),...s.task.testFiles,...(s.task.sharedFiles??[]),...(run.testProject?.inputs??[])].filter(p=>!paths.includes(p)))}
        }
      }
      const extensionPaths=s.extensionRepairPaths??[]
      const extensionGuard=recovery&&extensionPaths.length?{paths:[...extensionPaths],outsideHash:hashFiles(root,[...testInputFiles(root,testProjects),...s.task.testFiles,...(s.task.sharedFiles??[]),...(run.testProject?.inputs??[])].filter(p=>!extensionPaths.includes(p)))}:undefined
      const recoveryEvidence=recovery?{...(resumeAuthorGuard?{resumeAuthorGuard}:{}),...(extensionGuard?{extensionGuard}:{}),recoveryFailures:failures.map(f=>({name:f.name,message:f.message.slice(0,1000)})),baselineTestHash,baselineCommandHash,baselineFailureHash:failureDigest(failures),baselineResults:resultNames(run),baselineFailureRows:failures.map(f=>({name:f.name,message:f.message,...identityFields(f)}))}:{}
      const diagnostic=['test_pass','test_failure'].includes(run.classifier)?undefined:checkDiagnostic(run,target)
      return {baselineTestProject:run.testProject,baselineResults:resultNames(run),baselineCaseInventory:methodInventory(run),...(completePass(run)&&beforeTestHash===testDigest(s)&&baselineCommandHash===hash(testCriterion(s))?{passingBaseline:{sources:originalTestSources,commandHash:baselineCommandHash}}:{}),...(s.resumeTestAuthoring||s.testingRepair?.regression||earlier.length?{baselineInventory:(run.results??[]).map(r=>({key:redRowKey(r),outcome:r.outcome}))}:{}),...recoveryEvidence,...(compileErrors.length?{compileErrors,compileRoute:routeCompile(s,compileErrors)}:{}),comparable:['test_pass','test_failure'].includes(run.classifier),failures:(run.failures??[]).map(f=>f.name),productionFingerprint:production(s),...(diagnostic?{reason:diagnosticReason(diagnostic),diagnostic}:{})}
    },
    expandTestingBaseline(s,base,nextTask,signal){
      const additions=nextTask.testFiles.filter(p=>!s.task.testFiles.includes(p))
      if(signal.aborted||!base.comparable||frozenTestEvidence(s)||!additions.length||additions.some(p=>!base.baselineTestProject?.inputs?.includes(p))||compare(base.productionFingerprint,production(s))!=='same')throw Error('Testing expansion cannot preserve original production baseline or evaluated test inventory')
      const next={...s,task:nextTask},productionFingerprint=production(next)
      if(!productionFingerprint?.available||!productionFingerprint.tree||compare(base.productionFingerprint,production(s))!=='same')throw Error('Testing expansion source seal unavailable')
      return {...base,productionFingerprint}
    },
    async repairMissingScaffold(s,base,route,repair,signal){
      const paths=route.paths??[],same=(a,b)=>a?.available&&a.tree&&b?.available&&b.tree&&compare(a,b)==='same'
      if(signal.aborted||frozenTestEvidence(s)||!paths.length||route.owner!=='coding'||paths.some(p=>!s.task.codingFiles.includes(p)||!/\.cs$/i.test(p)||isTestPath(p,testProjects)||existsSync(resolve(root,p))||gitContainsPath(root,p))||!same(base.productionFingerprint,production(s)))throw Error('Missing scaffold repair cannot preserve original baseline')
      const outside=()=>fingerprint(paths.map(p=>'./'+p)),before=outside(),testHash=testDigest(s,base.baselineTestProject),friends=friendGrantDigest(s)
      if(!before?.available||!before.tree)throw Error('Missing scaffold outside scope seal unavailable')
      await repair()
      if(signal.aborted||paths.some(p=>!existsSync(resolve(root,p)))||testDigest(s,base.baselineTestProject)!==testHash||friendGrantDigest(s)!==friends||!same(before,outside()))throw Error('Missing scaffold repair modified unrelated or test inputs')
      const productionFingerprint=production(s)
      if(!productionFingerprint?.available||!productionFingerprint.tree)throw Error('Missing scaffold production seal unavailable')
      return {...base,productionFingerprint}
    },
    attestRegression(s,repair){
      if(!repair?.regression||s.testingRepair!==repair||!s.red?.valid||!this.checkTdd(s,s.red))throw Error('regression attestation requires the current verified RED')
      const others=otherTasks(s).filter(task=>frozenTestEvidence(task))
      if(!others.length)return
      const evidence=inventories.get(s),previous=new Map(regressionAttested)
      if(evidence?.hash!==s.red.testPatchHash||!repair.paths.length)throw Error('regression source inventory unavailable')
      try{
        for(const path of repair.paths){
          const current=evidence.files.get(path),original=repair.originalSources?.find(row=>row.path===path)
          if(!original||!current||current==='missing'||!s.task.testFiles.includes(path)||isControlFile(path)||!/\.cs$/i.test(path)||others.some(task=>[...task.task.testFiles,...(task.task.sharedFiles??[])].some(p=>pathKey(p)===pathKey(path))||frozenTestEvidence(task).semanticCompilation?.compilerProvenance&&(frozenTestEvidence(task).testProject?.inputs??[]).some(p=>pathKey(p)===pathKey(path))))throw Error('regression source scope is not independently owned: '+path)
          regressionAttested.set(path,current)
        }
        if(others.some(task=>!this.checkTdd(task,frozenTestEvidence(task))))throw Error('regression changed unrelated frozen test inputs')
      }catch(error){regressionAttested.clear();for(const [path,digest] of previous)regressionAttested.set(path,digest);throw error}
    },
    async repairTests(s,repair,signal,requestedPaths){
      const eligible=s.task.testFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&isTestPath(p,testProjects))
      const paths=requestedPaths??eligible
      if(signal.aborted||!paths.length||paths.some(p=>!eligible.includes(p))||new Set(paths).size!==paths.length)throw Error('RED test-source repair has no eligible paths')
      const outside=()=>fingerprint(paths.map(p=>'./'+p))
      const before=outside()
      if(!before?.available||!before.tree)throw Error('RED test-source repair fingerprint unavailable')
      const result=await repair()
      if(signal.aborted||compare(before,outside())!=='same')throw Error('inputs outside assigned test-source repair changed')
      if(s.testingRepair?.regression)for(const {path,source} of s.testingRepair.originalSources){
        const original=source.split(/\r?\n/);let i=0
        for(const line of readSource(path)?.split(/\r?\n/)??[])if(line===original[i])i++
        if(i!==original.length)throw Error('regression repair changed existing test source: '+path)
      }
      return result
    },
    async rebaselineExtensionRecovery(s,base,signal){
      if(!base.resumeAuthorGuard&&!base.extensionGuard)return base
      const currentTestHash=testDigest(s,base.baselineTestProject)
      if(currentTestHash===base.baselineTestHash)return base
      if(base.resumeAuthorGuard){
        const guard=base.resumeAuthorGuard,paths=guard.sources.map(row=>row.path)
        const outside=project=>hashFiles(root,[...testInputFiles(root,testProjects),...s.task.testFiles,...(s.task.sharedFiles??[]),...(project?.inputs??[])].filter(p=>!paths.includes(p)))
        if(signal.aborted||!this.productionBaselineCurrent(s,base)||outside(base.baselineTestProject)!==guard.outsideHash||hash(testCriterion(s))!==base.baselineCommandHash)throw Error('Resumed Testing changed inputs outside qualified test authoring scope')
        s.resumeAuthorRefresh=true
        let next
        try{next=await this.baseline(s,signal)}finally{s.resumeAuthorRefresh=false}
        const inventory=next.baselineInventory??[]
        const transitions=reviewableRedTransitions(guard.inventory,inventory,guard.sources,readSource)
        const issue=resumedInventoryIssue(guard.inventory,inventory,transitions.map(row=>row.key))
        if(issue||!next.comparable||!next.recoveryFailures?.length||!sameProject(base.baselineTestProject,next.baselineTestProject)||outside(next.baselineTestProject)!==guard.outsideHash||compare(base.productionFingerprint,next.productionFingerprint)!=='same')throw Error('Resumed test requalification failed: '+(issue??'missing fresh RED or unchanged production evidence'))
        if(transitions.length>64)throw Error('Resumed test contract transition review exceeds bounded inventory')
        s.resumedTestReview={originalSources:guard.sources.filter(row=>readSource(row.path)!==row.source),originalCaseCount:guard.inventory.length,currentCaseCount:inventory.length,transitions}
        // Requalification is provisional. Independent RED review must accept
        // the current source and every changed expectation before Coding.
        return {...next,resumeAuthorGuard:guard}
      }
      if(!base.extensionGuard||!base.recoveryFailures?.length)return base
      const {paths,outsideHash}=base.extensionGuard
      const unchanged=hashFiles(root,[...testInputFiles(root,testProjects),...s.task.testFiles,...(s.task.sharedFiles??[]),...(base.baselineTestProject?.inputs??[])].filter(p=>!paths.includes(p)))===outsideHash
      if(!unchanged)return base // Ordinary recovery remains strict for unrelated test edits.
      const next=await this.rebaselineAfterQualityRepair(s,base,signal)
      if(next.baselineFailureHash!==base.baselineFailureHash||!includesResults(next.baselineCaseInventory??[],base.baselineCaseInventory??[]))throw Error('Extension recovery changed original RED failure inventory')
      return next
    },
    async rebaselineAfterQualityRepair(s,base,signal){
      if(!base.recoveryFailures?.length||testDigest(s,base.baselineTestProject)===base.baselineTestHash)return base
      if(signal.aborted||!base.productionFingerprint?.available||compare(base.productionFingerprint,production(s))!=='same'||hash(testCriterion(s))!==base.baselineCommandHash)throw Error('production or command changed during test quality repair')
      const next=await this.baseline(s,signal)
      if(!next.comparable||!next.recoveryFailures?.length||!includesResults(next.baselineResults,base.baselineResults)||!includesResults(next.baselineCaseInventory??[],base.baselineCaseInventory??[])||!base.baselineFailureRows.every(old=>next.baselineFailureRows.some(f=>redRowKey(f)===redRowKey(old)&&f.message===old.message))||compare(base.productionFingerprint,next.productionFingerprint)!=='same')throw Error('test quality repair did not preserve original baseline failures and inventory')
      return next
    },
    async red(s,base,expected,signal){
      if(signal.aborted)return {valid:false,reason:'RED cancelled'}
      const beforeProduction=production(s)
      if(!base.productionFingerprint?.available||compare(base.productionFingerprint,beforeProduction)!=='same')return {valid:false,reason:'production changed before RED: '+describeFingerprintDifference(base.productionFingerprint,beforeProduction)}
      const issues=quality(s)
      if(issues.length)return {valid:false,reason:'RED test quality failed: '+issues.length+' finding(s)',qualityIssues:issues}
      const qualifyExisting=expected===null
      if(qualifyExisting&&(!base.comparable||base.failures?.length||!base.newProject&&!base.passingBaseline||s.testingRepair))return {valid:false,reason:'Already-satisfied requires an unchanged comparable passing or genuinely new test baseline; no historical failures may be erased'}
      const invalid=qualifyExisting?null:redExpectationError(expected,base.failures,base.recoveryFailures)
      if(invalid)return {valid:false,reason:'invalid RED contract: '+invalid}
      const initialProject=base.baselineTestProject
      const beforeInputs=new Map()
      let testPatchHash=testDigest(s,initialProject,beforeInputs)
      const commandHash=hash(testCriterion(s))
      const recovering=!qualifyExisting&&expected.some(e=>base.failures.includes(e.name))
      if(recovering&&(!base.baselineFailureHash||testPatchHash!==base.baselineTestHash||commandHash!==base.baselineCommandHash))return {valid:false,reason:'existing RED requires unchanged baseline test inputs and command'}
      let semanticReceipt
      if(semanticCheck){
        const compiled=await semanticCheck(s,testCriterion(s),signal)
        if(signal.aborted)return {valid:false,reason:'semantic compilation cancelled'}
        if(!compiled?.fingerprint?.available||!compiled.semanticCompilation?.completeConsole||!['pass','fail'].includes(compiled.outcome))return {valid:false,reason:'semantic compilation unverified: '+String(compiled?.summary??'missing evidence').slice(0,1200)}
        if(compiled.outcome==='fail'){
          const compileErrors=scopedCompileRepair(compiled.compileErrors,s.task.testFiles)
          return {valid:false,reason:'semantic compilation failed: '+String(compiled.summary??'compiler/analyzer error').slice(0,1200),...(compileErrors.length?{compileErrors,testPatchHash,testProject:initialProject,compileRoute:routeCompile(s,compileErrors)}:{})}
        }
        if(testDigest(s,initialProject)!==testPatchHash||compare(beforeProduction,production(s))!=='same')return {valid:false,reason:'inputs changed during semantic compilation'}
        semanticReceipt=compiled
      }
      const targets=compileIsolation?.(s)??[]
      const criterion=targets.length||semanticReceipt?{...testCriterion(s),...(targets.length?{compileIsolation:targets}:{}),...(semanticReceipt?{preparedCompilation:semanticReceipt}:{})}:testCriterion(s)
      const run=await check(s,criterion,signal)
      if(run.classifier==='plan_layout_failure')throw new PlanScopeError(run.summary,'PLAN_COMPILE_INPUT_OVERLAP','tasks.testFiles')
      if(signal.aborted)return {valid:false,reason:'RED cancelled during execution'}
      if(semanticReceipt&&compare(semanticReceipt.fingerprint,run.fingerprint)!=='same')return {valid:false,reason:'semantic compilation evidence stale before RED acceptance'}
      const afterInputs=new Map(),afterTestHash=testDigest(s,initialProject,afterInputs)
      const afterProduction=production(s),changes=[]
      if(afterTestHash!==testPatchHash)changes.push('test inputs: '+describeInputChanges(beforeInputs,afterInputs))
      if(compare(beforeProduction,afterProduction)!=='same')changes.push('production/outside-test scope: '+describeFingerprintDifference(beforeProduction,afterProduction))
      if(changes.length)return {valid:false,reason:'inputs changed during RED: '+changes.join('; ')+(run.outcome==='unverified'?'; SDK check: '+String(run.summary??'unverified').slice(0,700):'')}
      const testProject=run.testProject??initialProject
      if(conflict(s,testProject))return {valid:false,reason:'evaluated test input overlaps Coding scope: '+conflict(s,testProject)}
      if(recovering&&!sameProject(initialProject,run.testProject))return {valid:false,reason:'existing RED evaluated test project changed'}
      const sharedProject=otherTasks(s).some(task=>frozenTestEvidence(task)&&sameTarget(task,s))
      if(sharedProject&&!additiveProject(initialProject,run.testProject,new Set(s.task.testFiles.filter(p=>/\.cs$/i.test(p)))))return {valid:false,reason:'Shared test project RED changed existing evaluated inputs or added unassigned inputs'}
      const frozenInputs=qualifyExisting||otherTasks(s).length?new Map():undefined
      testPatchHash=testDigest(s,testProject,frozenInputs)
      const seal={testPatchHash,commandHash,testProject,workspaceFingerprint:run.fingerprint,...(semanticReceipt?{semanticCompilation:semanticReceipt.semanticCompilation}:{})}
      const results=resultNames(run),cases=methodInventory(run)
      const preservesBaseline=includesResults(results,base.baselineResults??[])&&includesResults(cases,base.baselineCaseInventory??[])
      if(qualifyExisting){
        if(!completePass(run)||!run.testProject||!Array.isArray(testProject.inputs)||!preservesBaseline)return {valid:false,reason:'Already-satisfied requires complete current passing execution and preserved baseline test identities'}
        if(base.passingBaseline?.commandHash!==undefined&&base.passingBaseline.commandHash!==commandHash)return {valid:false,reason:'Already-satisfied test command differs from baseline'}
        if(!base.newProject&&!additiveProject(initialProject,testProject,new Set(s.task.testFiles.filter(p=>/\.cs$/i.test(p)))))return {valid:false,reason:'Already-satisfied changed evaluated test project inputs'}
        const originalSources=[]
        for(const row of base.passingBaseline?.sources??[]){
          if(hashFiles(root,[row.path])===row.digest)continue
          if(typeof row.source!=='string'||!existsSync(resolve(root,row.path)))return {valid:false,reason:'Changed original test source cannot be independently compared: '+row.path}
          originalSources.push({path:row.path,source:row.source})
        }
        if(!s.task.testFiles.some(p=>/\.cs$/i.test(p)&&testProject.inputs.includes(p)))return {valid:false,reason:'Already-satisfied requires evaluated assigned test sources'}
        const satisfaction={kind:'already-satisfied',...seal,results,caseInventory:cases}
        inventories.set(s,{hash:testPatchHash,files:frozenInputs})
        return {valid:false,reason:'Actual passing tests, not RED',satisfaction,originalSources,run}
      }
      if(run.classifier==='test_pass'){
        const mismatch=redMismatch(expected,base.failures,run,base.baselineFailureRows??[])
        // A fully passing suite is never RED. Do not invite the model to force
        // failures in already satisfied behavior without a distinct planned case.
        return {valid:false,reason:'RED requires actual failing tests; test_pass; '+(mismatch?.reason??'no failures'),testPatchHash,commandHash}
      }
      if(run.classifier!=='test_failure'){
        const compileErrors=['compile_failure','infra_failure'].includes(run.classifier)?scopedCompileRepair(run.compileErrors,s.task.testFiles):[]
        return {valid:false,reason:'RED requires actual failing tests; '+String(run.classifier??run.outcome??'unverified')+': '+String(run.summary??'no trusted TRX result').slice(0,1500),...(compileErrors.length?{compileErrors,testPatchHash,testProject,compileRoute:routeCompile(s,compileErrors)}:{})}
      }
      const failures=run.failures??[]
      if(!s.testingRepair&&run.fingerprint?.available&&run.fingerprint.tree){
        const issue=futureRedScopeIssue(s.task,otherTasks(s).filter(t=>!frozenTestEvidence(t)&&!t.attempts).map(t=>t.task),failures)
        if(issue)return {valid:false,reason:issue.reason,planConflict:{...issue,fingerprint:run.fingerprint,testTarget:testCriterion(s).target}}
      }
      if(!preservesBaseline)return {valid:false,reason:'RED removed previously executed baseline tests'}
      if(s.testingRepair?.regression||sharedProject){
        const issue=resumedInventoryIssue(base.baselineInventory,(run.results??[]).map(r=>({key:redRowKey(r),outcome:r.outcome})))
        if(issue)return {valid:false,reason:(sharedProject?'Shared test project RED: ':'regression RED: ')+issue}
      }
      if(recovering&&(failureDigest(failures)!==base.baselineFailureHash||hash(results)!==hash(base.baselineResults)||hash(cases)!==hash(base.baselineCaseInventory??cases)))return {valid:false,reason:'existing RED did not reproduce the trusted baseline failures and test inventory'}
      const mismatch=redMismatch(expected,base.failures,run,base.baselineFailureRows??[])
      if(mismatch)return {valid:false,...mismatch,testPatchHash,commandHash,testProject}
      // An existing baseline failure may not silently change into an unrelated failure.
      if(base.baselineFailureRows?.some(old=>!failures.some(f=>redRowKey(f)===redRowKey(old)&&f.message===old.message)))return {valid:false,reason:'original baseline failure was not preserved during RED'}

      const selection=resolveRedSelectors(expected,run.results??[])
      if(selection.reason)return {valid:false,reason:selection.reason}
      const exactExpected=selection.selected.flatMap(({indexes})=>indexes.map(i=>run.results[i].name))
      if(!includesResults(results,exactExpected))return {valid:false,reason:'RED did not execute every expected test'}
      const rowIssue=validateRedRows(failures)
      if(rowIssue)return {valid:false,reason:'RED actual failure cause evidence invalid: '+rowIssue}
      const {evidence:failureEvidence,raw:rawDiagnostics}=buildRedEvidence(failures,s.task)
      const causeTask=s.regressionCodingPaths?{...s.task,codingFiles:[...new Set([...s.task.codingFiles,...s.regressionCodingPaths])]}:s.task
      const causeIssues=redCausePolicy?.(failures,causeTask)??[]
      if(causeIssues.length){
        const evidence={results:(run.results??[]).map(r=>({name:r.name,outcome:r.outcome,...identityFields(r)})),failures:causeIssues}
        return {valid:false,reason:'RED contains non-contract failures: '+causeIssues.map(i=>i.name+': '+i.cause).join('; ').slice(0,3000),testPatchHash,commandHash,testProject,...(evidence.results.length<=1024&&JSON.stringify(evidence).length<=64000?{repairKind:'test',evidence}:{})}
      }
      const result=verifyRed({testPatchHash,commandHash,fixFrozen:false,classifier:classifier(run)})
      if(result.verdict==='valid_red'&&frozenInputs)inventories.set(s,{hash:testPatchHash,files:frozenInputs})
      if(result.verdict==='valid_red')retainRedDiagnostics?.(s,failureEvidence,rawDiagnostics)
      return {valid:result.verdict==='valid_red',reason:result.reasons.join(', '),...seal,fingerprint:result.fingerprint,baseline:base.failures,newProject:base.newProject===true,recovered:recovering,redResults:results,redCaseInventory:cases,redExpected:exactExpected,expectedSelectors:structuredClone(expected),redDiagnostic:greenFailure(run),failureEvidence}
    },
    // Approval is not a test result. Re-run the same RED on the restored
    // production sources, retaining the original historical baseline and
    // exact frozen test inventory. Never manufacture a replacement receipt.
    async refreshRedBaseline(s,base,signal,confirm){
      if(signal.aborted||!base?.comparable||!base.productionFingerprint?.available)return null
      const current=production(s)
      if(compare(base.productionFingerprint,current)==='same')return null
      const tests=testDigest(s,base.baselineTestProject),command=hash(testCriterion(s))
      const accepted=await confirm(base.productionFingerprint,current,()=>production(s))
      if(signal.aborted||testDigest(s,base.baselineTestProject)!==tests||hash(testCriterion(s))!==command||compare(accepted,production(s))!=='same')throw Error('RED recovery inputs changed after confirmation')
      // Retain the original baseline failures and executed test inventory.
      // This is only permission to attempt a new RED, not acceptance.
      return {...base,productionFingerprint:accepted}
    },
    async requalifyRed(s,old,base,signal,executeRed=(...args)=>this.red(...args)){
      if(signal.aborted||!old?.valid||!base?.comparable||!this.checkTdd(s,old)||!Array.isArray(old.expectedSelectors))throw Error('workspace recovery: original frozen RED unavailable')
      const nextBase={...base,productionFingerprint:production(s)}
      const next=await executeRed(s,nextBase,old.expectedSelectors,signal)
      if(!next.valid||next.testPatchHash!==old.testPatchHash||next.commandHash!==old.commandHash||!sameProject(old.testProject,next.testProject)||hash(next.redCaseInventory)!==hash(old.redCaseInventory)||hash([...next.redExpected].sort())!==hash([...old.redExpected].sort()))throw Error('workspace recovery: frozen RED could not be reproduced: '+String(next.reason??'changed test inventory'))
      return {red:next,baseline:nextBase}
    },
    async repairScaffold(s,base,red,paths,repair,signal){
      // A pre-RED rebase is permitted only for new-project stubs. Guard the
      // original test patch and all workspace inputs except those exact files.
      if(signal.aborted||frozenTestEvidence(s)||!base.newProject||!paths.length||paths.some(p=>!s.task.codingFiles.includes(p)||!(/\.cs$/i.test(p))||isControlFile(p)||isTestPath(p,testProjects))||!red.compileErrors?.length||red.compileRoute?.owner!=='coding'||paths.some(p=>!red.compileRoute.paths?.includes(p))||!red.compileErrors.every(e=>['CS0117','CS0122'].includes(e.code)&&s.task.testFiles.includes(e.path)))throw Error('scaffold API repair not eligible')
      const route=routeCompile(s,red.compileErrors)
      if(route.owner!=='coding'||paths.some(p=>!route.paths?.includes(p)))throw Error('scaffold API repair cause no longer established')
      const same=(a,b)=>a?.available&&b?.available&&compare(a,b)==='same'
      if(!same(base.productionFingerprint,production(s))||!red.testPatchHash||testDigest(s,red.testProject)!==red.testPatchHash)throw Error('inputs changed before scaffold API repair')
      const outside=()=>fingerprint(paths.map(p=>'./'+p))
      const before=outside()
      if(!before?.available||!before.tree)throw Error('scaffold API repair fingerprint unavailable')
      const beforeFiles=hashFiles(root,paths),beforeFriends=friendGrantDigest(s)
      await repair()
      if(friendGrantDigest(s)!==beforeFriends)throw Error('scaffold API repair changed friend-assembly declarations')
      if(signal.aborted||testDigest(s,red.testProject)!==red.testPatchHash||!same(before,outside()))throw Error('inputs outside scaffold API repair changed')
      if(beforeFiles===hashFiles(root,paths))throw Error('scaffold API repair made no changes; compilation not repeated')
      const productionFingerprint=production(s)
      if(!productionFingerprint?.available||!productionFingerprint.tree||testDigest(s,red.testProject)!==red.testPatchHash||!same(before,outside()))throw Error('scaffold API repair baseline unavailable or outside inputs changed')
      return {...base,productionFingerprint}
    },
    // Only existing production C# sources, never project/control files or tests.
    refactorPaths(s){
      return s.task.codingFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&!isTestPath(p,testProjects)&&existsSync(resolve(root,p)))
    },
    async runRefactor(s,red,paths,greenSnapshot,refactor,signal,recovery){
      const same=(a,b)=>a?.available&&a.tree&&b?.available&&b.tree&&compare(a,b)==='same'
      const eligible=this.refactorPaths(s),frozen=new Set([...s.task.testFiles,...(red?.testProject?.inputs??[])].map(pathKey))
      if(signal.aborted||!red?.valid||!s.greenPassed||!paths.length||paths.some(p=>!eligible.includes(p)||frozen.has(pathKey(p)))||new Set(paths).size!==paths.length)throw Error('refactor not eligible')
      if(!this.checkTdd(s,red))throw Error('refactor requires current trusted GREEN')
      const outside=()=>fingerprint(paths.map(p=>'./'+p))
      const before=outside(),beforeFiles=hashFiles(root,paths),beforeFriends=friendGrantDigest(s)
      if(!before?.available||!before.tree)throw Error('refactor scope fingerprint unavailable')
      // Reuse the exact owned mutation journal used by Scaffold/Coding.
      // No restoration is allowed after an unconfirmed tool write, process
      // teardown, cancellation, or unrelated workspace change.
      const transaction=recovery?.transaction
      if(recovery&&!transaction)throw Error('refactor rollback transaction unavailable')
      if(!same(greenSnapshot,fingerprint()))throw Error('refactor requires current trusted GREEN')
      const guard=async(owned=true)=>{
        await recovery?.assertSettled?.()
        if(signal.aborted||!this.checkTdd(s,red)||!same(before,outside()))throw Error('inputs outside refactor scope or frozen tests changed')
        if(owned)transaction?.assertRestorable()
        const violation=paths.some(p=>!existsSync(resolve(root,p)))||friendGrantDigest(s)!==beforeFriends
        if(violation&&!transaction)throw Error('refactor deleted assigned source or changed friend-assembly declarations')
        if(violation&&!owned)throw Error('refactor rollback did not restore API declarations')
        return violation
      }
      await guard()
      // Exceptions from an optional author or a bounded repair are not
      // engineering defects. Qualify the settled owned state before deciding
      // whether it can be safely discarded.
      let result,failure
      const activate=async action=>{
        try{return await action()}catch(error){
          if(error?.cleanupUnconfirmed||signal.aborted||!recovery)throw error
          failure=String(error).slice(0,2000)
          return {structured:{verdict:'blocked',detail:failure}}
        }
      }
      result=await activate(refactor)
      if(await guard())result={structured:{verdict:'blocked',detail:'Refactor deleted assigned source or changed friend-assembly declarations'}}
      let knownDigest=hashFiles(root,paths)
      const changed=beforeFiles!==knownDigest
      if(!recovery||!changed){
        transaction?.commit()
        return {result,changed}
      }
      const verify=async()=>{
        const snapshot=fingerprint()
        if(!snapshot?.available||!snapshot.tree)throw Error('refactor verification snapshot unavailable')
        const verified=await recovery.verify(snapshot)
        if(verified.status==='pass'&&!same(snapshot,verified.run?.fingerprint))throw Error('refactor GREEN evidence stale or unavailable')
        return verified
      }
      let verdict=result,verified
      for(let attempt=0;attempt<=2;attempt++){
        if(verdict?.structured?.verdict!=='pass')break
        const beforeCheck=hashFiles(root,paths)
        if(beforeCheck!==knownDigest)throw Error('refactor sources changed before verification')
        try{verified=await verify()}catch(error){
          if(error?.cleanupUnconfirmed||signal.aborted)throw error
          failure=String(error).slice(0,2000)
          await guard()
          if(hashFiles(root,paths)!==knownDigest)throw Error('refactor verification changed assigned sources')
          break
        }
        await guard()
        if(hashFiles(root,paths)!==beforeCheck)throw Error('refactor verification changed assigned sources')
        if(verified.status==='pass'){transaction.commit();return {result:verdict,changed:true,verifiedGreen:verified}}
        failure=verified.reason
        const errors=scopedCompileRepair(verified.run?.compileErrors,paths)
        const repairable=verified.status==='fail'&&(verified.run?.classifier==='test_failure'||(verified.run?.classifier==='compile_failure'&&errors.length>0))
        if(!repairable||attempt===2)break
        if(!same(verified.run?.fingerprint,fingerprint()))throw Error('refactor failure evidence is stale; rollback not authorized')
        const digest=hashFiles(root,paths)
        if(digest!==knownDigest)throw Error('refactor sources changed before repair')
        verdict=await activate(()=>recovery.repair({attempt:attempt+1,reason:verified.reason,compileErrors:errors,failures:verified.failure?.failures??[]}))
        if(await guard())verdict={structured:{verdict:'blocked',detail:'Refactor repair violated assigned source or friend-assembly contract'}}
        knownDigest=hashFiles(root,paths)
        if(digest===knownDigest)break
      }
      await guard()
      if(hashFiles(root,paths)!==knownDigest)throw Error('refactor sources changed before rollback')
      if(recoveryRoute('optional-refactor-failed',{verified:true,safe:!!transaction}).action!=='rollback')throw Error('Refactor rollback not authorized')
      const restored=transaction.rollback()
      if(restored.status!=='restored')throw Error('refactor rollback conflict: '+JSON.stringify(restored.conflicts))
      await guard(false)
      if(hashFiles(root,paths)!==beforeFiles)throw Error('refactor checkpoint digest mismatch')
      verified=await verify()
      await guard(false)
      if(hashFiles(root,paths)!==beforeFiles)throw Error('refactor rollback verification changed assigned sources')
      if(verified.status!=='pass')throw Error('refactor rollback verification failed: '+verified.reason)
      return {result:verdict,changed:true,verifiedGreen:verified,rolledBack:true,reason:failure??verdict?.structured?.detail??'Optional refactoring not accepted'}
    },
    async qualifySatisfiedRegression(s,seal,failed,signal){
      // A historically passing suite can now provide a genuine RED, but only
      // by reproducing the current complete failure on unchanged frozen inputs.
      if(signal.aborted||seal!==s.satisfied||seal.kind!=='already-satisfied'||!this.checkTdd(s,seal)||failed.classifier!=='test_failure'||failed.cleanupIncomplete||compare(seal.workspaceFingerprint,failed.fingerprint)==='same'||compare(failed.fingerprint,fingerprint())!=='same'||!sameProject(seal.testProject,failed.testProject)&&!additiveProject(seal.testProject,failed.testProject,attestedProjectSources(s)))throw Error('Existing regression evidence is stale or incomplete')
      if(!includesResults(methodInventory(failed),seal.caseInventory)||!includesResults(resultNames(failed),seal.results))throw Error('Existing regression omitted frozen cases')
      const derived=observedRedSelectors(failed)
      if(derived.reason)throw Error('Existing regression cannot establish RED: '+derived.reason)
      const base={comparable:true,failures:[],baselineTestProject:failed.testProject,baselineResults:resultNames(failed),baselineCaseInventory:methodInventory(failed),baselineInventory:failed.results.map(r=>({key:redRowKey(r),outcome:r.outcome})),productionFingerprint:production(s)}
      const red=await this.red(s,base,derived.expectedFailures,signal)
      if(!red.valid||red.redDiagnostic?.signature!==failureDigest(failed.failures)||hash(red.redCaseInventory)!==hash(base.baselineCaseInventory)||compare(red.workspaceFingerprint,failed.fingerprint)!=='same')throw Error('Existing regression RED not reproduced: '+String(red.reason??'failure changed'))
      return {red,baseline:base}
    },
    async green(s,red,signal,checkGreen=check){
      if(signal.aborted||frozenDigest(s,red)!==red.testPatchHash||hash(testCriterion(s))!==red.commandHash)return {status:'blocked',reason:'frozen tests or command changed after RED'}
      const observed=red.semanticCompilation?.observedInputs
      const external=red.semanticCompilation?.compilerProvenance?observed?.entries.filter(input=>input.id.startsWith('external:')):[]
      const externalDrift=()=>{
        try{
          if(external===undefined)throw Error('external input seal missing')
          if(external.length)verifyObservedInputs(root,{...observed,entries:external})
        }catch(error){return 'observed external RED inputs changed or unavailable: '+String(error)}
      }
      const beforeDrift=externalDrift()
      if(beforeDrift)return {status:'blocked',reason:beforeDrift}
      const criterion=testCriterion(s)
      let compilation
      if(red.semanticCompilation?.compilerProvenance){
        if(!semanticCheck)return {status:'blocked',reason:'GREEN compiler observation unavailable'}
        compilation=await semanticCheck(s,criterion,signal,'green')
        if(signal.aborted)return {status:'blocked',reason:'GREEN compilation cancelled'}
        if(compilation?.outcome==='pass'){
          const permittedSources=(s.regressionCodingPaths??s.task.codingFiles).filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&!isTestPath(p,testProjects))
          const drift=compilerDependencyDrift(red.semanticCompilation,compilation.semanticCompilation,permittedSources)
          if(drift)return {status:'blocked',reason:drift}
        }else if(compilation?.outcome!=='fail'||!compilation.semanticCompilation?.completeConsole){
          return {status:'blocked',reason:'GREEN compilation unverified: '+String(compilation?.summary??'missing evidence').slice(0,1200)}
        }
      }
      const run=compilation?.outcome==='fail'
        ?{...compilation,kind:'test',classifier:'compile_failure'}
        :await checkGreen(s,compilation?{...criterion,preparedCompilation:compilation}:criterion,signal)
      if(signal.aborted)return {status:'blocked',reason:'GREEN cancelled',run}
      const afterDrift=externalDrift()
      if(afterDrift)return {status:'blocked',reason:afterDrift,run}
      if(['test_pass','test_failure'].includes(run.classifier)&&!sameProject(red.testProject,run.testProject)&&(red.semanticCompilation?.compilerProvenance||!additiveProject(red.testProject,run.testProject,attestedProjectSources(s))))return {status:'blocked',reason:'GREEN evaluated test project/inputs differ from RED',run}
      const inventoryPreserved=includesResults(resultNames(run),frozenResults(red))&&includesResults(resultNames(run),red.redExpected??[])&&includesResults(methodInventory(run),frozenCases(red))
      if(run.classifier==='test_pass'&&!inventoryPreserved)return {status:'blocked',reason:'GREEN did not execute all frozen RED tests',run}
      const afterTestHash=frozenDigest(s,red),afterCommandHash=hash(testCriterion(s))
      const inputsPreserved=afterTestHash===red.testPatchHash&&afterCommandHash===red.commandHash
      if(run.classifier==='compile_failure'){
        const errors=scopedCompileRepair(run.compileErrors,(s.regressionCodingPaths??s.task.codingFiles).filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&!isTestPath(p,testProjects)))
        const trusted=errors.length>0&&inputsPreserved&&run.fingerprint?.available&&run.fingerprint.tree
        const reason='GREEN compile_failure: '+String(run.summary??'compiler diagnostics').slice(0,1200)
        const failure=trusted?{classifier:'compile_failure',compileErrors:errors,failures:[],passed:null,failed:0,signature:hash(errors),exitCode:run.exitCode}:undefined
        return {status:trusted?'fail':'blocked',reason,run,...(failure?{failure}:{})}
      }
      if(red.kind==='already-satisfied'){
        const pass=completePass(run)&&inputsPreserved
        const failure=run.classifier==='test_failure'&&inputsPreserved&&inventoryPreserved&&run.fingerprint?.available&&run.fingerprint.tree&&!run.cleanupIncomplete&&!observedRedSelectors(run).reason?greenFailure(run):null
        return {status:pass?'pass':failure?'fail':'blocked',reason:pass?'Already-satisfied suite requalified; no RED claimed':failure?greenFailureReason(failure):'Already-satisfied suite failed or its frozen evidence changed; a new genuine RED is required',run,...(failure?{failure}:{})}
      }
      const g=verifyGreen({red,green:{testPatchHash:afterTestHash,commandHash:afterCommandHash,classifier:classifier(run)}})
      // No historical tests existed for a new project. Require actual GREEN,
      // but do not manufacture a historical regression run.
      const r=red.newProject?{verdict:'not_applicable_new_project'}:verifyRegression({baseline:{ran:true,failures:red.baseline},candidate:{comparable:['test_pass','test_failure'].includes(run.classifier),failures:(run.failures??[]).map(f=>f.name)}})
      if(g.verdict==='valid_green'&&(r.verdict==='pass'||(red.newProject&&run.classifier==='test_pass')))return {status:'pass',reason:red.newProject?'GREEN; no historical test project':'GREEN, no regression',run}
      const trustedFailure=run.classifier==='test_failure'&&inputsPreserved&&inventoryPreserved&&Array.isArray(run.failures)&&run.failures.length>0
      const detail=run.classifier==='test_failure'?greenFailure(run):undefined
      return {status:trustedFailure?'fail':'blocked',reason:[detail?greenFailureReason(detail):String(run.summary??'').slice(0,1200),...g.reasons,r.verdict,...(run.classifier==='test_failure'&&!trustedFailure?['GREEN evidence or frozen inputs inconsistent']:[])].filter(Boolean).join(', '),...(detail?{failure:detail}:{}),run}
    }
  }
}
