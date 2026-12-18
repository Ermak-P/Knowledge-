import {randomUUID} from 'node:crypto'
import {existsSync} from 'node:fs'
import {resolve} from 'node:path'
import {applyKnownProjectFacts,existingTestFactTargets} from '../../dotnet/discovery/project-facts.ts'
import {controlFiles,plannedTestProjects,hashFiles,productionProjectsForTask,safePath,gitContainsPath,validateTaskPaths} from '../../dotnet/index.ts'
import {planApprovalResponse} from '../planning/planning-boundary.ts'
import {validateFormalPlan,deduplicateIdenticalTasks} from '../planning/plan-validator.ts'
import {validateArchitecture,materializeExecutionTask,provisionalProductionTask,needsTestingScope} from '../planning/architecture-plan.ts'
import {automaticTestingProposal,conflictScope} from './pre-red-coordination.ts'
import {planAuditScope,replanArchitectureIssue} from '../planning/requirement-trace.ts'
import {frozenTestPath,frozenTestEvidence} from './role-policy.ts'

// Own the approved architecture and the materialization of execution contracts.
export function createExecutionPlanHost({run,signal,pendingPlans,sid,request,basis,requireApproval,approved,approval,lock,fresh,assertUnchanged,reconcilePlanWorkspace=async(run,before,after,boundary,scope)=>{assertUnchanged(run,before,after,boundary,scope);return after},log,resumed,pending,root,baseline,readShared,readReviewSource,existingTestHints,extensionFindings,qualifyExecutionContracts,refreshTestSourceInventory,checkFrozenTdd}){
  const planHost={
    preparePlan:raw=>applyKnownProjectFacts(raw,run.discoveredFacts),
    validateDraft(raw){return run.validateArchitecture(raw,true)},
    validateExecutionContracts:qualifyExecutionContracts,
    planAuditContext:plan=>{
      const context=planAuditScope(plan,existingTestHints,path=>existsSync(resolve(root,path)))
      return run.replan?{...context,requiredPlanReads:[...new Set([...(context.requiredPlanReads??[]),...run.replan.requiredPlanReads])]}:context
    },
    async prepareReplan(previous,acceptedCount,state,conflict){
      await Promise.allSettled([...run.checks]);await run.book.drain();lock.assertOwned();signal.throwIfAborted()
      if(run.teardownFailed||run.replan||run.replanUsed||frozenTestEvidence(state)||!conflict.fingerprint?.available||!conflict.fingerprint.tree)throw Error('Automatic replanning unavailable: unsettled or already frozen execution')
      const states=[...run.book.tasks.values()],prefix=states.slice(0,acceptedCount),suffix=states.slice(acceptedCount)
      const testFiles=state.task.testFiles.filter(p=>existsSync(resolve(root,p)))
      if(suffix[0]!==state||prefix.some(s=>!s.lastAcceptedSnapshot?.available||s.task.tdd&&(!frozenTestEvidence(s)||!s.greenPassed||!checkFrozenTdd(s,frozenTestEvidence(s),testFiles)))||suffix.some(s=>frozenTestEvidence(s)||run.scaffoldTransactions.has(s)||run.codingTransactions.has(s)))throw Error('Automatic replanning cannot preserve accepted work or outstanding transactions')
      const snapshot=fresh()
      assertUnchanged(run,conflict.fingerprint,snapshot,'automatic replanning from trusted failing baseline')
      run.assertShared()
      const requiredPlanReads=[...new Set([conflict.path,...testFiles.filter(p=>/\.cs$/i.test(p))])]
      run.replan={previous,acceptedCount,conflict,testFiles,requiredPlanReads}
      run.replanUsed=true
      // Old discovery observations describe a pre-implementation workspace.
      // Do not reuse them or stale evaluated facts as current evidence.
      run.discoverySnapshot=snapshot;run.planningSnapshot=snapshot;run.planningReads=[];run.planningReferences=[];run.planningWorkspaceQueries=[];run.auditedWorkspaceQueries=[];run.discoveredFacts=[]
      refreshTestSourceInventory?.()
      return {acceptedArchitecture:previous.slice(0,acceptedCount),remainingArchitecture:previous.slice(acceptedCount),conflict:{path:conflict.path,testName:conflict.testName,testPath:conflict.testPath,laterTaskId:conflict.laterTaskId,testTarget:conflict.testTarget,reason:conflict.reason},existingTestFiles:testFiles,requiredPlanReads,instruction:'Submit ONLY the replacement unfinished tasks to harness_validate_plan. Harness prepends the immutable accepted prefix. Preserve the union of production, test-root and shared scopes, all requirement expectations and the failing test project; group the inseparable behavior into its first replacement task. Do not edit files.'}
    },
    async acceptReplan(plan,snapshot){
      lock.assertOwned();signal.throwIfAborted()
      const replan=run.replan
      if(!replan)throw Error('No active automatic replanning transaction')
      const issue=replanArchitectureIssue(replan.previous,plan,replan.acceptedCount,replan.conflict)
      if(issue)throw Error(issue)
      assertUnchanged(run,replan.conflict.fingerprint,snapshot,'replanned architecture must retain the trusted failing baseline')
      assertUnchanged(run,snapshot,fresh(),'replanned architecture after independent review')
      run.assertShared()
      for(const s of [...run.book.tasks.values()].slice(0,replan.acceptedCount))if(frozenTestEvidence(s)&&!checkFrozenTdd(s,frozenTestEvidence(s),replan.testFiles))throw Error('Accepted frozen TDD inputs changed during replanning')
      run.approvedArchitectureSnapshot=snapshot
      run.replanTestScope={taskId:plan[replan.acceptedCount].id,target:replan.conflict.testTarget,files:replan.testFiles}
      const replacement=await planHost.beginArchitectureExecution(plan,replan.acceptedCount)
      run.replan=undefined
      return replacement
    },
    ...(resumed?.planConflict?{priorPlanConflict:resumed.planConflict}:{}),
    async planningDecision(raw,plan,plannedFingerprint){
      if(signal.aborted)throw Error('cancelled')
      const questions=raw.questions??[]
      if(questions.length){
        const token=randomUUID()
        pendingPlans.set(sid,{kind:'clarification',request,basis,token,requireApproval,questions,recovery:run.recovery})
        return {status:'awaiting_clarification',questions,answerCommand:'ANSWER '+token+' <answers>',cancelCommand:'CANCEL '+token}
      }
      if(approved)return null
      const protectedFiles=controlFiles(plan)
      if(approval!=='auto'&&(requireApproval||protectedFiles.length)){
        const token=randomUUID(),snapshot=plannedFingerprint // Revalidate on approval, before any execution.
        if(!snapshot?.available||!snapshot.tree)throw Error('cannot establish proposed plan freshness')
        pendingPlans.set(sid,{kind:'approval',request,basis,plan,token,snapshot,workspaceQueries:run.auditedWorkspaceQueries,discoveredFacts:[...run.discoveredFacts],requireApproval:true,controlFiles:protectedFiles,recovery:run.recovery})
        return planApprovalResponse(pendingPlans.get(sid))
      }
      // Automatic acceptance is not unrestricted permission: only the
      // exact audited plan's controls, on its unchanged workspace, qualify.
      lock.assertOwned()
      if(!plannedFingerprint?.available||!plannedFingerprint.tree)throw Error('cannot establish proposed plan freshness')
      const now=fresh()
      if(!now?.available||!now.tree)throw Error('cannot establish automatic plan acceptance freshness')
      run.approvedArchitectureSnapshot=await reconcilePlanWorkspace(run,plannedFingerprint,now,'automatically accepted plan',{plan,queries:run.auditedWorkspaceQueries})
      run.approvedControls=new Set(protectedFiles)
      log(run,{phase:'plan-auto-accepted',detail:JSON.stringify({mode:approval,protectedFiles,tddTasks:plan.filter(t=>t.tdd).map(t=>t.id)})})
      return null
    },
    async resumePlan(){
      if(resumed?.plan){
        const now=fresh();if(!now?.available||!now.tree)throw Error('resume workspace fingerprint unavailable')
        run.approvedArchitectureSnapshot=now
        log(run,{phase:'resume-contract',detail:'Original audited architecture restored from direct user event '+resumed.originalSeq+'; all current evidence must be revalidated'})
        return resumed.plan
      }
      if(!approved)return null
      run.auditedWorkspaceQueries=pending.workspaceQueries
      run.approvedArchitectureSnapshot=await reconcilePlanWorkspace(run,pending.snapshot,fresh(),'approved plan',{plan:pending.plan,queries:pending.workspaceQueries})
      return pending.plan
    },
    async acceptPlan(plan){
      run.classVisibilityBaseline??=new Map()
      for(const path of new Set(plan.flatMap(t=>t.codingFiles).filter(p=>/\.cs$/i.test(p)))){
        if(run.classVisibilityBaseline.has(path))continue
        try{run.classVisibilityBaseline.set(path,existsSync(resolve(root,path))?readReviewSource(path):null)}catch{run.classVisibilityBaseline.set(path,undefined)}
      }
      if(plan.every(t=>t.architectureOnly===true))return
      const selectedTests=plannedTestProjects(plan)
      run.testProjects.push(...selectedTests.filter(p=>!run.testProjects.includes(p)))
      run.projectPaths.push(...selectedTests.filter(p=>!run.projectPaths.includes(p)))
      for(const path of new Set(plan.flatMap(t=>t.sharedFiles??[])))if(!run.sharedSeals.has(path))run.sharedSeals.set(path,readShared(path))
      for(const p of new Set(plan.flatMap(t=>t.codingFiles.concat(t.testFiles,t.sharedFiles??[]))))if(!baseline.has(p))baseline.set(p,hashFiles(root,[p]))
    },
    async autoRegisterTesting(state,checkSignal){
      if(!state.architecturePending)return null
      const task=state.architecturePending,hints=existingTestHints(task)
      const proposal=automaticTestingProposal(task,run.projectPaths,hints,productionProjectsForTask(task,run.projectPaths,run.testProjects),{resumed:!!resumed})
      if(!proposal)return null
      const result=await run.registerTesting(state,proposal,checkSignal,true)
      log(run,{taskId:task.id,phase:'testing-auto-scope',detail:result.valid?'Host qualified '+result.task.testFiles.length+' exact test files in '+proposal.testTarget:JSON.stringify(result.diagnostics).slice(0,2000)})
      return result.valid?result:null
    },
    async prepareExecutionTask(task,proposal,previous,architecture,snapshot){
      const hints=existingTestHints(task)
      // Recovery may reuse the exact discovered files of the explicitly selected existing project.
      // All normal ownership, project-layout, evaluated-identity and preflight gates still run.
      const matched=hints.find(x=>x.project===proposal?.testTarget)
      if(resumed&&matched&&Array.isArray(proposal.testFiles)&&!proposal.testFiles.length)proposal={...proposal,testFiles:matched.sources}
      const augmented=conflictScope(task,proposal,hints,path=>extensionFindings(task,path))
      proposal=augmented.proposal
      const selected=materializeExecutionTask(task,proposal,{productionTargets:productionProjectsForTask(task,run.projectPaths,run.testProjects),requireRequirements:true,isNewTestTarget:p=>{try{return safePath(root,resolve(root,p))===p&&!existsSync(resolve(root,p))&&!gitContainsPath(root,p)}catch{return false}}})
      if(!selected.valid)return selected
      const retained=run.replanTestScope
      if(retained?.taskId===task.id&&(selected.task.criteria.find(c=>c.kind==='test')?.target!==retained.target||retained.files.some(p=>!selected.task.testFiles.includes(p))))return {valid:false,diagnostics:[{code:'TEST_SCOPE',path:task.id,reason:'Replanned task must retain the original failing test project and existing assigned test files'}]}
      const frozen=selected.task.testFiles.find(p=>frozenTestPath(run.book.tasks.values(),p))
      if(frozen)return {valid:false,diagnostics:[{code:'TEST_SCOPE',path:frozen,reason:'Test source belongs to an earlier frozen RED; cannot expand scope'}]}
      const candidate=[...previous,selected.task]
      // Reject cross-task production/test ownership before granting writes.
      const overlaps=architecture.filter(t=>t.id!==task.id).flatMap(t=>t.codingFiles).filter(p=>selected.task.testFiles.some(x=>x.toLowerCase()===p.toLowerCase()))
      if(overlaps.length)return {valid:false,diagnostics:[{code:'TEST_SCOPE',path:task.id,reason:'test files overlap another task production scope: '+overlaps.join(', ')}]}
      const target=selected.task.criteria.find(c=>c.kind==='test')?.target
      if(target){
        const frozenOwners=[...run.book.tasks.values()].filter(s=>frozenTestEvidence(s)&&s.task.criteria.some(c=>c.kind==='test'&&c.target.toLowerCase()===target.toLowerCase()))
        // Reuse a GREEN project without granting edits to any frozen inputs.
        if(frozenOwners.length&&(frozenOwners.some(s=>!s.greenPassed||!frozenTestEvidence(s).testProject||frozenTestEvidence(s).semanticCompilation?.compilerProvenance)||selected.task.testFiles.some(p=>!/\.cs$/i.test(p)||(existsSync(resolve(root,p))||gitContainsPath(root,p))&&!(retained?.taskId===task.id&&retained.files.includes(p)))))return {valid:false,diagnostics:[{code:'TEST_PROJECT_FROZEN',path:target,reason:'Reuse requires an unchanged GREEN test project and exclusively new test source files; compiler-provenance mode requires separate projects.'}]}
        const dir=p=>p.toLowerCase().split('/').slice(0,-1).join('/'),selectedDir=dir(target)
        const colliding=run.projectPaths.filter(p=>p.toLowerCase()!==target.toLowerCase()).find(p=>{const other=dir(p);return !other||!selectedDir||other===selectedDir||other.startsWith(selectedDir+'/')||selectedDir.startsWith(other+'/')})
        if(colliding)return {valid:false,diagnostics:[{code:'TEST_PROJECT_LAYOUT',path:target,reason:'selected test project directory overlaps another existing project: '+colliding}]}
      }
      const checked=await planHost.validateExecutionContracts({tasks:candidate},snapshot,true)
      return checked.valid?{valid:true,task:checked.plan.at(-1),diagnostics:[],extensionFindings:augmented.findings}:checked
    },
    async beginArchitectureExecution(architecture,acceptedCount=0){
      let snapshot=run.approvedArchitectureSnapshot??run.planningSnapshot
      if(!snapshot?.available||!snapshot.tree)throw Error('approved architectural snapshot unavailable')
      snapshot=await reconcilePlanWorkspace(run,snapshot,fresh(),'approved architecture before execution',{plan:architecture,queries:run.auditedWorkspaceQueries})
      run.approvedArchitectureSnapshot=snapshot
      run.architectureTasks=architecture
      run.approvedTestRoots=architecture.length>1?[...new Set(architecture.flatMap(task=>task.testRoots))]:[]
      const firstTdd=architecture.findIndex(task=>task.tdd)
      run.additiveSolutions=new Set(firstTdd<0?[]:architecture.slice(firstTdd+1).flatMap(task=>task.sharedFiles))
      const provisional=[],knownProjects=[...run.projectPaths]
      for(const task of architecture.slice(acceptedCount)){
        if(needsTestingScope(task))provisional.push(provisionalProductionTask(task,productionProjectsForTask(task,knownProjects,run.testProjects)))
        else{
          const selected=materializeExecutionTask(task,null,{requireRequirements:true,productionTargets:productionProjectsForTask(task,knownProjects,run.testProjects)})
          if(!selected.valid)throw Error('non-test execution contract invalid: '+JSON.stringify(selected.diagnostics))
          const checked=await planHost.validateExecutionContracts({tasks:[selected.task]},snapshot)
          if(!checked.valid)throw Error('non-test execution contract invalid: '+JSON.stringify(checked.diagnostics))
          provisional.push(checked.plan[0])
        }
        for(const path of task.codingFiles.filter(p=>/\.csproj$/i.test(p)))if(!knownProjects.includes(path))knownProjects.push(path)
      }
      assertUnchanged(run,snapshot,fresh(),'approved architecture after production qualification')
      run.projectPaths.push(...knownProjects.filter(p=>!run.projectPaths.includes(p)))
      await planHost.acceptPlan(provisional)
      return provisional
    },
  }
  return planHost
}

// The runtime keeps only the validated architecture and execution contract entry points.
export function installPlanValidation({run,lock,root,request,tddMode,preparePlan,readReviewSource}){
  run.requireRequirements=true
  run.validateArchitecture=(raw,internal)=>{
    lock.assertOwned()
    const replan=run.replan
    if(replan&&!internal&&Array.isArray(raw?.tasks)&&!raw.questions?.length){
      const prefix=replan.previous.slice(0,replan.acceptedCount).map(({objective,codingFiles,testRoots,sharedFiles,context,requirements})=>({objective,codingFiles,testRoots,sharedFiles,...(context?{context}:{}),requirements:requirements.map(({quote,description,kind})=>({quote,expected:description,kind}))}))
      raw={...raw,tasks:[...prefix,...raw.tasks]}
    }
    const result=validateArchitecture(raw,{request,internal,tddMode,requireRequirements:true,scope:plan=>validateTaskPaths(root,plan,run.testProjects,run.approvedArchitectureSnapshot?[...run.approvedControls]:controlFiles(plan),run.projectPaths,{architectureOnly:true})})
    if(replan&&result.valid){
      const issue=result.clarification?'Automatic replanning cannot change the user request or request clarification.':replanArchitectureIssue(replan.previous,result.plan,replan.acceptedCount,replan.conflict)
      if(issue)return {valid:false,diagnostics:[{code:'PLAN_REPLAN_SCOPE',path:'tasks',reason:issue}]}
    }
    return result
  }
  run.readAuthorSource=readReviewSource
  run.validateExecutionContracts=(raw,deferFacts=true)=>{
    lock.assertOwned()
    return validateFormalPlan(deduplicateIdenticalTasks(raw),{request,requireRequirements:true,allowOverlappingQuotes:true,prepare:preparePlan,
      scope:plan=>{
        // Internal execution qualification may name an existing nonstandard
        // test project. Its provisional identity never grants writes.
        const candidates=deferFacts?existingTestFactTargets(plan,run.projectPaths):[]
        // Build targets owned by an earlier approved architecture task may
        // not exist yet during qualification of a later structural increment.
        const first=run.approvedArchitectureSnapshot?run.architectureTasks?.findIndex(t=>t.id===plan[0]?.id):-1
        const priorProductionProjects=first>0?run.architectureTasks.slice(0,first).flatMap(t=>t.codingFiles.filter(p=>/\.csproj$/i.test(p))):[]
        validateTaskPaths(root,plan,[...new Set([...run.testProjects,...candidates])],run.approvedArchitectureSnapshot?[...run.approvedControls]:controlFiles(plan),run.projectPaths,{priorProductionProjects})
      }})
  }
}
