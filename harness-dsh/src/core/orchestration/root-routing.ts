// Own the lifetime of root tool masks and routing registrations.
export function createRootRouting({runtime,sessionId,isRoot}){
  const hiddenRootAgentTools=new Map(),terminalRootMasks=new Map(),rootRoutingSections=new Map()
  const releaseRootRouting=sid=>{const undo=rootRoutingSections.get(sid);rootRoutingSections.delete(sid);try{undo?.()}catch{}}
  const releaseTerminalMask=sid=>{const undo=terminalRootMasks.get(sid);terminalRootMasks.delete(sid);if(typeof undo==='function')try{undo()}catch{}}
  const maskTerminalRoot=agent=>{const sid=sessionId(agent);releaseTerminalMask(sid);try{const undo=runtime.maskTerminal(agent);if(typeof undo==='function')terminalRootMasks.set(sid,undo)}catch{}}
  runtime.onSessionEvent((session,event)=>{if(event?.type==='turn/end'||event?.type==='turn/start')releaseTerminalMask(String(session.id))})
  const hideRootAgentTools=agent=>{
    if(!isRoot(agent))return
    const sid=sessionId(agent)
    if(!rootRoutingSections.has(sid))try{const undo=runtime.registerRootRouting(agent);if(undo)rootRoutingSections.set(sid,undo)}catch{}
    if(hiddenRootAgentTools.has(sid))return
    const undo=runtime.maskRootTools(agent)
    if(undo)hiddenRootAgentTools.set(sessionId(agent),undo)
  }
  function releaseSession(sid,between){
    releaseTerminalMask(sid);releaseRootRouting(sid);between()
    const undo=hiddenRootAgentTools.get(sid);if(typeof undo==='function')try{undo()}catch{}
    hiddenRootAgentTools.delete(sid)
  }
  function dispose(between){
    for(const sid of terminalRootMasks.keys())releaseTerminalMask(sid)
    for(const sid of rootRoutingSections.keys())releaseRootRouting(sid)
    between()
    for(const undo of hiddenRootAgentTools.values())if(typeof undo==='function')try{undo()}catch{}
    hiddenRootAgentTools.clear()
  }
  return {hideRootAgentTools,maskTerminalRoot,releaseSession,dispose}
}
