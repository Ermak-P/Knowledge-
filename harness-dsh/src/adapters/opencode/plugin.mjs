import { mountEngineeringCore } from '../../core/engineering.ts'
import { createTrxParser, projectRoot } from '../../dotnet.ts'
import { assertStructuredSchema } from '../../contracts/structured-result.mjs'
import { createOpenCodeEngineeringRuntime } from './engineering-runtime.mjs'

// V2 Promise plugin. No DSH service or SDK is loaded.
export default {
  id:'harness-opencode',
  async setup(ctx){
    const config={...ctx.options}
    if(!config.workspace)throw Error('harness-opencode requires an explicit workspace')
    config.workspace=projectRoot(config.workspace)
    const [v,e,s,xml]=await Promise.all([import('@bpc-oss/dsh-verification'),import('@bpc-oss/dsh-evidence'),import('stalegreen'),import('fast-xml-parser')])
    const runtime=createOpenCodeEngineeringRuntime(ctx,config)
    mountEngineeringCore(runtime,config,{v,e,s,schemaValidator:assertStructuredSchema},createTrxParser(xml))
    return await runtime.install()
  }
}
