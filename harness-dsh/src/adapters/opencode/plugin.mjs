import { realpathSync } from 'node:fs'
import { registerHandoffRpc } from './handoff-rpc-server.mjs'
import { mountEngineeringCore } from '../../core/orchestration/mount-engineering.ts'
import { createTrxParser, projectRoot } from '../../dotnet/index.ts'
import { assertStructuredSchema } from '../../contracts/structured-result.mjs'
import { createOpenCodeEngineeringRuntime } from './engineering-runtime.mjs'

// V2 Promise plugin. No DSH service or SDK is loaded.
export default {
  id:'harness-opencode',
  async setup(ctx){
    const config={...ctx.options}
    if(!config.workspace)throw Error('harness-opencode requires an explicit workspace')
    config.workspace=projectRoot(config.workspace)
    // Desktop discovers GUI from its own globally configured background
    // server. Other locations must load the package successfully without
    // mounting engineering tools or granting any workspace authority.
    if(realpathSync.native(ctx.location.directory)!==config.workspace)return ()=>{}
    const [v,e,s,xml]=await Promise.all([import('../../core/evidence/portable-verification.mjs'),import('@bpc-oss/dsh-evidence'),import('stalegreen'),import('fast-xml-parser')])
    const runtime=createOpenCodeEngineeringRuntime(ctx,config)
    mountEngineeringCore(runtime,config,{v,e,s,schemaValidator:assertStructuredSchema},createTrxParser(xml))
    const dispose=await runtime.install()
    let rpc
    try{rpc=await registerHandoffRpc(ctx,config.workspace)}catch(error){console.warn('[harness-opencode] Desktop handoff RPC unavailable: '+String(error).slice(0,500))}
    return async()=>{try{await rpc?.dispose()}finally{await dispose()}}
  }
}
