import { createHash } from 'node:crypto'
import { verifyRed, redExpectationError, resolveRedSelectors, redRowKey, proposeClassSelectorCorrection } from './reprolab/red-verifier.ts'
import { verifyGreen } from './reprolab/green-verifier.ts'
import { verifyRegression } from './reprolab/regression-verifier.ts'
import { existsSync, statSync, readFileSync, lstatSync, openSync, closeSync, fstatSync, ftruncateSync, writeSync } from 'node:fs'
import { publicApiFacts, compileOwner, accessibilityIssues, friendAssemblyFacts, explicitApiModifierIssues, scaffoldDefaultStubIssues } from './compile-routing.ts'
import { inspectAssignedTests } from './test-quality.ts'
import { resolve } from 'node:path'
import { testInputFiles, gitContainsPath, hashFiles, isTestPath, isControlFile, scopedCompileRepair, safePath, describeFingerprintDifference, describeInputChanges } from './dotnet.ts'
import {verifyObservedInputs} from './observed-input-seal.ts'
import {compilerDependencyDrift} from './compiler-provenance.ts'

const hash=(v)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const failureDigest=failures=>hash(failures.map(f=>JSON.stringify([redRowKey(f),f.message])).sort())
const identityFields=row=>({... (row.method?{method:row.method}:{}),...(row.source?{source:row.source}:{}),...(row.storage?{storage:row.storage}:{}),...(row.adapter?{adapter:row.adapter}:{}),...(row.framework?{framework:row.framework}:{})})
const resultNames=run=>(run.results??[]).map(r=>r.name).sort()
const methodInventory=run=>(run.results??[]).map(redRowKey).sort()
const includesResults=(actual,required)=>{const counts=new Map();for(const name of actual)counts.set(name,(counts.get(name)??0)+1);for(const name of required){const n=counts.get(name)??0;if(!n)return false;counts.set(name,n-1)}return true}
const classifier=(run)=>({kind:run.classifier??'infra_failure',matchedTests:(run.results??[]).map(r=>r.name),summary:run.summary,fingerprint:run.classifier==='test_failure'?failureDigest(run.failures):null})
// The RED contract identifies tests only. Actual failure messages are diagnostic evidence, not predicted acceptance criteria.
export function redMismatch(expected,baseFailures,run,baselineRows){
  const failures=run.failures??[],results=run.results??[]
  const resolved=resolveRedSelectors(expected,results)
  if(resolved.reason){
    const correction=resolved.reason.startsWith('RED parameterized inventory mismatch:')&&!baseFailures.length?proposeClassSelectorCorrection(expected,results,failures):null
    const complete=correction&&failures.every(f=>typeof f.name==='string'&&f.name.length<=1000&&typeof f.message==='string'&&f.message.length<=1000)&&results.every(r=>typeof r.name==='string'&&r.name.length<=1000)
    const evidence=complete?{failures:failures.map(f=>({name:f.name,message:f.message,...identityFields(f)})),results:results.map(r=>({name:r.name,outcome:r.outcome,...identityFields(r)}))}:null
    return {reason:resolved.reason,...(evidence&&JSON.stringify({evidence,correction}).length<=64000?{repairKind:'selector',evidence,correction}:{})}
  }
  const byKey=new Map(),executedCounts=new Map()
  for(const row of results){const key=redRowKey(row);executedCounts.set(key,(executedCounts.get(key)??0)+1)}
  for(const f of failures){
    const key=redRowKey(f)
    if(byKey.has(key))return {reason:'RED ambiguous duplicate failed row identity: '+key}
    byKey.set(key,f)
  }
  const selectedKeys=new Set(),notFailed=[],passed=[],missing=[]
  for(const {entry:e,indexes} of resolved.selected){
    const rows=indexes.map(i=>results[i])
    if(e.caseCount!==undefined&&rows.some(r=>r.outcome!==undefined&&r.outcome!=='Failed'))return {reason:'RED parameterized case unexpectedly did not fail: '+e.name}
    if(!rows.length){missing.push(e.name);notFailed.push(e.name);continue}
    for(const row of rows){
      const key=redRowKey(row)
      if(selectedKeys.has(key)||executedCounts.get(key)!==1)return {reason:'RED ambiguous duplicate executed row identity: '+key}
      selectedKeys.add(key)
      const failure=byKey.get(key)
      if(!failure||row.outcome!==undefined&&row.outcome!=='Failed'){
        notFailed.push(e.name)
        if(row.outcome==='Passed')passed.push(e.name)
      }
    }
  }
  // Historical failures may be exempt only by their exact frozen display
  // names; an alias must never evade the stricter existing-RED recovery.
  if(resolved.selected.some(({entry,indexes})=>indexes.some(i=>baseFailures.includes(results[i].name)&&entry.name!==results[i].name)))return {reason:'RED existing baseline failures require exact observed display names for recovery'}
  const historicalKeys=baselineRows?new Set(baselineRows.map(redRowKey)):null
  const unexpected=failures.filter(f=>!(historicalKeys?historicalKeys.has(redRowKey(f)):baseFailures.includes(f.name))&&!selectedKeys.has(redRowKey(f))).map(f=>f.name)
  if(!notFailed.length&&!unexpected.length)return null
  const evidenceComplete=failures.length<=256&&results.length>0&&results.length<=1024&&failures.every(f=>typeof f.name==='string'&&f.name.length<=1000&&typeof f.message==='string'&&f.message.length<=1000)&&results.every(r=>typeof r.name==='string'&&r.name.length<=1000&&['Passed','Failed'].includes(r.outcome))
  const evidence={missing,passed,notFailed,unexpected,failures:failures.slice(0,256).map(f=>({name:f.name,message:f.message.slice(0,1000),...identityFields(f)})),results:results.slice(0,1024).map(r=>({name:r.name,outcome:r.outcome,...identityFields(r)}))}
  const counts='expected='+expected.length+'; failed='+failures.length+'; missing='+missing.length+'; passed-expected='+passed.length+'; unexpected='+unexpected.length
  const examples=[missing.length?'not discovered: '+missing.slice(0,4).join(', '):'',passed.length?'unexpectedly passed: '+passed.slice(0,4).join(', '):'',unexpected.length?'unexpected failures: '+unexpected.slice(0,4).join(', '):''].filter(Boolean).join('; ')
  const repairKind='test'
  const reason='RED test outcome mismatch; '+counts+'; '+examples
  // Do not send an incomplete or excessive evidence set to a correction agent.
  return {reason, ...(evidenceComplete&&JSON.stringify(evidence).length<=64000?{repairKind,evidence}:{})}
}
// Group real failure diagnostics without losing any failed test identities.
export function redFailureEvidence(failures){
  if(!Array.isArray(failures)||!failures.length)return null
  const groups=new Map(),seen=new Set()
  for(const row of failures){
    const key=redRowKey(row)
    if(seen.has(key)||typeof row.name!=='string'||!row.name.trim()||typeof row.message!=='string'||!row.message.trim())return null
    seen.add(key)
    if(!groups.has(row.message))groups.set(row.message,[])
    groups.get(row.message).push({name:row.name,...identityFields(row),...(row.stackTrace?{stackTrace:row.stackTrace}:{}),...(row.diagnosticTruncated?{diagnosticTruncated:true}:{})})
  }
  const evidence={failed:failures.length,groups:[...groups].map(([message,tests])=>({message,tests}))}
  return JSON.stringify(evidence).length<=64000?evidence:null
}
// Trusted TRX data, not an agent's prediction or a console-output guess.
export function greenFailure(run){
  const rows=Array.isArray(run?.failures)?run.failures:[]
  const failures=[]
  let bytes=0
  for(const f of rows){
    if(failures.length>=40)break
    const row={name:String(f.name??'').slice(0,1000),message:String(f.message??'').slice(0,1500)}
    if(bytes+JSON.stringify(row).length>24000)break
    failures.push(row);bytes+=JSON.stringify(row).length
  }
  const total=Number.isInteger(run?.failed)?run.failed:rows.length
  return {classifier:run?.classifier??'infra_failure',exitCode:run?.exitCode??null,passed:run?.passed??null,failed:total,skipped:run?.skipped??null,failures,omitted:Math.max(0,total-failures.length),signature:rows.length?failureDigest(rows):null}
}
export function greenFailureReason(detail){
  const first=detail.failures.slice(0,3).map(f=>f.name.slice(0,220)+': '+f.message.slice(0,300)).join('; ')
  return 'GREEN '+detail.classifier+'; passed='+String(detail.passed??'unknown')+'; failed='+detail.failed+(first?'; '+first:'')+(detail.omitted?'; omitted failures='+detail.omitted:'')
}
// Advisory diagnosis only: never authorize a source edit or replace actual test evidence.
export function numericParsingHints(productionSources,testSources,failure){
  if(failure?.classifier!=='test_failure'||!Array.isArray(failure.failures)||!failure.failures.length)return []
  const examples=[]
  for(const row of failure.failures.slice(0,40)){
    const name=String(row.name??'').split('(')[0].split('.').at(-1)
    if(!/^\w+$/.test(name))continue
    for(const {path,source} of testSources){
      if(typeof source!=='string'||source.length>131072)continue
      const method=new RegExp('\\b(?:void|Task)\\s+'+name+'\\s*\\([^)]*\\)\\s*\\{').exec(source)
      if(!method)continue
      const body=source.slice(method.index+method[0].length,method.index+method[0].length+2000).split(/\r?\n\s*\[/)[0]
      const literal=/"([-+]?\d+\.\d+)"/.exec(body)
      if(literal)examples.push({test:name,path,input:literal[1]})
      if(examples.length>=4)break
    }
    if(examples.length>=4)break
  }
  if(!examples.length)return []
  const hints=[]
  for(const {path,source} of productionSources){
    if(typeof source!=='string'||source.length>131072)continue
    const code=source.replace(/@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,m=>m.replace(/[^\r\n]/g,' '))
    for(const m of code.matchAll(/\b(?:decimal|Decimal|double|Double|float|Single)\s*\.\s*(?:TryParse|Parse)\s*\(\s*\w+\s*,\s*((?:(?:System\.Globalization\.)?NumberStyles\.\w+\s*(?:\|\s*)?)+)\s*,/g)){
      const names=[...m[1].matchAll(/NumberStyles\.(\w+)/g)].map(x=>x[1])
      const integerOnly=new Set(['None','Integer','AllowLeadingSign','AllowTrailingSign','AllowLeadingWhite','AllowTrailingWhite','AllowThousands','AllowParentheses'])
      if(!names.length||!names.every(n=>integerOnly.has(n)))continue
      hints.push({kind:'numeric-style-missing-decimal-point',path,line:code.slice(0,m.index).split('\n').length,flags:names,examples,detail:'Observed failed tests contain fractional literals, but this explicit parsing style does not permit a decimal point. Trace actual data and early returns; if this call handles the failing input, add NumberStyles.AllowDecimalPoint while preserving required culture and other restrictions. Do not enable AllowThousands merely to accept fractions.'})
      if(hints.length>=6)return hints
    }
  }
  return hints
}
// Advisory only: check exact collection assertion semantics against actual
// FluentAssertions output. Never infer stale binaries or rewrite frozen tests.
// Parse only an unambiguous quoted-string collection; abstain on truncation.
export function collectionOutputHints(failure){
  if(failure?.classifier!=='test_failure'||!Array.isArray(failure.failures))return []
  const hints=[]
  for(const row of failure.failures.slice(0,40)){
    const m=/^Expected (?:[\w.]+) \{((?:"(?:\\.|[^"\\])*"(?:,\s*)?)*)\} to contain ("(?:\\.|[^"\\])*")\.$/.exec(String(row.message??'').trim())
    if(!m)continue
    let values,expected
    try{values=JSON.parse('['+m[1]+']');expected=JSON.parse(m[2])}catch{continue}
    if(!expected||values.includes(expected))continue
    const decimalKey=v=>{
      if(typeof v!=='string'||!/^[-+]?\d+(?:\.\d+)?$/.test(v))return null
      const negative=v.startsWith('-'),[whole,fraction='']=v.replace(/^[-+]/,'').split('.')
      const integer=whole.replace(/^0+(?=\d)/,''),decimal=fraction.replace(/0+$/,'')
      return (negative&&(integer!=='0'||decimal)?'-':'')+integer+(decimal?'.'+decimal:'')
    }
    const key=decimalKey(expected)
    const numeric=key!==null?values.find(v=>decimalKey(v)===key):undefined
    const fragment=key===null?values.find(v=>typeof v==='string'&&v.toLowerCase().includes(expected.toLowerCase())):undefined
    if(numeric!==undefined)hints.push({kind:'numeric-output-format-mismatch',test:row.name,expected,actual:numeric,detail:'Collection membership uses exact string equality. The numeric values are equal, but formatting differs. Check the frozen output contract: if exact canonical text is required, format the value accordingly (for decimal, G29 with InvariantCulture where suitable). If only numeric value is specified, the test is over-specific; do not change unrelated production code or claim stale binaries. Report the test defect for a new pre-RED repair.'})
    else if(fragment!==undefined)hints.push({kind:'output-line-membership-mismatch',test:row.name,expected,actual:fragment,detail:'Collection membership requires a whole element equal to the expected text, not a substring within an element. The captured output already contains the expected fragment. Check the explicit output contract and report an over-specific frozen test if no exact-line requirement exists. Never reduce meaningful diagnostics to single words just to satisfy a defective assertion.'})
    if(hints.length>=12)break
  }
  return hints
}
// Narrow, non-writing candidate generator, not a C# parser.
// Only plain NUnit rows at compiler-reported locations qualify. Unsupported
// syntax and metadata are left to the scoped agent and real compiler.
export function nunitDecimalCaseEdits(source,diagnostics){
  if(typeof source!=='string'||source.length>131072||!/^\s*using\s+NUnit\.Framework\s*;/m.test(source)||/\/\*|"""|@"|^\s*#/m.test(source))return []
  const eol=source.includes('\r\n')?'\r\n':'\n',lines=source.split(/\r?\n/)
  const affected=new Set(diagnostics.filter(e=>e.code==='CS0182'&&Number.isInteger(e.line)).map(e=>e.line))
  const row=/^([ \t]*)\[TestCase\((.*)\)\][ \t]*$/
  const decimal=/-?\d+(?:\.\d+)?[mM]\b/
  const literal=/(?:[+-]?\d+(?:\.\d+)?[mM]?|"(?:[^"\\\r\n]|\\["\\nrt])*"|true|false)/.source
  const values=new RegExp('^\\s*'+literal+'(?:\\s*,\\s*'+literal+')*\\s*root,testProjects,check,fingerprint,compare,semanticCheck=undefined,{testQualityMode='blocking'}={}){
  if(!['blocking','advisory'].includes(testQualityMode))throw Error('invalid testQualityMode')
  const testCriterion=s=>s.task.criteria.find(c=>c.kind==='test')
  const testDigest=(s,project,snapshot)=>hashFiles(root,[...testInputFiles(root,testProjects),...s.task.testFiles,...(project?.inputs??[])],snapshot)
  const sameProject=(a,b)=>hash(a??null)===hash(b??null)
  const pathKey=p=>process.platform==='win32'?p.toLowerCase():p
  const conflict=(s,project)=>{const writable=new Set(s.task.codingFiles.map(pathKey));return project?.inputs?.find(p=>writable.has(pathKey(p)))}
  const production=s=>fingerprint(s.task.testFiles.map(p=>'./'+p))
  const inspect=s=>inspectAssignedTests(root,s.task.testFiles,s.task)
  const quality=s=>testQualityMode==='blocking'?inspect(s):[]
  const qualityAdvisories=s=>testQualityMode==='advisory'?inspect(s).slice(0,20).map(({path,line,kind,detail})=>({path,line,kind,detail:String(detail??'').slice(0,500)})):[]
  const readSource=p=>{try{const target=resolve(root,safePath(root,p,'hash'));return existsSync(target)&&statSync(target).size<=131072?readFileSync(target,'utf8'):null}catch{return null}}
  const repairHints=(s,failure)=>{
    if(failure?.classifier!=='test_failure'||!failure.failures?.length)return []
    // Bounded assigned sources only, no workspace inventory or extra SDK run.
    const sources=paths=>paths.filter(p=>/\.cs$/i.test(p)).slice(0,24).map(path=>({path,source:readSource(path)}))
    return [...collectionOutputHints(failure),...numericParsingHints(sources(s.task.codingFiles),sources(s.task.testFiles),failure)]
  }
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
  const apiIssues=s=>[...accessibilityIssues(s.task,apiFacts(s),friendFacts(s)),...modifierIssues(s)]
  const routeCompile=(s,errors)=>compileOwner(errors,apiFacts(s),s.task.criteria.filter(c=>c.kind==='review'),(p,line)=>readSource(p)?.split(/\r?\n/)[line-1],friendFacts(s))
  return {
    quality,qualityAdvisories,
    repairHints,
    apiFacts,
    friendFacts,
    friendGrantDigest,
    apiIssues,
    modifierIssues,
    scaffoldStubIssues:(s,paths)=>scaffoldDefaultStubIssues(s.task,paths.filter(p=>/\.cs$/i.test(p)).map(path=>({path,source:readSource(path)}))),
    routeCompile,
    compileRepairSuggestions(s,errors){
      if(s.task.testFramework!=='nunit')return []
      const paths=[...new Set(errors.filter(e=>e.code==='CS0182').map(e=>e.path))]
      const eligible=s.task.testFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&isTestPath(p,testProjects))
      return paths.filter(p=>eligible.includes(p)).flatMap(path=>nunitDecimalCaseEdits(readSource(path),errors.filter(e=>e.path===path)).map(edit=>({path,...edit}))).slice(0,32)
    },
    codingInputDigest:s=>hashFiles(root,s.task.codingFiles),
    testSourceDigest:s=>hashFiles(root,s.task.testFiles.filter(p=>/\.cs$/i.test(p))),
    checkTdd(s,red){return testDigest(s,red.testProject)===red.testPatchHash&&hash(testCriterion(s))===red.commandHash},
    async baseline(s,signal){
      const target=testCriterion(s).target
      // A genuinely new, declared test project has no historical tests. Do
      // not confuse a deleted/ignored or failing existing project with this case.
      if(!signal.aborted&&s.task.testFiles.includes(target)&&!existsSync(resolve(root,target))&&!gitContainsPath(root,target))return {comparable:true,newProject:true,failures:[],productionFingerprint:production(s)}
      const beforeTestHash=testDigest(s),baselineCommandHash=hash(testCriterion(s))
      const run=await check(s,testCriterion(s),signal)
      const failures=run.failures??[],baselineTestHash=testDigest(s,run.testProject)
      const recovery=run.classifier==='test_failure'&&!signal.aborted&&beforeTestHash===testDigest(s)&&baselineCommandHash===hash(testCriterion(s))&&failures.length>0&&failures.length<=256&&new Set(failures.map(f=>f.name)).size===failures.length&&failures.every(f=>typeof f.name==='string'&&f.name.length<=1000&&typeof f.message==='string'&&f.message.trim())
      const recoveryEvidence=recovery?{recoveryFailures:failures.map(f=>({name:f.name,message:f.message.slice(0,1000)})),baselineTestHash,baselineCommandHash,baselineFailureHash:failureDigest(failures),baselineResults:resultNames(run),baselineFailureRows:failures.map(f=>({name:f.name,message:f.message,...identityFields(f)}))}:{}
      const compileErrors=!signal.aborted&&run.classifier==='compile_failure'&&run.fingerprint?.available&&run.fingerprint.tree&&beforeTestHash===testDigest(s)&&baselineCommandHash===hash(testCriterion(s))?scopedCompileRepair(run.compileErrors,s.task.testFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&isTestPath(p,testProjects))):[]
      return {baselineTestProject:run.testProject,baselineResults:resultNames(run),baselineCaseInventory:methodInventory(run),...recoveryEvidence,...(compileErrors.length?{compileErrors,compileRoute:routeCompile(s,compileErrors)}:{}),comparable:['test_pass','test_failure'].includes(run.classifier),failures:(run.failures??[]).map(f=>f.name),productionFingerprint:production(s),...(!['test_pass','test_failure'].includes(run.classifier)?{reason:String(run.summary??run.classifier??'unverified').slice(0,1000)}:{})}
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
      return result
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
      const invalid=redExpectationError(expected,base.failures,base.recoveryFailures)
      if(invalid)return {valid:false,reason:'invalid RED contract: '+invalid}
      const initialProject=base.baselineTestProject
      const beforeInputs=new Map()
      let testPatchHash=testDigest(s,initialProject,beforeInputs)
      const commandHash=hash(testCriterion(s))
      const recovering=expected.some(e=>base.failures.includes(e.name))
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
      const run=await check(s,semanticReceipt?{...testCriterion(s),preparedCompilation:semanticReceipt}:testCriterion(s),signal)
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
      testPatchHash=testDigest(s,testProject)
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
      if(!includesResults(resultNames(run),base.baselineResults??[])||!includesResults(methodInventory(run),base.baselineCaseInventory??[]))return {valid:false,reason:'RED removed previously executed baseline tests'}
      if(recovering&&(failureDigest(failures)!==base.baselineFailureHash||hash(resultNames(run))!==hash(base.baselineResults)||hash(methodInventory(run))!==hash(base.baselineCaseInventory??methodInventory(run))))return {valid:false,reason:'existing RED did not reproduce the trusted baseline failures and test inventory'}
      const mismatch=redMismatch(expected,base.failures,run,base.baselineFailureRows??[])
      if(mismatch)return {valid:false,...mismatch,testPatchHash,commandHash,testProject}
      // An existing baseline failure may not silently change into an unrelated failure.
      if(base.baselineFailureRows?.some(old=>!failures.some(f=>redRowKey(f)===redRowKey(old)&&f.message===old.message)))return {valid:false,reason:'original baseline failure was not preserved during RED'}

      const selection=resolveRedSelectors(expected,run.results??[])
      if(selection.reason)return {valid:false,reason:selection.reason}
      const exactExpected=selection.selected.flatMap(({indexes})=>indexes.map(i=>run.results[i].name))
      if(!includesResults(resultNames(run),exactExpected))return {valid:false,reason:'RED did not execute every expected test'}
      const failureEvidence=redFailureEvidence(failures)
      if(!failureEvidence)return {valid:false,reason:'RED actual failure cause evidence unavailable or exceeds review budget'}
      const result=verifyRed({testPatchHash,commandHash,fixFrozen:false,classifier:classifier(run)})
      return {valid:result.verdict==='valid_red',reason:result.reasons.join(', '),testPatchHash,commandHash,testProject,fingerprint:result.fingerprint,workspaceFingerprint:run.fingerprint,baseline:base.failures,newProject:base.newProject===true,recovered:recovering,redResults:resultNames(run),redCaseInventory:methodInventory(run),redExpected:exactExpected,redDiagnostic:greenFailure(run),failureEvidence,...(semanticReceipt?{semanticCompilation:semanticReceipt.semanticCompilation}: {})}
    },
    async repairScaffold(s,base,red,paths,repair,signal){
      // A pre-RED rebase is permitted only for new-project stubs. Guard the
      // original test patch and all workspace inputs except those exact files.
      if(signal.aborted||s.red?.valid||!base.newProject||!paths.length||paths.some(p=>!s.task.codingFiles.includes(p)||!(/\.cs$/i.test(p))||isControlFile(p)||isTestPath(p,testProjects))||!red.compileErrors?.length||red.compileRoute?.owner!=='coding'||paths.some(p=>!red.compileRoute.paths?.includes(p))||!red.compileErrors.every(e=>['CS0117','CS0122'].includes(e.code)&&s.task.testFiles.includes(e.path)))throw Error('scaffold API repair not eligible')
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
      // A bounded, in-memory checkpoint contains only the approved existing sources.
      // Never reset Git, modify frozen tests, or overwrite files outside this transaction.
      const snapshotFile=p=>{
        const target=resolve(root,safePath(root,p,'hash')),st=lstatSync(target)
        if(!st.isFile()||st.nlink!==1||st.size>8*1024*1024)throw Error('unsafe refactor checkpoint source: '+p)
        return {path:p,target,bytes:readFileSync(target),mode:st.mode,dev:st.dev,ino:st.ino}
      }
      const saved=recovery?paths.map(snapshotFile):[]
      if(saved.reduce((n,f)=>n+f.bytes.length,0)>32*1024*1024)throw Error('refactor checkpoint exceeds budget')
      if(recovery){
        const digest=createHash('sha256')
        for(const file of [...saved].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0))digest.update(JSON.stringify(file.path)).update(createHash('sha256').update(file.bytes).digest())
        if(digest.digest('hex')!==beforeFiles)throw Error('refactor checkpoint inputs changed while capturing')
      }
      // Establish current GREEN after capturing, not before a potentially
      // long outside-scope fingerprint and checkpoint read.
      if(!same(greenSnapshot,fingerprint()))throw Error('refactor requires current trusted GREEN')
      const guard=()=>{
        if(signal.aborted||!this.checkTdd(s,red)||!same(before,outside()))throw Error('inputs outside refactor scope or frozen tests changed')
        if(paths.some(p=>!existsSync(resolve(root,p)))||friendGrantDigest(s)!==beforeFriends)throw Error('refactor deleted assigned source or changed friend-assembly declarations')
      }
      const result=await refactor()
      guard()
      let knownDigest=hashFiles(root,paths)
      const changed=beforeFiles!==knownDigest
      if(!recovery||!changed)return {result,changed}
      let verdict=result,verified
      for(let attempt=0;attempt<=2;attempt++){
        if(verdict?.structured?.verdict!=='pass')break
        const beforeCheck=hashFiles(root,paths)
        if(beforeCheck!==knownDigest)throw Error('refactor sources changed before verification')
        verified=await recovery.verify()
        guard()
        if(hashFiles(root,paths)!==beforeCheck)throw Error('refactor verification changed assigned sources')
        if(verified.status==='pass')return {result:verdict,changed:true,verifiedGreen:verified}
        // Only complete, scoped compiler evidence or trusted failing tests
        // permit another agent activation. Infrastructure failures are not repairs.
        const errors=scopedCompileRepair(verified.run?.compileErrors,paths)
        const repairable=verified.status==='fail'&&(verified.run?.classifier==='test_failure'||(verified.run?.classifier==='compile_failure'&&errors.length>0))
        if(!repairable||attempt===2)break
        if(!same(verified.run?.fingerprint,fingerprint()))throw Error('refactor failure evidence is stale; rollback not authorized')
        const digest=hashFiles(root,paths)
        if(digest!==knownDigest)throw Error('refactor sources changed before repair')
        verdict=await recovery.repair({attempt:attempt+1,reason:verified.reason,compileErrors:errors,failures:verified.failure?.failures??[]})
        guard()
        knownDigest=hashFiles(root,paths)
        if(digest===knownDigest)break
      }
      // Re-establish the outside seal immediately before rollback, not
      // merely at the earlier check boundary. Never roll back on scope drift.
      guard()
      if(hashFiles(root,paths)!==knownDigest)throw Error('refactor sources changed before rollback')
      const rollbackFrom=fingerprint()
      if(!rollbackFrom?.available||!rollbackFrom.tree)throw Error('refactor rollback snapshot unavailable')
      const current=saved.map(f=>snapshotFile(f.path))
      if(hashFiles(root,paths)!==knownDigest||!same(rollbackFrom,fingerprint()))throw Error('refactor rollback inputs changed')
      for(let i=0;i<saved.length;i++){
        const original=saved[i],now=snapshotFile(original.path),expected=current[i]
        if(now.target!==expected.target||now.dev!==expected.dev||now.ino!==expected.ino||now.mode!==expected.mode||!now.bytes.equals(expected.bytes))throw Error('refactor rollback source changed: '+original.path)
        if(now.mode!==original.mode)throw Error('refactor changed file mode: '+original.path)
      }
      for(let i=0;i<saved.length;i++){
        const original=saved[i],expected=current[i]
        if(original.bytes.equals(expected.bytes))continue // do not touch unchanged sources
        const fd=openSync(original.target,'r+')
        try{
          const st=fstatSync(fd)
          if(!st.isFile()||st.nlink!==1||st.dev!==expected.dev||st.ino!==expected.ino||st.mode!==expected.mode||!readFileSync(fd).equals(expected.bytes))throw Error('refactor rollback source changed: '+original.path)
          // Read advances the descriptor; truncate and use an explicit offset.
          ftruncateSync(fd,0)
          let offset=0
          while(offset<original.bytes.length){
            const written=writeSync(fd,original.bytes,offset,original.bytes.length-offset,offset)
            if(written<=0)throw Error('refactor rollback write failed: '+original.path)
            offset+=written
          }
        }finally{closeSync(fd)}
      }
      for(const original of saved){
        const now=snapshotFile(original.path)
        if(!now.bytes.equals(original.bytes))throw Error('refactor checkpoint restoration mismatch: '+original.path)
      }
      guard()
      if(hashFiles(root,paths)!==beforeFiles)throw Error('refactor checkpoint digest mismatch')
      verified=await recovery.verify()
      guard()
      if(verified.status!=='pass')throw Error('refactor rollback verification failed: '+verified.reason)
      return {result,changed:true,verifiedGreen:verified,rolledBack:true}
    },
    async green(s,red,signal,checkGreen=check){
      if(signal.aborted||testDigest(s,red.testProject)!==red.testPatchHash||hash(testCriterion(s))!==red.commandHash)return {status:'blocked',reason:'frozen tests or command changed after RED'}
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
          const permittedSources=s.task.codingFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&!isTestPath(p,testProjects))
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
      if(['test_pass','test_failure'].includes(run.classifier)&&!sameProject(red.testProject,run.testProject))return {status:'blocked',reason:'GREEN evaluated test project/inputs differ from RED',run}
      if(run.classifier==='test_pass'&&(!includesResults(resultNames(run),red.redResults??[])||!includesResults(resultNames(run),red.redExpected??[])||!includesResults(methodInventory(run),red.redCaseInventory??[])))return {status:'blocked',reason:'GREEN did not execute all frozen RED tests',run}
      const afterTestHash=testDigest(s,red.testProject),afterCommandHash=hash(testCriterion(s))
      if(run.classifier==='compile_failure'){
        const errors=scopedCompileRepair(run.compileErrors,s.task.codingFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&!isTestPath(p,testProjects)))
        const trusted=errors.length>0&&afterTestHash===red.testPatchHash&&afterCommandHash===red.commandHash&&run.fingerprint?.available&&run.fingerprint.tree
        const reason='GREEN compile_failure: '+String(run.summary??'compiler diagnostics').slice(0,1200)
        const failure=trusted?{classifier:'compile_failure',compileErrors:errors,failures:[],passed:null,failed:0,signature:hash(errors),exitCode:run.exitCode}:undefined
        return {status:trusted?'fail':'blocked',reason,run,...(failure?{failure}:{})}
      }
      const g=verifyGreen({red,green:{testPatchHash:afterTestHash,commandHash:afterCommandHash,classifier:classifier(run)}})
      // No historical tests existed for a new project. Require actual GREEN,
      // but do not manufacture a historical regression run.
      const r=red.newProject?{verdict:'not_applicable_new_project'}:verifyRegression({baseline:{ran:true,failures:red.baseline},candidate:{comparable:['test_pass','test_failure'].includes(run.classifier),failures:(run.failures??[]).map(f=>f.name)}})
      if(g.verdict==='valid_green'&&(r.verdict==='pass'||(red.newProject&&run.classifier==='test_pass')))return {status:'pass',reason:red.newProject?'GREEN; no historical test project':'GREEN, no regression',run}
      const trustedFailure=run.classifier==='test_failure'&&afterTestHash===red.testPatchHash&&afterCommandHash===red.commandHash&&Array.isArray(run.failures)&&run.failures.length>0&&includesResults(resultNames(run),red.redResults??[])&&includesResults(resultNames(run),red.redExpected??[])&&includesResults(methodInventory(run),red.redCaseInventory??[])
      const detail=run.classifier==='test_failure'?greenFailure(run):undefined
      return {status:trustedFailure?'fail':'blocked',reason:[detail?greenFailureReason(detail):String(run.summary??'').slice(0,1200),...g.reasons,r.verdict,...(run.classifier==='test_failure'&&!trustedFailure?['GREEN evidence or frozen inputs inconsistent']:[])].filter(Boolean).join(', '),...(detail?{failure:detail}:{}),run}
    }
  }
}
)
  const edits=[]
  for(let i=0;i<lines.length;i++){
    if(!row.test(lines[i]))continue
    const start=i,rows=[]
    while(i<lines.length){
      const m=row.exec(lines[i]);if(!m)break
      rows.push({indent:m[1],args:m[2],line:i+1});i++
    }
    const method=/^[ \t]*(?:public|internal|private|protected)\s+(?:static\s+)?(?:void|Task|System\.Threading\.Tasks\.Task)\s+([A-Za-z_]\w*)\s*\(/.exec(lines[i]??'')
    if(!method||!rows.some(r=>affected.has(r.line)&&decimal.test(r.args))||!rows.every(r=>values.test(r.args)&&r.indent===rows[0].indent)){i--;continue}
    let member='HarnessCases_'+method[1],suffix=2
    while(new RegExp('\\b'+member+'\\b').test(source)||edits.some(e=>e.member===member))member='HarnessCases_'+method[1]+'_'+suffix++
    const indent=rows[0].indent
    const replacement=[
      indent+'private static readonly TestCaseData[] '+member+' =',
      indent+'{',
      ...rows.map(r=>indent+'    new TestCaseData('+r.args+'),'),
      indent+'};',
      '',
      indent+'[TestCaseSource(nameof('+member+'))]'
    ].join(eol)
    edits.push({member,firstLine:start+1,lastLine:i,before:lines.slice(start,i).join(eol),after:replacement,caseCount:rows.length})
    i--
  }
  return edits
}

export function tddController(root,testProjects,check,fingerprint,compare,semanticCheck=undefined,{testQualityMode='blocking'}={}){
  if(!['blocking','advisory'].includes(testQualityMode))throw Error('invalid testQualityMode')
  const testCriterion=s=>s.task.criteria.find(c=>c.kind==='test')
  const testDigest=(s,project,snapshot)=>hashFiles(root,[...testInputFiles(root,testProjects),...s.task.testFiles,...(project?.inputs??[])],snapshot)
  const sameProject=(a,b)=>hash(a??null)===hash(b??null)
  const pathKey=p=>process.platform==='win32'?p.toLowerCase():p
  const conflict=(s,project)=>{const writable=new Set(s.task.codingFiles.map(pathKey));return project?.inputs?.find(p=>writable.has(pathKey(p)))}
  const production=s=>fingerprint(s.task.testFiles.map(p=>'./'+p))
  const inspect=s=>inspectAssignedTests(root,s.task.testFiles,s.task)
  const quality=s=>testQualityMode==='blocking'?inspect(s):[]
  const qualityAdvisories=s=>testQualityMode==='advisory'?inspect(s).slice(0,20).map(({path,line,kind,detail})=>({path,line,kind,detail:String(detail??'').slice(0,500)})):[]
  const readSource=p=>{try{const target=resolve(root,safePath(root,p,'hash'));return existsSync(target)&&statSync(target).size<=131072?readFileSync(target,'utf8'):null}catch{return null}}
  const repairHints=(s,failure)=>{
    if(failure?.classifier!=='test_failure'||!failure.failures?.length)return []
    // Bounded assigned sources only, no workspace inventory or extra SDK run.
    const sources=paths=>paths.filter(p=>/\.cs$/i.test(p)).slice(0,24).map(path=>({path,source:readSource(path)}))
    return [...collectionOutputHints(failure),...numericParsingHints(sources(s.task.codingFiles),sources(s.task.testFiles),failure)]
  }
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
  const apiIssues=s=>[...accessibilityIssues(s.task,apiFacts(s),friendFacts(s)),...modifierIssues(s)]
  const routeCompile=(s,errors)=>compileOwner(errors,apiFacts(s),s.task.criteria.filter(c=>c.kind==='review'),(p,line)=>readSource(p)?.split(/\r?\n/)[line-1],friendFacts(s))
  return {
    quality,qualityAdvisories,
    repairHints,
    apiFacts,
    friendFacts,
    friendGrantDigest,
    apiIssues,
    modifierIssues,
    scaffoldStubIssues:(s,paths)=>scaffoldDefaultStubIssues(s.task,paths.filter(p=>/\.cs$/i.test(p)).map(path=>({path,source:readSource(path)}))),
    routeCompile,
    codingInputDigest:s=>hashFiles(root,s.task.codingFiles),
    testSourceDigest:s=>hashFiles(root,s.task.testFiles.filter(p=>/\.cs$/i.test(p))),
    checkTdd(s,red){return testDigest(s,red.testProject)===red.testPatchHash&&hash(testCriterion(s))===red.commandHash},
    async baseline(s,signal){
      const target=testCriterion(s).target
      // A genuinely new, declared test project has no historical tests. Do
      // not confuse a deleted/ignored or failing existing project with this case.
      if(!signal.aborted&&s.task.testFiles.includes(target)&&!existsSync(resolve(root,target))&&!gitContainsPath(root,target))return {comparable:true,newProject:true,failures:[],productionFingerprint:production(s)}
      const beforeTestHash=testDigest(s),baselineCommandHash=hash(testCriterion(s))
      const run=await check(s,testCriterion(s),signal)
      const failures=run.failures??[],baselineTestHash=testDigest(s,run.testProject)
      const recovery=run.classifier==='test_failure'&&!signal.aborted&&beforeTestHash===testDigest(s)&&baselineCommandHash===hash(testCriterion(s))&&failures.length>0&&failures.length<=256&&new Set(failures.map(f=>f.name)).size===failures.length&&failures.every(f=>typeof f.name==='string'&&f.name.length<=1000&&typeof f.message==='string'&&f.message.trim())
      const recoveryEvidence=recovery?{recoveryFailures:failures.map(f=>({name:f.name,message:f.message.slice(0,1000)})),baselineTestHash,baselineCommandHash,baselineFailureHash:failureDigest(failures),baselineResults:resultNames(run),baselineFailureRows:failures.map(f=>({name:f.name,message:f.message,...identityFields(f)}))}:{}
      const compileErrors=!signal.aborted&&run.classifier==='compile_failure'&&run.fingerprint?.available&&run.fingerprint.tree&&beforeTestHash===testDigest(s)&&baselineCommandHash===hash(testCriterion(s))?scopedCompileRepair(run.compileErrors,s.task.testFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&isTestPath(p,testProjects))):[]
      return {baselineTestProject:run.testProject,baselineResults:resultNames(run),baselineCaseInventory:methodInventory(run),...recoveryEvidence,...(compileErrors.length?{compileErrors,compileRoute:routeCompile(s,compileErrors)}:{}),comparable:['test_pass','test_failure'].includes(run.classifier),failures:(run.failures??[]).map(f=>f.name),productionFingerprint:production(s),...(!['test_pass','test_failure'].includes(run.classifier)?{reason:String(run.summary??run.classifier??'unverified').slice(0,1000)}:{})}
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
      return result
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
      const invalid=redExpectationError(expected,base.failures,base.recoveryFailures)
      if(invalid)return {valid:false,reason:'invalid RED contract: '+invalid}
      const initialProject=base.baselineTestProject
      const beforeInputs=new Map()
      let testPatchHash=testDigest(s,initialProject,beforeInputs)
      const commandHash=hash(testCriterion(s))
      const recovering=expected.some(e=>base.failures.includes(e.name))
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
      const run=await check(s,semanticReceipt?{...testCriterion(s),preparedCompilation:semanticReceipt}:testCriterion(s),signal)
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
      testPatchHash=testDigest(s,testProject)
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
      if(!includesResults(resultNames(run),base.baselineResults??[])||!includesResults(methodInventory(run),base.baselineCaseInventory??[]))return {valid:false,reason:'RED removed previously executed baseline tests'}
      if(recovering&&(failureDigest(failures)!==base.baselineFailureHash||hash(resultNames(run))!==hash(base.baselineResults)||hash(methodInventory(run))!==hash(base.baselineCaseInventory??methodInventory(run))))return {valid:false,reason:'existing RED did not reproduce the trusted baseline failures and test inventory'}
      const mismatch=redMismatch(expected,base.failures,run,base.baselineFailureRows??[])
      if(mismatch)return {valid:false,...mismatch,testPatchHash,commandHash,testProject}
      // An existing baseline failure may not silently change into an unrelated failure.
      if(base.baselineFailureRows?.some(old=>!failures.some(f=>redRowKey(f)===redRowKey(old)&&f.message===old.message)))return {valid:false,reason:'original baseline failure was not preserved during RED'}

      const selection=resolveRedSelectors(expected,run.results??[])
      if(selection.reason)return {valid:false,reason:selection.reason}
      const exactExpected=selection.selected.flatMap(({indexes})=>indexes.map(i=>run.results[i].name))
      if(!includesResults(resultNames(run),exactExpected))return {valid:false,reason:'RED did not execute every expected test'}
      const failureEvidence=redFailureEvidence(failures)
      if(!failureEvidence)return {valid:false,reason:'RED actual failure cause evidence unavailable or exceeds review budget'}
      const result=verifyRed({testPatchHash,commandHash,fixFrozen:false,classifier:classifier(run)})
      return {valid:result.verdict==='valid_red',reason:result.reasons.join(', '),testPatchHash,commandHash,testProject,fingerprint:result.fingerprint,workspaceFingerprint:run.fingerprint,baseline:base.failures,newProject:base.newProject===true,recovered:recovering,redResults:resultNames(run),redCaseInventory:methodInventory(run),redExpected:exactExpected,redDiagnostic:greenFailure(run),failureEvidence,...(semanticReceipt?{semanticCompilation:semanticReceipt.semanticCompilation}: {})}
    },
    async repairScaffold(s,base,red,paths,repair,signal){
      // A pre-RED rebase is permitted only for new-project stubs. Guard the
      // original test patch and all workspace inputs except those exact files.
      if(signal.aborted||s.red?.valid||!base.newProject||!paths.length||paths.some(p=>!s.task.codingFiles.includes(p)||!(/\.cs$/i.test(p))||isControlFile(p)||isTestPath(p,testProjects))||!red.compileErrors?.length||red.compileRoute?.owner!=='coding'||paths.some(p=>!red.compileRoute.paths?.includes(p))||!red.compileErrors.every(e=>['CS0117','CS0122'].includes(e.code)&&s.task.testFiles.includes(e.path)))throw Error('scaffold API repair not eligible')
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
      // A bounded, in-memory checkpoint contains only the approved existing sources.
      // Never reset Git, modify frozen tests, or overwrite files outside this transaction.
      const snapshotFile=p=>{
        const target=resolve(root,safePath(root,p,'hash')),st=lstatSync(target)
        if(!st.isFile()||st.nlink!==1||st.size>8*1024*1024)throw Error('unsafe refactor checkpoint source: '+p)
        return {path:p,target,bytes:readFileSync(target),mode:st.mode,dev:st.dev,ino:st.ino}
      }
      const saved=recovery?paths.map(snapshotFile):[]
      if(saved.reduce((n,f)=>n+f.bytes.length,0)>32*1024*1024)throw Error('refactor checkpoint exceeds budget')
      if(recovery){
        const digest=createHash('sha256')
        for(const file of [...saved].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0))digest.update(JSON.stringify(file.path)).update(createHash('sha256').update(file.bytes).digest())
        if(digest.digest('hex')!==beforeFiles)throw Error('refactor checkpoint inputs changed while capturing')
      }
      // Establish current GREEN after capturing, not before a potentially
      // long outside-scope fingerprint and checkpoint read.
      if(!same(greenSnapshot,fingerprint()))throw Error('refactor requires current trusted GREEN')
      const guard=()=>{
        if(signal.aborted||!this.checkTdd(s,red)||!same(before,outside()))throw Error('inputs outside refactor scope or frozen tests changed')
        if(paths.some(p=>!existsSync(resolve(root,p)))||friendGrantDigest(s)!==beforeFriends)throw Error('refactor deleted assigned source or changed friend-assembly declarations')
      }
      const result=await refactor()
      guard()
      let knownDigest=hashFiles(root,paths)
      const changed=beforeFiles!==knownDigest
      if(!recovery||!changed)return {result,changed}
      let verdict=result,verified
      for(let attempt=0;attempt<=2;attempt++){
        if(verdict?.structured?.verdict!=='pass')break
        const beforeCheck=hashFiles(root,paths)
        if(beforeCheck!==knownDigest)throw Error('refactor sources changed before verification')
        verified=await recovery.verify()
        guard()
        if(hashFiles(root,paths)!==beforeCheck)throw Error('refactor verification changed assigned sources')
        if(verified.status==='pass')return {result:verdict,changed:true,verifiedGreen:verified}
        // Only complete, scoped compiler evidence or trusted failing tests
        // permit another agent activation. Infrastructure failures are not repairs.
        const errors=scopedCompileRepair(verified.run?.compileErrors,paths)
        const repairable=verified.status==='fail'&&(verified.run?.classifier==='test_failure'||(verified.run?.classifier==='compile_failure'&&errors.length>0))
        if(!repairable||attempt===2)break
        if(!same(verified.run?.fingerprint,fingerprint()))throw Error('refactor failure evidence is stale; rollback not authorized')
        const digest=hashFiles(root,paths)
        if(digest!==knownDigest)throw Error('refactor sources changed before repair')
        verdict=await recovery.repair({attempt:attempt+1,reason:verified.reason,compileErrors:errors,failures:verified.failure?.failures??[]})
        guard()
        knownDigest=hashFiles(root,paths)
        if(digest===knownDigest)break
      }
      // Re-establish the outside seal immediately before rollback, not
      // merely at the earlier check boundary. Never roll back on scope drift.
      guard()
      if(hashFiles(root,paths)!==knownDigest)throw Error('refactor sources changed before rollback')
      const rollbackFrom=fingerprint()
      if(!rollbackFrom?.available||!rollbackFrom.tree)throw Error('refactor rollback snapshot unavailable')
      const current=saved.map(f=>snapshotFile(f.path))
      if(hashFiles(root,paths)!==knownDigest||!same(rollbackFrom,fingerprint()))throw Error('refactor rollback inputs changed')
      for(let i=0;i<saved.length;i++){
        const original=saved[i],now=snapshotFile(original.path),expected=current[i]
        if(now.target!==expected.target||now.dev!==expected.dev||now.ino!==expected.ino||now.mode!==expected.mode||!now.bytes.equals(expected.bytes))throw Error('refactor rollback source changed: '+original.path)
        if(now.mode!==original.mode)throw Error('refactor changed file mode: '+original.path)
      }
      for(let i=0;i<saved.length;i++){
        const original=saved[i],expected=current[i]
        if(original.bytes.equals(expected.bytes))continue // do not touch unchanged sources
        const fd=openSync(original.target,'r+')
        try{
          const st=fstatSync(fd)
          if(!st.isFile()||st.nlink!==1||st.dev!==expected.dev||st.ino!==expected.ino||st.mode!==expected.mode||!readFileSync(fd).equals(expected.bytes))throw Error('refactor rollback source changed: '+original.path)
          // Read advances the descriptor; truncate and use an explicit offset.
          ftruncateSync(fd,0)
          let offset=0
          while(offset<original.bytes.length){
            const written=writeSync(fd,original.bytes,offset,original.bytes.length-offset,offset)
            if(written<=0)throw Error('refactor rollback write failed: '+original.path)
            offset+=written
          }
        }finally{closeSync(fd)}
      }
      for(const original of saved){
        const now=snapshotFile(original.path)
        if(!now.bytes.equals(original.bytes))throw Error('refactor checkpoint restoration mismatch: '+original.path)
      }
      guard()
      if(hashFiles(root,paths)!==beforeFiles)throw Error('refactor checkpoint digest mismatch')
      verified=await recovery.verify()
      guard()
      if(verified.status!=='pass')throw Error('refactor rollback verification failed: '+verified.reason)
      return {result,changed:true,verifiedGreen:verified,rolledBack:true}
    },
    async green(s,red,signal,checkGreen=check){
      if(signal.aborted||testDigest(s,red.testProject)!==red.testPatchHash||hash(testCriterion(s))!==red.commandHash)return {status:'blocked',reason:'frozen tests or command changed after RED'}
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
          const permittedSources=s.task.codingFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&!isTestPath(p,testProjects))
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
      if(['test_pass','test_failure'].includes(run.classifier)&&!sameProject(red.testProject,run.testProject))return {status:'blocked',reason:'GREEN evaluated test project/inputs differ from RED',run}
      if(run.classifier==='test_pass'&&(!includesResults(resultNames(run),red.redResults??[])||!includesResults(resultNames(run),red.redExpected??[])||!includesResults(methodInventory(run),red.redCaseInventory??[])))return {status:'blocked',reason:'GREEN did not execute all frozen RED tests',run}
      const afterTestHash=testDigest(s,red.testProject),afterCommandHash=hash(testCriterion(s))
      if(run.classifier==='compile_failure'){
        const errors=scopedCompileRepair(run.compileErrors,s.task.codingFiles.filter(p=>/\.cs$/i.test(p)&&!isControlFile(p)&&!isTestPath(p,testProjects)))
        const trusted=errors.length>0&&afterTestHash===red.testPatchHash&&afterCommandHash===red.commandHash&&run.fingerprint?.available&&run.fingerprint.tree
        const reason='GREEN compile_failure: '+String(run.summary??'compiler diagnostics').slice(0,1200)
        const failure=trusted?{classifier:'compile_failure',compileErrors:errors,failures:[],passed:null,failed:0,signature:hash(errors),exitCode:run.exitCode}:undefined
        return {status:trusted?'fail':'blocked',reason,run,...(failure?{failure}:{})}
      }
      const g=verifyGreen({red,green:{testPatchHash:afterTestHash,commandHash:afterCommandHash,classifier:classifier(run)}})
      // No historical tests existed for a new project. Require actual GREEN,
      // but do not manufacture a historical regression run.
      const r=red.newProject?{verdict:'not_applicable_new_project'}:verifyRegression({baseline:{ran:true,failures:red.baseline},candidate:{comparable:['test_pass','test_failure'].includes(run.classifier),failures:(run.failures??[]).map(f=>f.name)}})
      if(g.verdict==='valid_green'&&(r.verdict==='pass'||(red.newProject&&run.classifier==='test_pass')))return {status:'pass',reason:red.newProject?'GREEN; no historical test project':'GREEN, no regression',run}
      const trustedFailure=run.classifier==='test_failure'&&afterTestHash===red.testPatchHash&&afterCommandHash===red.commandHash&&Array.isArray(run.failures)&&run.failures.length>0&&includesResults(resultNames(run),red.redResults??[])&&includesResults(resultNames(run),red.redExpected??[])&&includesResults(methodInventory(run),red.redCaseInventory??[])
      const detail=run.classifier==='test_failure'?greenFailure(run):undefined
      return {status:trustedFailure?'fail':'blocked',reason:[detail?greenFailureReason(detail):String(run.summary??'').slice(0,1200),...g.reasons,r.verdict,...(run.classifier==='test_failure'&&!trustedFailure?['GREEN evidence or frozen inputs inconsistent']:[])].filter(Boolean).join(', '),...(detail?{failure:detail}:{}),run}
    }
  }
}
