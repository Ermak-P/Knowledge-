import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { agentUsage } from '../../src/core/recovery/agent-progress.ts'

const sessionName=/^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/
const byteBudget=256*1024*1024
const terminal=new Set(['completed','blocked','cancelled'])
const usageKeys=['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','logicalInputTokens','settledAttempts','unmeasuredAttempts']

function archivePaths(path){
  const info=lstatSync(path)
  if(info.isSymbolicLink())throw Error('Archive contains a redirected path: '+path)
  if(info.isFile())return [path]
  if(!info.isDirectory())return []
  const entries=readdirSync(path,{withFileTypes:true})
  const generations=entries.filter(e=>e.isFile()&&sessionName.test(e.name))
  generations.sort((a,b)=>Number(sessionName.exec(b.name)[1]??0)-Number(sessionName.exec(a.name)[1]??0))
  return entries.flatMap(e=>sessionName.test(e.name)&&e.isFile()&&e!==generations[0]?[]:archivePaths(join(path,e.name)))
}

function readArchiveText(path){
  if(lstatSync(path).size>byteBudget)throw Error('Archive log exceeds size budget: '+path)
  const bytes=readFileSync(path)
  if(!path.endsWith('.zstd'))return new TextDecoder(bytes[0]===255&&bytes[1]===254?'utf-16le':'utf-8',{fatal:true}).decode(bytes)
  let remaining=byteBudget,offset=0
  const decoded=[]
  // DSH appends independently compressed JSONL batches. Node's one-shot
  // decoder consumes one frame, so advance by the reported compressed bytes.
  while(offset<bytes.length){
    if(remaining<1)throw Error('Decoded session exceeds size budget: '+path)
    const {buffer,engine}=zstdDecompressSync(bytes.subarray(offset),{maxOutputLength:remaining,info:true})
    if(!engine.bytesWritten||buffer.at(-1)!==10)throw Error('Incomplete DSH session frame: '+path)
    offset+=engine.bytesWritten
    remaining-=buffer.length
    decoded.push(buffer)
  }
  return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(decoded))
}

function sessionDetails(text,path){
  const [header,...events]=text.split(/\r?\n/).filter(line=>line.trim()).map(line=>JSON.parse(line))
  if(header?.type!=='session'||typeof header.id!=='string')throw Error('DSH session header unavailable: '+path)
  const cut=events.findLastIndex(e=>e.type==='session/end-seed'&&e.data?.inherited===true)
  return {id:header.id,parent:header.parentSession,events:events.slice(cut+1)}
}

function addUsage(target,value){
  if(!value||!Number.isSafeInteger(value.settledAttempts)||value.settledAttempts===0){target.unmeasuredAttempts+=value?.unmeasuredAttempts??1;return}
  for(const key of usageKeys){
    if(key==='logicalInputTokens')continue
    if(Number.isSafeInteger(value[key])&&value[key]>=0)target[key]+=value[key]
  }
  target.logicalInputTokens=target.inputTokens+target.cacheReadTokens+target.cacheWriteTokens
}

function hostResults(events){
  const calls=new Map(),results=[]
  for(const event of events){
    const data=event.data
    if(event.type==='tool/call'&&data?.name==='harness_run')calls.set(data.callId,event)
    if(event.type!=='tool/result'||data?.message?.isError)continue
    const call=calls.get(data?.message?.toolCallId)
    if(!call)continue
    calls.delete(data.message.toolCallId)
    const body=data.message.content?.find(block=>block.type==='text')?.text
    if(typeof body!=='string')continue
    let result
    try{result=JSON.parse(body)}catch{continue}
    if(typeof result?.runId!=='string'||!terminal.has(result.status))continue
    const start=Number(call.ts??call.at??call.time),end=Number(event.ts??event.at??event.time)
    results.push({runId:result.runId,status:result.status,elapsedMs:Number.isFinite(start)&&end>=start?end-start:null,recovery:result.recovery})
  }
  return results
}

export function analyzeArchive(input){
  const sessions=new Map(),runs=new Map(),agents=[],seenAgents=new Set(),reservations=new Set()
  for(const path of archivePaths(resolve(input))){
    if(sessionName.test(basename(path))){
      const session=sessionDetails(readArchiveText(path),path)
      if(sessions.has(session.id))throw Error('Duplicate DSH session in archive: '+session.id)
      sessions.set(session.id,session)
    }else if(/\.(?:log|txt|jsonl)$/i.test(path)){
      for(const line of readArchiveText(path).split(/\r?\n/)){
        const match=line.match(/\[harness-dsh-(agent|recovery|run)\]\s+(\{.+\})\s*$/)
        if(!match)continue
        const data=JSON.parse(match[2])
        if(match[1]==='agent'){
          const key=data.agentId??match[2]
          if(!seenAgents.has(key)){seenAgents.add(key);agents.push(data)}
        }else if(match[1]==='recovery'&&data.event==='reserved')reservations.add(JSON.stringify([data.runId,data.id]))
        else if(match[1]==='run'&&terminal.has(data.status))runs.set(data.runId,data)
      }
    }
  }
  if(!sessions.size&&!agents.length&&!runs.size)throw Error('No DSH sessions or Harness telemetry found in '+input)
  const roles=Object.create(null),delegatedUsage=agentUsage([])
  for(const row of agents){
    const totals=roles[row.role]??={activations:0,toolCalls:0,elapsedMs:0,promptChars:0,schemaChars:0,toolSchemaChars:0,toolSchemaSamples:0,stopReasons:Object.create(null),usage:agentUsage([])}
    totals.activations++;totals.toolCalls+=row.toolResults??0;totals.elapsedMs+=row.elapsedMs??0
    totals.promptChars+=row.promptChars??0;totals.schemaChars+=row.schemaChars??0
    if(Number.isSafeInteger(row.toolSchemaChars)){totals.toolSchemaChars+=row.toolSchemaChars;totals.toolSchemaSamples++}
    const why=row.stopReason??row.stream?.stopReason??row.status??'unknown'
    totals.stopReasons[why]=(totals.stopReasons[why]??0)+1
    addUsage(totals.usage,row.usage);addUsage(delegatedUsage,row.usage)
  }
  const owned=[...sessions.values()].flatMap(session=>session.events)
  const sessionUsage=agentUsage(owned)
  for(const {events} of sessions.values())for(const run of hostResults(events))if(!runs.has(run.runId))runs.set(run.runId,run)
  // A durable session archive can include the same delegated calls as stdout.
  // Report the measurements separately so a call is never summed twice.
  const duration=[...runs.values()].map(row=>row.elapsedMs).filter(value=>Number.isFinite(value)&&value>=0).sort((a,b)=>a-b)
  const completed=[...runs.values()].filter(row=>row.status==='completed').length
  const recoveryTotals=[...runs.values()].map(row=>row.recovery).filter(Array.isArray)
  return {sessions:sessions.size,rootSessions:[...sessions.values()].filter(s=>!s.parent).length,sessionToolCalls:owned.filter(e=>e.type==='tool/call').length,sessionUsage,delegatedUsage,roles,
    activations:agents.length,runs:runs.size,completed,successRate:runs.size?completed/runs.size:null,
    durationSamples:duration.length,medianRunMs:duration.length?(duration[(duration.length-1)>>1]+duration[duration.length>>1])/2:null,
    retries:reservations.size|| (recoveryTotals.length?recoveryTotals.flat().reduce((sum,row)=>sum+(row.attempts??0),0):null),
    activationRestarts:agents.length?agents.filter(row=>row.retry===true).length:null}
}

export function compareArchives(baseline,current){
  const bothSessions=baseline.sessions>0&&current.sessions>0
  const bothDelegated=baseline.activations>0&&current.activations>0
  const usageSource=bothSessions?'sessionUsage':bothDelegated?'delegatedUsage':null
  const before=usageSource?baseline[usageSource]:null,after=usageSource?current[usageSource]:null
  const complete=before&&after&&before.settledAttempts>0&&after.settledAttempts>0&&!before.unmeasuredAttempts&&!after.unmeasuredAttempts
  const comparableRuns=baseline.runs>0&&baseline.runs===current.runs
  return {usageSource,logicalInputReductionPercent:complete&&comparableRuns&&before.logicalInputTokens>0?100*(1-after.logicalInputTokens/before.logicalInputTokens):null,
    medianRunMsChange:baseline.medianRunMs!==null&&current.medianRunMs!==null?current.medianRunMs-baseline.medianRunMs:null,
    successRateChange:baseline.successRate!==null&&current.successRate!==null?current.successRate-baseline.successRate:null,
    retriesChange:baseline.retries!==null&&current.retries!==null?current.retries-baseline.retries:null}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const [before,after]=process.argv.slice(2)
  if(!before)throw Error('Usage: node tools/diagnostics/compare-dsh-sessions.mjs BASELINE [CURRENT]')
  const baseline=analyzeArchive(before)
  const current=after?analyzeArchive(after):null
  console.log(JSON.stringify(current?{baseline,current,comparison:compareArchives(baseline,current)}:baseline,null,2))
}
