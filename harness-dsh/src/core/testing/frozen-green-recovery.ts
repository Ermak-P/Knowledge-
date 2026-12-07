// Production has no qualified isolated publication adapter. A diagnostic
// proposal is not permission to change frozen tests or accept a replacement RED.
export async function blockFrozenGreenFailure({host,state:s,green:g,evidence,reviewed,signal,progress,check,child}){
  const d=reviewed.structured
  if(d.classification!=='test-defect')throw Error('frozen test recovery requires independently diagnosed test defect')
    const checkpoint=s.red.checkpoint
    const unavailable=checkpoint?.replayEligible===true?'no qualified isolated execution and publication adapter':'no executable RED checkpoint'+(checkpoint?.reason?' ('+checkpoint.reason+')':'')
    let proposal=''
    if(host.prepareFrozenTestProposal){
      progress('frozen-test-proposal',s.task,'Preparing a diagnostic source proposal outside the workspace')
      try{
        const proposed=await host.prepareFrozenTestProposal(s,g,evidence,reviewed,(extra,schema)=>child('testing',s,extra,schema),signal)
        check()
        if(proposed?.status!=='unverified-proposal'||typeof proposed.directory!=='string'||!proposed.directory||typeof proposed.proposalId!=='string')throw Error('frozen test proposal was not persisted')
        s.lastGreenFailure={...s.lastGreenFailure,testRepairProposal:{status:proposed.status,proposalId:proposed.proposalId,directory:proposed.directory,path:proposed.path}}
        proposal='; unverified repair proposal saved at '+proposed.directory
      }catch(error){check();proposal='; proposal unavailable: '+String(error).slice(0,1000)}
      if(!host.checkTdd(s,s.red))throw Error('frozen tests changed during proposal')
    }
    throw Error('GREEN test-defect: controlled test repair unavailable: '+unavailable+proposal+'; trusted GREEN: '+g.reason+'; independent interpretation: '+d.detail)

}
