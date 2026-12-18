import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {createCheckReceipt} from '../../contracts/execution-contract.ts'
import {createScaffoldTransaction} from '../workspace/scaffold-transaction.ts'
import {hashFiles,gitFiles,gitContainsPath,isControlFile,isTestPath,scopedCompileRepair} from '../../dotnet/index.ts'
import {newPublicClassIssues,publicApiFacts} from '../../dotnet/compiler/compile-routing.ts'
import {missingSolutionProjects} from '../../dotnet/discovery/shared-solution.ts'
import {missingScaffoldPaths,missingScaffoldTypeRoute,plannedScaffoldClassIssue} from './pre-red-coordination.ts'
import {diagnostic} from './host-protocol.ts'

// Own the scaffold transaction, scope, compilation receipts and rollback.
export function createScaffoldHost({root,lock,run,tdd,readReviewSource,sharedText,checkMembership,controlledCheck,parent,log}){
  const scaffold={
    beginScaffold(state,paths){
      lock.assertOwned()
      if(run.scaffoldTransactions.has(state))throw Error('scaffold transaction already active')
      run.scaffoldTransactions.set(state,createScaffoldTransaction(root,paths,lock.assertOwned))
    },
    commitScaffold(state){
      run.scaffoldTransactions.get(state)?.commit()
      run.scaffoldTransactions.delete(state)
    },
    async rollbackScaffold(state){
      const tx=run.scaffoldTransactions.get(state)
      if(!tx)return undefined
      await Promise.allSettled([...run.checks])
      if(run.teardownFailed)return {status:'unavailable',reason:'native process or agent cleanup unconfirmed'}
      lock.assertOwned()
      const result=tx.rollback()
      run.scaffoldTransactions.delete(state)
      run.scaffoldReceipts?.clear();run.checkReceipts.delete(state)
      log(run,{taskId:state.task.id,phase:'scaffold-rollback',detail:JSON.stringify(result)})
      return result
    },
    scaffoldRepairDigest(_state,paths){return hashFiles(root,paths)},
    // With explicit requirement contracts, prose-derived lexical hints
    // cannot block a plan or authorize widening an API.
    scaffoldApiIssues:state=>[...tdd.productionQualityIssues(state),...state.task.codingFiles.filter(p=>run.classVisibilityBaseline?.has(p)).flatMap(p=>{try{return newPublicClassIssues(p,readReviewSource(p),run.classVisibilityBaseline.get(p))}catch{return []}})],
    scaffoldStubIssues(state,paths){
      const missing=(state.newScaffoldPaths??[]).filter(p=>paths.includes(p)&&!existsSync(resolve(root,p))).map(path=>({path,kind:'missing-scaffold-file',reason:'Assigned new scaffold source was not created',repairable:/\.cs$/i.test(path)}))
      const types=(state.newScaffoldPaths??[]).filter(p=>paths.includes(p)&&/\.cs$/i.test(p)&&existsSync(resolve(root,p))).flatMap(path=>{const issue=plannedScaffoldClassIssue(state.task,path,publicApiFacts(path,readReviewSource(path)));return issue?[issue]:[]})
      return [...missing,...types,...tdd.scaffoldStubIssues(state,paths)]
    },
    missingScaffoldRoute(state,errors){return missingScaffoldTypeRoute(state.task,errors,(path,line)=>{try{return readReviewSource(path).split(/\r?\n/)[line-1]}catch{return ''}},path=>!existsSync(resolve(root,path))&&!gitContainsPath(root,path))},
    async repairMissingScaffold(state,base,route,action,checkSignal){
      const verified=scaffold.missingScaffoldRoute(state,route.errors)
      if(!verified||JSON.stringify(verified.paths)!==JSON.stringify(route.paths))throw Error('Missing scaffold compiler route no longer established')
      const result=await tdd.repairMissingScaffold(state,base,route,async()=>{
        state.newScaffoldPaths=[...new Set([...(state.newScaffoldPaths??[]),...route.paths])]
        await scaffold.beginScaffold(state,route.paths)
        await action()
        const built=await scaffold.scaffoldCheck(state,route.paths,checkSignal)
        if(built.outcome!=='pass')throw Error('Missing scaffold repair build failed: '+built.summary)
        const issues=[...scaffold.scaffoldApiIssues(state),...scaffold.scaffoldStubIssues(state,route.paths)]
        if(issues.length)throw Error('Missing scaffold repair API invalid: '+JSON.stringify(issues))
        const green=await scaffold.scaffoldGreen(state,checkSignal)
        if(green.status!=='pass')throw Error(green.reason)
      },checkSignal)
      await scaffold.commitScaffold(state)
      return result
    },
    scaffoldPaths(state){
      const task=state.task
      if(!task.tdd)return []
      let indexed
      const missing=missingScaffoldPaths(task,p=>existsSync(resolve(root,p)),p=>(indexed??=new Set(gitFiles(root,task.codingFiles))).has(p))
      const registrations=[...new Set(missingSolutionProjects(task,'coding',sharedText).map(row=>row.solution))]
      state.newScaffoldPaths=missing
      return [...new Set([...task.codingFiles.filter(p=>isControlFile(p)),...missing,...registrations])]
    },
    async scaffoldGreen(state,checkSignal){
      const result=await tdd.scaffoldGreen(state,checkSignal)
      if(result.status!=='pass'){
        state.lastScaffoldFailure={...result.diagnostic,source:'Scaffold',classifier:result.diagnostic?.classifier??'infra_failure',outcome:result.status==='fail'?'fail':'unverified',summary:result.reason}
        log(run,{taskId:state.task.id,phase:'scaffold-green-failure',detail:JSON.stringify(state.lastScaffoldFailure)})
      }else state.lastScaffoldFailure=undefined
      return result
    },
    async scaffoldCheck(state,paths,checkSignal){
      run.assertShared();checkMembership(state.task,'coding')
      // Build new production projects before spending LLM time on tests.
      const targets=[...new Set(paths.filter(p=>/\.csproj$/i.test(p)&&!isTestPath(p,run.testProjects)))]
      if(!targets.length)targets.push(...state.task.criteria.filter(c=>c.kind==='build'&&/\.csproj$/i.test(c.target)&&!isTestPath(c.target,run.testProjects)).map(c=>c.target))
      for(const target of targets){
        const criterion={id:'scaffold-build',kind:'build',target,scaffoldDiagnostics:true}
        const receipts=run.scaffoldReceipts??=new Map()
        const key=state.task.id+'\0'+target
        const result=await controlledCheck(run,parent,state,criterion,checkSignal,receipts.get(key))
        const cached=createCheckReceipt(criterion,result)
        if(cached)receipts.set(key,cached)
        else receipts.delete(key)
        log(run,{taskId:state.task.id,phase:'scaffold-build-result',detail:JSON.stringify(diagnostic(result))})
        if(result.outcome!=='pass'){
          const classifier=result.sdkDiagnostics?.some(row=>/^CS\d+$/.test(row.code))&&!result.sdkDiagnostics.some(row=>!/^CS\d+$/.test(row.code))?'compile_failure':result.outcome==='unverified'?'infra_failure':'build_failure'
          state.lastScaffoldFailure={source:'Scaffold',classifier,outcome:result.outcome,summary:(result.sdkDiagnostics?.length?result.sdkDiagnostics.map(row=>row.message).join('\n').slice(0,3000)+(result.outcome==='unverified'?'\nEvidence unavailable: '+result.summary:''):result.summary),sdkDiagnostics:result.sdkDiagnostics??[],buildDiagnosis:result.buildDiagnosis,compileErrors:result.compileErrors??[]}
          return {...result,compileErrors:scopedCompileRepair(result.compileErrors,paths)}
        }
      }
      state.lastScaffoldFailure=undefined
      return {outcome:'pass'}
    },
  }
  return {...scaffold,apiContractIssues:scaffold.scaffoldApiIssues}
}
