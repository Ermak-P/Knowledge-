import {createHash} from 'node:crypto'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {publishSingleTestFile} from '../../src/test-publication.ts'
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
const helper={assembly,probe,assertUnchanged(){}}
const result=await publishSingleTestFile({
  workspace,staging,path,authorizedPaths:[path],expectedHash:sha('original'),candidateHash:sha('corrected'),
  expectedWorkspace:fresh().tree,journalParent,proofId:sha(phase),assertOwned(){},fresh,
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
