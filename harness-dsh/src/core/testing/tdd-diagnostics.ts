import {createHash} from 'node:crypto'
import {resolveRedSelectors,redRowKey,proposeClassSelectorCorrection} from '../../reprolab/red-verifier.ts'
import {buildRedEvidence} from '../evidence/red-evidence.ts'

export const hash=(v)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
export const failureDigest=failures=>hash(failures.map(f=>JSON.stringify([redRowKey(f),f.message])).sort())
export const identityFields=row=>({... (row.method?{method:row.method}:{}),...(row.source?{source:row.source}:{}),...(row.storage?{storage:row.storage}:{}),...(row.adapter?{adapter:row.adapter}:{}),...(row.framework?{framework:row.framework}:{})})
export const resultNames=run=>(run.results??[]).map(r=>r.name).sort()
export const methodInventory=run=>(run.results??[]).map(redRowKey).sort()
export const classifier=(run)=>({kind:run.classifier??'infra_failure',matchedTests:(run.results??[]).map(r=>r.name),summary:run.summary,fingerprint:run.classifier==='test_failure'?failureDigest(run.failures):null})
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
export function redFailureEvidence(failures,task){
  return buildRedEvidence(failures,task).evidence??null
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
