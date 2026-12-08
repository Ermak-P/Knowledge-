import {retainedTestDiagnostic} from '../../contracts/execution-contract.ts'
// Host-owned test evidence. Raw runner stacks stay out of default agent
// payloads. This module does not classify a failure as valid RED.
const identity=row=>JSON.stringify([row.source??null,row.storage??null,row.adapter??null,row.framework??null,row.method??null,row.name])
const normalize=p=>String(p).replaceAll('\\','/').toLowerCase()
const exceptionHeader=/^\s*(?:--->\s*)?((?:[A-Za-z_]\w*\.)*(?:[A-Za-z_]\w*)?Exception)\s*:/
export function compactFailureLocation(row,task={}){
  const diagnostic=String(row.message??'').replace(/^\s*Test method [^\r\n]+ threw exception:[ \t]*(?:\r\n|\n|\r)/,'')
  const exceptionType=exceptionHeader.exec(diagnostic)?.[1]
  const frames=String(row.stackTrace??'').split(/\r\n|\n|\r/).map(s=>s.trim()).filter(s=>/^at\s+/.test(s))
  const locate=paths=>{
    for(const frame of frames){
      const match=/\s+in\s+(.+?):line\s+(\d+)\s*$/.exec(frame)
      if(!match)continue
      const full=normalize(match[1]),path=paths.find(p=>full===normalize(p)||full.endsWith('/'+normalize(p)))
      if(path)return {path,line:Number(match[2])}
    }
  }
  const production=locate(task.codingFiles??[]),test=locate(task.testFiles??[])
  return {...(exceptionType?{exceptionType}:{}),...(production?{production}:{}),...(test?{test}:{})}
}
export function validateRedRows(rows){
  if(!Array.isArray(rows)||!rows.length)return 'no failed runner rows'
  const seen=new Set()
  for(const row of rows){
    if(!row||typeof row.name!=='string'||!row.name.trim())return 'missing failed test name'
    if(typeof row.message!=='string'||!row.message.trim())return 'missing diagnostic for '+row.name
    if(row.diagnosticTruncated)return 'runner diagnostic truncated for '+row.name
    const key=identity(row)
    if(seen.has(key))return 'duplicate failed test identity: '+row.name
    seen.add(key)
  }
  return null
}
export function buildRedEvidence(rows,task={}){
  const reason=validateRedRows(rows)
  if(reason)return {reason}
  const groups=new Map(),raw=new Map()
  for(const [i,row] of rows.entries()){
    const id='F'+(i+1),location=compactFailureLocation(row,task)
    const key=JSON.stringify([row.message,location.exceptionType??null,location.production??null])
    let group=groups.get(key)
    if(!group){group={message:row.message,...(location.exceptionType?{exceptionType:location.exceptionType}:{}),...(location.production?{production:location.production}:{}),tests:[]};groups.set(key,group)}
    group.tests.push({id,name:row.name,...Object.fromEntries(['method','source','storage','adapter','framework'].filter(k=>row[k]!==undefined).map(k=>[k,row[k]])),...(location.test?{test:location.test}:{})})
    raw.set(id,Object.freeze({...row}))
  }
  return {evidence:{failed:rows.length,groups:[...groups.values()]},raw}
}
// Deduplicate shared binary/adapter and method identities in the prompt.
// The full identity inventory stays with the host-side review validator.
export function redEvidenceView(evidence){
  if(!Array.isArray(evidence?.groups))return evidence
  const identities=[],indexes=new Map()
  const groups=evidence.groups.map(g=>{
    const {tests,...diagnostic}=g
    return {...diagnostic,tests:tests.map(row=>{
      const {source,storage,adapter,framework,method,...test}=row
      const identity={...(source!==undefined?{source}:{}),...(storage!==undefined?{storage}:{}),...(adapter!==undefined?{adapter}:{}),...(framework!==undefined?{framework}:{}),...(method!==undefined?{method}:{})}
      const key=JSON.stringify(identity)
      if(!indexes.has(key)){indexes.set(key,identities.length);identities.push(identity)}
      return {...test,identityRef:indexes.get(key)}
    })}
  })
  return {failed:evidence.failed,identities,groups}
}
// Bound the escaped JSON, not just the source character count. Offsets refer
// to the original string, so later requests can recover every retained byte.
function textPage(value,offset=0,budget=1400){
  const source=String(value??'')
  if(!Number.isSafeInteger(offset)||offset<0||offset>source.length)return null
  let end=Math.min(source.length,offset+budget)
  while(JSON.stringify(source.slice(offset,end)).length>budget)end=offset+Math.floor((end-offset)*.8)
  return {text:source.slice(offset,end),nextOffset:end<source.length?end:null}
}
const preview=(value,budget)=>textPage(value,0,budget).text
const casesFor=row=>row.cases??[row]
// Use exact retained diagnostics for grouping; never group on clipped previews.
// IDs increase across executed test checks in the same activation, so a stale
// D id cannot accidentally identify a different check.
export function buildCheckDiagnostics(failures,causes=[],start=1){
  const byDiagnostic=new Map()
  const priority=cause=>cause==='not-implemented'?2:cause==='fluent-assertion'?1:0
  for(const [i,row] of failures.entries()){
    const cause=causes[i]?.cause??'test-failure'
    // Clipped qualification views cannot establish identical diagnostics.
    const key=row.diagnosticTruncated?i:JSON.stringify([cause,row.message,row.stackTrace])
    const group=byDiagnostic.get(key)
    if(group)group.cases.push(row)
    else byDiagnostic.set(key,{...row,cause,cases:[row]})
  }
  const raw=new Map([...byDiagnostic.values()].sort((a,b)=>priority(a.cause)-priority(b.cause)).map((row,i)=>['D'+(start+i),row]))
  return {raw,nextId:start+raw.size}
}
export function diagnosticPage(raw,offset=0){
  if(!(raw instanceof Map)||!Number.isSafeInteger(offset)||offset<0||offset>raw.size)return null
  const diagnostics=[...raw].slice(offset,offset+6).map(([id,row])=>({id,cause:preview(row.cause??'test-failure',90),caseCount:casesFor(row).length,name:preview(row.name,120),messagePreview:preview(row.message,180),diagnosticTruncated:row.diagnosticTruncated===true}))
  return {diagnosticCount:raw.size,diagnostics,nextOffset:offset+diagnostics.length<raw.size?offset+diagnostics.length:null}
}
// One read-only reader for the original RED F ids, GREEN F ids and author D
// groups. Page long messages/stacks instead of losing their middle to pruning.
export function readRedDiagnostic(raw,id,field='detail',offset=0){
  if(!(raw instanceof Map)||typeof id!=='string'||!Number.isSafeInteger(offset)||offset<0)return null
  if(id==='list')return field==='detail'?diagnosticPage(raw,offset):null
  const row=raw.get(id)
  if(!row)return null
  const cases=casesFor(row),source=row[retainedTestDiagnostic]??row
  const base={id,caseCount:cases.length,diagnosticTruncated:row.diagnosticTruncated===true,fullDiagnosticAvailable:row.diagnosticTruncated!==true||!!row[retainedTestDiagnostic]}
  if(field==='message'||field==='stackTrace'){
    const page=textPage(source[field],offset,2200)
    return page?{...base,field,offset,value:page.text,nextOffset:page.nextOffset}:null
  }
  if(field==='cases'){
    if(offset>=cases.length)return null
    const names=[]
    for(const item of cases.slice(offset,offset+6)){
      const name=item.name
      if(names.length&&JSON.stringify([...names,name]).length>2400)break
      names.push(name)
    }
    return {...base,field,offset,cases:names,nextOffset:offset+names.length<cases.length?offset+names.length:null}
  }
  if(field!=='detail'||offset!==0)return null
  const message=textPage(source.message),stack=textPage(source.stackTrace)
  return {...base,name:preview(row.name,160),message:message.text,stackTrace:stack.text,nextMessageOffset:message.nextOffset,nextStackTraceOffset:stack.nextOffset}
}
