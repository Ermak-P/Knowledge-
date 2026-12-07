import {availableFingerprint,cacheableCheck} from '../contracts/execution-contract.ts'
import type {CheckReceipt,CheckCriterion,WorkspaceFingerprint,FingerprintComparison} from '../contracts/execution-contract.ts'
import {safePath,gitFiles,gitContainsPath} from './discovery/workspace-paths.ts'
export {safePath,gitFiles,gitContainsPath,projectRoot,discoverProjects,discoverTests,isControlFile,testInputFiles,controlFiles,plannedTestProjects,productionProjectsForTask,newTestLayoutIssues,testOwnershipIssues,normalizeTentativePlan,validateTaskPaths,hashFiles} from './discovery/workspace-paths.ts'
import {evaluatedFrameworks,evaluatedCompileInputs,compileInputOverlap,evaluatedTestProject,bindTrxToProject} from './discovery/evaluated-test-project.ts'
export {evaluatedFrameworks,evaluatedCompileInputs,compileInputOverlap,evaluatedTestProject,bindTrxToProject} from './discovery/evaluated-test-project.ts'
import {classifyTest,sdkFailureDiagnostics,compileInventoryDiagnosis,compilerDiagnostics,testDiagnosticSummary,infrastructureFailure} from './compiler/check-diagnostics.ts'
export {classifyTest,sdkFailureDiagnostics,compileInventoryDiagnosis,compilerDiagnostics,scopedCompileRepair,testDiagnosticSummary} from './compiler/check-diagnostics.ts'
import {describeFingerprintDifference} from './workspace-fingerprint.ts'
export {fingerprintedWorkspacePaths,describeSealChanges,describeFingerprintDifference,describeInputChanges,createWorkspaceFingerprint} from './workspace-fingerprint.ts'
import {trxSource,summarizeTrx} from './testing/trx.ts'
export {trxNotificationText,trxDiagnosticText,summarizeTrx,createTrxParser} from './testing/trx.ts'
export {isTestPath} from './testing/test-inventory.ts'
// Trusted .NET verification. No agent-supplied shell fragments.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, statSync, readFileSync, realpathSync, readdirSync, mkdtempSync, mkdirSync, rmSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { executeWindowsJob, windowsDotnetCommand, msbuildEvaluationArgs, msbuildGraphArgs, compilerBinlogArgument, WindowsJobCleanupError } from './process/windows-job.ts'
import { createWorkspaceCheckTemp } from './process/workspace-check-temp.ts'
import { windowsProcessFailure } from '../core/recovery/run-failure.ts'
import {sealCompiledOutputs,validatePreparedCompilation} from './compiler/compiled-output-seal.ts'
import {assertDefaultSemanticHooks,prepareSemanticFacts,semanticBuildArgument} from './compiler/semantic-build.ts'
import {parseGraphRecords,sealEvaluatedGraph,graphSummary,validateNativeTaskAssembly} from './discovery/msbuild-graph.ts'
import {observedInputInventory,verifyObservedInputs} from './compiler/observed-input-seal.ts'
import {compilerComparison,sealCompilerObservation} from './compiler/compiler-provenance.ts'
import { PlanScopeError } from '../core/planning/planning-boundary.ts'
import { projectFactsFromEvaluation,needsTestIdentityRestore,testIdentityDiagnostic } from './discovery/project-facts.ts'
import { resolve, relative, dirname, basename, isAbsolute, sep, join } from 'node:path'

function quote(p: string){if(/[\r\n"$&;!%^\x60]/.test(p))throw Error('unsafe shell argument');return '"'+p.replaceAll('\\','/')+'"'}
function trxFiles(dir: string): string[]{return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isSymbolicLink()?[]:e.isDirectory()?trxFiles(join(dir,e.name)):/\.trx$/i.test(e.name)?[join(dir,e.name)]:[])}
function readCheckArtifact(file,maxBytes){
  const st=lstatSync(file,{bigint:true})
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size>BigInt(maxBytes)||realpathSync.native(file)!==file)throw Error('invalid MSBuild check artifact: '+basename(file))
  const bytes=readFileSync(file),after=lstatSync(file,{bigint:true})
  if(BigInt(bytes.length)!==st.size||['dev','ino','size','mtimeNs','ctimeNs','nlink'].some(key=>after[key]!==st[key]))throw Error('MSBuild check artifact changed during read: '+basename(file))
  return bytes
}
function observedSdkBuildFiles(graph,root){
  const files=new Set(),sdkDirectories=new Set()
  for(let dir=root;;dir=dirname(dir)){
    const global=join(dir,'global.json')
    if(existsSync(global)){files.add(global);break}
    if(dirname(dir)===dir)break
  }
  for(const node of graph.nodes){
    const directory=dirname(node.project),properties=node.properties
    const projectName=basename(node.project).replace(/\.csproj$/i,'')
    const locks=properties.NuGetLockFilePath?[properties.NuGetLockFilePath]:['packages.lock.json','packages.'+projectName+'.lock.json']
    for(const file of [properties.ProjectAssetsFile,...locks])if(file)files.add(resolve(directory,file))
    if(properties.MSBuildToolsPath&&isAbsolute(properties.MSBuildToolsPath))sdkDirectories.add(properties.MSBuildToolsPath)
  }
  for(const directory of sdkDirectories){
    for(const file of ['.version','MSBuild.dll','Microsoft.Build.dll','Microsoft.Build.Framework.dll'])files.add(join(directory,file))
    for(const file of ['csc.dll','csc.deps.json','csc.runtimeconfig.json','Microsoft.CodeAnalysis.dll','Microsoft.CodeAnalysis.CSharp.dll'])files.add(join(directory,'Roslyn','bincore',file))
  }
  return [...files].filter(existsSync)
}
// The receipt is private, run-local and was created by a trusted SDK call.
// A missing/stale seal, different criterion/policy or cancellation is a miss.
export function reusableCheck(receipt:CheckReceipt|undefined,criterion:CheckCriterion,policyMode:string|null,before:WorkspaceFingerprint,compare:FingerprintComparison,signal:Pick<AbortSignal,'aborted'>){
  if(signal.aborted||!availableFingerprint(before)||receipt?.criterion!==JSON.stringify(criterion)||receipt.policyMode!==policyMode)return undefined
  const value=receipt.value
  if(!cacheableCheck(criterion,value)||compare(value.fingerprint,before)!=='same')return undefined
  return {...value,fingerprint:before,reused:true}
}
export async function runCheck(ctx,agent,root,criterion,fresh,compare,xml,signal,timeoutMs=300000,onCleanupFailure=undefined,reuse=undefined,retainEvidence=undefined,recoveryScope=undefined){
  const started=performance.now(),before=fresh()
  const unknown=reason=>({kind:criterion.kind,outcome:'unverified',summary:String(reason).slice(0,4000),fingerprint:{available:false,tree:null,reason:String(reason)},exitCode:null})
  if(signal.aborted)return unknown('check cancelled before launch')
  if(!before?.available||!before.tree)return unknown('check fingerprint unavailable: '+(before?.reason??'no tree'))
  let temp,retainTemp=false,diagnosticShell,diagnosticPhase='unverified',diagnosticSummary='',diagnosticFiles,diagnosticProject,reused=false
  const retain=()=>{if(!retainEvidence)return;try{retainEvidence({criterion,shell:diagnosticShell,files:diagnosticFiles??[],phase:diagnosticPhase,summary:diagnosticSummary,reused,project:diagnosticProject})}catch(error){console.warn('[harness-dsh] evidence retention failed: '+String(error).slice(0,500))}}
  const releases=[]
  const sandboxPolicy=ctx.shell.sandboxMode===undefined?undefined:ctx.get?ctx.get('sandboxPolicy'):ctx.sandboxPolicy
  try{
    const scope=recoveryScope?.(performance.now()-started)
    const recoveryDeadline=scope&&scope.signal!==signal
    if(recoveryDeadline){signal=scope.signal;timeoutMs=scope.timeoutMs}
    const remaining=()=>Math.floor(timeoutMs-(performance.now()-started))
    const recoveryExpired=()=>recoveryDeadline&&remaining()<=0
    const target=safePath(root,criterion.target)
    const path=resolve(root,target)
    if(existsSync(path)&&!gitContainsPath(root,target))return unknown('check target is outside the fingerprint scope')
    if(criterion.kind==='file'){
      const exists=existsSync(path)&&lstatSync(path).isFile()
      const after=fresh()
      return {kind:'file',outcome:!signal.aborted&&!recoveryExpired()&&compare(before,after)==='same'?(exists?'pass':'fail'):'unverified',exists,summary:exists?'file exists':'file missing',fingerprint:after}
    }
    const projectFacts=criterion.kind==='project-facts'
    if(!['build','test','project-facts'].includes(criterion.kind)||!existsSync(path)||projectFacts&&!/\.csproj$/i.test(target))return unknown('unknown or missing check target')
    // Resolve the actual session policy, not the executor's advertised
    // sandboxMode (which can remain workspace-write in a full-access session).
    let policy=sandboxPolicy?.resolve({session:agent.session})
    if(ctx.shell.sandboxMode!==undefined&&!policy)return unknown('native sandbox policy missing')
    // A private receipt from this run may avoid another SDK process, but
    // only after a fresh full workspace seal and exact criterion/policy match.
    const semanticBuild=criterion.kind==='build'&&criterion.semanticAnalysis===true
    if(criterion.compilerProvenance===true&&(!semanticBuild||criterion.evaluatedGraph!==true))return unknown('compiler observation requires trusted semantic compilation and ProjectGraph')
    const prepared=criterion.kind==='test'?criterion.preparedCompilation:undefined
    const outputSeal=project=>sealCompiledOutputs(root,project,{budgetMs:Math.min(30000,Math.max(1,timeoutMs-(performance.now()-started)))})
    const verifyInputs=seal=>verifyObservedInputs(root,seal,{budgetMs:Math.min(60000,Math.max(1,timeoutMs-(performance.now()-started)))})
    if(prepared){
      const reason=validatePreparedCompilation(prepared,criterion,before,compare,outputSeal,verifyInputs)
      if(reason)return unknown(reason)
      if(prepared.policyMode!==(policy?.mode??null))return unknown('prepared compilation sandbox policy changed')
    }
    if(signal.aborted||recoveryExpired())return unknown('check cancelled or timed out during setup')
    const cached=semanticBuild||prepared?undefined:reusableCheck(reuse,criterion,policy?.mode??null,before,compare,signal)
    if(cached){reused=true;diagnosticPhase='reused';diagnosticSummary=cached.summary;return cached}
    const confined=ctx.shell.sandboxMode!==undefined&&policy?.mode!=='danger-full-access'
    const windows=process.platform==='win32'
    let command='dotnet '+criterion.kind+' '+quote(path)+' --disable-build-servers',controlDir,helper
    if(windows){
      helper=fileURLToPath(new URL('../native/dotnet-job-win-x64.exe',import.meta.url))
      if(process.arch!=='x64'||!existsSync(helper))return unknown('Windows x64 .NET job supervisor unavailable; update the complete checkout')
      if(createHash('sha256').update(readFileSync(helper)).digest('hex')!=='62030ba65b359192515f835469667b4e5c8960a5ab0137aa05749de65fad95e3')return unknown('Windows .NET job supervisor checksum mismatch')
    }
    if(criterion.kind==='test'||semanticBuild||windows){
      // Native Windows Desktop workspace-write can deny writes to %TEMP% even
      // when a temporary writable root was registered. Use only an already
      // Git-ignored in-workspace scratch location; never expand sandbox rights.
      // Explicit full-access sessions use private OS temp scratch; standalone
      // shells may also fall back to it.
      const workspaceTemp=windows&&policy?.mode!=='danger-full-access'?createWorkspaceCheckTemp(root,target):null
      if(windows&&confined&&!workspaceTemp)return unknown('no safe Git-ignored workspace check directory (TestResults or obj); native Windows sandbox requires in-workspace scratch')
      temp=workspaceTemp??mkdtempSync(join(tmpdir(),windows?'harness-dsh-job-':'harness-dsh-trx-'))
      if(windows){
        // Canonical paths and exact grant roots must refer to the same directory as the native helper.
        temp=realpathSync.native(temp)
        controlDir=join(temp,'job');mkdirSync(controlDir)
        controlDir=realpathSync.native(controlDir)
      }
      // Respect the live native sandbox; never ask for wider privileges.
      if(confined&&!workspaceTemp){
        if(!sandboxPolicy?.registerWritableRoot)return unknown('native sandbox grant unavailable')
        releases.push(sandboxPolicy.registerWritableRoot(agent.session,temp))
        if(windows)releases.push(sandboxPolicy.registerWritableRoot(agent.session,controlDir))
        // Grants must be included in the per-call policy snapshot.
        const refreshed=sandboxPolicy.resolve({session:agent.session})
        if(!refreshed||refreshed.mode!==policy?.mode)return unknown('native sandbox policy changed during check setup')
        policy=refreshed
      }
    }
    if(criterion.semanticFacts&&(!semanticBuild||criterion.evaluatedGraph!==true))return unknown('semantic facts require trusted semantic compilation and ProjectGraph hook inspection')
    const factsProbe=criterion.semanticFacts?prepareSemanticFacts(root,target,temp,criterion.semanticFacts):undefined
    const binlog=criterion.compilerProvenance===true?join(realpathSync.native(temp),'compile.binlog'):undefined
    if(windows&&!projectFacts)command=windowsDotnetCommand(quote,helper,controlDir,criterion.kind,path,temp,undefined,semanticBuild,!!prepared,factsProbe?.hook,undefined,undefined,binlog)
    else if(semanticBuild)command+=' --no-incremental -p:RunAnalyzers=true -p:RunAnalyzersDuringBuild=true'+(factsProbe?semanticBuildArgument(quote,factsProbe.hook):'')+(binlog?' '+compilerBinlogArgument(quote,binlog):'')
    else if(criterion.kind==='test')command+=(prepared?' --no-build --no-restore':'')+' --logger trx --results-directory '+quote(temp)
    const request={command,workdir:root,timeoutMs,signal,stdoutMaxBytes:256*1024,...(policy?{sandboxPolicy:policy}:{})}
    let evaluationIndex=0
    let discoverySettled=false,discoveryFailure,discoveryDiagnostic
    const evaluate=async(framework,graph=undefined,discovery=false,evaluationTarget=path)=>{
        if(discovery)discoverySettled=false
        const evaluationTimeout=remaining()
        if(signal.aborted||evaluationTimeout<=0)throw Error('MSBuild evaluation cancelled or timed out')
        let evalControl,evalCommand='dotnet msbuild '+quote(graph?.probe??evaluationTarget)+' '+(graph?msbuildGraphArgs(quote,path,graph.output,graph.assembly,graph.binlog):msbuildEvaluationArgs(quote,framework,discovery))
        if(windows){
          evalControl=join(temp,'evaluation-'+(++evaluationIndex));mkdirSync(evalControl)
          evalControl=realpathSync.native(evalControl)
          if(confined&&releases.length){
            releases.push(sandboxPolicy.registerWritableRoot(agent.session,evalControl))
            const refreshed=sandboxPolicy.resolve({session:agent.session})
            if(!refreshed||refreshed.mode!==policy.mode)throw Error('native sandbox policy changed during evaluation')
            policy=refreshed
          }
          evalCommand=windowsDotnetCommand(quote,helper,evalControl,'msbuild',graph?.probe??evaluationTarget,graph?.output??temp,framework,false,false,undefined,graph?path:undefined,graph?.assembly,graph?.binlog,discovery)
        }
        const spec={...request,command:evalCommand,timeoutMs:evaluationTimeout,stdoutMaxBytes:4*1024*1024,...(policy?{sandboxPolicy:policy}:{})}
        const result=windows?await executeWindowsJob(ctx.shell,spec,evalControl):await (await ctx.shell.execute(ctx.shell.resolve(spec))).result()
        const interrupted=signal.aborted||result.jobFailure||infrastructureFailure(result)
        const incomplete=result.exitCode!==0||result.stdout?.truncated||result.stderr?.truncated
        if(discovery){
          discoverySettled=!interrupted
          if(interrupted||incomplete){
            discoveryFailure=interrupted?'MSBuild discovery did not confirm normal process completion':result.exitCode!==0?'MSBuild discovery exited with code '+result.exitCode:'MSBuild discovery output exceeded its limit'
            throw Error(discoveryFailure)
          }
        }else if(interrupted||incomplete)throw Error('MSBuild evaluation failed or incomplete: '+String(result.stderr?.text??'').slice(0,500))
        if(graph)return graph.output
        const stdout=String(result.stdout?.text??'').replace(/^\uFEFF/,'').trim()
        try{return JSON.parse(stdout)}catch(error){
          if(discovery)discoveryDiagnostic={code:'MSBUILD_JSON_INVALID',empty:stdout.length===0,startsWithObject:stdout.startsWith('{'),endsWithObject:stdout.endsWith('}'),replacementCharacter:stdout.includes('\uFFFD'),firstRunBanner:/Welcome to .NET|installed an ASP.NET Core HTTPS development certificate/i.test(stdout)}
          throw error
        }
    }
    const evaluateVariants=async(discovery=false,evaluationTarget=path)=>{
      const outer=await evaluate(undefined,undefined,discovery,evaluationTarget),frameworks=evaluatedFrameworks(outer)
      const direct=frameworks.length===1&&(outer.Properties.TargetFramework===frameworks[0]||frameworks[0].startsWith('legacy:'))
      const docs=direct?[outer]:[]
      if(!direct)for(const framework of frameworks)docs.push(await evaluate(framework,undefined,discovery,evaluationTarget))
      return {frameworks,docs}
    }
    const diagnoseCompileInventory=async(rows)=>{
      if(!rows.some(row=>['CS0579','CS0101','CS0111','NETSDK1022'].includes(row.code))||diagnosticShell?.stdout?.truncated||diagnosticShell?.stderr?.truncated||signal.aborted)return undefined
      // MSBuild may report a referenced project, not the command entry.
      // Only evaluate repository-owned, exact project paths from SDK diagnostics.
      const targets=new Set()
      for(const row of rows){
        if(!['CS0579','CS0101','CS0111','NETSDK1022'].includes(row.code))continue
        const raw=/\s+\[([^\]\r\n]+\.csproj)(?:::[^\]]*)?\]\s*$/i.exec(row.message)?.[1]
        try{if(raw){const rel=safePath(root,raw);if(gitContainsPath(root,rel)&&existsSync(resolve(root,rel)))targets.add(rel)}}catch{}
      }
      if(!targets.size&&/\.csproj$/i.test(target))targets.add(target)
      if(!targets.size)return {kind:'compile-inventory-unavailable',reason:'no trusted failing project identity'}
      const reports=[],unavailable=[]
      const canonical=value=>{
        if(typeof value!=='string'||!isAbsolute(value))throw Error('invalid Compile path')
        const full=resolve(value),rel=relative(root,full)
        if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))return '[external:'+createHash('sha256').update(full).digest('hex').slice(0,16)+']/'+basename(full)
        return rel.split(sep).join('/')
      }
      for(const project of [...targets].slice(0,3)){
        try{
          const entry=resolve(root,project)
          const {frameworks,docs}=await evaluateVariants(false,entry)
          for(const [i,doc] of docs.entries()){
            const props=doc?.Properties
            if(!props||canonical(props.MSBuildProjectFullPath)!==canonical(entry)||!Array.isArray(doc.Items?.Compile)||(frameworks[i].startsWith('legacy:')?'legacy:'+props.TargetFrameworkVersion!==frameworks[i]:props.TargetFramework!==frameworks[i]))throw Error('invalid evaluated Compile inventory')
            reports.push({framework:frameworks[i],...compileInventoryDiagnosis(project,doc.Items.Compile.map(item=>canonical(item.FullPath)))})
          }
        }catch(error){
          if(error instanceof WindowsJobCleanupError)throw error
          unavailable.push({project,reason:String(error).slice(0,300)})
        }
      }
      return {kind:reports.length?'evaluated-compile-inventory':'compile-inventory-unavailable',frameworks:reports,unavailable,omittedProjects:Math.max(0,targets.size-3)}
    }
    if(projectFacts){
      let facts,restoreAttempted=false
      const evaluateFacts=async()=>{
        const {frameworks,docs}=await evaluateVariants(true)
        discoveryDiagnostic={code:'MSBUILD_FACTS_INVALID'}
        const known=new Set(gitFiles(root))
        // Use the same native resolver for both ends of the scope comparison.
        // On Windows a caller's realpath spelling can differ from the native
        // long path returned for MSBuild's project (notably Unicode temp roots).
        const canonicalRoot=realpathSync.native(root)
        return projectFactsFromEvaluation(target,frameworks,docs,value=>{
          if(typeof value!=='string'||!isAbsolute(value))throw Error('MSBuild path is not absolute')
          // Use canonical filesystem identity, not the case or DOS spelling
          // returned by MSBuild. Validate the original descendant path too;
          // canonicalization must not turn a junction into an admitted input.
          let real,relativePath
          try{real=realpathSync.native(value)}catch(error){throw Error('MSBuild project path cannot be resolved: '+String(error?.code??'UNKNOWN').replace(/[^A-Z0-9_]/g,'').slice(0,32))}
          try{relativePath=safePath(canonicalRoot,real,'hash')}catch{throw Error('MSBuild canonical project path is outside approved root')}
          if(!known.has(relativePath)||!lstatSync(real).isFile())throw Error('MSBuild project is outside sealed workspace scope')
          try{
            const raw=safePath(canonicalRoot,value,'hash')
            if(raw!==relativePath&&(process.platform!=='win32'||raw.toLowerCase()!==relativePath.toLowerCase()))throw Error('different raw path')
          }catch(error){
            if(process.platform!=='win32')throw Error('MSBuild raw project path is unsafe')
            // A short-name or extended-length root alias is acceptable only
            // when its exact ancestor resolves to the already approved root
            // and the remaining relative path passes the normal path guard.
            let aliasRoot=value
            for(const _ of relativePath.split('/'))aliasRoot=dirname(aliasRoot)
            let aliasIdentity
            try{aliasIdentity=realpathSync.native(aliasRoot)}catch{throw Error('MSBuild raw project path is unsafe')}
            if(relative(canonicalRoot,aliasIdentity)!==''||lstatSync(aliasRoot).isSymbolicLink())throw Error('MSBuild raw project path is unsafe')
            let raw
            try{raw=safePath(aliasRoot,value,'hash')}catch{throw Error('MSBuild raw project path is unsafe')}
            if(raw.toLowerCase()!==relativePath.toLowerCase()||relative(realpathSync.native(resolve(aliasRoot,raw)),real)!=='')throw Error('MSBuild raw project path is unsafe')
          }
          return relativePath
        })
      }
      try{
        facts=await evaluateFacts()
        if(criterion.qualifyTestIdentity===true&&needsTestIdentityRestore(facts)){
          restoreAttempted=true
          const duration=remaining()
          if(signal.aborted||duration<=0)throw Error('test project restore cancelled or timed out')
          // A single supervised restore for the selected existing project only.
          // Restore artifacts do not authorize any source/control changes.
          const restoreCommand=windows?windowsDotnetCommand(quote,helper,controlDir,'restore',path,temp):'dotnet restore '+quote(path)+' --disable-build-servers'
          const spec={...request,command:restoreCommand,timeoutMs:duration,stdoutMaxBytes:256*1024,...(policy?{sandboxPolicy:policy}:{})}
          const restored=windows?await executeWindowsJob(ctx.shell,spec,controlDir):await (await ctx.shell.execute(ctx.shell.resolve(spec))).result()
          diagnosticShell=restored
          if(signal.aborted||restored.jobFailure||infrastructureFailure(restored)||restored.exitCode!==0||restored.stdout?.truncated||restored.stderr?.truncated){
            discoverySettled=false
            const codes=[...new Set((String(restored.stdout?.text??'')+' '+String(restored.stderr?.text??'')).match(/\b(?:NU|MSB|NETSDK)\d{3,5}\b/g)??[])].slice(0,12)
            discoveryFailure='Test project restore failed; exit='+String(restored.exitCode)+'; SDK diagnostics='+codes.join(', ')
            throw Error(discoveryFailure)
          }
          facts=await evaluateFacts()
        }
      }catch(error){
        if(error instanceof WindowsJobCleanupError)throw error
        // MSBuild errors and invalid JSON can contain evaluated paths or secrets.
        if(discoverySettled&&!discoveryFailure&&!discoveryDiagnostic)discoveryDiagnostic={code:'MSBUILD_FRAMEWORK_OR_JSON_INVALID'}
        if(discoveryDiagnostic?.code==='MSBUILD_FACTS_INVALID'){
          const reason=String(error?.message??'')
          // Only fixed classifications, not raw evaluated values, paths or exceptions.
          discoveryDiagnostic={code:reason==='evaluated project identity differs from requested project'?'MSBUILD_PROJECT_IDENTITY':reason==='project facts item inventory unavailable or too large'?'MSBUILD_ITEM_INVENTORY':reason==='MSBuild project is outside sealed workspace scope'?'MSBUILD_PROJECT_SCOPE':reason.startsWith('MSBuild project path cannot be resolved: ')?'MSBUILD_PATH_NOT_FOUND_'+reason.slice('MSBuild project path cannot be resolved: '.length):reason==='MSBuild canonical project path is outside approved root'?'MSBUILD_CANONICAL_SCOPE':reason==='MSBuild raw project path is unsafe'?'MSBUILD_RAW_SCOPE':reason==='MSBuild path is not absolute'?'MSBUILD_PATH_INVALID':reason==='project reference lacks evaluated FullPath'?'MSBUILD_REFERENCE_PATH':'MSBUILD_FACTS_INVALID'}
        }
        discoveryFailure??=discoverySettled?'MSBuild discovery returned invalid or incomplete facts':'MSBuild discovery did not confirm normal process completion'
      }
      const after=fresh()
      if(signal.aborted||remaining()<=0)return unknown('project facts cancelled or timed out')
      if(!after?.available||!after.tree||compare(before,after)!=='same')return {...unknown('workspace changed or fingerprint unavailable during project facts: '+describeFingerprintDifference(before,after)),workspaceChanged:true}
      if(discoveryFailure)return {...unknown(discoveryFailure+(discoveryDiagnostic?' ('+JSON.stringify(discoveryDiagnostic)+')':'')),restoreAttempted,...(facts?{identityDiagnostic:testIdentityDiagnostic(facts)}:{}),...(discoverySettled?{advisoryFallbackSafe:true}:{})}
      diagnosticPhase='project-facts';diagnosticSummary='MSBuild evaluated '+facts.variants.length+' framework(s)'
      return {kind:'project-facts',outcome:'pass',summary:diagnosticSummary,exitCode:0,fingerprint:after,facts,restoreAttempted,identityDiagnostic:testIdentityDiagnostic(facts)}
    }
    const evaluateProject=async()=>{
      const {frameworks,docs}=await evaluateVariants()
      const testProject=evaluatedTestProject(root,frameworks,docs,gitFiles(root),target)
      if(criterion.compileIsolation?.length){
        const canonical=value=>{
          if(typeof value!=='string'||!isAbsolute(value))throw Error('MSBuild Compile path is not absolute')
          let full
          try{full=realpathSync.native(value)}catch(error){if(error.code!=='ENOENT')throw error;full=resolve(value)}
          return process.platform==='win32'?full.toLowerCase():full
        }
        const testInputs=evaluatedCompileInputs(frameworks,docs,path,canonical)
        for(const productionTarget of criterion.compileIsolation){
          const rel=safePath(root,productionTarget),productionPath=resolve(root,rel)
          if(!existsSync(productionPath)||!gitContainsPath(root,rel))throw Error('production project is missing or outside sealed scope: '+rel)
          const production=await evaluateVariants(false,productionPath)
          const overlap=compileInputOverlap(testInputs,evaluatedCompileInputs(production.frameworks,production.docs,productionPath,canonical))
          if(overlap.length)throw new PlanScopeError('PLAN_COMPILE_INPUT_OVERLAP at '+rel+': '+overlap.slice(0,8).map(p=>relative(root,p)).join(', ')+'; production and test Compile items must be disjoint','PLAN_COMPILE_INPUT_OVERLAP',rel)
        }
      }
      return testProject
    }
    const readGraph=async(dir,compilerLog)=>{
      const probe=join(dir,'GraphProbe.proj'),output=join(dir,'evaluated-graph.tsv')
      copyFileSync(fileURLToPath(new URL('../../tools/semantic-facts/GraphProbe.proj',import.meta.url)),probe)
      const assembly=validateNativeTaskAssembly(root,criterion.nativeTaskAssembly)
      const taskHash=createHash('sha256').update(readFileSync(assembly)).digest('hex')
      if(compilerLog)copyFileSync(fileURLToPath(new URL('../../tools/native-tasks/CompilerProbe.proj',import.meta.url)),join(dir,'CompilerProbe.proj'))
      await evaluate(undefined,{probe,output,assembly,binlog:compilerLog})
      if(createHash('sha256').update(readFileSync(validateNativeTaskAssembly(root,assembly))).digest('hex')!==taskHash)throw Error('native graph task assembly changed')
      const graph=parseGraphRecords(readCheckArtifact(output,16*1024*1024).toString('utf8'))
      if(realpathSync.native(graph.entry)!==realpathSync.native(path))throw Error('evaluated graph entry mismatch')
      if(factsProbe)assertDefaultSemanticHooks(graph)
      return {graph,assembly,taskHash}
    }
    const evaluateGraph=async(knownEntries)=>{
      const dir=realpathSync.native(temp),{graph,assembly,taskHash}=await readGraph(dir,binlog)
      knownEntries.push({id:'external:'+assembly,sha256:taskHash})
      const sealed=sealEvaluatedGraph(root,graph,{budgetMs:Math.min(60000,Math.max(1,timeoutMs-(performance.now()-started)))})
      const evaluatedGraph={...graphSummary(sealed),taskAssemblyHash:taskHash}
      if(!binlog)return {evaluatedGraph}
      const raw=JSON.parse(readCheckArtifact(join(dir,'compiler-inputs.json'),32*1024*1024).toString('utf8'))
      const {observedInputs,compilerInvocations,...receipt}=sealCompilerObservation(root,raw,{
        graph:sealed,binlogSha256:createHash('sha256').update(readCheckArtifact(binlog,64*1024*1024)).digest('hex'),
        extraFiles:observedSdkBuildFiles(graph,root),knownEntries,transientFiles:factsProbe?[factsProbe.scopePath]:[],
        budgetMs:Math.min(60000,timeoutMs-(performance.now()-started))
      })
      const comparison=receipt[compilerComparison]
      delete receipt[compilerComparison]
      return {evaluatedGraph,observedInputs,[compilerComparison]:comparison,compilerProvenance:{...receipt,compilerInvocations:compilerInvocations.length}}
    }
    if(factsProbe){
      const dir=join(realpathSync.native(temp),'semantic-preflight')
      mkdirSync(dir)
      await readGraph(dir,undefined)
      if(signal.aborted||compare(before,fresh())!=='same')return unknown('workspace changed during semantic hook inspection')
    }
    if(signal.aborted||recoveryExpired())return unknown('check cancelled or timed out before command launch')
    if(recoveryDeadline)request.timeoutMs=Math.max(1,remaining())
    const shell=windows?await executeWindowsJob(ctx.shell,request,controlDir):await (await ctx.shell.execute(ctx.shell.resolve(request))).result()
    diagnosticShell=shell
    if(criterion.kind==='test'&&temp&&retainEvidence){try{diagnosticFiles=trxFiles(temp)}catch{}}
    if(shell.jobFailure)return unknown('Windows .NET job infrastructure failure: '+String(shell.stderr?.text??''))
    // No evidence can be accepted after cancellation or expiry. On Windows
    // this boundary is reached only after the owned job's cleanup protocol.
    if(shell.timedOut){diagnosticPhase='timed_out';return {...unknown('check timed out'),classifier:'timed_out'}}
    if(signal.aborted||shell.aborted){diagnosticPhase='cancelled';return {...unknown('check cancelled'),classifier:'cancelled'}}
    const text=String(shell.stdout?.text??'')+'\n'+String(shell.stderr?.text??'')
    if(criterion.kind==='build'){
      if(semanticBuild&&(shell.stdout?.truncated||shell.stderr?.truncated||/\b(?:AD0001|AD0002|CS8032|CS8034|CS9057|CS8784|CS8785)\b/.test(text)))return unknown('semantic compilation diagnostics incomplete or analyzer failed to load/execute')
      const outcome=infrastructureFailure(shell)?'unverified':shell.exitCode===0?'pass':'fail'
      let preparedOutputs
      if(semanticBuild&&outcome==='pass'){
        const project=await evaluateProject()
        const facts=factsProbe?.read(project)
        const knownEntries=facts?[{id:'external:'+realpathSync.native(criterion.semanticFacts.analyzer),sha256:facts.analyzerHash}]:[]
        const graph=criterion.evaluatedGraph===true?await evaluateGraph(knownEntries):{}
        let observedInputs=graph.observedInputs
        if(!observedInputs&&(facts||graph.evaluatedGraph)){
          observedInputs=observedInputInventory(graph.evaluatedGraph?.entries??[],knownEntries)
          verifyInputs(observedInputs)
        }
        preparedOutputs={project,outputs:outputSeal(project),...graph,...(facts?{facts}:{}),...(observedInputs?{observedInputs}:{})}
      }
      const sdkDiagnostics=outcome==='fail'?sdkFailureDiagnostics(text):[]
      const buildDiagnosis=await diagnoseCompileInventory(sdkDiagnostics)
      const after=fresh()
      if(signal.aborted||recoveryExpired())return {...unknown('check cancelled or timed out during freshness validation'),sdkDiagnostics,buildDiagnosis}
      if(compare(before,after)!=='same')return {...unknown('workspace changed, cancelled or fingerprint unavailable during check: '+describeFingerprintDifference(before,after)),sdkDiagnostics,buildDiagnosis}
      const compileErrors=outcome==='fail'&&!shell.stdout?.truncated&&!shell.stderr?.truncated?compilerDiagnostics(text,p=>safePath(root,p)):[]
      diagnosticPhase=outcome;diagnosticSummary=sdkDiagnostics.length?sdkDiagnostics.map(row=>row.message).join('\n').slice(0,4000):text.slice(-4000)
      return {kind:'build',outcome,policyMode:policy?.mode??null,exitCode:shell.exitCode,summary:diagnosticSummary,fingerprint:after,...(sdkDiagnostics.length?{sdkDiagnostics}:{}),...(buildDiagnosis?{buildDiagnosis}:{}),...(semanticBuild?{semanticCompilation:{scope:'project-configured compiler and analyzers',completeConsole:true,outcome,target,...preparedOutputs}}:{}),...(compileErrors.length?{compileErrors}:{})}
    }
    let trx,parseError=''
    try{
      const files=diagnosticFiles??trxFiles(temp)
      if(files.length>100)throw Error('too many TRX files')
      trx=summarizeTrx(files.map(file=>{const st=lstatSync(file);if(st.size>64*1024*1024)throw Error('TRX exceeds size limit');return xml(readFileSync(file,'utf8'))}),{requireIdentity:true})
    }catch(e){parseError=String(e)}
    // Only genuine runner outcomes need evaluation; compile failures still
    // retain their original scoped diagnostics. Evaluate after restore/build
    // so package-provided project properties and imports are available.
    if(['test_pass','test_failure'].includes(classifyTest(shell,trx))){
      try{
        trx=bindTrxToProject(trx,await evaluateProject())
        diagnosticProject={project:trx.testProject,aliases:trx.testAliases}
      }catch(error){
        if(error instanceof WindowsJobCleanupError)throw error
        if(error instanceof PlanScopeError){diagnosticSummary=error.message;return {...unknown(error.message),classifier:'plan_layout_failure'}}
        parseError='test project provenance unverified: '+String(error);trx=undefined
      }
    }
    if(prepared){
      if(!trx?.testProject)return unknown('prepared compilation test evidence unavailable: '+testDiagnosticSummary(parseError,classifyTest(shell,trx),trx,shell.exitCode,text,shell))
      if(JSON.stringify(trx.testProject)!==JSON.stringify(prepared.semanticCompilation.project))return unknown('prepared compilation project provenance changed')
      if(outputSeal(trx.testProject).digest!==prepared.semanticCompilation.outputs.digest)return unknown('prepared test binaries changed during execution')
      if(prepared.semanticCompilation.observedInputs)verifyInputs(prepared.semanticCompilation.observedInputs)
    }
    const initialClassifier=classifyTest(shell,trx)
    const sdkDiagnostics=initialClassifier==='infra_failure'?sdkFailureDiagnostics(text):[]
    const buildDiagnosis=initialClassifier==='infra_failure'&&!infrastructureFailure(shell)?await diagnoseCompileInventory(sdkDiagnostics):undefined
    const after=fresh()
    if(signal.aborted||recoveryExpired())return {...unknown('check cancelled or timed out during freshness validation'),sdkDiagnostics,buildDiagnosis}
    if(compare(before,after)!=='same')return {...unknown('workspace changed, cancelled or fingerprint unavailable during check: '+describeFingerprintDifference(before,after)),sdkDiagnostics,buildDiagnosis}
    const compileErrors=initialClassifier==='infra_failure'&&parseError==='Error: no fresh TRX results'&&shell.exitCode!==0&&!infrastructureFailure(shell)&&!shell.stdout?.truncated&&!shell.stderr?.truncated?compilerDiagnostics(text,p=>safePath(root,p)):[]
    // A compiler failure is neither an executed failing test nor an infrastructure failure.
    // Keep the outcome unverified: it must never satisfy the test evidence gate.
    const classifier=compileErrors.length||initialClassifier==='infra_failure'&&parseError==='Error: no fresh TRX results'&&!infrastructureFailure(shell)&&!shell.stdout?.truncated&&!shell.stderr?.truncated&&sdkDiagnostics.some(row=>/^CS\d+$/.test(row.code))&&!sdkDiagnostics.some(row=>!/^CS\d+$/.test(row.code))?'compile_failure':initialClassifier
    diagnosticPhase=classifier;diagnosticSummary=testDiagnosticSummary(parseError,classifier,trx,shell.exitCode,text,shell)
    const outcome=classifier==='test_pass'?'pass':classifier==='test_failure'?'fail':'unverified'
    return {kind:'test',outcome,policyMode:policy?.mode??null,exitCode:shell.exitCode,classifier,...(trx??{}),summary:diagnosticSummary,fingerprint:after,...(sdkDiagnostics.length?{sdkDiagnostics}:{}),...(buildDiagnosis?{buildDiagnosis}:{}),...(compileErrors.length?{compileErrors}:{})}
  }catch(e){
    if(e instanceof WindowsJobCleanupError){
      retainTemp=true
      onCleanupFailure?.(e)
      return {...unknown(e),cleanupIncomplete:true}
    }
    return unknown(e)
  }
  finally{if(criterion.kind!=='file'&&!retainTemp)retain();try{for(const release of releases.reverse())release?.()}finally{if(temp&&!retainTemp)rmSync(temp,{recursive:true,force:true})}}
}

