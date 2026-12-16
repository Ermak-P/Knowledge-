// Deliberate, isolated one-line mutants of the engineering safety rules.
// No modification of the checkout, package downloads or LLM calls.
import {copyFileSync,cpSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {runQualificationProcess} from '../qualification/qualification-process.mjs'

const root=fileURLToPath(new URL('../../',import.meta.url))
const files=['src/reprolab/red-verifier.ts','src/reprolab/green-verifier.ts','src/reprolab/regression-verifier.ts','src/reprolab/types.ts','src/core/recovery/agent-progress.ts','src/core/recovery/fingerprint-recovery.ts','src/dotnet/testing/test-inventory.ts','tests/fixtures/inventory-oracles.mjs']
const recoveryDependencies=['src/core/recovery/recovery-policy.ts','src/core/recovery/recovery-coordinator.ts']
const tests=['tests/unit/agent-cycle.test.ts','tests/unit/fingerprint-recovery.test.ts','tests/unit/safety-progress.test.ts','tests/unit/safety-verifiers.test.ts','tests/unit/safety-inventory.test.ts']
const red=files[0],green=files[1],regression=files[2],progress=files[4],fingerprint=files[5]
const mutants=[
  ['RED accepts missing failure fingerprint',red,'facts.classifier.fingerprint !== null','true'],
  ['RED accepts a frozen fix',red,"if (facts.fixFrozen) reasons.push('fix_present')","if (false) reasons.push('fix_present')"],
  ['GREEN ignores command drift',green,' || facts.green.commandHash !== facts.red.commandHash',''],
  ['GREEN ignores test patch drift',green,'facts.green.testPatchHash !== facts.red.testPatchHash || ',''],
  ['regression accepts incomparable executions',regression,'!input.baseline.ran || !input.candidate.comparable','!input.baseline.ran && !input.candidate.comparable'],
  ['regression ignores new failures',regression,'newFailures.length > 0','false'],
  ['RED accepts overlapping selectors',red,'if(indexes.some(i=>used.has(i)))','if(false)'],
  ['RED tolerates too many parameterized rows',red,'indexes.length!==e.caseCount','indexes.length<e.caseCount'],
  ['RED accepts method suffix as singleton',red,'r.name===e.name||r.method===e.name','r.name===e.name||r.method?.endsWith(e.name)'],
  ['fingerprint accepts snapshot after ownership loss',fingerprint,'const result=compute(ignore,budget,taskId)\n      assertReady()','const result=compute(ignore,budget,taskId)'],
  ['watchdog ignores reasoning in continuous budget',progress,'continuous+=c.text.length;','continuous+=c.type==="text-delta"?c.text.length:0;'],
  ['watchdog delays repeated settled failures',progress,'success?4:3','success?4:4'],
  ['agent telemetry counts tool events as LLM usage',progress,"if(!['assistant/message','assistant/attempt'].includes(e?.type))continue","if(!e)continue"]
,
  ['indexed RED duplicates a row matching name and method',red,'if(r.method!==r.name)singletonRows.get(r.method)?.push(i)','singletonRows.get(r.method)?.push(i)'],
  ['indexed RED loses exact method aliases',red,'if(r.method!==r.name)singletonRows.get(r.method)?.push(i)','if(false)singletonRows.get(r.method)?.push(i)'],
  ['indexed method selector uses display name',red,'methodRows.get(r.method)?.push(i)','methodRows.get(r.name)?.push(i)'],
  ['test path classifier accepts non-directory prefixes','src/dotnet/testing/test-inventory.ts','directories.has(p.slice(0,i))','[...directories].some(d=>p.startsWith(d))']
]
const dir=mkdtempSync(join(tmpdir(),'dsh-safety-mutants-'))
let preserve=false
const outcomes=[]
const readCounts=stdout=>{
  const result={}
  for(const key of ['tests','pass','fail','cancelled','skipped','todo']){
    const found=[...stdout.matchAll(new RegExp('^# '+key+' (\\d+)\\s*$','gm'))]
    if(found.length!==1)throw Error('Missing or ambiguous TAP summary: '+key)
    result[key]=Number(found[0][1])
  }
  if(result.pass+result.fail+result.cancelled+result.skipped+result.todo!==result.tests)throw Error('Inconsistent TAP summary')
  return result
}
function run(label){
  const result=runQualificationProcess(process.execPath,['--experimental-strip-types','--test','--test-reporter=tap',...tests],{cwd:dir,encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024,windowsHide:true})
  if(result.cleanupUnverified){preserve=true;throw Error('Unconfirmed mutant process cleanup: '+label+'; '+dir)}
  if(result.error||result.signal||![0,1].includes(result.status))throw Error('Mutation execution failed: '+label+'; '+String(result.error??result.status))
  const counts=readCounts(result.stdout??'')
  if(counts.cancelled||counts.skipped||counts.todo)throw Error('Incomplete mutation run: '+label)
  return {status:result.status,counts,...(label==='unmodified baseline'&&result.status!==0?{diagnostics:[result.stdout,result.stderr].filter(Boolean).join('\n')}:{})}
}
try{
  writeFileSync(join(dir,'package.json'),'{"type":"module","private":true}')
  for(const file of [...files,...recoveryDependencies,...tests]){
    const target=join(dir,file);mkdirSync(dirname(target),{recursive:true});copyFileSync(join(root,file),target)
  }
  const installedXState=dirname(fileURLToPath(import.meta.resolve('xstate/package.json')))
  cpSync(installedXState,join(dir,'node_modules','xstate'),{recursive:true})
  const baseline=run('unmodified baseline')
  if(baseline.status!==0||baseline.counts.fail||baseline.counts.tests===0)throw Error('The unmodified test suite did not pass\n'+(baseline.diagnostics??''))
  for(const [name,file,before,after] of mutants){
    const path=join(dir,file),original=readFileSync(path,'utf8')
    if(original.split(before).length!==2)throw Error('Mutation anchor missing or ambiguous: '+name)
    let result
    try{
      writeFileSync(path,original.replace(before,after))
      result=run(name)
    }finally{
      if(!preserve)writeFileSync(path,original)
    }
    if(result.counts.tests!==baseline.counts.tests)throw Error('Mutation changed test inventory; not a valid kill: '+name)
    const killed=result.status===1&&result.counts.fail>0
    if(!killed&&result.status!==0)throw Error('Mutation failure was not an assertion failure: '+name)
    outcomes.push({name,killed,failedTests:result.counts.fail})
    console.log((killed?'KILLED ':'SURVIVED ')+name+'; failed tests='+result.counts.fail)
  }
  const killed=outcomes.filter(x=>x.killed).length
  console.log(JSON.stringify({baselineTests:baseline.counts.tests,mutants:outcomes.length,killed,survived:outcomes.length-killed},null,2))
  if(killed!==outcomes.length)process.exitCode=1
}catch(error){
  console.error(String(error));process.exitCode=1
}finally{
  if(!preserve)rmSync(dir,{recursive:true,force:true})
  else console.error('Retained temporary mutation fixture: '+dir)
}
