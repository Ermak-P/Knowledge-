import {createWorkspaceFingerprint,describeFingerprintDifference,workspaceChangedPaths} from '../../dotnet/workspace-fingerprint.ts'
import {basename,dirname,isAbsolute,matchesGlob,relative,resolve,sep} from 'node:path'
import {isControlFile} from '../../dotnet/discovery/workspace-paths.ts'
import {createFingerprintRecovery} from '../recovery/fingerprint-recovery.ts'

// The pre-execution audit has no RED/GREEN receipts yet. Only narrowly
// recognized non-build paths outside the plan and every recorded discovery
// query are eligible. Unknown source/dependency changes stay fail-closed.
export function outsidePlanAuditScope(root,paths,plan,queries){
  if(!paths?.length||!Array.isArray(plan)||!plan.length||!Array.isArray(queries))return false
  const key=p=>p.replaceAll('\\','/').toLowerCase()
  const contains=(dir,path)=>dir==='.'||dir===path||path.startsWith(dir+'/')
  const scope=plan.flatMap(t=>[...(t.codingFiles??[]).map(p=>dirname(p)),...(t.testRoots??[]),...(t.sharedFiles??[]),...(t.testFiles??[]).map(p=>dirname(p))]).map(key)
  const observations=[]
  try{
    for(const {name,args} of queries){
      if(!['read','grep','glob','lsp'].includes(name))return false
      const raw=name==='read'||name==='lsp'?args?.file_path:args?.path??'.'
      if(typeof raw!=='string')return false
      const rel=relative(root,resolve(root,raw))
      if(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep))return false
      const path=key(rel||'.')
      const pattern=name==='glob'?args?.pattern:undefined
      if(name==='glob'&&(typeof pattern!=='string'||!pattern))return false
      observations.push({name,path,pattern:pattern&&key(pattern)})
    }
    return paths.every(raw=>{
      const p=key(raw)
      // Do not guess that arbitrary source, build inputs, configuration or
      // repository/agent instructions are unrelated based on their location.
      if(isControlFile(p)||/\.(?:csproj|fsproj|vbproj|proj)$/i.test(p)||/(?:^|\/)(?:\.[^/]+|agents\.md|claude\.md|gemini\.md|skill\.md)(?:\/|$)/i.test(p))return false
      if(scope.some(s=>contains(s,p)))return false
      return !observations.some(({name,path,pattern})=>{
        if(name!=='glob')return contains(path,p)
        if(!contains(path,p))return false
        const candidate=path==='.'?p:p.slice(path.length+1)
        return matchesGlob(pattern.includes('/')?candidate:basename(candidate),pattern)
      })
    })
  }catch{return false}
}

export function irrelevantPlanAuditPaths(root,paths,plan,queries){
  return outsidePlanAuditScope(root,paths,plan,queries)&&paths.every(p=>/\.(?:md|slnf)$/i.test(p))
}

// All workspace snapshots remain fresh and lock-bound; reuse only the
// fingerprint engine's path encoding, never the acceptance result.
export function createRunFingerprintService({root,s,runs,budgetMs,recoveryBudgetMs,fingerprintStrategy,config}){
  // Share only the fresh-membership-validated inventory representation across
  // primary and recovery budgets. Never retain a completed fingerprint.
  const scan=createWorkspaceFingerprint(root,s,budgetMs,metrics=>{
    const run=runs.values().next().value
    if(!run)return
    run.fingerprintCount++;run.fingerprintMs+=metrics.totalMs
    run.lastFingerprint={phase:run.phase,attempt:run.fingerprintCount,...metrics}
    if(!metrics.available)run.lastFingerprintFailure=run.lastFingerprint
    if(config.fingerprintMetrics===true||!metrics.available)console.log('[harness-dsh-fingerprint] '+JSON.stringify({runId:run.id,...run.lastFingerprint}))
  },{strategy:fingerprintStrategy})
  const fresh=(ignore=[],taskId='@root')=>{
    const run=runs.values().next().value
    if(!run)return {available:false,tree:null,reason:'no active workspace lock'}
    return run.fingerprintRecovery.fresh(ignore,taskId)
  }
  const fingerprintDiagnostic=run=>run?{strategy:fingerprintStrategy,...(run.lastWorkspaceDifference?{lastWorkspaceDifference:run.lastWorkspaceDifference}:{}),...run.fingerprintRecovery.state(),attempts:run.fingerprintCount,totalMs:Math.round(run.fingerprintMs),lastAttempt:run.lastFingerprint??null,lastFailure:run.lastFingerprintFailure??null}:undefined
  const assertUnchanged=(run,before,after,boundary,planAudit=undefined)=>{
    if(s.compareFingerprints(before,after)==='same')return
    const detail=describeFingerprintDifference(before,after,20)
    run.lastWorkspaceDifference={boundary,detail}
    console.log('[harness-dsh-workspace-difference] '+JSON.stringify({runId:run.id,...run.lastWorkspaceDifference}))
    if(planAudit&&irrelevantPlanAuditPaths(root,workspaceChangedPaths(before,after),planAudit.plan,planAudit.queries)){
      run.lastWorkspaceDifference={boundary,detail,accepted:true,reason:'outside audited pre-execution scope'}
      console.log('[harness-dsh-workspace-rebased] '+JSON.stringify({runId:run.id,...run.lastWorkspaceDifference}))
      return
    }
    throw Object.assign(Error(boundary+' workspace changed: '+detail),{workspaceBefore:before,workspaceAfter:after})
  }
  // User consent applies only to the displayed candidate, before execution.
  // Never rebase build/test receipts or observed task inputs on consent.
  const reconcilePlanWorkspace=async(run,before,after,boundary,planAudit,{ownedPaths=[],execution=false,refreshEvidence=false,scopedFresh=undefined}={})=>{
    if(s.compareFingerprints(before,after)==='same')return after
    const paths=workspaceChangedPaths(before,after,ownedPaths,!!scopedFresh)
    if(!execution&&!refreshEvidence&&planAudit&&irrelevantPlanAuditPaths(root,paths,planAudit.plan,planAudit.queries)){
      assertUnchanged(run,before,after,boundary,planAudit)
      return after
    }
    if(planAudit&&run.confirmWorkspaceChange&&paths?.length<=20&&outsidePlanAuditScope(root,paths,planAudit.plan,planAudit.queries)){
      const detail=describeFingerprintDifference(before,after,20)
      run.lastWorkspaceDifference={boundary,detail,accepted:false,reason:'awaiting external change confirmation'}
      run.lock.assertOwned()
      run.signal.throwIfAborted()
      const outcome=await run.confirmWorkspaceChange('Workspace changed during '+boundary+'. Did you make these external changes, and are they unrelated to the current task and its dependencies? Confirm only if both are true. '+(execution==='red'?'Harness will rerun RED with the original test contract on the current production inputs. ':execution?'Harness must requalify the frozen RED and may roll back only its own current Coding edits before retrying. ':refreshEvidence?'Harness will discard stale acceptance evidence and repeat final checks and review. ':'')+detail+'\nExternal paths: '+JSON.stringify(paths))
      run.signal.throwIfAborted()
      run.lock.assertOwned()
      if(outcome==='allowed-once'){
        const current=scopedFresh?scopedFresh():fresh()
        assertUnchanged(run,after,current,boundary+' after confirmation')
        run.lastWorkspaceDifference={boundary,detail,accepted:true,reason:execution?'user confirmed external changes; fresh RED required':refreshEvidence?'user confirmed external changes; fresh acceptance evidence required':'user confirmed external changes before execution'}
        console.log('[harness-dsh-workspace-rebased] '+JSON.stringify({runId:run.id,...run.lastWorkspaceDifference}))
        return current
      }
      throw Error(boundary+' workspace change confirmation '+outcome+': '+detail)
    }
    assertUnchanged(run,before,after,boundary)
    return after
  }
  const bind=run=>{
    run.fingerprintRecovery=createFingerprintRecovery((ignore,budget)=>scan(ignore,budget),()=>{
      run.lock.assertOwned()
      if(run.signal.aborted||run.teardownFailed)throw Error('fingerprint cancelled or cleanup unconfirmed')
    },budgetMs,recoveryBudgetMs,taskId=>{
      const ticket=run.recovery.reserve({taskId,kind:'transient',role:'host',stage:'fingerprint',signature:'workspace fingerprint timeout'})
      return outcome=>run.recovery.settle(ticket,'no-model',outcome)
    })
  }
  return {fresh,fingerprintDiagnostic,assertUnchanged,reconcilePlanWorkspace,bind}
}
