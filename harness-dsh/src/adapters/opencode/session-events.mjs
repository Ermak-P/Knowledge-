/** @typedef {{type?:string,text?:unknown,id?:unknown,name?:unknown,state?:{input?:unknown,content?:unknown,status?:string}}} ContentPart */
/** @typedef {{type?:string,id?:unknown,text?:unknown,tokens?:{input?:number,output?:number,cache?:{read?:number,write?:number}},content?:ContentPart[],outcome?:unknown}} TranscriptMessage */
/** @typedef {{type:string,seq:number,data:Record<string,unknown>}} CanonicalEvent */
/** @typedef {{type:string,data?:{delta?:unknown,id?:unknown,toolCallID?:unknown,name?:unknown,tool?:unknown}}} PlatformEvent */
// Convert the platform's persisted transcript, never assistant summaries.
// The core consumes the same canonical events as the DSH adapter.
const localNames=new Set(['read','glob','grep','write','edit'])
/** @param {string} name */
export const physicalName=name=>localNames.has(name)?'harness_'+name:name
/** @template T @param {T} name @returns {T|string} */
export const logicalName=name=>typeof name==='string'&&name.startsWith('harness_')&&localNames.has(name.slice(8))?name.slice(8):name
/** @param {unknown} value @returns {string|undefined} */
export function textContent(value){
  if(typeof value==='string')return value
  if(Array.isArray(value)&&value.every(p=>p?.type==='text'&&typeof p.text==='string'))return value.map(p=>p.text).join('\n')
  return undefined
}
/** @param {TranscriptMessage[]} messages @param {Map<string,number>} turnOrdinals @returns {CanonicalEvent[]} */
export function projectSessionEvents(messages,turnOrdinals=new Map()){
  if(!Array.isArray(messages))throw Error('OpenCode transcript unavailable')
  /** @type {CanonicalEvent[]} */
  const events=[];
  /** @type {string|null} */
  let turn=null;let seq=0
  /** @param {string} type @param {Record<string,unknown>} data */
  const add=(type,data)=>events.push({type,seq:++seq,data})
  for(const m of messages){
    if(m?.type==='user'){
      if(typeof m.id!=='string'||typeof m.text!=='string')throw Error('unrecognized user transcript')
      turn=m.id
      if(!turnOrdinals.has(turn))turnOrdinals.set(turn,turnOrdinals.size+1)
      seq=(turnOrdinals.get(turn)??0)*1000000
      add('turn/start',{turn})
      add('user/message',{turn,source:{kind:'user'},content:[{type:'text',text:m.text}]})
    }else if(m?.type==='assistant'&&turn){
      const tokens=m.tokens
      add('assistant/message',{turn,usage:tokens?{inputTokens:tokens.input,outputTokens:tokens.output,cacheReadTokens:tokens.cache?.read,cacheWriteTokens:tokens.cache?.write}:undefined})
      for(const p of m.content??[]){
        if(p?.type!=='tool'||typeof p.id!=='string')continue
        const name=logicalName(p.name)
        add('tool/call',{turn,name,callId:p.id,arguments:p.state?.input})
        const text=textContent(p.state?.content)
        if(p.state?.status==='completed'&&text!==undefined)add('tool/result',{turn,message:{toolCallId:p.id,source:{kind:'tool',callId:p.id},content:[{type:'text',text}]}})
      }
    }else if(m?.type==='idle'&&turn){
      add('turn/end',{turn,stopReason:m.outcome})
    }else if(m?.type==='compaction'){
      // Compacted history cannot prove earlier direct requests. Drop all prior
      // evidence, not fabricate it from the summary.
      events.length=0;turn=null
    }
  }
  return events
}

/** @param {PlatformEvent} event */
export function projectAssistantFrame(event){
  const d=event.data??{}
  if(event.type==='session.step.started')return {type:'start'}
  if(['session.step.ended','session.step.failed'].includes(event.type))return {type:'end'}
  if(['session.text.delta','session.reasoning.delta'].includes(event.type)&&typeof d.delta==='string')return {type:'chunk',chunk:{type:event.type==='session.text.delta'?'text-delta':'reasoning-delta',text:d.delta}}
  if(event.type==='session.tool.input.delta'&&typeof d.delta==='string')return {type:'chunk',chunk:{type:'tool-call-delta',id:d.id??d.toolCallID,name:logicalName(d.name??d.tool),argumentsDelta:d.delta}}
  if(event.type==='session.tool.input.ended')return {type:'chunk',chunk:{type:'tool-call-end',id:d.id??d.toolCallID}}
  return null
}
