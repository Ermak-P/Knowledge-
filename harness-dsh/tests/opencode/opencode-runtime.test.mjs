import test from 'node:test'
import assert from 'node:assert/strict'
import {createOpenCodeEngineeringRuntime} from '../../src/adapters/opencode/engineering-runtime.mjs'
import {realpathSync} from 'node:fs'

const schema={type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false}
export function fakeOpenCode(root,script){
  const info={id:'root',projectID:'p',location:{directory:root}}
  const sessions=new Map([['root',info]])
  const transcripts=new Map([['root',[{type:'user',id:'u',text:'Implement value'}]]])
  const tools=new Map(),hooks=new Map()
  let counter=0,mode='normal',removed=0
  const bind=(name,fn)=>{hooks.set(name,fn);return {dispose:async()=>hooks.delete(name)}}
  const ctx={location:{directory:root,project:{id:'p'}},
    tool:{transform:async fn=>{const added=[];fn({get:n=>tools.get(n),add:d=>{tools.set(d.name,d);added.push(d.name)}});return {dispose:async()=>{for(const n of added)tools.delete(n)}}},hook:async(n,f)=>bind('tool:'+n,f)},
    permission:{hook:async(n,f)=>bind('permission:'+n,f)},
    event:{subscribe:async function*({signal}){if(!signal.aborted)await new Promise(r=>signal.addEventListener('abort',r,{once:true}))}},
    session:{hook:async(n,f)=>bind('session:'+n,f),get:async({sessionID})=>sessions.get(sessionID),
      create:async({parentID,title})=>{const id='child'+(++counter);const c={...info,id,parentID,title};sessions.set(id,c);return c},
      context:async({sessionID})=>transcripts.get(sessionID),wait:async()=>{},interrupt:async()=>{},
      remove:async({sessionID})=>{removed++;sessions.delete(sessionID)},
      prompt:async({sessionID,text})=>{
        const event={sessionID,tools:Object.fromEntries([...tools.keys(), 'bash'].map(n=>[n,{}])),system:[],options:{}}
        await hooks.get('session:context')(event)
        assert.equal('bash' in event.tools,false)
        if(script){
          const parts=[];const signal=new AbortController().signal
          const execute=async(name,input)=>{await hooks.get('tool:execute.before')({sessionID,tool:name});const r=await tools.get(name).execute(input,{sessionID,signal});parts.push({type:'tool',id:'t'+parts.length,name,state:{status:'completed',input,content:r.content}});return r.content}
          const structured=await script({sessionID,role:sessions.get(sessionID).title.split(' ').at(-1),text,execute,tools:event.tools})
          await execute('structured_output',structured)
          transcripts.set(sessionID,[{type:'user',id:'child-user',text},{type:'assistant',content:parts},{type:'idle',outcome:'succeeded'}]);return
        }
        const input={value:'done'},signal=new AbortController().signal
        await hooks.get('tool:execute.before')({sessionID,tool:'structured_output'})
        const r=await tools.get('structured_output').execute(input,{sessionID,signal})
        transcripts.set(sessionID,[{type:'user',id:'child-user',text},{type:'assistant',content:[{type:'tool',id:'s',name:'structured_output',state:{status:'completed',input:mode==='forged'?{value:'forged'}:input,content:r.content}}]},{type:'idle',outcome:'succeeded'}])
      }
    }}
  return {ctx,tools,hooks,sessions,setMode:v=>mode=v,removed:()=>removed}
}
async function setup(){
  const root=realpathSync.native('.'),f=fakeOpenCode(root)
  const runtime=createOpenCodeEngineeringRuntime(f.ctx,{workspace:root,trustedLocalExecution:true},{makeWorkspaceTools:()=>[],makeShell:()=>({})})
  const created=[];const observed=[]
  runtime.onAgentCreated(({agent})=>{created.push(agent);if(!agent.root)runtime.restrictFrozenProposal(agent)})
  runtime.onSessionEvent(()=>{});runtime.onSessionDisposed(()=>{});runtime.onAssistantFrame(()=>{})
  runtime.guardTool(()=>undefined);runtime.aroundTool((c,next)=>next());runtime.onToolResult((c,r)=>observed.push([c.name,r.isError]));runtime.setWriteAuthorizer(()=>{})
  runtime.registerTool({name:'harness_run',description:'run',parameters:{type:'object',properties:{},additionalProperties:false},execute:async()=> 'root'})
  await runtime.install()
  const event={sessionID:'root',tools:{harness_run:{},bash:{}},system:[],options:{}}
  await f.hooks.get('session:context')(event)
  assert.deepEqual(Object.keys(event.tools),['harness_run'])
  return {runtime,f,created,observed,parent:created[0]}
}
test('OpenCode runtime gates root, creates child, validates receipt and removes it',async()=>{
  const {runtime,f,observed,parent}=await setup()
  try{
    await assert.rejects(f.hooks.get('tool:execute.before')({sessionID:'root',tool:'bash'}),/denied/)
    const result=await runtime.startAgent({parent,childId:'logical',label:'Planning',role:'planning',prompt:'plan',outputSchema:schema,signal:new AbortController().signal})
    assert.equal((await result.result).stopReason,'completed');assert.deepEqual(observed,[['structured_output',false]])
    await result.dispose();assert.equal(f.removed(),1)
  }finally{await runtime.dispose()}
})
test('OpenCode rejects forged persisted output even when native idle is succeeded',async()=>{
  const {runtime,f,parent}=await setup();f.setMode('forged')
  try{
    const child=await runtime.startAgent({parent,childId:'logical',label:'Planning',role:'planning',prompt:'plan',outputSchema:schema,signal:new AbortController().signal})
    assert.equal((await child.result).stopReason,'error');await child.dispose()
  }finally{await runtime.dispose()}
})
