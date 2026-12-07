import {isTestPath,createTestPathMatcher} from './testing/test-inventory.ts'
export {isTestPath} from './testing/test-inventory.ts'
import { redRowKey } from '../reprolab/red-verifier.ts'
// Trusted .NET verification. No agent-supplied shell fragments.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants as fsConstants, existsSync, lstatSync, statSync, readFileSync, realpathSync, readdirSync, mkdtempSync, mkdirSync, rmSync, copyFileSync, openSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { budgetError, contentTimeout, fingerprintTimeout } from '../core/recovery/fingerprint-recovery.ts'
import {sealInventory} from '../core/workspace/seal-inventory.ts'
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

export function safePath(root: string, value: string, purpose: 'command'|'hash'='command') {
  // Hashing existing Git paths uses filesystem APIs, never a shell. Legal names containing apostrophes, %, & etc must not block the entire TDD seal. Command/write paths retain the stricter policy.
  if(typeof value !== 'string'||!value.trim()||/[\0\r\n]/.test(value)||(purpose!=='hash'&&/[*?<>|"'$&;!%^\x60]/.test(value)))throw Error('unsafe path ('+purpose+'): '+String(JSON.stringify(value)).slice(0,500))
  const target=resolve(root,value), rel=relative(root,target)
  if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('path outside workspace')
  const parts=rel.split(sep)
  if(parts.some(p=>p.includes(':')||p.endsWith('.')||p.endsWith(' ')||/^(\.git|\.knowledge|\.harness|\.maintenance|\.dsh|node_modules|bin|obj)$/i.test(p)))throw Error('protected path')
  let cur=root
  for(const part of parts){cur=join(cur,part);try{if(lstatSync(cur).isSymbolicLink())throw Error('symlink/junction path denied')}catch(e){if(e.code!=='ENOENT')throw e}}
  return rel.split(sep).join('/')
}
export function gitFiles(root: string): string[] {
  return [...new Set(execFileSync('git',['ls-files','-z','--cached','--others','--exclude-standard'],{cwd:root,maxBuffer:64*1024*1024,timeout:30000}).toString('utf8').split('\0').filter(Boolean))]
}
// A single criterion never needs a complete worktree listing.
export function gitContainsPath(root: string, path: string) {
  return execFileSync('git',['--literal-pathspecs','ls-files','-z','--cached','--others','--exclude-standard','--',path],{cwd:root,maxBuffer:64*1024*1024,timeout:30000,windowsHide:true}).toString('utf8').split('\0').includes(path)
}
export function projectRoot(path: string) {
  const root=realpathSync.native(path)
  const git=realpathSync.native(execFileSync('git',['rev-parse','--show-toplevel'],{cwd:root,timeout:30000}).toString('utf8').trim())
  if(root!==git){
    // Windows may return different spellings of the same directory. Check
    // filesystem identity as well as path equivalence; never accept a child.
    const a=statSync(root,{bigint:true}), b=statSync(git,{bigint:true})
    if(process.platform!=='win32'||relative(root,git)!==''||a.ino===0n||a.dev!==b.dev||a.ino!==b.ino)throw Error('workspace must be repository root')
  }
  return root
}
export function discoverProjects(root: string) {
  return gitFiles(root).filter(p=>/\.csproj$/i.test(p)&&existsSync(resolve(root,p))).sort()
}
export function discoverTests(root: string) {
  return discoverProjects(root).filter(p=>/Tests\.csproj$/i.test(p))
}
export function isControlFile(p: string) {
  return /(?:^|\/)(?:Directory\.Build\..*|Directory\.Packages\.props|global\.json|NuGet\.Config|\.gitignore|\.gitattributes|\.gitmodules|[^/]*\.(?:props|targets|runsettings|sln|slnx))$/i.test(p)
}
// Narrow Git's inventory before transferring thousands of irrelevant paths.
// Preserve tracked/deleted and untracked nonignored paths, then apply the
// original authoritative predicates. Fall back for unsupported pathspecs.
export function testInputFiles(root,projects,{full=false,roots=[]}={}){
  const matchesTestPath=createTestPathMatcher(projects)
  const approvedRoots=roots.map(p=>p.toLowerCase()+'/')
  const filter=paths=>paths.filter(p=>matchesTestPath(p)||isControlFile(p)||approvedRoots.some(dir=>p.toLowerCase().startsWith(dir)))
  const all=()=>filter(gitFiles(root))
  if(full||roots.some(p=>!/^[\w. /-]+$/.test(p)))return all()
  const patterns=['test/**','tests/**','test.csproj','tests.csproj','.props','.targets','.runsettings','.sln','.slnx'].map(s=>':(glob,icase)**/*'+s)
    .concat(['Directory.Build.*','Directory.Packages.props','global.json','NuGet.Config','.gitignore','.gitattributes','.gitmodules'].map(s=>':(glob,icase)**/'+s))
    .concat(roots.map(p=>':(glob,icase)'+p+'/**'))
  for(const project of projects){
    // Avoid assumptions about Unicode case folding or command-line limits.
    if(typeof project!=='string'||/[^\x20-\x7e]|\\/.test(project)||project.split('/').some(s=>!s||s==='.'||s==='..'))return all()
    const dir=dirname(project).replaceAll('\\','/')
    if(dir==='.')return all()
    // Git icase and JavaScript Unicode lowercasing may disagree for arbitrary
    // parent paths. The suffix pathspecs are safe for conventional test dirs.
    if(!isTestPath(dir+'/__inventory_probe__.cs',[]))return all()
  }
  const specs=[...new Set(patterns)]
  if(specs.length>128||specs.join(' ').length>12000)return all()
  try{
    const paths=execFileSync('git',['ls-files','-z','--cached','--others','--exclude-standard','--',...specs],{cwd:root,maxBuffer:64*1024*1024,timeout:30000,windowsHide:true}).toString('utf8').split('\0').filter(Boolean)
    return filter([...new Set(paths)])
  }catch{return all()}
}
export function controlFiles(plan): string[] {
  return [...new Set(plan.flatMap(t=>[...t.codingFiles,...t.testFiles,...(t.sharedFiles??[])]).filter(isControlFile))].sort() as string[]
}
export function plannedTestProjects(plan): string[] {
  return [...new Set(plan.flatMap(t=>t.testFiles).filter(p=>/\.csproj$/i.test(p)))].sort() as string[]
}
// SDK projects normally recursively include *.cs under their own directory.
// Do not infer safe custom Compile exclusions or change the write guard to
// accommodate overlapping new production/test trees.
export function productionProjectsForTask(task,knownProjects=[],testProjects=[]){
  const key=p=>p.replaceAll('\\','/').toLowerCase()
  const dir=p=>key(p).split('/').slice(0,-1).join('/')
  const contains=(a,b)=>a===''||a===b||b.startsWith(a+'/')
  const tests=new Set([...testProjects,...task.criteria.filter(c=>c.kind==='test').map(c=>c.target),...task.testFiles.filter(p=>/\.csproj$/i.test(p))].map(key))
  return [...new Set([...task.codingFiles,...task.criteria.filter(c=>c.kind==='build').map(c=>c.target),
    ...knownProjects.filter(p=>task.codingFiles.some(file=>/\.cs$/i.test(file)&&contains(dir(p),dir(file))))
  ].filter(p=>/\.csproj$/i.test(p)&&!tests.has(key(p))&&!/Tests\.csproj$/i.test(p)))].sort()
}
export function newTestLayoutIssues(plan,isNew,knownProjects=[]){
  const key=p=>p.replaceAll('\\','/').toLowerCase()
  const dir=p=>key(p).split('/').slice(0,-1).join('/')
  const contains=(a,b)=>a===''||a===b||b.startsWith(a+'/')
  const tests=new Set([...plannedTestProjects(plan),...plan.flatMap(t=>t.criteria.filter(c=>c.kind==='test').map(c=>c.target))].map(key))
  const production=[...new Set([
    ...plan.flatMap(t=>[...t.codingFiles,...t.criteria.filter(c=>c.kind==='build').map(c=>c.target)]),
    ...knownProjects.filter(p=>plan.some(t=>t.codingFiles.some(file=>/\.cs$/i.test(file)&&contains(dir(p),dir(file)))))
  ].filter(p=>/\.csproj$/i.test(p)&&!tests.has(key(p))&&!/Tests\.csproj$/i.test(p)))]
  const issues=[]
  for(const task of plan){
    const assigned=task.testFiles.filter(p=>/\.csproj$/i.test(p))
    const targets=[...new Set([...assigned,...(task.tdd?task.criteria.filter(c=>c.kind==='test').map(c=>c.target):[])])]
    for(const test of targets){
      const testDir=dir(test)
      const collisions=production.filter(app=>contains(dir(app),testDir)||contains(testDir,dir(app)))
      // Existing projects can also be unsafe (e.g. after an interrupted run).
      // Do not assume custom Compile exclusions; never permit a workaround
      // by hiding tests behind conditional compilation.
      if(collisions.length)issues.push('task '+task.id+': test project '+test+' overlaps production project directory '+collisions.join(', ')+'; use separate non-nested sibling project directories')
      if(assigned.includes(test)&&isNew(test)&&!task.testFiles.some(p=>/\.cs$/i.test(p)&&contains(testDir,dir(p))))issues.push('task '+task.id+': new test project '+test+' has no planned test source file; list exact .cs test files in testFiles')
    }
  }
  return issues
}
export function testOwnershipIssues(plan){
  const owners=new Map(),issues=[]
  for(const task of plan)for(const path of task.testFiles){
    const k=path.replaceAll('\\','/').toLowerCase(),previous=owners.get(k)
    if(previous&&(previous.tdd||task.tdd))issues.push('test file '+path+' is writable in both '+previous.id+' and '+task.id+'; consolidate shared tests in one task or assign disjoint files; frozen RED inputs cannot be rewritten by another task')
    if(!previous)owners.set(k,task)
  }
  return issues
}
export function normalizeTentativePlan(raw,testProjects=[]){
  if(!Array.isArray(raw?.tasks)||raw.tasks.some(t=>!Array.isArray(t?.codingFiles)||!Array.isArray(t?.testFiles)||[...t.codingFiles,...t.testFiles].some(p=>typeof p!=='string')))return raw
  const tests=[...testProjects,...plannedTestProjects(raw.tasks)]
  return {...raw,tasks:raw.tasks.map(t=>{
    const testFiles=new Set(t.testFiles)
    return {...t,codingFiles:t.codingFiles.filter(p=>!(testFiles.has(p)&&/\.cs(?:proj)?$/i.test(p)&&!isControlFile(p)&&isTestPath(p,tests)))}
  })}
}
export function validateTaskPaths(root: string, plan, testProjects: string[], approvedControls: string[] = [], knownProjects: string[] = [], {architectureOnly=false}={}) {
  const diagnostics=[],add=(code,path,detail)=>diagnostics.push({code,path,reason:detail})
  const reject=()=>{
    if(!diagnostics.length)return
    const first=diagnostics[0],error=new PlanScopeError(diagnostics.map(row=>row.reason).join('; '),first.code,first.path)
    error.diagnostics=diagnostics
    throw error
  }
  const authorized=new Set(approvedControls),discovered=new Set(testProjects)
  const availableBuilds=new Set<string>(),availableTests=new Set<string>(),availableFiles=new Set<string>()
  const planned=plannedTestProjects(plan),allTests=[...new Set([...testProjects,...planned])]
  const paths=[...new Set(plan.flatMap(task=>[...task.codingFiles,...task.testFiles,...(task.sharedFiles??[]),...(task.testRoots??[]),...task.criteria.map(c=>c.target)]))]
  for(const path of paths)try{if(safePath(root,path)!==path)throw Error('plan paths must be canonical repo-relative: '+path)}catch(error){add('PLAN_PATH','tasks.files',String(error))}
  reject() // No Git or filesystem evaluation with unsafe paths.
  const ignored=spawnSync('git',['check-ignore','--stdin','-z'],{cwd:root,input:paths.join('\0')+'\0',timeout:30000,encoding:'utf8',windowsHide:true})
  if(ignored.error||![0,1].includes(ignored.status))throw Error('cannot determine Git input scope')
  if(ignored.status===0)for(const path of ignored.stdout.split('\0').filter(Boolean))add('PLAN_IGNORED_PATH','tasks.files','plan path is Git-ignored: '+path)
  for(const detail of newTestLayoutIssues(plan,p=>!existsSync(resolve(root,p))&&!gitContainsPath(root,p),knownProjects))add('PLAN_TEST_PROJECT_LAYOUT','tasks.*.testFiles','invalid new test project layout: '+detail)
  for(const detail of testOwnershipIssues(plan))add('PLAN_TEST_FILE_OWNERSHIP','tasks.*.testFiles','PLAN_TEST_FILE_OWNERSHIP at tasks.testFiles: '+detail)
  const key=p=>process.platform==='win32'?p.toLowerCase():p
  for(const task of plan){
    const field='tasks.'+task.id,owned=[...task.codingFiles,...task.testFiles,...(task.sharedFiles??[])]
    if(new Set(owned.map(key)).size!==owned.length)add('PLAN_FILE_SCOPE',field,'overlapping file scopes')
    for(const p of owned){
      if(isControlFile(p)&&!authorized.has(p))add('PLAN_CONTROL_APPROVAL',field,'build/test control file requires separate approval: '+p)
      if(task.codingFiles.includes(p)&&isTestPath(p,allTests))add('PLAN_ROLE_SCOPE',field+'.codingFiles','Coding scope contains tests: '+p+' (task '+task.id+')')
      if(task.testFiles.includes(p)&&!isTestPath(p,allTests))add('PLAN_ROLE_SCOPE',field+'.testFiles','Testing scope contains production file: '+p+' (task '+task.id+')')
      if(task.testFiles.includes(p)&&/\.csproj$/i.test(p)&&existsSync(resolve(root,p))&&!discovered.has(p))add('PLAN_TEST_PROJECT_IDENTITY',field+'.testFiles','existing project is not established as a test project: '+p+'; use evaluated project facts before granting test write scope')
      if(!existsSync(resolve(root,p))&&/\.(csproj|sln|slnx)$/i.test(p)&&gitContainsPath(root,p))add('PLAN_TRACKED_PROJECT_MISSING',field,'tracked project is missing: '+p)
    }
    for(const p of task.sharedFiles??[]){if(!/\.sln$/i.test(p)||!existsSync(resolve(root,p))||!lstatSync(resolve(root,p)).isFile())add('PLAN_SHARED_SCOPE',field+'.sharedFiles','shared registration requires an existing solution file: '+p);else availableBuilds.add(p)}
    for(const rootPath of task.testRoots??[]){
      const matching=knownProjects.filter(p=>p.toLowerCase().startsWith(rootPath.toLowerCase()+'/'))
      if(matching.some(p=>!allTests.some(x=>x.toLowerCase()===p.toLowerCase())&&task.codingFiles.some(x=>x.toLowerCase().startsWith(rootPath.toLowerCase()+'/'))))add('PLAN_TEST_ROOT',field+'.testRoots','test root overlaps production project: '+rootPath)
      if(existsSync(resolve(root,rootPath))&&!lstatSync(resolve(root,rootPath)).isDirectory())add('PLAN_TEST_ROOT',field+'.testRoots','test root must be a directory: '+rootPath)
    }
    for(const p of task.codingFiles)if(/\.(csproj|sln|slnx)$/i.test(p))availableBuilds.add(p)
    for(const p of task.testFiles)if(/\.csproj$/i.test(p)){availableTests.add(p);availableBuilds.add(p)}
    for(const p of owned)availableFiles.add(p)
    for(const c of task.criteria){
      const at=field+'.criteria.'+c.id
      if((c.kind==='review'||c.kind==='file')&&!availableFiles.has(c.target)&&!existsSync(resolve(root,c.target)))add('PLAN_TARGET',at,'criterion target does not exist or belong to the current or earlier task: '+c.target+' (task '+task.id+', criterion '+c.id+')')
      // Read-only review of an existing protected file does not grant write
      // permission. Changes still require scope and explicit user approval.
      if(c.kind==='build'&&(!/\.(csproj|sln|slnx)$/i.test(c.target)||(!existsSync(resolve(root,c.target))&&!availableBuilds.has(c.target))))add('PLAN_BUILD_TARGET',at,'build target must exist or be created in the current or earlier task: '+c.target+' (task '+task.id+', criterion '+c.id+')')
      if(c.kind==='test'&&!discovered.has(c.target)&&!availableTests.has(c.target))add('PLAN_TEST_TARGET',at,'test target is not a discovered or planned test project: '+c.target+' (task '+task.id+', criterion '+c.id+')')
    }
    if(!architectureOnly&&owned.some(p=>/\.(cs|csproj)$/i.test(p))){
      if(!task.criteria.some(c=>c.kind==='build'))add('PLAN_BUILD_REQUIRED',field,'C# changes require a build criterion (task '+task.id+')')
      if(!task.criteria.some(c=>c.kind==='test'))add('PLAN_TEST_REQUIRED',field,'C# changes require an actual discovered or planned test project; no-test success is not supported (task '+task.id+')')
    }
  }
  reject()
}
function arr(v){return v===undefined||v===null?[]:Array.isArray(v)?v:[v]}
function integer(v){const n=typeof v==='number'?v:typeof v==='string'&&/^\d+$/.test(v)?Number(v):NaN;if(!Number.isSafeInteger(n)||n<0)throw Error('invalid TRX counter');return n}
// TRX method identity comes from TestDefinitions, not adapter-generated GUIDs
// or a guessed namespace. Preserve the actual binary path (including any
// TFM-specific output directory). No filesystem lookup or path suffix matching.
function trxSource(value){
  if(typeof value!=='string'||!value.trim()||/[\0\r\n]/.test(value))return null
  if(/^(?:[A-Za-z]:[\\/]|\\\\)/.test(value))return value.replaceAll('\\','/').replace(/^[A-Z]:/,drive=>drive.toLowerCase())
  if(value.startsWith('/'))return value
  return null
}
// xunit.runner.visualstudio 3.1.4 writes one Error RunInfo per failed
// display name (observed native TRX, 2026-12-01). That notification is
// not a separate run-level fault. Correlate it one-to-one; never ignore
// arbitrary Error messages, other adapters, or infrastructure counters.
// The XML parser leaves entities unexpanded. Compare a single decoded
// representation without enabling arbitrary XML entity processing.
export function trxNotificationText(value){
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g,entity=>{
    const named={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"}
    if(Object.hasOwn(named,entity))return named[entity]
    const cp=entity.startsWith('&#x')?parseInt(entity.slice(3,-1),16):Number(entity.slice(2,-1))
    if(cp<1||cp>0x10ffff||cp>=0xd800&&cp<=0xdfff)throw Error('invalid TRX character reference')
    return String.fromCodePoint(cp)
  })
}
export function trxDiagnosticText(value){
  return typeof value==='string'?trxNotificationText(value).replace(/\r\n?/g,'\n'):undefined
}
function validateTrxRunInfos(summary,rows,requireIdentity){
  const fatal=arr(summary.RunInfos?.RunInfo).filter(info=>['Error','Aborted','Timeout','NotRunnable','Disconnected'].includes(info?.['@_outcome']))
  if(!fatal.length)return
  const counters=summary.Counters
  const complete=requireIdentity&&summary['@_outcome']==='Failed'&&rows.every(r=>['Passed','Failed'].includes(r.outcome))&&
    ['error','timeout','aborted','notRunnable','disconnected','inProgress','pending'].every(k=>counters['@_'+k]!==undefined&&integer(counters['@_'+k])===0)&&
    counters['@_executed']!==undefined&&integer(counters['@_executed'])===rows.length
  const byName=new Map(),matched=new Set()
  if(complete)for(const row of rows){
    const key=row.name
    if(!byName.has(key))byName.set(key,[])
    byName.get(key).push(row)
  }
  const unexpected=fatal.filter(info=>{
    if(!complete||info['@_outcome']!=='Error'||typeof info.Text!=='string'||info.Message!==undefined||info.Exception!==undefined||info.StackTrace!==undefined)return true
    const match=/^\[xUnit\.net \d{2}:\d{2}:\d{2}\.\d{2}\][ \t]+([^\r\n]+) \[FAIL\]$/.exec(trxNotificationText(info.Text).trim())
    if(!match)return true
    const candidates=byName.get(match[1])
    if(candidates?.length!==1)return true
    const row=candidates[0]
    if(row.outcome!=='Failed'||row.adapter!=='executor://xunit/VsTestRunner3/netcore/'||!row.method||!row.source||!row.message.trim()||matched.has(row))return true
    matched.add(row)
    return false
  })
  if(unexpected.length){
    const details=unexpected.slice(0,3).map(info=>({outcome:info['@_outcome'],text:typeof info.Text==='string'?info.Text.slice(0,600):undefined}))
    throw Error('TRX run-level infrastructure error: '+JSON.stringify(details))
  }
}
export function summarizeTrx(documents,{requireIdentity=false}={}){
  const executedIdentities=new Set()
  if(!documents.length)throw Error('no fresh TRX results')
  const results=[]
  let total=0,passed=0,failed=0,skipped=0
  for(const doc of documents){
    const run=doc.TestRun
    const counters=run?.ResultSummary?.Counters
    if(!counters)throw Error('missing TRX counters')
    const summaryOutcome=run.ResultSummary['@_outcome']
    if(summaryOutcome!==undefined&&!['Completed','Passed','Failed'].includes(summaryOutcome))throw Error('TRX incomplete run summary: '+summaryOutcome)
    const rows=arr(run.Results?.UnitTestResult)
    const definitions=new Map()
    for(const d of arr(run.TestDefinitions?.UnitTest)){
      const id=d['@_id'],method=d.TestMethod,cls=method?.['@_className'],name=method?.['@_name']
      if(typeof id==='string'&&id.trim()&&typeof cls==='string'&&cls.trim()&&typeof name==='string'&&name.trim()){
        const storage=trxSource(d['@_storage']),source=trxSource(method?.['@_codeBase'])??storage
        const adapter=method?.['@_adapterTypeName']
        const fact={method:trxNotificationText(cls)+'.'+trxNotificationText(name),...(source?{source}:{}),...(storage&&storage!==source?{storage}:{}),...(typeof adapter==='string'&&adapter.trim()?{adapter}:{})}
        if(definitions.has(id)&&JSON.stringify(definitions.get(id))!==JSON.stringify(fact))throw Error('conflicting TRX test definitions')
        definitions.set(id,fact)
      }
    }
    const n=integer(counters['@_total']),p=integer(counters['@_passed']),f=integer(counters['@_failed'])
    const local=rows.map(row=>{
      const rawName=row['@_testName'],name=typeof rawName==='string'?trxNotificationText(rawName):rawName,outcome=row['@_outcome']
      if(typeof name!=='string'||!name||!['Passed','Failed','NotExecuted','Skipped'].includes(outcome))throw Error('unsupported or incomplete test result')
      const msg=trxDiagnosticText(row.Output?.ErrorInfo?.Message),stack=trxDiagnosticText(row.Output?.ErrorInfo?.StackTrace)
      const fact=definitions.get(row['@_testId'])
      const result={name,outcome,message:typeof msg==='string'?msg.slice(0,2000):'',...(typeof stack==='string'&&stack.trim()?{stackTrace:stack.slice(0,4000)}:{}),...(typeof msg==='string'&&msg.length>2000||typeof stack==='string'&&stack.length>4000?{diagnosticTruncated:true}:{}),...fact}
      if(requireIdentity&&['Passed','Failed'].includes(outcome)){
        if(!fact?.method||!fact.source||!fact.adapter)throw Error('TRX executed test lacks exact method, binary source or adapter identity: '+name)
        const key=redRowKey(result)
        if(executedIdentities.has(key))throw Error('ambiguous duplicate TRX executed identity: '+name)
        executedIdentities.add(key)
      }
      return result
    })
    for(const k of ['error','timeout','aborted','inconclusive','passedButRunAborted','notRunnable','disconnected','inProgress','pending'])if(counters['@_'+k]!==undefined&&integer(counters['@_'+k])!==0)throw Error('TRX infrastructure/incomplete outcome: '+k)
    const s=local.filter(x=>['NotExecuted','Skipped'].includes(x.outcome)).length
    if(n!==local.length||p!==local.filter(x=>x.outcome==='Passed').length||f!==local.filter(x=>x.outcome==='Failed').length||p+f+s!==n)throw Error('TRX counters do not match actual test rows')
    // Do not allow a successful constituent report to hide an empty target,
    // a failed summary with no test failure, or inconsistent counters.
    if(requireIdentity&&documents.length>1&&n===0)throw Error('empty TRX constituent run')
    if(requireIdentity&&summaryOutcome==='Failed'&&f===0)throw Error('TRX failed summary without an executed test failure')
    if(requireIdentity&&summaryOutcome==='Passed'&&f!==0)throw Error('TRX passed summary contradicts actual result rows')
    if(requireIdentity&&counters['@_executed']!==undefined&&s===0&&integer(counters['@_executed'])!==p+f)throw Error('TRX executed counter mismatch')
    if(requireIdentity&&counters['@_notExecuted']!==undefined&&integer(counters['@_notExecuted'])>0&&s===0)throw Error('TRX notExecuted counter mismatch')
    validateTrxRunInfos(run.ResultSummary,local,requireIdentity)
    total+=n;passed+=p;failed+=f;skipped+=s;results.push(...local)
  }
  return {total,passed,failed,skipped,failures:results.filter(x=>x.outcome==='Failed'),results}
}
// MSBuild evaluates the actual project and its inner framework builds. Never
// derive output assembly identity or linked source files from naming conventions.
export function evaluatedFrameworks(doc){
  const p=doc?.Properties
  if(!p||typeof p.TargetFrameworks!=='string'||typeof p.TargetFramework!=='string')throw Error('missing MSBuild framework properties')
  const values=p.TargetFrameworks.trim()?p.TargetFrameworks.split(';').map(x=>x.trim()):[p.TargetFramework.trim()||('legacy:'+String(p.TargetFrameworkVersion??'').trim())]
  if(!values.length||values.length>16||new Set(values).size!==values.length||values.some(x=>!(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(x)||/^legacy:v\d+(?:\.\d+){1,3}$/.test(x))))throw Error('unsupported or ambiguous MSBuild framework inventory')
  return values
}
// Compare evaluated Compile items, not directory names or guessed SDK globs.
export function evaluatedCompileInputs(frameworks,docs,project,canonical){
  if(frameworks.length!==docs.length||!docs.length)throw Error('incomplete Compile item evaluation')
  const inputs=new Set()
  for(const [i,doc] of docs.entries()){
    const p=doc?.Properties,framework=frameworks[i]
    if(!p||(framework.startsWith('legacy:')?'legacy:'+p.TargetFrameworkVersion!==framework:p.TargetFramework!==framework)||canonical(p.MSBuildProjectFullPath)!==canonical(project))throw Error('Compile item project/framework identity unavailable')
    if(!Array.isArray(doc.Items?.Compile))throw Error('missing evaluated Compile items')
    for(const item of doc.Items.Compile)inputs.add(canonical(item.FullPath))
  }
  return [...inputs].sort()
}
export function compileInputOverlap(testInputs,productionInputs){
  const production=new Set(productionInputs)
  return [...new Set(testInputs.filter(p=>production.has(p)))].sort()
}
export function evaluatedTestProject(root,frameworks,docs,tracked=gitFiles(root),requestedProject=undefined){
  root=realpathSync.native(root)
  if(frameworks.length!==docs.length)throw Error('incomplete MSBuild inner framework evaluation')
  const targets=[],inputs=new Set(),known=new Set(tracked)
  const inside=path=>{
    if(typeof path!=='string'||!isAbsolute(path))throw Error('MSBuild path is not absolute')
    const real=realpathSync.native(path),rel=relative(root,real)
    if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!statSync(real).isFile())throw Error('MSBuild input/output outside workspace or not a file: '+path)
    return {real,rel:rel.split(sep).join('/')}
  }
  for(const [i,doc] of docs.entries()){
    const p=doc?.Properties,framework=frameworks[i]
    if(!p||String(p.IsTestProject).toLowerCase()!=='true'||(framework.startsWith('legacy:')?'legacy:'+p.TargetFrameworkVersion!==framework:p.TargetFramework!==framework))throw Error('MSBuild test-project/inner-framework identity unavailable: '+framework)
    if(requestedProject&&inside(p.MSBuildProjectFullPath).rel!==requestedProject)throw Error('MSBuild evaluated another project')
    const source=trxSource(inside(p.TargetPath).real)
    if(!source||targets.some(t=>t.source===source))throw Error('ambiguous shared test assembly output across frameworks')
    targets.push({framework,source})
    for(const kind of ['Compile','EmbeddedResource','AdditionalFiles','AnalyzerConfigFiles']){
      const items=doc.Items?.[kind]
      if(!Array.isArray(items))throw Error('missing MSBuild item inventory: '+kind)
      for(const item of items){
        const {rel}=inside(item.FullPath)
        if(safePath(root,item.FullPath,'hash')!==rel||safePath(root,rel,'hash')!==rel||!known.has(rel))throw Error('evaluated test input outside tracked workspace scope: '+rel)
        inputs.add(rel)
      }
    }
  }
  return {targets:targets.sort((a,b)=>a.framework.localeCompare(b.framework)),inputs:[...inputs].sort()}
}
// Use native filesystem identity to canonicalize ordinary Windows case aliases,
// without lowercasing distinct files on case-sensitive directories.
export function bindTrxToProject(trx,project,canonical=path=>trxSource(realpathSync.native(path))){
  const expected=new Map(project.targets.map(t=>[t.source,t.framework])),seen=new Set(),keys=new Set(),aliases=new Map()
  const canonicalOnce=path=>{
    if(!aliases.has(path)){
      try{aliases.set(path,canonical(path))}catch(error){if(error.code!=='ENOENT')throw error;aliases.set(path,null)}
    }
    return aliases.get(path)
  }
  const results=trx.results.map(row=>{
    if(!row.source)throw Error('test result missing binary source')
    const source=canonicalOnce(row.source),framework=expected.get(source)
    if(!framework)throw Error('TRX test assembly does not belong to evaluated project: '+row.source)
    if(row.storage){
      // VSTest lowercases UnitTest storage metadata. The independently bound
      // codeBase is required, and an existing storage path must agree with it.
      const storage=canonicalOnce(row.storage)
      if(storage!==source&&!(storage===null&&row.storage===row.source.toLowerCase()))throw Error('conflicting TRX storage and codebase')
    }
    const {storage,...rest}=row
    const bound={...rest,source,framework}
    const key=redRowKey(bound)
    if(keys.has(key))throw Error('ambiguous duplicate canonical test identity')
    keys.add(key)
    if(['Passed','Failed'].includes(row.outcome))seen.add(framework)
    return bound
  })
  if(project.targets.some(t=>!seen.has(t.framework)))throw Error('missing executed tests for evaluated target framework')
  return {...trx,results,failures:results.filter(x=>x.outcome==='Failed'),testProject:project,testAliases:[...aliases]}
}
export function classifyTest(shell, trx){
  if(shell.aborted)return 'cancelled'
  if(shell.timedOut)return 'timed_out'
  if(shell.signal)return 'crashed'
  if(infrastructureFailure(shell))return 'infra_failure'
  if(!trx)return 'infra_failure'
  if(trx.passed+trx.failed===0)return 'not_discovered'
  if(trx.skipped>0)return 'infra_failure'
  if(shell.exitCode===0&&trx.failed===0&&trx.passed>0)return 'test_pass'
  if(shell.exitCode!==0&&trx.failed>0)return 'test_failure'
  return 'infra_failure'
}
// Repair eligibility requires located C# errors in the assigned scope.
export function sdkFailureDiagnostics(text){
  const rows=[],seen=new Set()
  for(const line of String(text).split(/\r?\n/)){
    const match=/\berror\s+((?:CS|MSB|NETSDK|NU)\d+)\s*:/i.exec(line)
    if(!match)continue
    const message=line.trim().slice(0,1000),code=match[1].toUpperCase()
    if(seen.has(message))continue
    seen.add(message)
    if(rows.length<100)rows.push({code,message})
  }
  return rows
}
export function compileInventoryDiagnosis(project,inputs){
  const counts=new Map()
  for(const p of inputs)counts.set(p,(counts.get(p)??0)+1)
  const unique=[...counts.keys()]
  const repeated=unique.filter(p=>counts.get(p)>1).slice(0,20)
  const generated=unique.filter(p=>/(?:^|[\\/])(?:obj|bin)(?:[\\/]|$)|(?:\.AssemblyInfo|\.AssemblyAttributes|\.GlobalUsings|\.g)\.cs$/i.test(p)).slice(0,30)
  return {project,kind:'evaluated-compile-items',compileCount:inputs.length,repeated,generated,
    conclusion:repeated.length?'repeated evaluated Compile items':generated.length?'generated-looking files are explicitly present in evaluated Compile; inspect provenance/exclusion rules':'evaluation found no repeated/generated-looking Compile items; actual compiler target inputs may differ'}
}
export function compilerDiagnostics(text,normalize){
  const found=new Map(),warnings=new Map(),entryErrors=new Map()
  const projectOf=message=>{
    const project=/\s+\[([^\]\r\n]+\.csproj)\]\s*$/i.exec(message)?.[1]
    if(!project)return null
    try{return normalize(project)||undefined}catch{return undefined}
  }
  for(const line of String(text).split(/\r?\n/)){
    const warning=/^\s*(.+?\.cs)\((\d+)(?:,(\d+))?(?:,\d+){0,2}\)\s*:\s*warning\s+CS0028\s*:\s*(.+)$/i.exec(line)
    if(warning){
      let path;try{path=normalize(warning[1].trim())}catch{continue}
      const project=projectOf(warning[4])
      if(!path||project===undefined)continue
      const row={path,line:Number(warning[2]),column:Number(warning[3]??1),project,message:warning[4].trim().slice(0,400)}
      warnings.set(JSON.stringify(row),row)
      continue
    }
    if(!/\berror\s+[A-Z]+\d+\s*:/i.test(line))continue
    const unlocated=/^\s*CSC\s*:\s*error\s+CS5001\s*:\s*(.+)$/i.exec(line)
    if(unlocated){
      const project=projectOf(unlocated[1]);if(!project)return []
      const row={project,message:unlocated[1].trim().slice(0,400)}
      entryErrors.set(JSON.stringify(row),row);continue
    }
    const match=/^\s*(.+?\.cs)\((\d+)(?:,(\d+))?(?:,\d+){0,2}\)\s*:\s*error\s+(CS\d+)\s*:\s*(.+)$/i.exec(line)
    if(!match)return []
    let path
    try{path=normalize(match[1].trim())}catch{return []}
    if(!path)return []
    const item={path,line:Number(match[2]),column:Number(match[3]??1),code:match[4].toUpperCase(),message:match[5].trim().slice(0,400)}
    found.set(JSON.stringify(item),item)
    // The bounded SDK output has already been checked for truncation. Keep all
    // unique locations, including errors beyond the old 30-row limit.
  }
  // Do not guess the location of an unlocated error. Only the unique
  // located warning from the same project can authorize an exact source repair.
  for(const e of entryErrors.values()){
    const candidates=[...warnings.values()].filter(w=>w.project===e.project)
    if(candidates.length!==1)return []
    const w=candidates[0]
    const item={path:w.path,line:w.line,column:w.column,code:'CS5001',message:e.message,relatedCode:'CS0028',relatedMessage:w.message,...(w.project?{project:w.project}:{})}
    found.set(JSON.stringify(item),item)
  }
  return [...found.values()]
}
export function scopedCompileRepair(errors,paths){
  return Array.isArray(errors)&&errors.length>0&&errors.every(e=>typeof e.path==='string'&&paths.includes(e.path))?errors:[]
}
// Real errors take precedence over warnings even when SDK output is very noisy.
// Keep the diagnostic useful through the tighter RED and blocked-result limits.
export function testDiagnosticSummary(parseError,classifier,trx,exitCode,text,shell={}){
  const counts='exitCode='+exitCode+'; '+classifier+'; TRX='+(trx?'parsed':parseError?'unavailable':'unknown')+'; passed='+(trx?.passed??0)+' failed='+(trx?.failed??0)+' skipped='+(trx?.skipped??0)
  if(!parseError&&classifier!=='infra_failure'&&classifier!=='not_discovered')return counts
  const lines=[...new Set(String(text).split(/\r?\n/).map(l=>l.trim()).filter(Boolean))]
  const warnings=lines.filter(l=>/\bwarning\b/i.test(l)&&!/\berror\s+(?:[A-Z]+\d+\s*:|:)/i.test(l))
  const warningSet=new Set(warnings)
  const rest=lines.filter(l=>!warningSet.has(l))
  const fatal=rest.filter(l=>/\berror\b|exception|denied|failed|not found|no test|abort|crash/i.test(l)&&!/\b0\s+Error\(s\)/i.test(l))
  const flags=[shell.sandbox?.denied?'sandbox denied':'',shell.sandbox?.runnerFailed?'sandbox runner failed':'',shell.signal?'signal='+shell.signal:'',shell.stdout?.truncated?'stdout truncated':'',shell.stderr?.truncated?'stderr truncated':''].filter(Boolean)
  const auditCount=warnings.filter(l=>/\bNU1900\b/.test(l)).length
  const notes=[...flags, ...(warnings.length?['distinct warnings='+warnings.length+(auditCount?' (NU1900='+auditCount+')':'')]:[])]
  const detail=(fatal.length?fatal:rest.slice(-8)).map(l=>l.slice(0,550)).join('\n').slice(0,950)
  return [windowsProcessFailure(text),counts,parseError&&String(parseError).slice(0,180),...notes,detail||(!fatal.length?'No fatal diagnostic captured in SDK output.':''),!fatal.length&&warnings.length?'Example warning: '+warnings.at(-1).slice(0,240):''].filter(Boolean).join('\n').slice(0,1500)
}
function infrastructureFailure(shell){
  return shell.aborted||shell.timedOut||shell.signal||shell.sandbox?.denied||shell.sandbox?.runnerFailed||
    !Number.isInteger(shell.exitCode)||[126,127].includes(shell.exitCode)||
    /\bCommandNotFoundException\b/.test(String(shell.stderr?.text??''))
}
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
export function hashFiles(root: string, paths: string[], snapshot?: Map<string,string>) {
  const hash=createHash('sha256')
  for(const p of [...new Set(paths)].sort()){
    try{safePath(root,p,'hash')}catch(error){throw Error('cannot hash workspace input '+String(JSON.stringify(p)).slice(0,500)+': '+String(error))}hash.update(JSON.stringify(p))
    const path=resolve(root,p)
    if(existsSync(path)){const st=lstatSync(path);if(!st.isFile())throw Error('not a file: '+p);const bytes=createHash('sha256').update(readFileSync(path)).digest();hash.update(bytes);snapshot?.set(p,bytes.toString('hex'))}
    else {hash.update('missing');snapshot?.set(p,'missing')}
  }
  return hash.digest('hex')
}
// The receipt is private, run-local and was created by a trusted SDK call.
// A missing/stale seal, different criterion/policy or cancellation is a miss.
export function reusableCheck(receipt,criterion,policyMode,before,compare,signal){
  if(signal.aborted||!before?.available||!before.tree||receipt?.criterion!==JSON.stringify(criterion)||receipt.policyMode!==policyMode)return undefined
  const value=receipt.value
  if(!value||value.kind!==criterion.kind||!['pass','fail'].includes(value.outcome)||!value.fingerprint?.available||!value.fingerprint.tree||compare(value.fingerprint,before)!=='same')return undefined
  if(criterion.kind==='test'&&!(value.classifier==='test_pass'&&value.outcome==='pass'||value.classifier==='test_failure'&&value.outcome==='fail'))return undefined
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
    let discoverySettled=false,discoveryFailure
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
        return JSON.parse(String(result.stdout?.text??'').replace(/^\uFEFF/,'').trim())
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
        const known=new Set(gitFiles(root))
        return projectFactsFromEvaluation(target,frameworks,docs,value=>{
          if(typeof value!=='string'||!isAbsolute(value))throw Error('MSBuild path is not absolute')
          const relativePath=safePath(root,value,'hash'),real=realpathSync.native(value)
          if(!known.has(relativePath)||safePath(root,real,'hash')!==relativePath||!lstatSync(real).isFile())throw Error('MSBuild project is outside sealed workspace scope')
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
        discoveryFailure??=discoverySettled?'MSBuild discovery returned invalid or incomplete facts':'MSBuild discovery did not confirm normal process completion'
      }
      const after=fresh()
      if(signal.aborted||remaining()<=0)return unknown('project facts cancelled or timed out')
      if(!after?.available||!after.tree||compare(before,after)!=='same')return {...unknown('workspace changed or fingerprint unavailable during project facts: '+describeFingerprintDifference(before,after)),workspaceChanged:true}
      if(discoveryFailure)return {...unknown(discoveryFailure),restoreAttempted,...(facts?{identityDiagnostic:testIdentityDiagnostic(facts)}:{}),...(discoverySettled?{advisoryFallbackSafe:true}:{})}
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

export function createTrxParser(xml) {
  const parser=new xml.XMLParser({ignoreAttributes:false,attributeNamePrefix:'@_',parseAttributeValue:false,parseTagValue:false,processEntities:false,removeNSPrefix:true})
  return (text: string)=>{
    if(/<!DOCTYPE|<!ENTITY/i.test(text)||xml.XMLValidator.validate(text)!==true)throw Error('invalid or unsafe TRX XML')
    return parser.parse(text)
  }
}

// Supplement stalegreen's Git-content snapshot with file identity and change times.
// Git can hide changes to assume-unchanged and skip-worktree entries.
// Retain only run-local, weakly referenced diagnostic data. Never serialize
// per-file metadata into a public receipt or reuse it as acceptance evidence.
const sealDetails=new WeakMap()
// Reuse membership from the exact verified snapshot when capturing evidence.
export function fingerprintedWorkspacePaths(snapshot){
  return sealDetails.get(snapshot)?.seal.paths.slice()
}
const sealReadFlags=fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0)|(fsConstants.O_NONBLOCK??0)
export function describeSealChanges(before,after,limit=5){
  if(!before||!after)return ''
  if(before.strategy!==after.strategy)return 'seal strategy changed'
  const changes=[]
  let i=0,j=0,count=0
  const fields=['presence','volume','file identity','attributes','size','creation time','write time','change time']
  const membership=code=>code==='H'?'tracked':code==='?'?'untracked':''
  const pathChange=(action,code,path)=>[action,membership(code)].filter(Boolean).join(' ')+': '+path
  while(i<before.paths.length||j<after.paths.length){
    const a=before.paths[i],b=after.paths[j]
    let change
    if(a===undefined||b!==undefined&&b<a){change=pathChange('added',after.membership?.[j],b);j++}
    else if(b===undefined||a<b){change=pathChange('removed',before.membership?.[i],a);i++}
    else{
      let metadata
      if(before.records instanceof Uint8Array&&after.records instanceof Uint8Array){
        const x=before.records.subarray(i*64,i*64+64),y=after.records.subarray(j*64,j*64+64)
        const changed=[]
        for(let k=0;k<8;k++)if(!x.subarray(k*8,k*8+8).every((v,n)=>v===y[k*8+n]))changed.push(fields[k])
        if(changed.length)metadata='metadata changed ('+changed.join(', ')+')'
      }else if(before.records[i]!==after.records[j])metadata='metadata changed'
      const previous=membership(before.membership?.[i]),current=membership(after.membership?.[j])
      const gitChange=previous&&current&&previous!==current?'Git membership changed ('+previous+' to '+current+')':null
      const indexChange=!gitChange&&before.indexEntries?.get(a)!==after.indexEntries?.get(a)?'Git index changed':null
      if(gitChange||indexChange||metadata)change=[gitChange,indexChange,metadata].filter(Boolean).join(', ')+': '+a
      i++;j++
    }
    if(change){count++;if(changes.length<limit)changes.push(change)}
  }
  return count?count+' path(s): '+changes.join('; ')+(count>changes.length?'; more omitted':''):''
}
export function describeFingerprintDifference(before,after,limit=5){
  if(!before?.available||!before.tree||!after?.available||!after.tree)return 'fingerprint unavailable: '+String(!before?.available?before?.reason??'before snapshot':after?.reason??'after snapshot').slice(0,1200)
  if(before.tree===after.tree)return 'comparison rejected identical tree digests'
  const a=sealDetails.get(before),b=sealDetails.get(after)
  if(a&&b){
    const content=a.content!==b.content?'content digest changed':'content digest unchanged'
    const paths=describeSealChanges(a.seal,b.seal,limit)
    return content+(paths?'; '+paths:a.seal.digest!==b.seal.digest?'; metadata seal changed (path detail unavailable)':a.content!==b.content?'; metadata unchanged; per-path content evidence unavailable':'')
  }
  return 'tree digest changed (per-path evidence unavailable)'
}
export function describeInputChanges(before,after,limit=5){
  const paths=[...new Set([...before.keys(),...after.keys()])].sort()
  const differences=[]
  for(const path of paths){
    const a=before.get(path),b=after.get(path)
    if(a===b)continue
    differences.push((a===undefined||a==='missing'?'added: ':b===undefined||b==='missing'?'removed: ':'content changed: ')+path)
  }
  return differences.length?differences.length+' path(s): '+differences.slice(0,limit).join('; ')+(differences.length>limit?'; more omitted':''):'digest changed (path detail unavailable)'
}
function workspaceSeal(root,ignore,budgetMs,pathIgnorer,started,metrics,strategy,previous=undefined){
  const checkBudget=()=>{
    const remaining=budgetMs-(performance.now()-started)
    if(remaining<1)throw budgetError()
    return Math.ceil(remaining)
  }
  const git=args=>{
    metrics.operation=args.includes('--ignored')?'git-ignored':'git-index'
    metrics.sealGitCommands++
    const start=performance.now()
    try{return execFileSync('git',args,{cwd:root,timeout:checkBudget(),maxBuffer:64*1024*1024,windowsHide:true}).toString('utf8').split('\0').filter(Boolean)}
    finally{metrics.sealGitMs+=performance.now()-start}
  }
  const dotnetInputs=['*.cs','*.fs','*.vb','*.*proj','*.props','*.targets','*.sln','*.slnx','*.runsettings','global.json','NuGet.Config']
  const generatedDirs=['bin','obj','node_modules','TestResults']
  const hiddenArgs=['ls-files','--others','--ignored','--exclude-standard','-z','--',
    ...dotnetInputs.map(pattern=>':(glob,icase)**/'+pattern),
    ...generatedDirs.map(dir=>':(exclude,glob,icase)**/'+dir+'/**'),
  ]
  const helper=fileURLToPath(new URL('../native/workspace-seal-win-x64-v3.exe',import.meta.url))
  const hasNative=process.platform==='win32'&&process.arch==='x64'&&strategy!=='legacy'&&existsSync(helper)
  const parallel=['parallel','directory'].includes(strategy)||strategy==='auto'&&hasNative
  let hiddenWorker,control,output
  const hiddenStarted=performance.now()
  if(parallel){
    control=new SharedArrayBuffer(12);output=new SharedArrayBuffer(4096)
    hiddenWorker=new Worker(new URL('../native/hidden-input-scan.mjs',import.meta.url),{
      workerData:{root,args:hiddenArgs,budget:checkBudget(),control,output},execArgv:[]
    })
    hiddenWorker.on('error',()=>{}) // timeout or missing result remains fail-closed
    hiddenWorker.unref()
    metrics.sealGitCommands++
  }
  const finishHidden=()=>{
    if(!parallel)return
    const state=new Int32Array(control)
    metrics.operation='hidden-input-wait'
    if(Atomics.load(state,0)===0)Atomics.wait(state,0,0,checkBudget())
    const status=Atomics.load(state,0)
    metrics.sealHiddenGitMs+=Atomics.load(state,2)
    metrics.sealHiddenWallMs+=performance.now()-hiddenStarted
    if(status!==1){
      if(!status||status===4)throw budgetError('hidden input Git scan unavailable or timed out')
      throw Error(Buffer.from(output,0,Atomics.load(state,1)).toString('utf8'))
    }
  }
  try{
  const paths=new Map()
  const indexEntries=new Map()
  const indexHash=createHash('sha256').update('dsh-git-index-v1\0')
  const excluded=pathIgnorer(ignore)
  for(const entry of git(['ls-files','-v','--stage','-z','--cached','--others','--exclude-standard'])){
    if(entry.startsWith('? ')){
      const path=entry.slice(2)
      if(!excluded(path))paths.set(path,'?')
      continue
    }
    const separator=entry.indexOf('\t')
    const path=entry.slice(separator+1)
    const index=entry.slice(0,separator)
    if(separator<0||!/^H [0-7]{6} [a-f0-9]{40}(?:[a-f0-9]{24})? 0$/.test(index))throw Error('unsupported Git index state: '+path)
    // Keep staging independent from worktree content. A dirty worktree can
    // mask a staged change in Stalegreen's content digest.
    indexEntries.set(path,index)
    indexHash.update(entry+'\0')
    if(!excluded(path))paths.set(path,'H')
  }
  const indexDigest=indexHash.digest()
  if(!parallel){
    const hidden=git(hiddenArgs)
    if(hidden.length)throw Error('Git-ignored .NET input: '+hidden[0])
  }
  const inventory=sealInventory(paths,previous),sorted=inventory.paths,membership=inventory.membership
  if(inventory.reused)metrics.sealInventoryReuses=(metrics.sealInventoryReuses??0)+1
  const explicitNative=['native','combined','parallel','directory'].includes(strategy)
  const useNative=hasNative&&(explicitNative||sorted.length>=1000)
  if(explicitNative&&!useNative)throw Error('native workspace seal helper v3 unavailable; update the complete checkout, including src/native/workspace-seal-win-x64-v3.exe')
  if(useNative){
    metrics.operation='native-seal'
    metrics.sealStrategy=strategy==='auto'?'directory':strategy
    const start=performance.now()
    const input=inventory.reused&&previous?.encodedPaths?previous.encodedPaths:Buffer.from(sorted.length?sorted.join('\0')+'\0':'','utf8')
    const mode=metrics.sealStrategy==='directory'?'directory':['combined','parallel'].includes(strategy)?'combined':null
    let result
    try{result=spawnSync(helper,[root,...(mode?[mode]:[])],{input,timeout:checkBudget(),maxBuffer:64*1024*1024,windowsHide:true,shell:false})}
    finally{metrics.sealNativeMs+=performance.now()-start}
    // Unsupported local filesystem: keep the original conservative implementation.
    // Never fall back after a metadata/read/path/canonicalization error.
    if(result.error)throw Object.assign(new Error('native workspace seal failed: '+String(result.error)),{code:result.error.code})
    if(result.status===0){
      if(result.stdout.length!==sorted.length*64)throw Error('invalid native workspace seal response')
      metrics.sealPathsInspected+=sorted.length
      finishHidden()
      checkBudget()
      return {digest:createHash('sha256').update('dsh-native-seal-v2\0').update(input).update(result.stdout).update(membership).update(indexDigest).digest('hex'),strategy:metrics.sealStrategy,paths:sorted,records:result.stdout,membership,indexEntries,encodedPaths:input}
    }
    if(result.status!==3||explicitNative)throw Error('native workspace seal failed: '+String(result.stderr).slice(0,1000))
  }
  metrics.sealStrategy='legacy'
  metrics.operation='legacy-seal'
  const hash=createHash('sha256'),records=[]
  for(const path of sorted){
    checkBudget()
    metrics.sealPathsInspected++
    const file=resolve(root,path)
    let stat
    try{stat=lstatSync(file,{bigint:true})}catch(error){
      if(error.code!=='ENOENT')throw error
    }
    if(stat){
      if(!stat.isFile()||relative(root,realpathSync.native(file)).split(sep).join('/')!==path)throw Error('workspace input is not a regular in-tree file: '+path)
      // Git may trust the index when a tracked file has not changed. Open
      // the working input explicitly so unreadable inputs always fail closed.
      closeSync(openSync(file,sealReadFlags))
    }
    const record=JSON.stringify([path,...(stat?[stat.dev,stat.ino,stat.mode,stat.size,stat.mtimeNs,stat.ctimeNs].map(String):[])])
    records.push(record);hash.update(record)
  }
  finishHidden()
  checkBudget()
  return {digest:hash.update('\0').update(membership).update(indexDigest).digest('hex'),strategy:metrics.sealStrategy,paths:sorted,records,membership,indexEntries}
  }finally{
    if(hiddenWorker){
      // An early failure in the native seal can race the worker's Git
      // process, which holds the workspace as its cwd on Windows. Let the
      // remaining fingerprint budget settle that command before teardown.
      const state=new Int32Array(control)
      const remaining=Math.max(0,budgetMs-(performance.now()-started))
      if(Atomics.load(state,0)===0&&remaining>0)Atomics.wait(state,0,0,remaining)
      void hiddenWorker.terminate().catch(()=>{})
    }
  }
}

export function createWorkspaceFingerprint(root,stalegreen,budgetMs=5000,onMetrics=undefined,options={}){
  // Cache only sorted path names, membership and encoding, never a seal or metadata.
  let previousInventory
  return (ignore=[])=>{
    const started=performance.now(),strategy=options.strategy??'auto',metrics={budgetMs,requestedStrategy:strategy,stage:'root',operation:'canonical-root',sealGitCommands:0,sealGitMs:0,sealPathsInspected:0,sealBeforeMs:0,stalegreenMs:0,sealAfterMs:0,sealNativeMs:0,sealHiddenGitMs:0,sealHiddenWallMs:0,sealStrategy:null,available:false,retryableTimeout:false,reason:null}
    const timed=(key,fn)=>{const start=performance.now();try{return fn()}finally{metrics[key]+=performance.now()-start}}
    try{
      // Windows temp paths may contain DOS 8.3 names, junctions or alternate spelling.
      // Resolve the root before comparing native real paths of its descendants.
      const canonicalRoot=realpathSync.native(root)
      metrics.stage='seal-before'
      const seal=timed('sealBeforeMs',()=>workspaceSeal(canonicalRoot,ignore,budgetMs,stalegreen.pathIgnorer,started,metrics,strategy,previousInventory))
      metrics.stage='content';metrics.operation='stalegreen'
      const remaining=Math.floor(budgetMs-(performance.now()-started))
      if(remaining<1)throw budgetError()
      const fp=timed('stalegreenMs',()=>stalegreen.computeFingerprint(canonicalRoot,{budgetMs:remaining,ignore,maxRehashFiles:100000,maxRehashBytes:1024*1024*1024}))
      if(!fp?.available||!fp.tree){
        metrics.reason=String(fp?.reason??'fingerprint content unavailable').slice(0,2000)
        metrics.retryableTimeout=contentTimeout(fp?.reason)
        return {...fp,available:false,tree:null,reason:metrics.reason,retryableTimeout:metrics.retryableTimeout}
      }
      metrics.stage='seal-after'
      const after=timed('sealAfterMs',()=>workspaceSeal(canonicalRoot,ignore,budgetMs,stalegreen.pathIgnorer,started,metrics,strategy,seal))
      metrics.stage='compare';metrics.operation='compare-seals'
      if(seal.digest!==after.digest)throw Error('workspace changed during fingerprint: '+(describeSealChanges(seal,after)||'seal digest mismatch'))
      if(performance.now()-started>=budgetMs)throw budgetError()
      metrics.stage='complete';metrics.available=true
      const result={...fp,tree:fp.tree+':'+seal.digest}
      previousInventory={paths:after.paths,membership:after.membership,encodedPaths:after.encodedPaths}
      sealDetails.set(result,{content:fp.tree,seal:after})
      return result
    }catch(error){
      metrics.reason=String(error).slice(0,2000);metrics.retryableTimeout=fingerprintTimeout(error)
      return {available:false,tree:null,reason:metrics.reason,retryableTimeout:metrics.retryableTimeout}
    }
    finally{const totalMs=performance.now()-started;try{onMetrics?.({...metrics,totalMs,remainingMs:Math.max(0,budgetMs-totalMs)})}catch{}}
  }
}
