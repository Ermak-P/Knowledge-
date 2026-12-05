// Live DSH assistant-stream frames are presentation data, not evidence.
// A character budget avoids pretending that deltas are tokenizer tokens.
export const roleOutputLimits=Object.freeze({planning:32768,coding:32768,testing:16384,verification:16384,reviewing:16384})
export const defaultAgentTextLimit=131072
export function createAgentProgress(role,stop,{textLimit=defaultAgentTextLimit,repetitionLimit=24,toolLimit=Infinity,failureLimit=Infinity,planArgumentLimit=24*1024,argumentLimit=128*1024,writeArgumentLimit=2*1024*1024,argumentTimeoutMs=60000,writeArgumentTimeoutMs=180000,clock=Date.now,schedule=setTimeout,unschedule=clearTimeout}={}){
  let lastAction=null,actionStreak=0,peakActionStreak=0
  let textChars=0,reasoningChars=0,toolArgumentChars=0,continuous=0,peakContinuous=0,frames=0,toolResults=0,successfulTools=0,failedTools=0,writes=0,attempts=0,reason=null,tail=''
  const counts=new Map(),argumentsByCall=new Map(),readObservations=new Map()
  let peakArgumentChars=0,peakArgumentMs=0
  const clearArguments=()=>{
    for(const value of argumentsByCall.values())if(value.timer!==undefined)unschedule(value.timer)
    argumentsByCall.clear()
  }
  const halt=r=>{if(!reason){reason=r;clearArguments();stop(r)}}
  const repeatedTail=value=>{
    // Look only for sustained periodic output, not repeated JSON keys.
    // A bounded suffix makes detection independent of total output length.
    for(let period=32;period<=256;period++){
      if(value.length<period*8)break
      const unit=value.slice(-period)
      if(value.endsWith(unit.repeat(8)))return true
    }
    return false
  }
  const argumentDelta=c=>{
    const delta=typeof c.argumentsDelta==='string'?c.argumentsDelta:''
    if(!delta)return
    toolArgumentChars+=delta.length
    const key=String(c.index??c.id??c.toolCallId??'single')
    let value=argumentsByCall.get(key)
    if(!value){
      const name=String(c.name??c.toolName??'')
      const writing=['write','edit'].includes(name)||(!name&&['coding','testing'].includes(role))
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
    if(!value.writing){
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
      if(frame?.type==='start'){clearArguments();attempts++;continuous=0;tail='';counts.clear();return}
      if(['end','finish','error'].includes(frame?.type)){clearArguments();return}
      if(frame?.type!=='chunk')return
      const c=frame.chunk
      if(!c)return
      frames++
      if(c.type==='tool-call-delta'){argumentDelta(c);return}
      if(['tool-call','tool-call-end','finish','block-end'].includes(c.type)){clearArguments();return}
      if(c.type!=='text-delta'&&c.type!=='reasoning-delta'||typeof c.text!=='string')return
      if(c.type==='text-delta')textChars+=c.text.length
      else reasoningChars+=c.text.length
      continuous+=c.text.length;peakContinuous=Math.max(peakContinuous,continuous)
      // Count repeated deliberation markers even when split across deltas.
      const combined=tail+c.text
      const pattern=/\b(?:let me|actually|reconsider|wait|I should|I need to)\b/gi
      for(const m of combined.matchAll(pattern)){
        if(m.index+m[0].length<=tail.length)continue
        const key=m[0].toLowerCase(),n=(counts.get(key)??0)+1;counts.set(key,n)
        if(n>=repetitionLimit&&continuous>=2048)halt('repetitive deliberation')
      }
      tail=combined.slice(-32)
      if(continuous>=textLimit)halt('continuous text/reasoning budget exceeded')
    },
    tool(name,success,identity){
      clearArguments()
      // Inspired by action/observation cycle detection. Only consecutive
      // identical settled actions count; a changed result resets the streak.
      const repeatable=identity&&(!success||['read','glob','grep'].includes(name))
      const key=repeatable?JSON.stringify([name,success,identity]):null
      actionStreak=key&&key===lastAction?actionStreak+1:key?1:0;lastAction=key
      // Count repeated observations across intervening discovery calls and
      // rejected queries. A successful non-discovery action starts a new epoch.
      const discovery=['read','glob','grep'].includes(name)
      if(success&&!discovery)readObservations.clear()
      let observationCount=0
      if(success&&discovery&&key){
        observationCount=(readObservations.get(key)??0)+1
        readObservations.set(key,observationCount)
        if(readObservations.size>256)readObservations.delete(readObservations.keys().next().value)
      }
      peakActionStreak=Math.max(peakActionStreak,actionStreak,observationCount)
      if(key&&(actionStreak>=(success?4:3)||observationCount>=4))halt(success?'repeated identical read observation':'repeated identical tool failure')
      toolResults++;if(success)successfulTools++;else failedTools++;if(success&&['write','edit'].includes(name))writes++
      if(failedTools>=failureLimit)halt('failed tool budget exceeded')
      if(toolResults>=toolLimit)halt('tool call budget exceeded')
      // Reset only on completed tools; a stream of tool arguments is not progress.
      continuous=0;tail='';counts.clear()
    },
    dispose(){clearArguments()},
    stats(){return {role,frames,attempts,textChars,reasoningChars,toolArgumentChars,peakArgumentChars,peakArgumentMs,peakContinuous,peakActionStreak,toolResults,successfulTools,failedTools,writes,stopReason:reason}}
  }
}
export function recoverableAgentStop(reason){return ['max-tokens','agent-no-progress'].includes(reason)}
export function agentUsage(events){
  const total={inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,settledAttempts:0}
  for(const e of events??[]){
    if(!['assistant/message','assistant/attempt'].includes(e?.type))continue
    const u=e.data?.usage
    if(!u)continue
    total.settledAttempts++
    for(const k of ['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens'])if(Number.isFinite(u[k])&&u[k]>=0)total[k]+=u[k]
  }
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
