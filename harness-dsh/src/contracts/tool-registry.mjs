import {assertStructuredValue} from './structured-result.mjs'

// Single normalized dispatch path for adapters whose native execution hooks
// do not provide the full Harness tool lifecycle. A native adapter may use
// its native dispatcher instead, but must invoke the same guard and observer.
export function createGuardedToolRegistry({guard=()=>undefined,around=(_call,next)=>next(),observe=()=>{},authorize=()=>{},visible=()=>true}={}){
  const entries=new Map(),pending=new Map()
  function register(definition,options={}){
    const name=definition?.name
    if(typeof name!=='string'||!name||typeof definition.execute!=='function'||entries.has(name))throw Error('invalid or duplicate Harness tool: '+name)
    const entry={definition,when:options.when??(()=>true)}
    entries.set(name,entry)
    return ()=>{if(entries.get(name)===entry)entries.delete(name)}
  }
  function available(agent,name){
    const entry=entries.get(name)
    return !!entry&&visible(agent,name)&&entry.when({agent})
  }
  function errorResult(error,code='HARNESS_TOOL_FAILED'){
    return {isError:true,error:{message:String(error?.message??error).slice(0,8000),info:{code}},content:[{type:'text',text:'Error: '+String(error?.message??error).slice(0,8000)}]}
  }
  async function dispatch(call){
    const key=call.agent?.id
    const entry=entries.get(call.name)
    if(typeof key!=='string'||!key||!call.callId||!call.signal)throw Error('invalid normalized tool call')
    if(pending.has(key))throw Error('Concurrent tool calls in a Harness activation are denied')
    let finish
    const settled=new Promise(resolve=>{finish=resolve})
    pending.set(key,settled)
    try{
      let result
      try{
        authorize(call)
        call.signal.throwIfAborted()
        if(!available(call.agent,call.name))throw Error('Tool not available for this role: '+call.name)
        assertStructuredValue(entry.definition.parameters,call.arguments)
        const denial=guard(call)
        if(denial!==undefined)throw Error(String(denial))
        result=await around(call,async()=>{
          call.signal.throwIfAborted()
          const value=await entry.definition.execute(call.arguments,call)
          if(typeof value!=='string')throw Error('Harness tool must return a string')
          const rendered=entry.definition.render?entry.definition.render(JSON.parse(value)):value
          return {isError:false,value,content:[{type:'text',text:rendered}]}
        })
        if(!result||typeof result.isError!=='boolean')throw Error('invalid normalized tool result')
      }catch(error){if(error?.cleanupUnconfirmed)throw error;result=errorResult(error)}
      try{await observe(call,result)}catch(error){const failure=Error('Harness tool result observer failed: '+String(error));failure.cleanupUnconfirmed=true;throw failure}
      return result
    }finally{
      pending.delete(key);finish()
    }
  }
  return {register,available,definitions:()=>[...entries.values()].map(x=>x.definition),dispatch,settle:async agent=>{await pending.get(agent.id)}}
}
