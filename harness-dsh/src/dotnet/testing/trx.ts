import {redRowKey} from '../../reprolab/red-verifier.ts'
import {retainedTestDiagnostic} from '../../contracts/execution-contract.ts'

function arr(v){return v===undefined||v===null?[]:Array.isArray(v)?v:[v]}
function integer(v){const n=typeof v==='number'?v:typeof v==='string'&&/^\d+$/.test(v)?Number(v):NaN;if(!Number.isSafeInteger(n)||n<0)throw Error('invalid TRX counter');return n}
// TRX method identity comes from TestDefinitions, not adapter-generated GUIDs
// or a guessed namespace. Preserve the actual binary path (including any
// TFM-specific output directory). No filesystem lookup or path suffix matching.
export function trxSource(value){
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
      const truncated=typeof msg==='string'&&msg.length>2000||typeof stack==='string'&&stack.length>4000
      const result={name,outcome,message:typeof msg==='string'?msg.slice(0,2000):'',...(typeof stack==='string'&&stack.trim()?{stackTrace:stack.slice(0,4000)}:{}),...(truncated?{diagnosticTruncated:true,...(outcome==='Failed'?{[retainedTestDiagnostic]:{message:msg??'',stackTrace:stack??''}}:{})}:{}),...fact}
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

export function createTrxParser(xml) {
  const parser=new xml.XMLParser({ignoreAttributes:false,attributeNamePrefix:'@_',parseAttributeValue:false,parseTagValue:false,processEntities:false,removeNSPrefix:true})
  return (text: string)=>{
    if(/<!DOCTYPE|<!ENTITY/i.test(text)||xml.XMLValidator.validate(text)!==true)throw Error('invalid or unsafe TRX XML')
    return parser.parse(text)
  }
}

