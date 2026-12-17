import { realpathSync, lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import { safePath, isControlFile, isTestPath } from '../../dotnet/index.ts'
import { registrationProjects } from '../../dotnet/discovery/shared-solution.ts'
import { readOnlyRole, testingScopeReady, refactorWriteAuthorized, frozenRegistrationInput, frozenTestPath, frozenTestEvidence } from '../orchestration/role-policy.ts'

// Common write authorization. The host still owns the native tool gate and mutation transaction.
export function authorizeWorkspaceWrite(root,a,cwd,args,hostRegistration=false){
    if(!a.state||readOnlyRole(a.role,a.mode)||a.run.teardownFailed||a.run.signal.aborted||a.attemptSignal.aborted||!['coding','testing','refactoring'].includes(a.role)||!args||typeof args.file_path!=='string'||args.sandbox_permissions!==undefined)return false
    if(a.role==='testing'&&(frozenTestEvidence(a.state)||a.state.architecturePending||a.registeringTesting||!testingScopeReady(a))||a.greenCheckRunning||a.greenCheckFailed)return false
    a.run.lock.assertOwned()
    const path=safePath(root,resolve(realpathSync.native(cwd()),args.file_path))
    if(a.role==='testing'&&a.state.testingRepair&&!a.state.testingRepair.paths.includes(path))return false
    if(a.role==='refactoring'&&(!refactorWriteAuthorized(a,path)||isControlFile(path)||isTestPath(path,a.run.testProjects)||a.state.task.sharedFiles?.includes(path)))return false
    const states=[...a.run.book.tasks.values()]
    const additive=hostRegistration&&a.run.additiveSolutions?.has(path)&&a.state.task.sharedFiles?.includes(path)&&!frozenRegistrationInput(states,path)
    // An independently reviewed regression may append cases to its own test
    // source even when another task's evaluated project includes that source.
    // Never unfreeze another task's owned test, shared file, or compiler seal.
    const samePath=p=>process.platform==='win32'?p.toLowerCase()===path.toLowerCase():p===path
    const regression=a.role==='testing'&&a.mode==='RED-repair'&&a.state.testingRepair?.regression&&a.state.testingRepair.originalSources?.some(r=>r.path===path)&&/\.cs$/i.test(path)&&!isControlFile(path)&&!states.some(s=>s!==a.state&&frozenTestEvidence(s)&&([...s.task.testFiles,...(s.task.sharedFiles??[])].some(samePath)||frozenTestEvidence(s).semanticCompilation?.compilerProvenance&&(frozenTestEvidence(s).testProject?.inputs??[]).some(samePath)))
    if(!additive&&!regression&&(frozenTestPath(states,path)||isControlFile(path)&&states.some(s=>frozenTestEvidence(s))))return false
    if(a.state.task.sharedFiles?.includes(path)){
      if(!a.run.approvedControls.has(path)||a.role==='coding'&&a.state.task.tdd&&a.mode!=='scaffold'||a.role==='testing'&&!['RED','test and assess coverage'].includes(a.mode)||a.writablePaths&&!a.writablePaths.includes(path))return false
      return registrationProjects(a.state.task,a.role).length>0
    }
    const paths=a.writablePaths??(a.role==='coding'?a.state.task.codingFiles:a.role==='testing'?a.state.task.testFiles:[])
    if(isControlFile(path)&&!a.run.approvedControls.has(path))return false
    if(!paths.includes(path)||(a.role==='testing')!==isTestPath(path,a.run.testProjects))return false
    if(a.mode==='scaffold'&&a.scaffoldRepairPaths&&!a.scaffoldRepairPaths.has(path))return false
    // An assigned spelling can still alias an existing frozen or external file.
    const file=resolve(root,path)
    try{
      const stat=lstatSync(file)
      return stat.isFile()&&stat.nlink===1&&realpathSync.native(file)===file
    }catch(error){if(error.code==='ENOENT')return a.role!=='refactoring';throw error}
  }
