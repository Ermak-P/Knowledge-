import type { ClassifierKind, ClassifierVerdict } from './types.ts'

// Model-declared intent is necessary but never sufficient for a trusted RED.
export function redExpectationError(expected,baselineFailures=[],recoveryFailures=[]){
  if(!Array.isArray(expected)||expected.length===0)return 'expectedFailures must contain at least one genuinely failing test with its exact name and distinctive failure message'
  if(expected.length>256)return 'expectedFailures exceeds 256 entries'
  const keys=new Set()
  for(const e of expected){
    if(!e||typeof e.name!=='string'||!e.name.trim()||e.name.length>1000||typeof e.message!=='string'||!e.message.trim()||e.message.length>1000)return 'expectedFailures entries require nonblank exact names and messages'
    if(e.caseCount!==undefined&&(!Number.isInteger(e.caseCount)||e.caseCount<1||e.caseCount>1024||!/^\w+(?:\.\w+)+$/.test(e.name)))return 'parameterized expectedFailures require a fully qualified TRX method name and caseCount from 1 to 1024'
    if(e.caseCount!==undefined&&baselineFailures.length)return 'parameterized method selectors require a clean baseline; use exact observed display names for recovery'
    if(baselineFailures.includes(e.name)&&!recoveryFailures.some(f=>f.name===e.name&&f.message.includes(e.message)))return 'pre-existing baseline failure requires matching trusted failure evidence: '+e.name
    const key=JSON.stringify([e.name,e.caseCount!==undefined?'method':'display'])
    if(keys.has(key))return 'duplicate expectedFailures entry'
    keys.add(key)
  }
  if(expected.some(e=>baselineFailures.includes(e.name))){
    if(expected.some(e=>!baselineFailures.includes(e.name)))return 'recovery and new RED failures must be verified in separate tasks'
    if(new Set(baselineFailures).size!==baselineFailures.length||new Set(expected.map(e=>e.name)).size!==expected.length||!baselineFailures.every(name=>expected.some(e=>e.name===name)))return 'recovery must account for every unique baseline failure'
  }
  return null
}

// Resolve against complete trusted TRX rows, never guessed suffixes.
// A singleton selector may name a unique display name OR exact method.
// Their union must contain exactly one row, even if one namespace is also
// another row's display name. Explicit caseCount selects only method rows.
export function resolveRedSelectors(expected,rows){
  const used=new Set(),selected=[]
  // Index only requested selectors, not every test in a large suite. The
  // small-contract path avoids allocating indexes for common singleton RED.
  const indexed=expected.length>=8&&rows.length>=256
  const singletonRows=new Map(),methodRows=new Map()
  if(indexed){
    for(const e of expected)(e.caseCount===undefined?singletonRows:methodRows).set(e.name,[])
    for(let i=0;i<rows.length;i++){
      const r=rows[i]
      singletonRows.get(r.name)?.push(i)
      // A single row matching both name and method belongs to the union once.
      if(r.method!==r.name)singletonRows.get(r.method)?.push(i)
      methodRows.get(r.method)?.push(i)
    }
  }
  for(const e of expected){
    const indexes=indexed?(e.caseCount===undefined?singletonRows:methodRows).get(e.name):[]
    if(!indexed)for(let i=0;i<rows.length;i++){
      const r=rows[i]
      if(e.caseCount!==undefined?r.method===e.name:r.name===e.name||r.method===e.name)indexes.push(i)
    }
    if(e.caseCount!==undefined&&indexes.length!==e.caseCount)return {reason:'RED parameterized inventory mismatch: '+e.name+' expected='+e.caseCount+' observed='+indexes.length+' (exact TRX method identity required)'}
    if(e.caseCount===undefined&&indexes.length>1)return {reason:'RED ambiguous test selector: '+e.name+' matched '+indexes.length+' rows; use unique exact display name or method with caseCount'}
    if(indexes.some(i=>used.has(i)))return {reason:'RED overlapping expected test selectors: '+e.name}
    for(const i of indexes)used.add(i)
    selected.push({entry:e,indexes})
  }
  return {selected}
}
export function redRowKey(row){return JSON.stringify([row.source??null,row.storage??null,row.adapter??null,row.framework??null,row.method??null,row.name])}

// A fixture name is not a method selector. Propose exact-method corrections
// only from complete execution evidence; never relax a real method count.
export function proposeClassSelectorCorrection(expected,rows,failures){
  if(!Array.isArray(expected)||!Array.isArray(rows)||!Array.isArray(failures)||!rows.length||rows.length>1024||failures.length>256)return null
  if(rows.some(r=>typeof r.method!=='string'||!r.method||!['Passed','Failed'].includes(r.outcome))||new Set(rows.map(redRowKey)).size!==rows.length)return null
  const failed=new Map(failures.map(r=>[redRowKey(r),r]))
  if(failed.size!==failures.length||rows.filter(r=>r.outcome==='Failed').length!==failed.size||rows.some(r=>r.outcome==='Failed'&&!failed.has(redRowKey(r))))return null
  const next=[],replacements=[]
  for(const entry of expected){
    if(entry.caseCount===undefined||rows.some(r=>r.method===entry.name)){next.push(entry);continue}
    const prefix=entry.name+'.'
    const members=rows.filter(r=>r.method.startsWith(prefix)&&/^\w+$/.test(r.method.slice(prefix.length)))
    if(members.length<entry.caseCount||!members.length||members.some(r=>r.outcome!=='Failed'||typeof failed.get(redRowKey(r))?.message!=='string'||!failed.get(redRowKey(r)).message.includes(entry.message)))return null
    const counts=new Map()
    for(const r of members)counts.set(r.method,(counts.get(r.method)??0)+1)
    const entries=[...counts].sort(([a],[b])=>a.localeCompare(b)).map(([name,caseCount])=>({name,message:entry.message,...(caseCount>1?{caseCount}:{})}))
    next.push(...entries)
    replacements.push({original:entry,entries,observedCount:members.length})
  }
  if(!replacements.length||redExpectationError(next))return null
  const resolved=resolveRedSelectors(next,rows)
  if(resolved.reason)return null
  const selected=new Set(resolved.selected.flatMap(({indexes})=>indexes.map(i=>redRowKey(rows[i]))))
  if(selected.size!==failed.size||[...failed.keys()].some(key=>!selected.has(key)))return null
  if(resolved.selected.some(({entry,indexes})=>!indexes.length||indexes.some(i=>rows[i].outcome!=='Failed'||!failed.get(redRowKey(rows[i]))?.message?.includes(entry.message))))return null
  return {expectedFailures:next,replacements}
}

export interface RedVerificationFacts {
  testPatchHash: string
  commandHash: string
  /** True when a fix patch is already frozen (control must stay fix-free). */
  fixFrozen: boolean
  classifier: ClassifierVerdict
}

export interface RedVerdict {
  verdict: 'valid_red' | 'insufficient'
  reasons: string[]
  fingerprint: string | null
}

const KIND_REASONS: Record<ClassifierKind, string | null> = {
  test_failure: null,
  test_pass: 'test_not_failed',
  not_discovered: 'test_not_discovered',
  infra_failure: 'infra_failure',
  timed_out: 'timed_out',
  cancelled: 'cancelled',
  spawn_failed: 'spawn_failed',
  crashed: 'crashed',
}

/**
 * RED is valid only when the classifier proved a genuine executed-test
 * failure (kind test_failure with a fingerprint) and control contains no
 * frozen fix. Infrastructure failures, timeouts, crashes and plain nonzero
 * exits can never count as RED (design spec §7.3).
 */
export function verifyRed(facts: RedVerificationFacts): RedVerdict {
  const reasons: string[] = []
  const kindReason = KIND_REASONS[facts.classifier.kind]
  if (kindReason !== null) reasons.push(kindReason)
  if (facts.fixFrozen) reasons.push('fix_present')
  if (reasons.length === 0 && facts.classifier.fingerprint !== null) {
    return { verdict: 'valid_red', reasons: [], fingerprint: facts.classifier.fingerprint }
  }
  return { verdict: 'insufficient', reasons, fingerprint: facts.classifier.fingerprint }
}
