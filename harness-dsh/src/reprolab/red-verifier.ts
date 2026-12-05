import type { ClassifierKind, ClassifierVerdict } from './types.ts'

// Selectors describe observed RED identities, not predicted failure messages.
export function redExpectationError(expected,baselineFailures=[],recoveryFailures=[]){
  if(!Array.isArray(expected)||expected.length===0)return 'expectedFailures must contain at least one genuinely failing test with its exact name'
  if(expected.length>256)return 'expectedFailures exceeds 256 entries'
  const keys=new Set()
  for(const e of expected){
    if(!e||typeof e.name!=='string'||!e.name.trim()||e.name.length>1000)return 'expectedFailures entries require nonblank exact names'
    if(e.caseCount!==undefined&&(!Number.isInteger(e.caseCount)||e.caseCount<1||e.caseCount>1024||!/^\w+(?:\.\w+)+$/.test(e.name)))return 'parameterized expectedFailures require a fully qualified TRX method name and caseCount from 1 to 1024'
    if(e.caseCount!==undefined&&baselineFailures.length)return 'parameterized method selectors require a clean baseline; use exact observed display names for recovery'
    if(baselineFailures.includes(e.name)&&!recoveryFailures.some(f=>f.name===e.name&&typeof f.message==='string'&&f.message.trim()))return 'pre-existing baseline failure requires matching trusted failure evidence: '+e.name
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
    if(entry.caseCount===undefined||rows.some(r=>r.method===entry.name)){next.push({name:entry.name,...(entry.caseCount!==undefined?{caseCount:entry.caseCount}:{})});continue}
    const prefix=entry.name+'.'
    const members=rows.filter(r=>r.method.startsWith(prefix)&&/^\w+$/.test(r.method.slice(prefix.length)))
    if(members.length<entry.caseCount||!members.length||members.some(r=>r.outcome!=='Failed'))return null
    const counts=new Map()
    for(const r of members)counts.set(r.method,(counts.get(r.method)??0)+1)
    const entries=[...counts].sort(([a],[b])=>a.localeCompare(b)).map(([name,caseCount])=>({name,...(caseCount>1?{caseCount}:{})}))
    next.push(...entries)
    replacements.push({original:entry,entries,observedCount:members.length})
  }
  if(!replacements.length||redExpectationError(next))return null
  const resolved=resolveRedSelectors(next,rows)
  if(resolved.reason)return null
  const selected=new Set(resolved.selected.flatMap(({indexes})=>indexes.map(i=>redRowKey(rows[i]))))
  if(selected.size!==failed.size||[...failed.keys()].some(key=>!selected.has(key)))return null
  if(resolved.selected.some(({entry,indexes})=>!indexes.length||indexes.some(i=>rows[i].outcome!=='Failed'||!failed.has(redRowKey(rows[i])))))return null
  return {expectedFailures:next,replacements}
}

// Build the internal selector contract from complete trusted TRX evidence.
// Exact display names are preferred; method counts are used only when every
// case of that method failed and cannot be represented by unique names.
export function observedRedSelectors(run,baselineFailures=[],recoveryFailures=[],baselineRows){
  const fail=reason=>({reason}),rows=run?.results,failures=run?.failures
  if(run?.classifier!=='test_failure'||run.outcome!=='fail'||!Array.isArray(rows)||!Array.isArray(failures)||!rows.length||!failures.length)return fail('RED selector inventory requires complete executed failing tests')
  if(rows.some(row=>!['Passed','Failed'].includes(row.outcome)||typeof row.name!=='string'||!row.name.trim()||row.name.length>1000)||new Set(rows.map(redRowKey)).size!==rows.length)return fail('RED selector inventory has ambiguous, skipped or invalid executed rows')
  const failed=rows.filter(row=>row.outcome==='Failed'),keys=new Set(failures.map(redRowKey))
  if(keys.size!==failures.length||failed.length!==keys.size||failed.some(row=>!keys.has(redRowKey(row)))||Number.isInteger(run.failed)&&run.failed!==keys.size||Number.isInteger(run.skipped)&&run.skipped!==0||Number.isInteger(run.passed)&&run.passed!==rows.length-keys.size)return fail('RED selector inventory disagrees with runner failure counts')
  const historicalKeys=new Set((baselineRows??[]).map(redRowKey))
  const novel=failed.filter(row=>!(baselineRows?historicalKeys.has(redRowKey(row)):baselineFailures.includes(row.name)))
  const selected=novel.length?novel:failed
  const wanted=new Set(selected.map(redRowKey)),covered=new Set(),expected=[]
  const singles=new Map(),methods=new Map()
  for(const row of rows){
    for(const name of new Set([row.name,row.method].filter(Boolean))){
      if(!singles.has(name))singles.set(name,[])
      singles.get(name).push(row)
    }
    if(row.method){if(!methods.has(row.method))methods.set(row.method,[]);methods.get(row.method).push(row)}
  }
  // Deal with ambiguous display names first so a method selector cannot
  // overlap an already selected singleton.
  for(const row of selected.filter(r=>singles.get(r.name)?.length!==1)){
    if(covered.has(redRowKey(row)))continue
    const method=row.method,group=methods.get(method)??[]
    if(baselineFailures.length||typeof method!=='string'||!/^\w+(?:\.\w+)+$/.test(method)||!group.length||group.some(r=>!wanted.has(redRowKey(r))||covered.has(redRowKey(r))))return fail('RED selector inventory cannot uniquely represent observed test: '+row.name)
    expected.push({name:method,caseCount:group.length})
    for(const r of group)covered.add(redRowKey(r))
  }
  for(const row of selected){
    const key=redRowKey(row)
    if(!covered.has(key)){expected.push({name:row.name});covered.add(key)}
  }
  const invalid=redExpectationError(expected,baselineFailures,recoveryFailures)
  if(invalid)return fail(invalid)
  const resolved=resolveRedSelectors(expected,rows)
  if(resolved.reason)return fail(resolved.reason)
  const actual=new Set(resolved.selected.flatMap(({indexes})=>indexes.map(i=>redRowKey(rows[i]))))
  if(actual.size!==wanted.size||[...wanted].some(k=>!actual.has(k)))return fail('RED selector inventory differs from actual failed cases')
  return {expectedFailures:expected.sort((a,b)=>a.name.localeCompare(b.name))}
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
