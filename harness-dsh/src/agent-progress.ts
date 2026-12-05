// Live DSH assistant-stream frames are presentation data, not evidence.
// A character budget avoids pretending that deltas are tokenizer tokens.
export const roleOutputLimits=Object.freeze({planning:32768,coding:32768,testing:16384,verification:16384,reviewing:16384})
export const defaultAgentTextLimit=131072
export function createAgentProgress(role,stop,{textLimit=defaultAgentTextLimit,repetitionLimit=24,toolLimit=Infinity,failureLimit=Infinity}={}){
  let lastAction=null,actionStreak=0,peakActionStreak=0
  let textChars=0,reasoningChars=0,toolArgumentChars=0,continuous=0,peakContinuous=0,frames=0,toolResults=0,successfulTools=0,failedTools=0,writes=0,attempts=0,reason=null,tail=''
  const counts=new Map()
  const halt=r=>{if(!reason){reason=r;stop(r)}}
  return {
    frame(frame){
      if(frame?.type==='start'){attempts++;continuous=0;tail='';counts.clear();return}
      if(frame?.type!=='chunk')return
      const c=frame.chunk
      if(!c)return
      frames++
      if(c.type==='tool-call-delta'){toolArgumentChars+=typeof c.argumentsDelta==='string'?c.argumentsDelta.length:0;return}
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
      // Inspired by action/observation cycle detection. Only consecutive
      // identical settled actions count; a changed result resets the streak.
      const repeatable=identity&&(!success||['read','glob','grep'].includes(name))
      const key=repeatable?JSON.stringify([name,success,identity]):null
      actionStreak=key&&key===lastAction?actionStreak+1:key?1:0;lastAction=key
      peakActionStreak=Math.max(peakActionStreak,actionStreak)
      if(key&&actionStreak>=(success?4:3))halt(success?'repeated identical read observation':'repeated identical tool failure')
      toolResults++;if(success)successfulTools++;else failedTools++;if(success&&['write','edit'].includes(name))writes++
      if(failedTools>=failureLimit)halt('failed tool budget exceeded')
      if(toolResults>=toolLimit)halt('tool call budget exceeded')
      // Reset only on completed tools; a stream of tool arguments is not progress.
      continuous=0;tail='';counts.clear()
    },
    stats(){return {role,frames,attempts,textChars,reasoningChars,toolArgumentChars,peakContinuous,peakActionStreak,toolResults,successfulTools,failedTools,writes,stopReason:reason}}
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
