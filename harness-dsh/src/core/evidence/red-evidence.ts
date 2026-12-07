// Host-owned RED evidence. Raw runner diagnostics never enter the default
// review payload. This module does not classify a failure as valid RED.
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
// Read only a retained row by activation-local ID; no filesystem access.
export function readRedDiagnostic(raw,id){
  if(!(raw instanceof Map)||typeof id!=='string'||!raw.has(id))return null
  const row=raw.get(id)
  return {id,name:row.name,message:row.message,stackTrace:row.stackTrace??'',diagnosticTruncated:row.diagnosticTruncated===true}
}
