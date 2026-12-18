import {conflictScope,scopeExpansionIssue,autoProjectReferenceIssue} from './pre-red-coordination.ts'
import {registrationProjects} from '../../dotnet/discovery/shared-solution.ts'
import {frozenTestEvidence} from './role-policy.ts'

// Register and expand Testing scope through the same architecture and freshness gates.
export function installTestingScope({run,host,tdd,fresh,assertUnchanged,existingTestHints,extensionFindings,lock,sessionId,parent,basis,resumed}){
  const previousTasks=state=>[...run.book.tasks.values()].filter(s=>s!==state&&!s.architecturePending&&s.attempts>0).map(s=>s.task)
  run.expandTesting=async(state,proposal,checkSignal)=>{
    const architecture=state.registeredArchitecture,base=state.registrationBaseline
    if(!architecture||!base?.comparable||frozenTestEvidence(state)||state.testingScopeExpanded||checkSignal.aborted)throw Error('Testing expansion unavailable')
    const findings=conflictScope(architecture,proposal,existingTestHints(architecture),path=>extensionFindings(architecture,path)).findings
    const issue=scopeExpansionIssue(state.task,proposal,findings.map(f=>f.path))
    if(issue)return {valid:false,diagnostics:[{code:'TEST_SCOPE_EXPANSION',reason:issue}]}
    const snapshot=fresh([],state.task.id)
    const previous=previousTasks(state)
    const selected=await host.prepareExecutionTask(architecture,{...proposal,buildTargets:proposal.buildTargets??state.task.criteria.filter(c=>c.kind==='build').map(c=>c.target)},previous,run.architectureTasks,snapshot)
    if(!selected.valid)return selected
    if(state.task.testFiles.some(p=>!selected.task.testFiles.includes(p))||JSON.stringify(state.task.criteria)!==JSON.stringify(selected.task.criteria))throw Error('Testing expansion changed frozen criteria or removed scope')
    await host.preflightPlan([selected.task]);assertUnchanged(run,snapshot,fresh([],state.task.id),'Testing scope expansion qualification')
    const additions=selected.task.testFiles.filter(p=>!state.task.testFiles.includes(p))
    if(additions.some(p=>!findings.some(f=>f.path===p)))throw Error('unverified scope addition')
    const nextBase=tdd.expandTestingBaseline(state,base,selected.task,checkSignal)
    await host.acceptPlan([selected.task]);if(checkSignal.aborted)throw Error('Testing expansion cancelled');assertUnchanged(run,snapshot,fresh([],state.task.id),'Testing expansion before grant');state.architecturePending=architecture
    await run.book.qualify(state,selected.task,run.id,sessionId(parent),basis)
    state.registrationBaseline=nextBase;state.testingScopeExpanded=true;state.extensionRepairPaths=[...new Set([...(state.extensionRepairPaths??[]),...additions])]
    run.checkReceipts.delete(state)
    return {valid:true,task:state.task,baseline:{comparable:nextBase.comparable,newProject:nextBase.newProject===true,failures:nextBase.failures??[],recoveryFailures:nextBase.recoveryFailures??[],baselineFailureRows:nextBase.baselineFailureRows},extensionFindings:findings,note:'Expanded only confirmed conflicting test sources. Preserve all prior cases; rerun build and tests.'}
  }
  run.registerTesting=async(state,proposal,checkSignal,automatic=false)=>{
    const architecture=state.architecturePending
    if(!architecture||frozenTestEvidence(state)||checkSignal.aborted)throw Error('invalid Testing scope transition')
    if(proposal.verdict!=='pass')return {valid:false,diagnostics:[{code:'TEST_SCOPE',reason:'Select an executable scope or return blocked to Harness.'}]}
    lock.assertOwned();run.assertShared()
    const snapshot=fresh([],state.task.id)
    if(!snapshot?.available||!snapshot.tree)throw Error('Testing scope snapshot unavailable')
    const previous=previousTasks(state)
    const selected=await host.prepareExecutionTask(architecture,proposal,previous,run.architectureTasks,snapshot)
    if(!selected.valid)return selected
    if(checkSignal.aborted)throw Error('Testing scope registration cancelled')
    if(automatic){
      const issue=autoProjectReferenceIssue(run.discoveredFacts.find(f=>f.project===proposal.testTarget),proposal.buildTargets)
      if(issue)return {valid:false,diagnostics:[{code:'TEST_AUTO_SCOPE',reason:issue}]}
    }
    // Ensure the exact same production/control contract and preflight the
    // proposed paths before they become writable.
    for(const k of ['codingFiles','sharedFiles'])if(JSON.stringify(selected.task[k]??[])!==JSON.stringify(architecture[k]??[]))throw Error('Testing selection changed approved '+k)
    await host.preflightPlan([selected.task])
    assertUnchanged(run,snapshot,fresh([],state.task.id),'Testing scope qualification')
    if(checkSignal.aborted)throw Error('Testing scope registration cancelled')
    await host.acceptPlan([selected.task])
    await run.book.qualify(state,selected.task,run.id,sessionId(parent),basis)
    state.registeredArchitecture=architecture
    state.extensionRepairPaths=[...new Set((selected.extensionFindings??[]).map(f=>f.path))]
    state.extensionFindings=selected.extensionFindings??[]
    state.resumeTestAuthoring=!!resumed&&state.task.tdd
    state.autoTestingScope=automatic
    if(run.replanTestScope?.taskId===state.task.id)state.replanTestFiles=[...run.replanTestScope.files]
    run.checkReceipts.delete(state)
    state.registrationBaseline=state.task.tdd?await host.baseline(state,checkSignal):{comparable:true}
    if(checkSignal.aborted)throw Error('Testing baseline cancelled')
    const base=state.registrationBaseline
    return {valid:true,task:state.task,extensionFindings:selected.extensionFindings??[],baseline:{comparable:base.comparable,newProject:base.newProject===true,failures:base.failures??[],recoveryFailures:base.recoveryFailures??[],baselineFailureRows:base.baselineFailureRows,reason:base.reason,compileErrors:base.compileErrors,compileRoute:base.compileRoute,diagnostic:base.diagnostic},sharedRegistration:{files:state.task.sharedFiles??[],projects:registrationProjects(state.task,'testing')},note:base.comparable?'Scope registered. Continue with tests in this activation.':'Baseline unavailable; return blocked for independent repair routing.'}
  }
}
