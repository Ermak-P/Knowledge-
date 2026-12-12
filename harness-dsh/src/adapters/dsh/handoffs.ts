// Optional DSH Desktop/Web observer. Uses the existing listener; no extra server.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { handoffJournal } from '../../core/ui/handoff-state.ts'
import { mountHandoffPanel } from './handoff-client.js'
import createHandoffView from '../../core/ui/handoff-view.cjs'

export const name='harness-dsh-handoffs'
export const inject=['webServer']

export function mountHandoffs(ctx,journal=handoffJournal){
  const token=randomBytes(32).toString('hex')
  const path='/plugins/harness-dsh/handoffs/'+randomBytes(8).toString('hex')
  const readTrace=createTraceReader(ctx,journal)
  ctx.effect(()=>ctx.webServer.register({kind:'exact',path,auth:'anonymous',async handler(req,res){
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    if(req.method!=='GET'){res.writeHead(405,{'Allow':'GET'});res.end();return}
    const supplied=req.headers['x-harness-handoff-token']
    if(typeof supplied!=='string'||!/^[0-9a-f]{64}$/.test(supplied)||!timingSafeEqual(Buffer.from(supplied),Buffer.from(token))){res.writeHead(403);res.end();return}
    const trace=req.headers['x-harness-trace']
    if(trace!==undefined){
      let key
      try{if(typeof trace==='string'&&trace.length<=2048)key=JSON.parse(decodeURIComponent(trace))}catch{}
      const [runId,sessionId,callId]=Array.isArray(key)&&key.length===3?key:[]
      const result=await readTrace(runId,sessionId,callId)
      if(result.value)res.writeHead(result.status,{'Content-Type':'application/json; charset=utf-8'})
      else res.writeHead(result.status)
      res.end(result.value?JSON.stringify(result.value):undefined)
      return
    }
    const etag='"'+journal.revision+'"';res.setHeader('ETag',etag)
    if(req.headers['if-none-match']===etag){res.writeHead(304);res.end();return}
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'})
    res.end(JSON.stringify(journal.snapshot()))
  }}))
  ctx.on('webserver/index-inject',table=>{
    table.push({kind:'script',placement:'body',text:'(function(options){('+mountHandoffPanel.toString()+')(options,('+createHandoffView.toString()+')());})('+JSON.stringify({path,token})+');'})
  })
}

// One trace implementation for both transports. Never export raw log contents.
function createTraceReader(ctx,journal){
  let queryActive=false
  return async(runId,sessionId,callId,rootSession=undefined)=>{
    if([runId,sessionId,callId].some(x=>typeof x!=='string'||!x.length||x.length>256))return {status:404}
    const run=journal.snapshot(rootSession).runs.find(r=>r.id===runId)
    const event=run?.diagnostics.find(r=>r.event.kind==='tool-error'&&r.event.sessionId===sessionId&&r.event.callId===callId)?.event
    if(!event)return {status:404}
    const query=ctx.get?.('sessionQuery')
    if(!query||queryActive)return {status:503}
    queryActive=true
    try{
      const log=await query.readSession(sessionId)
      if(String(log.session?.id)!==sessionId)throw Error('foreign session')
      const calls=log.events.filter(e=>e.seq>=log.inheritedEventCount&&e.type==='tool/call'&&e.data?.name===event.tool&&e.data.callId===callId)
      const call=calls.length===1?calls[0]:undefined
      const results=call?log.events.filter(e=>e.seq>call.seq&&e.type==='tool/result'&&e.data?.turn===call.data.turn&&e.data?.message?.toolCallId===callId&&e.data.message.source?.kind==='tool'&&e.data.message.source.callId===callId):[]
      return results.length===1?{status:200,value:{sessionId,callSeq:call.seq,resultSeq:results[0].seq}}:{status:404}
    }catch{return {status:503}}finally{queryActive=false}
  }
}

// Native DSH Connection supplies authenticated RPC and cancellation. One
// pending watch per tab wakes on Host journal changes, not a polling timer.
export function mountNativeHandoffs(ctx,journal=handoffJournal){
  const readTrace=createTraceReader(ctx,journal),lifetime=new AbortController()
  const fail=(code,message)=>({ok:false,error:{code,message,details:{}}})
  let watches=0
  ctx.effect(()=>{
    const dispose=ctx.connection.rpc.handle('/harness-handoffs',async(method,payload,signal,peer)=>{
      if(peer?.principal?.kind!=='owner')return fail('harness/forbidden','Owner access required')
      const sessionId=payload?.sessionId
      if(typeof sessionId!=='string'||!sessionId.length||sessionId.length>256)return fail('harness/invalid','Invalid session')
      const combined=AbortSignal.any([signal,lifetime.signal,...(peer.signal?[peer.signal]:[])])
      combined.throwIfAborted()
      if(method==='trace'){
        const result=await readTrace(payload.runId,payload.childSessionId,payload.callId,sessionId)
        combined.throwIfAborted()
        return result.value?{ok:true,value:result.value}:fail('harness/trace-unavailable','Recorded event unavailable')
      }
      if(method!=='watch'||typeof payload.revision!=='string'||payload.revision.length>4096)return fail('harness/invalid','Invalid watch request')
      const current=()=>{
        const snapshot=journal.snapshot(sessionId)
        return {...snapshot,revision:JSON.stringify(snapshot.runs.map(r=>[r.id,r.revision]))}
      }
      const first=current()
      if(first.revision!==payload.revision)return {ok:true,value:first}
      if(watches>=32)return fail('harness/busy','Too many active watches')
      watches++
      try{
        const next=await new Promise((resolve,reject)=>{
          let timer,unsubscribe
          const clean=()=>{clearTimeout(timer);unsubscribe?.();combined.removeEventListener('abort',abort)}
          const abort=()=>{clean();reject(combined.reason)}
          const changed=()=>{const value=current();if(value.revision!==payload.revision){clean();resolve(value)}}
          unsubscribe=journal.subscribe(changed)
          combined.addEventListener('abort',abort,{once:true})
          timer=setTimeout(()=>{clean();resolve(current())},20000)
          if(combined.aborted)abort();else changed()
        })
        return {ok:true,value:next}
      }finally{watches--}
    })
    return async()=>{lifetime.abort();await dispose()}
  })
}

export function apply(ctx){mountHandoffs(ctx)}
