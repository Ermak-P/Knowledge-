import {realpathSync} from 'node:fs'
import rpc from './handoff-rpc.cjs'
import view from './handoff-desktop-model.cjs'
import {handoffJournal} from '../../core/ui/handoff-state.ts'

// Scope to the actual local root session and this plugin location. No model
// tool or caller-supplied filesystem path is accepted.
export function createSnapshotHandler(ctx,root,journal=handoffJournal,canonical=realpathSync.native){
  return async (input,context)=>{
    context.signal.throwIfAborted()
    const id=input?.sessionID
    if(typeof id!=='string'||!id||id.length>200||input.runID!==undefined&&(typeof input.runID!=='string'||input.runID.length>100))throw Error('Invalid handoff snapshot request')
    const info=await ctx.session.get({sessionID:id})
    context.signal.throwIfAborted()
    if(info?.id!==id||info.parentID||info.projectID!==ctx.location.project.id||typeof info.location?.directory!=='string'||canonical(info.location.directory)!==root)throw Error('Handoff snapshot unavailable for this session')
    const runs=journal.snapshot().runs.filter(r=>r.sessionId===id&&r.workspace===root)
    const selected=input.runID?runs.find(r=>r.id===input.runID):runs[0]
    return {json:JSON.stringify({version:1,runs:runs.map(r=>({id:r.id,status:r.status,startedAt:r.startedAt})),run:view.projectRun(selected)})}
  }
}
export async function registerHandoffRpc(ctx,root){
  const {Rpc}=await import('@opencode/plugin/rpc')
  return ctx.rpc.register(rpc.createHandoffRpc(Rpc),{snapshot:createSnapshotHandler(ctx,root)})
}
