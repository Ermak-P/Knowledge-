import {existsSync,statSync,lstatSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {safePath,gitFiles} from '../../dotnet/discovery/workspace-paths.ts'
import {existingTestSourceHints} from './resume-contract.ts'
import {extensionTestFindings} from '../testing/extension-quality.ts'
import {projectConventionFacts} from '../recovery/agent-progress.ts'
import {nearestProjectControls,verifiedTestIdentity,selectProjectFactPaths} from '../../dotnet/discovery/project-facts.ts'

// One run-scoped repository discovery service. Cached conventions are
// advisory and must match freshly read bytes before inclusion in prompts.
export function createDiscoveryService({root,run,readReviewSource}){
  let testSourceInventory
  const existingTestHints=task=>{
    if(!task?.testRoots?.length)return []
    testSourceInventory??=gitFiles(root)
    return existingTestSourceHints(task,run.projectPaths,testSourceInventory,p=>{try{const path=resolve(root,p);return safePath(root,path)===p&&lstatSync(path).isFile()&&lstatSync(path).nlink===1}catch{return false}})
  }
  const extensionFindings=(task,path)=>{
    try{return extensionTestFindings(readReviewSource(path),task).map(({index,...finding})=>finding)}catch{return []}
  }
  const conventionFacts=new Map()
  const rememberConventions=paths=>{
    for(const p of paths){
      if(conventionFacts.size>=8&&!conventionFacts.has(p))continue
      if(!/\.(csproj|props|targets)$/i.test(p))continue
      try{const target=resolve(root,safePath(root,p));if(!existsSync(target)||statSync(target).size>65536)continue;const content=readFileSync(target,'utf8'),facts=projectConventionFacts(p,content);if(facts)conventionFacts.set(p,{content,facts})}catch{}
    }
  }
  const controlConventions=projects=>nearestProjectControls(projects,p=>{try{return safePath(root,p,'hash')===p&&existsSync(resolve(root,p))&&lstatSync(resolve(root,p)).isFile()}catch{return false}}).slice(0,16).flatMap(p=>{
    try{const path=resolve(root,safePath(root,p,'hash'));if(statSync(path).size>65536)return [];const facts=projectConventionFacts(p,readFileSync(path,'utf8'));return facts?[facts]:[]}catch{return []}
  })
  const confirmedConventions=(include=()=>true)=>[...conventionFacts].flatMap(([p,v])=>{
    if(!include(p))return []
    try{const target=resolve(root,safePath(root,p));return existsSync(target)&&statSync(target).size<=65536&&readFileSync(target,'utf8')===v.content?[v.facts]:[]}catch{return []}
  })
  return {existingTestHints,extensionFindings,rememberConventions,controlConventions,confirmedConventions}
}

export async function initializeProjectFacts({run,approved,pending,config,request,root,parent,runtime,signal,s,xml,timeoutMs,fresh,assertUnchanged,log,failProcessCleanup}){
  // Optional until Windows qualification. Evaluate at most two relevant
  // existing projects, never the whole solution or a guessed new path.
  run.discoveredFacts=approved?[...(pending.discoveredFacts??[])]:[]
  for(const fact of run.discoveredFacts)if(verifiedTestIdentity(fact)&&!run.testProjects.includes(fact.project))run.testProjects.push(fact.project)
  const discoverySnapshot=()=>{
      const snapshot=fresh()
      if(run.discoverySnapshot)assertUnchanged(run,run.discoverySnapshot,snapshot,'project facts')
      else if(snapshot.available&&snapshot.tree)run.discoverySnapshot=snapshot
      return snapshot
    }
  const qualifiedProjectFacts=new Map()
  const evaluateProjectFact=async(target,snapshot,qualifyTestIdentity=false)=>{
      if(signal.aborted||run.teardownFailed)throw Error('project facts cancelled or cleanup unconfirmed')
      const started=performance.now()
      const result=await runtime.runCheck(parent,root,{kind:'project-facts',target,qualifyTestIdentity},snapshot,s.compareFingerprints,xml,signal,Math.min(timeoutMs,qualifyTestIdentity?120000:30000),error=>failProcessCleanup(run,error))
      log(run,{phase:'project-facts',detail:JSON.stringify({target,outcome:result.outcome,elapsedMs:Math.round(performance.now()-started),reason:result.outcome==='pass'?undefined:result.summary,restoreAttempted:result.restoreAttempted,identity:result.identityDiagnostic})})
      if(result.cleanupIncomplete||run.teardownFailed||result.workspaceChanged||signal.aborted||result.outcome!=='pass'&&result.advisoryFallbackSafe!==true)throw Error(result.summary)
      if(result.outcome==='pass'){
        run.discoveredFacts=run.discoveredFacts.filter(f=>f.project!==target);run.discoveredFacts.push(result.facts)
        if(verifiedTestIdentity(result.facts)&&!run.testProjects.includes(target))run.testProjects.push(target)
      }
      return result
  }
  if(config.discoveredFacts===true&&!approved){
    run.phase='project-facts'
    for(const target of selectProjectFactPaths(request,run.projectPaths,run.testProjects))await evaluateProjectFact(target,discoverySnapshot)
  }

  return {qualifiedProjectFacts,evaluateProjectFact}
}
