// Live DSH assistant-stream frames are presentation data, not evidence.
// A character budget avoids pretending that deltas are tokenizer tokens.
export const roleOutputLimits=Object.freeze({planning:32768,coding:32768,testing:16384,refactoring:16384,verification:16384,reviewing:16384})
export const defaultAgentTextLimit=131072
const discoveryTools=new Set(['read','glob','grep'])

export function toolFailureObservation(result){
  const {error}=result
  const message=error?.message??result.content?.find(block=>block.type==='text')?.text
  if(typeof message!=='string'||!message.trim())return null
  const code=error?.info?.code
  // Preserve substantive differences. Ignore formatting and source coordinates,
  // which can change while a diagnostic's file and defect remain the same.
  return [typeof code==='string'?code:'',message.slice(0,2048).replace(/\(\d+,\d+\)(?=\s*:)/g,'').replace(/\s+/g,' ').trim()].filter(Boolean).join(': ').slice(0,300)
}

export function createAgentProgress(role,stop,{detectRepetition=true,textLimit=defaultAgentTextLimit,toolLimit=Infinity,failureLimit=Infinity,planArgumentLimit=24*1024,argumentLimit=128*1024,writeArgumentLimit=2*1024*1024,argumentTimeoutMs=60000,writeArgumentTimeoutMs=180000,clock=Date.now,schedule=setTimeout,unschedule=clearTimeout}={}){
  let lastAction=null,actionStreak=0,peakActionStreak=0,peakTinyReadStreak=0
  const tinyReads=new Map(),failureObservations=new Map(),failureDiagnostics=new Map(),recentActions=[]
  let repeatedDiscoveries=0,reasoningTail='',reasoningCheckedAt=0
  // Testing only: count recurring phrases in non-overlapping windows. This catches sustained
  // re-deliberation with intervening text, not just exact periodic suffixes.
  // Bounded history, no phrase blacklist, no model/tokenizer dependency.
  const reasoningPhrases=new Map()
  let reasoningWords=[],reasoningWordTail='',recurringWindows=0
  const resetReasoning=()=>{
    reasoningTail='';reasoningCheckedAt=reasoningChars
    reasoningWords=[];reasoningWordTail='';recurringWindows=0;reasoningPhrases.clear()
  }
  const recurringReasoning=delta=>{
    const parts=(reasoningWordTail+delta).toLowerCase().split(/[^\p{L}\p{N}]+/u)
    reasoningWordTail=parts.pop().slice(-256)
    for(const word of parts){
      if(!word)continue
      reasoningWords.push(word.slice(0,256))
      if(reasoningWords.length<256)continue
      const phrases=new Map()
      let recurring=0
      for(let i=0;i<254;i++){
        const phrase=reasoningWords.slice(i,i+3).join(' ')
        if((reasoningPhrases.get(phrase)??0)>=2)recurring++
        phrases.set(phrase,(phrases.get(phrase)??0)+1)
      }
      for(const [phrase,count] of phrases){
        reasoningPhrases.set(phrase,Math.min(2,(reasoningPhrases.get(phrase)??0)+count))
        if(reasoningPhrases.size>16384)reasoningPhrases.delete(reasoningPhrases.keys().next().value)
      }
      reasoningWords=[]
      recurringWindows=recurring/254>=0.4?recurringWindows+1:0
      if(recurringWindows>=3)return true
    }
    return false
  }
  let textChars=0,reasoningChars=0,toolArgumentChars=0,continuous=0,peakContinuous=0,frames=0,toolResults=0,successfulTools=0,failedTools=0,writes=0,attempts=0,reason=null
  const argumentsByCall=new Map(),readObservations=new Map()
  let peakArgumentChars=0,peakArgumentMs=0
  const clearArguments=()=>{
    for(const value of argumentsByCall.values())if(value.timer!==undefined)unschedule(value.timer)
    argumentsByCall.clear()
  }
  const argumentKey=chunk=>String(chunk.index??chunk.id??chunk.toolCallId??'single')
  const halt=r=>{if(!reason){reason=r;clearArguments();stop(r)}}
  const repeatedTail=(value,prose=false)=>{
    // Look only for sustained periodic output, not repeated JSON keys.
    // A bounded suffix makes detection independent of total output length.
    for(let period=32;period<=256;period++){
      if(value.length<period*8)break
      const unit=value.slice(-period)
      if((!prose||/\p{L}\s+\p{L}/u.test(unit))&&value.endsWith(unit.repeat(8)))return true
    }
    return false
  }
  const argumentDelta=c=>{
    const delta=typeof c.argumentsDelta==='string'?c.argumentsDelta:''
    if(!delta)return
    toolArgumentChars+=delta.length
    const key=argumentKey(c)
    let value=argumentsByCall.get(key)
    if(!value){
      const name=String(c.name??c.toolName??'')
      const writing=['write','edit'].includes(name)||(!name&&['coding','testing','refactoring'].includes(role))
      const planning=role==='planning'||name==='harness_validate_plan'
      const limit=planning?planArgumentLimit:writing?writeArgumentLimit:argumentLimit
      const timeout=writing&&!planning?writeArgumentTimeoutMs:argumentTimeoutMs
      value={name,chars:0,started:clock(),limit,timeout,tail:'',checkedAt:0,writing:writing&&!planning}
      argumentsByCall.set(key,value)

    }
    // A nonempty streamed delta is progress. Restart the inactivity timer;
    // size and repetition budgets still bound actively generated arguments.
    if(value.timer!==undefined)unschedule(value.timer)
    value.timer=schedule(()=>halt('tool argument generation inactivity timeout: '+(value.name||role)),value.timeout)
    value.timer?.unref?.()
    value.chars+=delta.length
    peakArgumentChars=Math.max(peakArgumentChars,value.chars)
    const elapsed=clock()-value.started
    peakArgumentMs=Math.max(peakArgumentMs,elapsed)
    if(value.chars>value.limit){halt('tool argument generation size limit: '+(value.name||role));return}
    if(detectRepetition&&!value.writing){
      value.tail=(value.tail+delta).slice(-2048)
      if(value.chars-value.checkedAt>=256){
        value.checkedAt=value.chars
        if(repeatedTail(value.tail))halt('repetitive tool argument generation: '+(value.name||role))
      }
    }
  }
  return {
    frame(frame){
      if(reason)return
      if(frame?.type==='start'){clearArguments();attempts++;resetReasoning();return}
      if(['end','finish','error'].includes(frame?.type)){clearArguments();return}
      if(frame?.type!=='chunk')return
      const c=frame.chunk
      if(!c)return
      frames++
      if(c.type==='tool-call-delta'){argumentDelta(c);return}
      if(c.type==='finish'){clearArguments();return}
      if(['tool-call','tool-call-end','block-end'].includes(c.type)){
        const key=argumentKey(c),pending=argumentsByCall.get(key)
        if(pending?.timer!==undefined)unschedule(pending.timer)
        argumentsByCall.delete(key)
        return
      }
      if(c.type!=='text-delta'&&c.type!=='reasoning-delta'||typeof c.text!=='string')return
      if(c.type==='text-delta')textChars+=c.text.length
      else{
        reasoningChars+=c.text.length
        if(detectRepetition){
          reasoningTail=(reasoningTail+c.text).slice(-2048)
          if(reasoningChars-reasoningCheckedAt>=512){
            reasoningCheckedAt=reasoningChars
            if(repeatedTail(reasoningTail,true))halt('repetitive reasoning; use the observed evidence to take the next concrete action')
          }
          if(role==='testing'&&!reason&&recurringReasoning(c.text))halt('recurring reasoning without concrete action; use the observed evidence to take the next concrete action')
        }
      }
      continuous+=c.text.length;peakContinuous=Math.max(peakContinuous,continuous)
      if(continuous>=textLimit)halt('continuous text/reasoning budget exceeded')
    },
    tool(name,success,identity,args,diagnostic){
      clearArguments()
      const discovery=discoveryTools.has(name),mutation=success&&['write','edit','harness_register_testing_scope'].includes(name)
      const key=identity&&!mutation?JSON.stringify([name,success,identity]):null
      actionStreak=key&&key===lastAction?actionStreak+1:key?1:0;lastAction=key
      if(mutation){
        readObservations.clear();tinyReads.clear();failureObservations.clear();failureDiagnostics.clear();repeatedDiscoveries=0
      }
      if(!key)recentActions.length=0
      else if(detectRepetition){
        recentActions.push({key,name})
        if(recentActions.length>12)recentActions.shift()
        for(let period=2;period<=4&&period*3<=recentActions.length;period++){
          const suffix=recentActions.slice(-period*3)
          const cycle=suffix.slice(0,period)
          if(cycle.some(row=>row.key!==cycle[0].key)&&suffix.every((row,i)=>row.key===cycle[i%period].key)){
            halt('repeated tool-call cycle: '+cycle.map(row=>row.name).join(' → ')+'; continue from observed results or fix the reported cause')
            break
          }
        }
      }
      if(success&&name==='read'&&typeof args?.file_path==='string'){
        const path=args.file_path.replaceAll('\\','/'),offset=args.offset,limit=args.limit
        if(Number.isSafeInteger(offset)&&offset>=0&&Number.isSafeInteger(limit)&&limit>=1&&limit<=3){
          const old=tinyReads.get(path),delta=old?offset-old.offset:0
          const adjacent=old&&Math.abs(delta)<=3&&delta!==0&&(!old.direction||Math.sign(delta)===old.direction)
          const streak=adjacent?old.streak+1:1
          tinyReads.set(path,{offset,streak,direction:adjacent?Math.sign(delta):0})
          if(tinyReads.size>128)tinyReads.delete(tinyReads.keys().next().value)
          peakTinyReadStreak=Math.max(peakTinyReadStreak,streak)
          if(detectRepetition&&streak>=8)halt('sequential tiny reads without progress: '+path.slice(0,200)+'; read a useful range or search for a symbol')
        }else tinyReads.delete(path)
      }
      if(!success&&key){
        const failures=(failureObservations.get(key)??0)+1
        failureObservations.set(key,failures)
        if(failureObservations.size>256)failureObservations.delete(failureObservations.keys().next().value)
        if(detectRepetition&&failures>=4)halt('repeated tool failure across discovery calls: '+name+(diagnostic?'; '+diagnostic:''))
      }
      if(!success&&diagnostic){
        const issue=JSON.stringify([name,diagnostic])
        const count=(failureDiagnostics.get(issue)??0)+1
        failureDiagnostics.set(issue,count)
        if(failureDiagnostics.size>128)failureDiagnostics.delete(failureDiagnostics.keys().next().value)
        if(detectRepetition&&count>=5)halt('repeated diagnostic from '+name+': '+diagnostic+'; correct the cause before retrying')
      }
      let observationCount=0
      if(success&&discovery&&key){
        observationCount=(readObservations.get(key)??0)+1
        readObservations.set(key,observationCount)
        if(readObservations.size>256)readObservations.delete(readObservations.keys().next().value)
        repeatedDiscoveries=observationCount>1?repeatedDiscoveries+1:0
      }
      peakActionStreak=Math.max(peakActionStreak,actionStreak,observationCount)
      if(detectRepetition&&key&&(actionStreak>=(success?4:3)||observationCount>=4&&repeatedDiscoveries>=3)){
        halt(!success&&name==='structured_output'?'repeated invalid structured output; correct the reported schema or evidence':success?(discovery?'repeated identical read observation':'repeated identical tool call: '+name):'repeated identical tool failure'+(diagnostic?': '+name+'; '+diagnostic:''))
      }
      toolResults++;if(success)successfulTools++;else failedTools++;if(success&&['write','edit'].includes(name))writes++
      if(failedTools>=failureLimit)halt('failed tool budget exceeded')
      if(toolResults>=toolLimit)halt('tool call budget exceeded')
      // Reset only on completed tools; a stream of tool arguments is not progress.
      continuous=0;resetReasoning()
    },
    dispose(){clearArguments()},
    stats(){return {role,frames,attempts,textChars,reasoningChars,toolArgumentChars,peakArgumentChars,peakArgumentMs,peakContinuous,peakActionStreak,peakTinyReadStreak,toolResults,successfulTools,failedTools,writes,stopReason:reason}}
  }
}
export function recoverableAgentStop(reason){return ['max-tokens','agent-no-progress','invalid-structured-output','unexpected-agent-termination'].includes(reason)}

export function interruptedAgentError(result,events=[]){
  const reason=[...events].reverse().find(event=>event.type==='turn/end')?.data?.reason
  if(result.stopReason==='max-tokens')return {code:'max-tokens',detail:'output-token budget exhausted'}
  if(!result.structured&&(result.stopReason==='completed'||result.stopReason==='error'&&reason?.kind==='completed')){
    return {code:'invalid-structured-output',detail:'native turn ended without a validated structured result'}
  }
  if(['error','aborted'].includes(result.stopReason)){
    const reported=reason?.error
    return {code:'unexpected-agent-termination',detail:reported?[reported.code,reported.message].filter(Boolean).join(': ').slice(0,800):typeof result.detail==='string'&&result.detail?result.detail.slice(0,800):'native activation returned '+result.stopReason}
  }
  return null
}

export function reasoningRecovery(code,diagnostic=''){
  return code==='max-tokens'||code==='agent-no-progress'&&diagnostic.includes('continuous text/reasoning budget exceeded')
}
export function activationRecoveryObjective(code,diagnostic){
  if(code==='invalid-structured-output')return 'Submit the required structured result after correcting the reported schema or evidence issue.'
  if(reasoningRecovery(code,diagnostic))return 'The previous generation budget was exhausted. Resume with the configured reasoning effort: use confirmed facts, avoid repeating the analysis, perform the next required tool action promptly, and submit the required result with all assigned checks or report a concrete blocker.'
  if(code==='agent-no-progress'&&/\b(?:read|reads|tool-call cycle)\b/i.test(diagnostic))return 'Use the discovered evidence. Read a meaningful range only for a specific unanswered question, then resolve the assigned objective.'
  if(code==='agent-no-progress'&&/deliberation|reasoning|continuous text/i.test(diagnostic))return 'Stop repeating the analysis. Resolve each distinct defect or requirement once and submit the required structured result; report insufficient evidence rather than rephrasing the same reasoning.'
  return 'Resolve the reported failure and continue the current stage, preserving completed work.'
}
export function agentUsage(events){
  const total={inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,settledAttempts:0,unmeasuredAttempts:0,logicalInputTokens:0}
  const count=value=>Number.isSafeInteger(value)&&value>=0
  for(const e of events??[]){
    if(!['assistant/message','assistant/attempt'].includes(e?.type))continue
    // A completed message stores counters both in usage and in its embedded
    // stream. DSH keeps only the stream for failed or retried attempts.
    const u=e.data?.usage??e.data?.stream?.findLast(frame=>frame.type==='chunk'&&frame.chunk?.type==='usage')?.chunk.usage
    if(!count(u?.inputTokens)||!count(u?.outputTokens))total.unmeasuredAttempts++
    if(!u)continue
    total.settledAttempts++
    for(const k of ['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens'])if(count(u[k]))total[k]+=u[k]
  }
  // DSH TokenUsage defines these as disjoint buckets. Provider totals and
  // reasoning (already included in output on supported adapters) stay separate.
  total.logicalInputTokens=total.inputTokens+total.cacheReadTokens+total.cacheWriteTokens
  return total
}

// Extract literal, source-attributed settings, never evaluated MSBuild values.
// No package source URLs, credentials or unrelated XML are handed to agents.
export function projectConventionFacts(path,source){
  if(!/\.(?:csproj|props|targets)$/i.test(path)||typeof source!=='string'||source.length>65536)return null
  const xml=source.replace(/<!--[\s\S]*?-->/g,'')
  const facts=[]
  for(const m of xml.matchAll(/<(TargetFrameworks?|ImplicitUsings|Nullable|LangVersion|IsTestProject|ManagePackageVersionsCentrally|OutputType)\b[^>]*>\s*([^<]{1,120})\s*<\/\1>/gi)){
    facts.push({property:m[1],literal:m[2].trim()})
    if(facts.length>=12)break
  }
  const packages=[]
  for(const m of xml.matchAll(/<(PackageReference|PackageVersion)\b[^>]*\b(?:Include|Update)\s*=\s*["']([^"']{1,100})["'][^>]*>/gi)){
    if(/(?:NUnit|MSTest|xunit|FluentAssertions|Microsoft\.NET\.Test\.Sdk)/i.test(m[2])){
      const v=/\bVersion\s*=\s*["']([^"']{1,80})["']/i.exec(m[0])
      packages.push({kind:m[1],name:m[2],...(v?{versionLiteral:v[1]}:{})})
      if(packages.length>=12)break
    }
  }
  return facts.length||packages.length?{path,properties:facts,packages,qualification:'Literal source facts only; conditional/inherited MSBuild values and applicability must be checked when necessary.'}:null
}

// Limit repeated model-facing discovery payload without modifying host evidence.
export function compactDiscoveryContext(entries,budget=12000){
  const rows=(entries??[]).filter(e=>['read','glob','grep'].includes(e?.name)&&typeof e.value==='string')
  const chosen=[]
  let used=2,omittedCount=0
  for(const row of rows.reverse().sort((a,b)=>Number(b.name==='read')-Number(a.name==='read'))){
    const item={name:row.name,args:row.args,value:row.value}
    const size=JSON.stringify(item).length+1
    if(used+size<=budget){chosen.push(item);used+=size}
    else omittedCount++
  }
  return {observations:chosen,omittedCount}
}
