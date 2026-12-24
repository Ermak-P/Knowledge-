import {greenFailure} from '../testing/tdd.ts'

export const knowledgeTool=n=>typeof n==='string'&&n.startsWith('mcp__knowledge__')
export function knowledgeTimeout(result){return result?.isError===true&&/timeout|timed out/i.test([result.error?.info?.code,result.error?.message,...(result.content??[]).filter(b=>b.type==='text').map(b=>b.text)].join(' ').slice(0,3000))}
export const knowledgeUnavailable='Knowledge MCP unavailable for this run; use local read, grep and glob only if allowed by the user. Do not retry Knowledge or guess repository facts.'
export function knowledgeFailure(timedOut=false){const message=(timedOut?'Knowledge MCP read timed out. ':'')+knowledgeUnavailable;return {isError:true,error:{message,info:{name:'HarnessKnowledgeUnavailable',code:'HARNESS_KNOWLEDGE_UNAVAILABLE'}},content:[{type:'text',text:'Error: '+message}]}}
export function userBasis(events,sid){
  const start=[...events].reverse().find(e=>e.type==='turn/start')
  const event=[...events].reverse().find(e=>e.type==='user/message'&&e.data?.source?.kind==='user'&&(!start||e.seq>=start.seq))
  const request=event?.data?.content?.filter(b=>b.type==='text').map(b=>b.text).join('\n')
  if(!request?.trim())throw Error('harness_run requires an actual direct user message in the current turn')
  return {request,seq:event.seq,basis:[{kind:'user-message',eventRef:sid+':'+event.seq,seq:event.seq,text:request}]}
}
export const object=(properties={},required=[])=>({type:'object',properties,required,additionalProperties:false})
export function resultForCapture(value){
  const {results,failures,testProject,testAliases,...rest}=value
  return {...rest,...(failures?{failures:failures.slice(0,20)}:{})}
}
export function diagnostic(value,includeFailure=true){
  const {kind,outcome,exitCode,classifier,passed,failed,skipped,reused}=value
  const buildCodes=kind==='build'&&outcome==='fail'
    ?[...new Set(String(value.summary??'').match(/\b(?:CS|MSB|NETSDK|NU)\d{3,5}\b/g)??[])].slice(0,8)
    :undefined
  return {kind,outcome,exitCode,classifier,passed,failed,skipped,buildCodes,...(reused?{reused:true}:{}),...(includeFailure&&kind==='test'&&classifier==='test_failure'?{failure:greenFailure(value)}:{}),...(outcome==='unverified'||outcome==='fail'&&kind==='build'?{reason:String(value.summary??'check unavailable').slice(0,1500)}:{})}
}
