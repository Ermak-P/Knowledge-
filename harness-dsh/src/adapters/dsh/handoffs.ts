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
  let queryActive=false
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
      const run=journal.snapshot().runs.find(r=>r.id===runId)
      const event=run?.diagnostics.find(r=>r.event.kind==='tool-error'&&r.event.sessionId===sessionId&&r.event.callId===callId)?.event
      if(!event||typeof sessionId!=='string'||typeof callId!=='string'){res.writeHead(404);res.end();return}
      const query=ctx.get?.('sessionQuery')
      if(!query||queryActive){res.writeHead(503);res.end();return}
      queryActive=true
      try{
        const log=await query.readSession(sessionId)
        if(String(log.session?.id)!==sessionId)throw Error('foreign session')
        const calls=log.events.filter(e=>e.seq>=log.inheritedEventCount&&e.type==='tool/call'&&e.data?.name===event.tool&&e.data.callId===callId)
        const call=calls.length===1?calls[0]:undefined
        const results=call?log.events.filter(e=>e.seq>call.seq&&e.type==='tool/result'&&e.data?.turn===call.data.turn&&e.data?.message?.toolCallId===callId&&e.data.message.source?.kind==='tool'&&e.data.message.source.callId===callId):[]
        if(results.length!==1){res.writeHead(404);res.end();return}
        // Only bounded event coordinates; no raw prompts, arguments, result text,
        // filesystem paths or arbitrary access to other sessions.
        res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'})
        res.end(JSON.stringify({sessionId,callSeq:call.seq,resultSeq:results[0].seq}))
      }catch{res.writeHead(503);res.end()}finally{queryActive=false}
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

export function apply(ctx){mountHandoffs(ctx)}
