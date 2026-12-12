// Compiled into the public DSH browser factory with the shared renderer.
export function createHandoffClient(require,mountHandoffPanel,createHandoffView){
  const {createElement,useEffect,useRef}=require('react')
  function HarnessView({sessionId,connection}){
    const container=useRef(null)
    useEffect(()=>{
      if(!container.current)return
      const call=async(method,payload,signal)=>{
        const result=await connection.rpc.call('/harness-handoffs',method,{sessionId,...payload},signal)
        if(!result.ok)throw Error(result.error?.message??'DSH RPC unavailable')
        return result.value
      }
      return mountHandoffPanel({
        container:container.current,
        watch:(revision,signal)=>call('watch',{revision},signal),
        trace:(runId,childSessionId,callId,signal)=>call('trace',{runId,childSessionId,callId},signal)
      },createHandoffView())
    },[sessionId,connection])
    return createElement('div',{ref:container,style:{width:'100%',height:'100%',minHeight:0,overflow:'hidden',isolation:'isolate'}})
  }
  return {
    inject:['slots','connection'],
    apply(ctx){
      ctx.slots.inject('conversation.view',()=>ctx.slots.register({
        name:'conversation.view',id:'harness',order:45,label:()=> 'Harness',
        inject:sessionId=>({sessionId,connection:ctx.connection})
      },HarnessView))
    }
  }
}
