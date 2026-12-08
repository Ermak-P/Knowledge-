import {createHash} from 'node:crypto'
import {prepareFrozenTestProposal} from './repair-proposal.ts'
import {diagnosedRepairPaths} from './repair-scope.ts'
import {verifyObservedInputs} from '../../dotnet/compiler/observed-input-seal.ts'
import {fingerprintedWorkspacePaths,gitFiles} from '../../dotnet/index.ts'

// Keep optional checkpoint and proposal capabilities out of the composition module.
export function createCheckpointHost({config,tddStore,root,run,fresh,s,tdd,lock,progress,log}){
  return {
    ...(config.experimentalFrozenTestProposal===true?{prepareFrozenTestProposal(state,green,evidence,review,propose,checkSignal){
      if(diagnosedRepairPaths(state,run.book.tasks.values(),review).length!==1)throw Error('proposal requires one independently diagnosed test source outside every other frozen contract')
      return prepareFrozenTestProposal({store:tddStore,workspace:root,runId:run.id,state,green,evidence,review,testProjects:run.testProjects,fresh,compare:s.compareFingerprints,checkTdd:tdd.checkTdd,assertOwned:lock.assertOwned,signal:checkSignal,propose,compact:true,allowObserved:true})
    }}:{}),
    ...(tddStore?{captureCheckpoint(state,red,checkSignal){
      progress({phase:'tdd-checkpoint',taskId:state.task.id,detail:'Persist observed repository inputs before Coding'})
      try{
        if(checkSignal.aborted||s.compareFingerprints(red.workspaceFingerprint,fresh())!=='same')throw Error('RED workspace changed before checkpoint')
        const graph=red.semanticCompilation?.evaluatedGraph
        const compiler=red.semanticCompilation?.compilerProvenance
        const observedInputs=red.semanticCompilation?.observedInputs
        if(observedInputs)verifyObservedInputs(root,observedInputs)
        const inputs=observedInputs?.entries??graph?.entries??[]
        const observedWorkspacePaths=inputs.filter(e=>e.id.startsWith('workspace:')).map(e=>e.id.slice('workspace:'.length))
        const sealedPaths=fingerprintedWorkspacePaths(red.workspaceFingerprint)??gitFiles(root)
        const paths=[...new Set([...sealedPaths,...state.task.codingFiles,...state.task.testFiles,...(state.task.sharedFiles??[]),...(red.testProject?.inputs??[]),...observedWorkspacePaths])].sort()
        const identity=createHash('sha256').update(JSON.stringify([state.task.id,paths,red.commandHash,compiler?.identity??graph?.identity??null])).digest('hex')
        const externalInputs=inputs.filter(e=>e.id.startsWith('external:')).map(e=>({id:e.id,sha256:e.sha256}))
        const captured=tddStore.capture({workspace:root,runId:run.id,taskId:state.task.id,closure:{qualified:false,identity},observedOnly:true,paths,externalInputs,commandHash:red.commandHash,fresh:()=>{
          const fp=fresh()
          if(s.compareFingerprints(red.workspaceFingerprint,fp)!=='same')throw Error('RED workspace changed during checkpoint')
          return fp
        },signal:checkSignal})
        if(observedInputs)verifyObservedInputs(root,observedInputs)
        const result={status:'observed',checkpointHash:captured.checkpointHash,replayEligible:false,reason:compiler?compiler.reason:graph?'repository inputs and evaluated MSBuild graph persisted; resolved compiler/runtime closure not qualified':'repository inputs persisted; full evaluated MSBuild dependency closure not qualified'}
        log(run,{phase:'tdd-checkpoint',taskId:state.task.id,detail:JSON.stringify(result)})
        return result
      }catch(error){
        if(checkSignal.aborted)throw error
        const result={status:'unavailable',replayEligible:false,reason:String(error).slice(0,1200)}
        log(run,{phase:'tdd-checkpoint',taskId:state.task.id,detail:JSON.stringify(result)})
        return result
      }
    }}:{}),
  }
}
