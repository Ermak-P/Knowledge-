import {canonicalJson} from '../../contracts/structured-result.mjs'
export function inspectOpenCodeResult(messages,receipt,allowedTools=['structured_output'],expectedCalls) {
  const blocked=detail=>({stopReason:'error',detail})
  if(!Array.isArray(messages)||!receipt) return blocked('structured result missing')
  const idle=messages.at(-1)
  if(idle?.type!=='idle'||idle.outcome!=='succeeded'||idle.error) return blocked('no authoritative successful idle')
  const users=messages.filter(m=>m?.type==='user')
  if(users.length!==1) return blocked('ambiguous child turn')
  let submissions=0, accepted=false;const completed=[]
  for(const m of messages){
    if(m?.error||m?.type==='compaction'&&m.status==='failed') return blocked('native execution error')
    if(m?.type==='shell') return blocked('unexpected shell execution')
    if(m?.type!=='assistant') continue
    if(m.finish==='length')return {stopReason:'max-tokens',detail:'assistant output-token limit'}
    if(['error','content-filter','unknown'].includes(m.finish)) return blocked('assistant failure: '+m.finish)
    if(!Array.isArray(m.content)) return blocked('missing assistant content')
    for(const part of m.content){
      if(part?.type!=='tool') continue
      if(accepted) return blocked('tool activity after result')
      if(!allowedTools.includes(part.name)) return blocked('unexpected tool in activation')
      if(part.state?.status==='completed')completed.push({name:part.name,input:part.state.input})
      if(part.name==='structured_output'&&part.state?.status==='completed'){
        submissions++
        if(canonicalJson(part.state.input)!==canonicalJson(receipt)) return blocked('result receipt mismatch')
        accepted=true
      }else if(['running','streaming'].includes(part.state?.status)) return blocked('unsettled tool')
    }
  }
  if(!accepted||submissions!==1) return blocked('no unique persisted result receipt')
  if(expectedCalls&&canonicalJson(completed)!==canonicalJson(expectedCalls))return blocked('persisted successful calls do not match guarded execution receipts')
  return {stopReason:'completed',structured:receipt}
}
