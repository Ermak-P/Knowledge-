import type {AgentHandle,EngineeringRuntime,Undo} from '../../contracts/engineering-runtime.ts'
// Own the lifetime of root tool masks and routing registrations.
interface RootRoutingOptions<A extends AgentHandle>{
  runtime:Pick<EngineeringRuntime<A>,'maskTerminal'|'registerRootRouting'|'maskRootTools'|'onSessionEvent'>
  sessionId:(agent:A)=>string
  isRoot:(agent:A)=>boolean
}
export function createRootRouting<A extends AgentHandle>({runtime,sessionId,isRoot}:RootRoutingOptions<A>){
  const hiddenRootAgentTools=new Map<string,Undo>(),terminalRootMasks=new Map<string,Undo>(),rootRoutingSections=new Map<string,Undo>()
  const releaseRootRouting=(sid:string)=>{const undo=rootRoutingSections.get(sid);rootRoutingSections.delete(sid);try{undo?.()}catch{}}
  const releaseTerminalMask=(sid:string)=>{const undo=terminalRootMasks.get(sid);terminalRootMasks.delete(sid);if(typeof undo==='function')try{undo()}catch{}}
  const maskTerminalRoot=(agent:A)=>{const sid=sessionId(agent);releaseTerminalMask(sid);try{const undo=runtime.maskTerminal(agent);if(typeof undo==='function')terminalRootMasks.set(sid,undo)}catch{}}
  runtime.onSessionEvent((session,event)=>{if(event?.type==='turn/end'||event?.type==='turn/start')releaseTerminalMask(String(session.id))})
  const hideRootAgentTools=(agent:A)=>{
    if(!isRoot(agent))return
    const sid=sessionId(agent)
    if(!rootRoutingSections.has(sid))try{const undo=runtime.registerRootRouting(agent);if(undo)rootRoutingSections.set(sid,undo)}catch{}
    if(hiddenRootAgentTools.has(sid))return
    const undo=runtime.maskRootTools(agent)
    if(undo)hiddenRootAgentTools.set(sessionId(agent),undo)
  }
  function releaseSession(sid:string,between:()=>void){
    releaseTerminalMask(sid);releaseRootRouting(sid);between()
    const undo=hiddenRootAgentTools.get(sid);if(typeof undo==='function')try{undo()}catch{}
    hiddenRootAgentTools.delete(sid)
  }
  function dispose(between:()=>void){
    for(const sid of terminalRootMasks.keys())releaseTerminalMask(sid)
    for(const sid of rootRoutingSections.keys())releaseRootRouting(sid)
    between()
    for(const undo of hiddenRootAgentTools.values())if(typeof undo==='function')try{undo()}catch{}
    hiddenRootAgentTools.clear()
  }
  return {hideRootAgentTools,maskTerminalRoot,releaseSession,dispose}
}
