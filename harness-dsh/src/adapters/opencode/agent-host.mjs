import {assertStructuredValue,assertStructuredSchema} from '../../contracts/structured-result.mjs'
import {inspectOpenCodeResult} from './session-result.mjs'

// OpenCode V2 session transport. Deliberately restricted to schema-only
// activations until the full Harness write/check guard bridge is qualified.
// Do not use this transport as a replacement for the production TDD engine.
export function createOpenCodeAgentHost(ctx) {
  for (const [object, names] of [[ctx.session,['create','get','switchAgent','switchModel','prompt','wait','context','interrupt','remove','hook']],[ctx.tool,['transform','hook']]]) {
    for (const name of names) if(typeof object?.[name]!=='function') throw Error('OpenCode host capability missing: '+name)
  }
  let active=null
  return {
    async start(request) {
      if(active) throw Error('OpenCode activation already active or cleanup unconfirmed')
      if(!request.childId||!request.parentSessionID||!request.outputSchema||!request.signal||!request.prompt) throw Error('invalid agent request')
      if(request.allowedTools?.some(n=>n!=='structured_output')) throw Error('OpenCode production tool bridge not qualified')
      request.signal.throwIfAborted()
      const schema=structuredClone(request.outputSchema)
      assertStructuredSchema(schema)
      const state={sessionID:null,receipt:null,closed:false,cancelled:false,registrations:[]}
      active=state
      const own=id=>typeof id==='string'&&id===state.sessionID
      let admission,cancelPromise,disposePromise
      const cancel=()=>{
        state.cancelled=true
        if(!state.sessionID) return Promise.resolve()
        if(!cancelPromise)cancelPromise=(async()=>{
          await ctx.session.interrupt({sessionID:state.sessionID,resume:false})
          // Admission can race with an interrupt. Settle admission and interrupt again.
          if(admission){await admission.catch(()=>{});await ctx.session.interrupt({sessionID:state.sessionID,resume:false})}
          await ctx.session.wait({sessionID:state.sessionID})
        })()
        return cancelPromise
      }
      const onAbort=()=>{void cancel().catch(()=>{})}
      request.signal.addEventListener('abort',onAbort,{once:true})
      const dispose=()=>disposePromise??=(async()=>{
        state.closed=true
        request.signal.removeEventListener('abort',onAbort)
        if(state.sessionID){
          await cancel()
          await ctx.session.remove({sessionID:state.sessionID})
        }
        for(const registration of state.registrations.reverse())await registration.dispose()
        active=null
      })()
      try{
        const parent=await ctx.session.get({sessionID:request.parentSessionID})
        if(!parent||parent.id!==request.parentSessionID)throw Error('parent session identity mismatch')
        const child=await ctx.session.create({parentID:request.parentSessionID,title:request.label})
        if(typeof child?.id!=='string'||child.id===request.parentSessionID)throw Error('invalid child session identity')
        state.sessionID=child.id
        if(child.parentID!==request.parentSessionID)throw Error('child parent identity mismatch')
        request.signal.throwIfAborted()
        state.registrations.push(await ctx.tool.transform(editor=>{
          if(editor.get('structured_output'))throw Error('structured_output tool name collision')
          editor.add({
            name:'structured_output',description:'Submit the exact schema result once and stop.',
            input:schema,options:{codemode:false},
            async execute(input,context){
              if(!own(context.sessionID)||state.closed||state.cancelled||state.receipt)throw Error('unauthorized or repeated structured result')
              assertStructuredValue(schema,input)
              state.receipt=structuredClone(input)
              return {content:'Structured result accepted. Stop.'}
            }
          })
        }))
        state.registrations.push(await ctx.tool.hook('execute.before',event=>{
          if(typeof event.sessionID!=='string')throw Error('tool event has no session identity')
          if(!own(event.sessionID)){
            if(event.tool==='structured_output')throw Error('structured output is scoped to its owned child')
            return
          }
          if(state.closed||state.cancelled||state.receipt||event.tool!=='structured_output')throw Error('tool denied by Harness activation scope')
        }))
        state.registrations.push(await ctx.session.hook('context',event=>{
          if(typeof event.sessionID!=='string')throw Error('context has no session identity')
          for(const key of Object.keys(event.tools??{})){
            if(own(event.sessionID)?key!=='structured_output'||state.closed||state.cancelled||!!state.receipt:key==='structured_output')delete event.tools[key]
          }
          if(own(event.sessionID)&&request.maxTokens!==undefined)event.options.maxTokens=request.maxTokens
          if(own(event.sessionID)&&request.reasoningEffort!==undefined)event.options.reasoningEffort=request.reasoningEffort
        }))
        if(request.agentID)await ctx.session.switchAgent({sessionID:state.sessionID,agent:request.agentID})
        if(request.model)await ctx.session.switchModel({sessionID:state.sessionID,model:request.model})
        request.signal.throwIfAborted()
        const result=(async()=>{
          try{
            admission=Promise.resolve().then(()=>{
              request.signal.throwIfAborted()
              if(state.closed||state.cancelled)throw Error('activation cancelled')
              return ctx.session.prompt({sessionID:state.sessionID,text:request.prompt})
            })
            await admission
            if(request.signal.aborted){await cancel();return {stopReason:'cancelled'}}
            await ctx.session.wait({sessionID:state.sessionID})
            if(state.cancelled||request.signal.aborted)return {stopReason:'cancelled'}
            const messages=await ctx.session.context({sessionID:state.sessionID})
            if(state.cancelled||request.signal.aborted)return {stopReason:'cancelled'}
            return inspectOpenCodeResult(messages,state.receipt)
          }catch(error){
            return {stopReason:request.signal.aborted?'cancelled':'error',detail:String(error)}
          }
        })()
        return {childId:request.childId,sessionID:state.sessionID,result,dispose}
      }catch(error){
        try{await dispose()}catch(cleanup){throw new AggregateError([error,cleanup],'OpenCode activation cleanup unconfirmed')}
        throw error
      }
    }
  }
}
