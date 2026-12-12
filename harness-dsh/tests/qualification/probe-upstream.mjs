// Read-only compatibility experiment. No installation or production fallback changes.
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertEngineeringSchemas, assertDshSchema } from '../../src/core/orchestration/lifecycle.ts'

function packageVersion(name){
  try{
    let path=dirname(fileURLToPath(import.meta.resolve(name)))
    while(path!==parse(path).root){
      const file=join(path,'package.json')
      if(existsSync(file)){
        const pkg=JSON.parse(readFileSync(file,'utf8'))
        if(pkg.name===name)return pkg.version
      }
      path=dirname(path)
    }
  }catch{}
  return null
}
const packages=['@deepseek-ai/dsh-tools','@deepseek-ai/dsh-subprocess-local','@deepseek-ai/dsh-win32-process','@deepseek-ai/dsh-sandbox-policy','@deepseek-ai/dsh-agent-loop-testkit','@bpc-oss/dsh-evidence','@bpc-oss/dsh-verification','stalegreen']
const features={
  agents:['dsh-agent','dsh-subagent','dsh-session','dsh-session-data','dsh-session-data-persisted'],
  replay:['dsh-agent-loop-testkit','dsh-llm-replay','dsh-llm-mock-server'],
  guard:['dsh-repeat-tool-reminder','dsh-tool-call-timeout-policy'],
  compaction:['dsh-compaction','dsh-compaction-basic','dsh-compaction-tool-result-pruner'],
  resume:['dsh-session-auto-resume','dsh-session-checkpoint-policy','dsh-session-persistence-jsonl'],
  lsp:['dsh-lsp','dsh-lsp-stdio','dsh-tool-lsp'],
  ptc:['dsh-ptc-runtime','dsh-ptc-runtime-node','dsh-tool-registry-ptc'],
  jobs:['dsh-jobs','dsh-jobs-local','dsh-subprocess','dsh-subprocess-local'],
  sessionQuery:['dsh-session-query','dsh-session-query-sqlite'],
  timeline:['dsh-timeline'],
  stats:['dsh-session-stats','dsh-session-telemetry-otel'],
  spill:['dsh-spill','dsh-spill-local','dsh-spill-policy','dsh-output-retention'],
  presets:['dsh-agent-preset-registry','dsh-system-prompt'],
  sdk:['dsh-sdk-app','dsh-sdk-preset','dsh-sdk-client']
}
const featureVersions=Object.fromEntries(Object.entries(features).map(([key,names])=>[key,{
  status:'unverified',versions:Object.fromEntries(names.map(name=>[name,packageVersion('@deepseek-ai/'+name)]))
}]))
const report={node:process.version,platform:process.platform,arch:process.arch,versions:Object.fromEntries(packages.map(name=>[name,packageVersion(name)])),features:featureVersions,schema:{status:'unverified'},win32:{status:'unverified'}}
try{
  // Exercise the real installed package, not an imitation of the public API.
  const tools=await import('@deepseek-ai/dsh-tools')
  if(typeof tools.assertSupportedJsonSchema!=='function')throw Error('DSH 0.3 native schema validator unavailable')
  assertEngineeringSchemas(tools.assertSupportedJsonSchema)
  const fixtures=[
    [{type:'object',properties:{x:{type:'string'}},required:['x'],additionalProperties:false},true],
    [{type:'object',properties:{x:{type:'integer',minimum:1}},required:['x']},false],
    [{type:'object',patternProperties:{'.*':{type:'string'}}},false]
  ]
  const outcomes=fixtures.map(([schema,expected])=>{
    const accepts=fn=>{try{fn(schema);return true}catch{return false}}
    return {expected,native:accepts(tools.assertSupportedJsonSchema),fallback:accepts(assertDshSchema)}
  })
  if(outcomes.some(x=>x.native!==x.expected||x.fallback!==x.expected))throw Error('native/local schema preflight parity failed')
  report.schema={status:'passed-public-export',fixtures:outcomes}
}catch(error){
  report.schema={status:'failed',reason:String(error)}
  process.exitCode=1
}
if(process.platform==='win32'&&process.arch==='x64'){
  try{
    const win32=await import('@deepseek-ai/dsh-win32-process')
    const exports=Object.fromEntries(['spawnCurrentTokenJobProcess','pollProcessExit','isJobEmpty'].map(k=>[k,typeof win32[k]==='function']))
    report.win32={status:Object.values(exports).every(Boolean)?'exports-present-not-qualified':'unverified',exports,reason:'Export availability is not process cleanup or restricted-token parity'}
  }catch(error){report.win32={status:'unverified',reason:String(error).slice(0,1000)}}
}else report.win32.reason='Windows x64 execution required'
console.log(JSON.stringify(report,null,2))
