import { createHash } from 'node:crypto'
import { verifyRed } from './reprolab/red-verifier.ts'
import { verifyGreen } from './reprolab/green-verifier.ts'
import { verifyRegression } from './reprolab/regression-verifier.ts'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { gitFiles, gitContainsPath, hashFiles, isTestPath, isControlFile, scopedCompileRepair } from './dotnet.ts'

const hash=(v)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const classifier=(run)=>({kind:run.classifier??'infra_failure',matchedTests:(run.results??[]).map(r=>r.name),summary:run.summary,fingerprint:run.classifier==='test_failure'?hash(run.failures.map(f=>[f.name,f.message])):null})
export function tddController(root,testProjects,check,fingerprint,compare){
  const testCriterion=s=>s.task.criteria.find(c=>c.kind==='test')
  const testDigest=s=>hashFiles(root,[...gitFiles(root).filter(p=>isTestPath(p,testProjects)||isControlFile(p)),...s.task.testFiles])
  const production=s=>fingerprint(s.task.testFiles.map(p=>'./'+p))
  return {
    checkTdd(s,red){return testDigest(s)===red.testPatchHash&&hash(testCriterion(s))===red.commandHash},
    async baseline(s,signal){
      const target=testCriterion(s).target
      // A genuinely new, declared test project has no historical tests. Do
      // not confuse a deleted/ignored or failing existing project with this case.
      if(!signal.aborted&&s.task.testFiles.includes(target)&&!existsSync(resolve(root,target))&&!gitContainsPath(root,target))return {comparable:true,newProject:true,failures:[],productionFingerprint:production(s)}
      const run=await check(s,testCriterion(s),signal)
      return {comparable:['test_pass','test_failure'].includes(run.classifier),failures:(run.failures??[]).map(f=>f.name),productionFingerprint:production(s),...(!['test_pass','test_failure'].includes(run.classifier)?{reason:String(run.summary??run.classifier??'unverified').slice(0,1000)}:{})}
    },
    async red(s,base,expected,signal){
      if(!base.productionFingerprint?.available||compare(base.productionFingerprint,production(s))!=='same')return {valid:false,reason:'production changed before RED'}
      if(!Array.isArray(expected)||!expected.length||expected.some(x=>typeof x.name!=='string'||!x.name||typeof x.message!=='string'||!x.message||base.failures.includes(x.name)))return {valid:false,reason:'expected new failing tests must be named with failure reason'}
      const testPatchHash=testDigest(s),commandHash=hash(testCriterion(s)),run=await check(s,testCriterion(s),signal)
      if(testDigest(s)!==testPatchHash||compare(base.productionFingerprint,production(s))!=='same')return {valid:false,reason:'inputs changed during RED'}
      if(run.classifier!=='test_failure'){
        const compileErrors=run.classifier==='infra_failure'?scopedCompileRepair(run.compileErrors,s.task.testFiles):[]
        return {valid:false,reason:'RED requires actual failing tests; '+String(run.classifier??run.outcome??'unverified')+': '+String(run.summary??'no trusted TRX result').slice(0,1500),...(compileErrors.length?{compileErrors}:{})}
      }
      const failures=run.failures??[]
      if(!expected.every(e=>failures.some(f=>f.name===e.name&&f.message.includes(e.message)))||failures.some(f=>!base.failures.includes(f.name)&&!expected.some(e=>e.name===f.name&&f.message.includes(e.message))))return {valid:false,reason:'RED failed for an unexpected reason; expected='+JSON.stringify(expected).slice(0,500)+'; observed='+JSON.stringify(failures.slice(0,15).map(f=>({name:f.name,message:f.message.slice(0,250)}))).slice(0,1000)}
      const result=verifyRed({testPatchHash,commandHash,fixFrozen:false,classifier:classifier(run)})
      return {valid:result.verdict==='valid_red',reason:result.reasons.join(', '),testPatchHash,commandHash,fingerprint:result.fingerprint,baseline:base.failures,newProject:base.newProject===true}
    },
    async green(s,red,signal){
      if(testDigest(s)!==red.testPatchHash)return {status:'blocked',reason:'frozen tests changed after RED'}
      const run=await check(s,testCriterion(s),signal)
      const g=verifyGreen({red,green:{testPatchHash:testDigest(s),commandHash:hash(testCriterion(s)),classifier:classifier(run)}})
      // No historical tests existed for a new project. Require actual GREEN,
      // but do not manufacture a historical regression run.
      const r=red.newProject?{verdict:'not_applicable_new_project'}:verifyRegression({baseline:{ran:true,failures:red.baseline},candidate:{comparable:['test_pass','test_failure'].includes(run.classifier),failures:(run.failures??[]).map(f=>f.name)}})
      if(g.verdict==='valid_green'&&(r.verdict==='pass'||(red.newProject&&run.classifier==='test_pass')))return {status:'pass',reason:red.newProject?'GREEN; no historical test project':'GREEN, no regression',run}
      return {status:run.classifier==='test_failure'&&testDigest(s)===red.testPatchHash?'fail':'blocked',reason:[...g.reasons,r.verdict].join(', '),run}
    }
  }
}
