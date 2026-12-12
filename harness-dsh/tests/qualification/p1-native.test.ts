// Opt-in real DSH provider qualification. Not an automatic CI suite.
// Supply the matching optional packages from a local DSH 0.3 installation.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,isAbsolute,relative} from 'node:path'
import {execFileSync} from 'node:child_process'
import {pathToFileURL,fileURLToPath} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {Context} from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import {mountRuntime,Script} from '../fixtures/native-runtime.ts'
import {defineTool} from '@deepseek-ai/dsh-tools'

test('native C# server resolves definitions, references, implementations and hover', {timeout:210000},async t=>{
  const command=process.env.DSH_CSHARP_LS
  assert.ok(command&&isAbsolute(command),'DSH_CSHARP_LS must identify the locally installed C# language server')
  const [{default:Lsp},stdio]=await Promise.all([import('@deepseek-ai/dsh-lsp'),import('@deepseek-ai/dsh-lsp-stdio')])
  const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-csharp-lsp-'))),ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(root,{recursive:true,force:true})}})
  writeFileSync(join(root,'Probe.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup></Project>')
  writeFileSync(join(root,'NuGet.Config'),'<configuration><packageSources><clear/></packageSources></configuration>')
  const lines=['public interface IShape { int Area(); }','public class Shape : IShape { public int Area() => 7; }','public class Caller { public int Run(IShape shape) => shape.Area(); }']
  writeFileSync(join(root,'Shape.cs'),lines.join('\n'))
  writeFileSync(join(root,'Consumer.cs'),'public class Consumer { public int Run(IShape shape) => shape.Area(); }')
  execFileSync('dotnet',['restore','--configfile',join(root,'NuGet.Config')],{cwd:root,timeout:60000,stdio:'pipe'})
  await ctx.plugin(Lsp);await ctx.plugin(LocalSubprocess);await ctx.plugin(LocalFileSystem,{cwd:root})
  await ctx.plugin(stdio,{servers:{csharp:{command,extensionToLanguage:{'.cs':'csharp'},args:[]}}})
  const uri=pathToFileURL(join(root,'Shape.cs')).href,consumer=pathToFileURL(join(root,'Consumer.cs')).href
  let referencePaths=[]
  for(const [operation,line,symbol,minimum] of [['goToDefinition',2,'Area',1],['findReferences',0,'Area',2],['goToImplementation',0,'IShape',1],['hover',2,'Area',1]]){
    const deadline=Date.now()+20000
    let accepted=false
    do{
      const result=await ctx.lsp.query({operation,filePath:'Shape.cs',position:{line,character:lines[line].indexOf(symbol)+1},workspaceRoot:root},AbortSignal.timeout(20000))
      accepted=result.kind==='hover'?!!result.hover?.contents?.includes('Area'):result.locations.filter(x=>x.uri===uri).length>=minimum
      if(operation==='findReferences'&&accepted){
        accepted=result.locations.some(x=>x.uri===consumer)
        if(accepted)referencePaths=[...new Set(result.locations.filter(x=>[uri,consumer].includes(x.uri)).map(x=>relative(root,fileURLToPath(x.uri)).replaceAll('\\','/')))]
      }
      if(!accepted)await delay(300)
    }while(!accepted&&Date.now()<deadline)
    assert.ok(accepted,'C# server did not resolve '+operation)
  }
  await t.test('real reference locations select source-backed claims through Knowledge MCP',{skip:!process.env.DSH_KNOWLEDGE_PYTHON},()=>{
    const python=process.env.DSH_KNOWLEDGE_PYTHON
    assert.ok(isAbsolute(python),'DSH_KNOWLEDGE_PYTHON must be the installed Knowledge Python interpreter')
    assert.deepEqual(referencePaths.sort(),['Consumer.cs','Shape.cs'])
    execFileSync(python,['-c',`
import asyncio, hashlib, json, sys
from pathlib import Path
from mcp import ClientSession, StdioServerParameters, stdio_client
sys.path.insert(0, sys.argv[2])
from fixtures import addition, approve, initialized
from knowledge.core import discovery_source
root=Path(sys.argv[1])
paths=json.loads(sys.argv[3])
# The existing lexical extractor can observe declarations but does not attest
# call/reference edges. Compare with the real cross-file LSP result above.
snapshot=discovery_source.inventory(root)
entry=dict(snapshot['files']['Consumer.cs'],_source_policy=snapshot['policy'])
observations,status,_=discovery_source.extract(root,'Consumer.cs',entry)
assert any(o['category']=='declaration' and o['subject']=='Consumer' for o in observations),observations
assert status=='partial' and not any(o['category'] in ('reference','call') for o in observations),observations
(root/'Unrelated.cs').write_text('public class Unrelated {}')
store=initialized(root)
for path in [*paths,'Unrelated.cs']:
    source=root/path
    proposal=addition('synthetic.'+source.stem, 'Reviewed architecture of '+source.stem)
    evidence=proposal['operations'][1]['payload']
    evidence.update(source=path, location=path+'#L1', description=source.read_text().splitlines()[0],
                    content_hash='sha256:'+hashlib.sha256(source.read_bytes()).hexdigest())
    store.submit(proposal)
approve(store)
async def verify():
    params=StdioServerParameters(command=sys.executable,args=['-B','-m','knowledge.adapters.dsh.mcp','--root',str(root)])
    async with stdio_client(params) as (reader,writer):
        async with ClientSession(reader,writer) as session:
            await session.initialize()
            args={'task':'unrelatedxyz','source_paths':paths}
            response=await session.call_tool('knowledge_context',args)
            assert not response.isError, response
            value=json.loads(response.content[0].text)
            assert {c['id'] for c in value['claims']}=={'synthetic.Consumer','synthetic.Shape'},value
            (root/'Consumer.cs').write_text('public class Changed {}')
            response=await session.call_tool('knowledge_context',args)
            value=json.loads(response.content[0].text)
            assert {c['id'] for c in value['claims']}=={'synthetic.Shape'},value
            assert 'synthetic.Consumer' in {c['id'] for c in value['diagnostics']['filtered']},value
asyncio.run(verify())
`,root,fileURLToPath(new URL('../../../Knowledge/tests/',import.meta.url)),JSON.stringify(referencePaths)],{cwd:root,timeout:60000,stdio:'pipe'})
  })
})

test('named native PTC registry preserves nested guards without exposing private bindings directly',{timeout:60000},async t=>{
  const [{PtcToolRegistry},{default:NodeRuntime},{default:Sandbox},{default:SandboxPolicy}]=await Promise.all([import('@deepseek-ai/dsh-tool-registry-ptc'),import('@deepseek-ai/dsh-ptc-runtime-node'),import('@deepseek-ai/dsh-sandbox-local'),import('@deepseek-ai/dsh-sandbox-policy')])
  const root=realpathSync(mkdtempSync(join(tmpdir(),'dsh-p1-ptc-'))),ctx=new Context()
  t.after(async()=>{try{await ctx.fiber.dispose()}finally{rmSync(root,{recursive:true,force:true})}})
  const harness=await mountRuntime(ctx,root)
  await ctx.plugin(Sandbox,{})
  await ctx.plugin(SandboxPolicy,{mode:'read-only',workspaceRoot:root})
  await ctx.plugin(NodeRuntime,{executionMode:'vm-script',disableNodeApi:true,timeoutMs:10000,maxTimeoutMs:15000})
  ctx.llm.registerAdapter(['script'],new Script([]))
  let calls=0,denied=0
  const registry=new PtcToolRegistry(ctx,{name:'p1_probe_program',config:{maxParallelSubCalls:1,maxSubCallsPerMinute:60}})
  registry.register(defineTool({name:'p1_probe_read',description:'Synthetic read-only binding',parameters:{id:{type:'number',required:true}},output:{schema:{type:'number'},render:(_args,value)=>[{type:'text',text:String(value)}]},async execute(args){calls++;return args.id}}))
  ctx.tools.include(registry)
  ctx.tools.guard(exec=>{if(exec.name==='p1_probe_read'&&exec.arguments.id===3){denied++;return 'qualification denied'}return undefined})
  const agent=await harness.create('p1-probe',{provider:'script',model:'script'},{cwd:root})
  let id=0
  const run=async(name,args)=>(await ctx.tools.execute({agent,signal:AbortSignal.timeout(20000),calls:[{type:'tool-call',id:'p1-'+(++id),name,arguments:JSON.stringify(args)}]})).results[0].result
  assert.equal(ctx.tools.get('p1_probe_read',agent),undefined)
  assert.equal((await run('p1_probe_read',{id:1})).isError,true)
  const result=await run('p1_probe_program',{description:'Qualify scoped read-only bindings',code:'const a=await tools.p1_probe_read({id:1}); const b=await tools.p1_probe_read({id:2}); inspect(a+b); try { await tools.p1_probe_read({id:3}); } catch(e) { inspect("guarded"); }'})
  assert.equal(result.isError,false,JSON.stringify(result))
  assert.equal(calls,2);assert.equal(denied,1)
  assert.match(JSON.stringify(result.content),/guarded/)
  assert.match(JSON.stringify(result.content),/3/)
})
