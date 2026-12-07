import {createHash} from 'node:crypto'
import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {publishSingleTestFile} from '../../src/core/testing/test-publication.ts'
import {openTddStore} from '../../src/core/testing/tdd-checkpoint-store.ts'
import {mintDefectProof} from '../../src/core/testing/systematic-tdd-policy.ts'
import {runQualificationProcess} from '../../scripts/qualification-process.mjs'
import {nativePublishArgs} from './native-tasks.ts'

const [phase,workspace,staging,journalParent,ready,assembly,probe]=process.argv.slice(2)
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const path='Test.cs'
const readyForCrash=async()=>{
  writeFileSync(ready,'ready',{flag:'wx',flush:true})
  await new Promise(()=>setInterval(()=>{},1000))
}
const fresh=(ignore=[])=>({available:true,tree:sha(JSON.stringify(readdirSync(workspace).sort()
  .filter(name=>!ignore.includes('./'+name)).map(name=>[name,sha(readFileSync(join(workspace,name)))])))})
const store=openTddStore(dirname(journalParent),()=>{})
const commandHash=sha('dotnet-test-fixture'),runId='interrupted-'+phase,taskId='contract'
const checkpoint=store.capture({workspace,runId,taskId,closure:{qualified:true,identity:sha('authored fixture')},
  paths:['Extra.cs',path],externalInputs:[],commandHash,fresh})
if(phase==='before-reservation')await readyForCrash()
const live={runId,taskId,testContractId:'test-contract',checkpointId:checkpoint.checkpointId,checkpointHash:checkpoint.checkpointHash,
  frozenTestHash:sha('original'),commandHash,workspaceFingerprint:fresh().tree,verifierIdentity:'fixture-verifier',
  testingIdentity:'fixture-testing',codingIdentity:'fixture-coding',independentVerifier:true,criterionIds:['test'],
  failedIdentities:['fixture-test'],testPaths:[path],productionPaths:['Extra.cs'],evidenceArtifacts:[{id:'fixture',sha256:sha('actual fixture')}]}
const proof=mintDefectProof(live,{evidenceType:'requirement-contradiction',criterionIds:live.criterionIds,
  testIdentities:live.failedIdentities,authorizedPaths:[path],justification:'authored fixture'}, {proofId:phase,now:100,ttlMs:1000},sha)
store.reserve({proof,live,now:200,defectSignature:sha(phase)})
if(phase==='after-reservation')await readyForCrash()
if(phase==='during-materialization'){
  const stop=new Int32Array(new SharedArrayBuffer(4))
  store.materialize({workspace,stagingParent:staging,checkpointHash:checkpoint.checkpointHash,verifyExternal:()=>true,
    signal:{get aborted(){
      const partial=readdirSync(staging).find(name=>name.startsWith('harness-red-'))
      if(partial&&existsSync(join(staging,partial,'Extra.cs'))){
        writeFileSync(ready,'ready',{flag:'wx',flush:true})
        Atomics.wait(stop,0,0)
      }
      return false
    }}})
}else{
  const helper={assembly,probe,assertUnchanged(){}}
  const result=await publishSingleTestFile({
    workspace,staging,path,authorizedPaths:[path],expectedHash:sha('original'),candidateHash:sha('corrected'),
    expectedWorkspace:live.workspaceFingerprint,journalParent,proofId:sha(proof.proofId),assertOwned(){},fresh,
    compare:(a,b)=>a.tree===b.tree?'same':'different',
    async invalidate(){
      if(phase==='after-intent')await readyForCrash()
      return true
    },
    async replace(args){
      const native=runQualificationProcess('dotnet',nativePublishArgs(helper,args),{
        cwd:workspace,encoding:'utf8',timeout:30000,maxBuffer:1024*1024,windowsHide:true
      })
      if(native.error||native.status!==0||!native.stdout.includes('HARNESS_REPLACED_AND_BACKED_UP')){
        throw Error((native.cleanupUnverified?'cleanup unconfirmed; ':'')+String(native.error??native.stdout+' '+native.stderr))
      }
      if(phase==='after-replacement')await readyForCrash()
      return {verified:true}
    },
    async verifyPublished(){return readFileSync(join(workspace,path),'utf8')==='corrected'}
  })
  if(phase==='after-receipt'&&result.committed)await readyForCrash()
}
