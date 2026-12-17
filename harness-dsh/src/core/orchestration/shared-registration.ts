import {randomUUID} from 'node:crypto'
import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs'
import {resolve} from 'node:path'
import {safePath} from '../../dotnet/discovery/workspace-paths.ts'
import {solutionRegistrationIssue,registrationProjects,missingSolutionProjects,proposeSolutionRegistration} from '../../dotnet/discovery/shared-solution.ts'
import {literalProjectReferences,projectReferenceIssues} from '../../dotnet/discovery/project-facts.ts'
import {createScaffoldTransaction,expectedScaffoldBytes,writeOwnedExistingFile} from '../workspace/scaffold-transaction.ts'

// Additive solution registration owns its exact byte pre/postimages and
// delegates admission to the same write authorization as the active agent.
export function createSharedRegistration({root,allowedWrite,log}){
  const readShared=path=>{
    if(safePath(root,path)!==path)throw Error('noncanonical shared solution: '+path)
    const file=resolve(root,path),st=lstatSync(file,{bigint:true})
    if(!st.isFile()||st.nlink!==1n||realpathSync.native(file)!==file||st.size>2097152n)throw Error('unsafe shared solution: '+path)
    const bytes=readFileSync(file),after=lstatSync(file,{bigint:true})
    if(BigInt(bytes.length)!==st.size||['dev','ino','mtimeNs','ctimeNs','size','nlink'].some(k=>st[k]!==after[k]))throw Error('shared solution changed during read: '+path)
    new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    return bytes
  }
  const sharedText=path=>new TextDecoder('utf-8',{fatal:true}).decode(readShared(path))
  const checkMembership=(task,role)=>{
    const missing=missingSolutionProjects(task,role,sharedText)
    if(missing.length)throw Error('Complete assigned project registration: '+missing.map(x=>x.project+' -> '+x.solution+' ('+x.reason+')').join('; '))
  }
  const proposedSharedWrite=(a,path,exec)=>{
    a.run.assertShared()
    if(a.sharedPending)throw Error('wait for pending shared solution mutation')
    const bytes=readShared(path)
    if(!a.run.sharedSeals.get(path)?.equals(bytes))throw Error('shared solution differs from the verified preimage')
    const allowed=registrationProjects(a.state.task,a.role).filter(p=>{try{return safePath(root,p)===p&&existsSync(resolve(root,p))&&lstatSync(resolve(root,p)).isFile()}catch{return false}})
    const expected=expectedScaffoldBytes({bytes},{name:exec.name,args:exec.arguments})
    if(!expected.length)throw Error('cannot establish exact proposed shared solution edit; use an exact edit against existing text')
    for(const candidate of expected){const issue=solutionRegistrationIssue(path,bytes.toString('utf8'),candidate.toString('utf8'),allowed);if(issue)throw Error(issue)}
    return {key:exec.token??exec.callId,path,before:bytes,expected}
  }
  const referenceIssues=a=>a.state.task.testFiles.filter(p=>/\.csproj$/i.test(p)).flatMap(p=>{
    if(!existsSync(resolve(root,p)))return []
    const exists=target=>{try{return safePath(root,target)===target&&existsSync(resolve(root,target))&&lstatSync(resolve(root,target)).isFile()}catch{return false}}
    return projectReferenceIssues(p,sharedText(p),exists,a.state.task.codingFiles.filter(x=>/\.csproj$/i.test(x)))
  })
  const autoRegisterShared=(a,agent)=>{
    if(!a.state?.task.sharedFiles?.length||!['scaffold','RED','test and assess coverage'].includes(a.mode))return
    a.run.assertShared()
    for(const {solution,project,reason} of missingSolutionProjects(a.state.task,a.role,sharedText)){
      if(!['project entry missing','project configuration missing'].includes(reason)||!allowedWrite(a,agent,{file_path:resolve(root,solution)},true)||a.sharedPending)continue
      if(!existsSync(resolve(root,project)))continue
      let projectText;try{projectText=readShared(project).toString('utf8')}catch{continue}
      const before=readShared(solution)
      if(!a.run.sharedSeals.get(solution)?.equals(before))throw Error('shared solution registration preimage changed')
      const preferred=literalProjectReferences(project,projectText).map(r=>r.target).filter(p=>a.state.task.codingFiles.includes(p)&&existsSync(resolve(root,p)))
      const next=proposeSolutionRegistration(solution,before.toString('utf8'),project,projectText,randomUUID,preferred,p=>sharedText(p))
      if(!next)continue // ambiguous conventions: retain existing exact-edit route
      const mutation={name:'write',args:{content:next}},after=Buffer.from(next,'utf8')
      const sharedIssue=solutionRegistrationIssue(solution,before.toString('utf8'),next,[project])
      if(sharedIssue)throw Error(sharedIssue)
      const existing=a.mode==='scaffold'?a.run.scaffoldTransactions.get(a.state):null
      if(a.mode==='scaffold'&&!existing)throw Error('automatic scaffold registration requires its active transaction')
      const transaction=existing??createScaffoldTransaction(root,[solution],a.run.lock.assertOwned)
      const key='auto-register:'+randomUUID()
      transaction.begin(solution,key,mutation)
      try{
        writeOwnedExistingFile(root,solution,before,after,a.run.lock.assertOwned)
        if(!readShared(solution).equals(after))throw Error('automatic solution registration postimage mismatch')
        transaction.settle(key,true)
        if(!existing)transaction.commit()
        a.run.sharedSeals.set(solution,after)
        if(a.authorChecks){a.authorChecks.clear();a.authorRevision++}
        log(a.run,{taskId:a.state.task.id,phase:'solution-registration',detail:project+' -> '+solution})
      }catch(error){
        transaction.settle(key,false)
        a.authorFailure='Automatic solution registration failed: '+String(error)
        a.stopFocusedRepair(a.authorFailure)
        throw error
      }
    }
  }
  return {readShared,sharedText,checkMembership,proposedSharedWrite,referenceIssues,autoRegisterShared}
}
