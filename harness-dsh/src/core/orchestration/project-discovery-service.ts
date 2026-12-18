import {randomUUID,createHash} from 'node:crypto'
import {existsSync,statSync,lstatSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {safePath,gitFiles} from '../../dotnet/discovery/workspace-paths.ts'
import {existingTestSourceHints} from './resume-contract.ts'
import {frozenTestPath} from './role-policy.ts'
import {extensionTestFindings} from '../testing/extension-quality.ts'
import {projectConventionFacts} from '../recovery/agent-progress.ts'
import {nearestProjectControls,verifiedTestIdentity,selectProjectFactPaths,existingTestFactTargets,testIdentityDiagnostic} from '../../dotnet/discovery/project-facts.ts'

// One run-scoped repository discovery service. Cached conventions are
// advisory and must match freshly read bytes before inclusion in prompts.
export function createDiscoveryService({root,run,readReviewSource}){
  let testSourceInventory,inventorySnapshots=[]
  const existingTestHints=task=>{
    if(!task?.testRoots?.length)return []
    // The planning inventory predates new tests written by accepted tasks.
    // Invalidate once when accepted evidence changes, not on every hint read.
    const snapshots=[...(run.book?.tasks.values()??[])].map(s=>s.lastAcceptedSnapshot).filter(Boolean)
    if(!testSourceInventory||snapshots.length!==inventorySnapshots.length||snapshots.some((snapshot,i)=>snapshot!==inventorySnapshots[i])){
      testSourceInventory=gitFiles(root);inventorySnapshots=snapshots
    }
    return existingTestSourceHints(task,run.projectPaths,testSourceInventory,p=>{try{const path=resolve(root,p);return safePath(root,path)===p&&lstatSync(path).isFile()&&lstatSync(path).nlink===1}catch{return false}})
  }
  const extensionFindings=(task,path)=>{
    // Newly discovered prior GREEN sources are visible as hints, but cannot
    // be automatically appended to the current writable Testing scope.
    if(frozenTestPath(run.book?.tasks.values()??[],path))return []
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
  const controlConventions=projects=>[...new Set([...projects,...nearestProjectControls(projects,p=>{try{return safePath(root,p,'hash')===p&&existsSync(resolve(root,p))&&lstatSync(resolve(root,p)).isFile()}catch{return false}}).slice(0,16)])].flatMap(p=>{
    try{const path=resolve(root,safePath(root,p,'hash'));if(statSync(path).size>65536)return [];const facts=projectConventionFacts(p,readFileSync(path,'utf8'));return facts?[facts]:[]}catch{return []}
  })
  const confirmedConventions=(include=()=>true)=>[...conventionFacts].flatMap(([p,v])=>{
    if(!include(p))return []
    try{const target=resolve(root,safePath(root,p));return existsSync(target)&&statSync(target).size<=65536&&readFileSync(target,'utf8')===v.content?[v.facts]:[]}catch{return []}
  })
  return {existingTestHints,extensionFindings,rememberConventions,controlConventions,confirmedConventions,refreshTestSourceInventory:()=>{testSourceInventory=undefined}}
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
        if(verifiedTestIdentity(result.facts)){
          if(!run.testProjects.includes(target))run.testProjects.push(target)
          // Identity is already true in every framework, so selected
          // qualification would not restore. Require the fresh seal.
          if(!qualifyTestIdentity&&result.fingerprint?.available&&result.fingerprint.tree)qualifiedProjectFacts.set(target,result)
        }
      }
      return result
  }
  if(config.discoveredFacts===true&&!approved){
    run.phase='project-facts'
    for(const target of selectProjectFactPaths(request,run.projectPaths,run.testProjects))await evaluateProjectFact(target,discoverySnapshot)
  }

  return {qualifiedProjectFacts,evaluateProjectFact}
}

// Selected test targets must qualify against current evidence, not advisory discovery.
export function createExecutionContractQualification({run,fresh,assertUnchanged,qualifiedProjectFacts,evaluateProjectFact,s}){
  return async function validateExecutionContracts(raw,plannedFingerprint,qualifyTestIdentity=false){
    const draft=run.validateExecutionContracts(raw,true)
    if(!draft.valid||draft.clarification)return draft
    // Normal development evaluates the exact existing test targets,
    // even when broad advisory discovery is disabled.
    {
      const targets=existingTestFactTargets(draft.plan,run.projectPaths)
      // With no existing test targets, deferred validation admits exactly
      // the same projects as strict validation. No facts or scope changed.
      if(!targets.length)return draft
      if(targets.length>16)throw Error('too many existing test projects for bounded plan qualification')
      const diagnostics=[]
      const snapshot=()=>{
        const now=fresh()
        if(plannedFingerprint)assertUnchanged(run,plannedFingerprint,now,'selected test project facts')
        return now
      }
      for(const target of targets){
        let fact=run.discoveredFacts.find(f=>f.project===target)
        if(qualifyTestIdentity){
          // Advisory facts may predate restore or a source change. Only a
          // current qualification result may be reused, never a stale hint.
          const current=snapshot(),saved=qualifiedProjectFacts.get(target)
          if(saved&&s.compareFingerprints(saved.fingerprint,current)==='same')fact=saved.facts
          else{
            let initial=current
            const result=await evaluateProjectFact(target,()=>{if(initial){const value=initial;initial=null;return value}return snapshot()},true)
            if(result.outcome!=='pass')throw Error('MSBuild selected test project facts unavailable for '+target+': '+result.summary)
            fact=result.facts;qualifiedProjectFacts.set(target,result)
          }
        }else if(!fact){
          const result=await evaluateProjectFact(target,snapshot,false)
          if(result.outcome!=='pass')throw Error('MSBuild selected test project facts unavailable for '+target+': '+result.summary)
          fact=result.facts
        }
        if(!verifiedTestIdentity(fact))diagnostics.push({code:'PLAN_TEST_PROJECT_IDENTITY',path:target,reason:'PLAN_TEST_PROJECT_IDENTITY at '+target+': evaluated MSBuild IsTestProject is not true for every target framework'+(qualifyTestIdentity?' after qualification (including restore when indicated)':'')+'; '+JSON.stringify(testIdentityDiagnostic(fact)).slice(0,2000)})
        else{
          const actual=[...new Set(fact.variants.flatMap(v=>v.testFrameworks??[]))]
          for(const task of draft.plan.filter(t=>t.criteria.some(c=>c.kind==='test'&&c.target===target)))if(task.testFramework&&(!fact.variants.every(v=>v.testFrameworks?.length===1&&v.testFrameworks[0]===task.testFramework)))diagnostics.push({code:'TEST_FRAMEWORK',path:target,reason:'Existing test project framework is '+(actual.join(', ')||'unverified')+'; current authoring requires '+task.testFramework+'. Preserve the existing project; do not migrate implicitly.'})
        }
      }
      if(diagnostics.length)return {valid:false,diagnostics}
    }
    return run.validateExecutionContracts(raw,false)
  }
}


// Learning is advisory and separate from authoritative acceptance.
export function knowledgeLearningPayload(basis,suggestions,observedPaths,root){
  const user=[],observations=[],seen=new Set()
  const direct=new Map(basis.filter(b=>b.kind==='user-message'&&typeof b.eventRef==='string'&&typeof b.text==='string').map(b=>[b.eventRef,b.text]))
  const addUser=(eventRef,quote)=>{
    if(user.length>=8||typeof quote!=='string')return
    const text=quote.trim(),original=direct.get(eventRef)
    if(!original||text.length<5||text.length>1000||original.trim()!==text||seen.has(text))return
    seen.add(text);user.push({id:eventRef+':'+createHash('sha256').update(text).digest('hex'),text})
  }
  for(const [ref,message] of direct){
    const quote=message.trim()
    if(/^(?:запомни(?:те)?|учти(?:те)? на будущее|в дальнейшем|впредь|remember|from now on|always|never)(?:[\s:,.!]|$)/iu.test(quote))addUser(ref,quote)
  }
  if(Array.isArray(suggestions?.user))for(const suggestion of suggestions.user.slice(0,8)){
    if(suggestion&&typeof suggestion.eventRef==='string')addUser(suggestion.eventRef,suggestion.quote)
  }
  const seenPaths=new Set()
  if(Array.isArray(suggestions?.observations))for(const item of suggestions.observations.slice(0,8)){
    try{
      if(!item||typeof item.path!=='string'||!observedPaths?.includes(item.path)||!/\.(cs|csproj|props|targets)$/i.test(item.path)||!Number.isInteger(item.line)||item.line<1||typeof item.statement!=='string'||item.statement.length>500||item.statement.trim().length<5||safePath(root,item.path,'hash')!==item.path)continue
      const path=resolve(root,item.path),stat=lstatSync(path)
      if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>512000)continue
      const raw=readFileSync(path),text=new TextDecoder('utf-8',{fatal:true}).decode(raw)
      const anchor=text.split(/\r?\n/)[item.line-1]?.trim()
      if(!anchor||anchor.length>1000)continue
      const key=item.path+':'+item.line+':'+item.statement
      if(seenPaths.has(key))continue
      seenPaths.add(key)
      const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex')
      const hashes=[...new Set([hash(raw),hash(Buffer.from(text.replace(/\r\n/g,'\n'),'utf8'))])]
      observations.push({path:item.path,line:item.line,anchor,statement:item.statement.trim(),hashes})
    }catch{}
  }
  return {user,observations}
}

export async function runKnowledgeDiscovery({run,runtime,parent,root,python,timeoutMs,journal,when,payload,log,failProcessCleanup}){
  const before=when==='before',phase=before?'knowledge-before':'knowledge-after',id='host:'+randomUUID()
  const start=before?'Проверка новых коммитов основной ветки':'Сохранение долговременных правил и подтверждённых наблюдений'
  run.phase=phase;journal.phase(run.id,{phase,detail:start})
  journal.enter(run.id,{agentId:id,role:'knowledge',stage:phase,objective:start})
  let status='blocked',detail,result
  try{
    run.signal.throwIfAborted()
    if(!before&&payload&&payload.user.length===0&&payload.observations.length===0)result={ok:true,state:'SKIPPED',reason:'no-durable-learning'}
    else{
      if(typeof runtime.knowledgeDiscovery!=='function')throw Error('Native Knowledge stage unavailable')
      result=await runtime.knowledgeDiscovery(parent,root,python,run.signal,timeoutMs,{when,payload})
    }
    run.signal.throwIfAborted()
    if(result.state==='SKIPPED'){
      status='skipped'
      detail=({'unchanged-source':'Основная ревизия не изменилась; сканирование не нужно','primary-branch-unavailable':'Основная ветка не определена через origin/HEAD','no-durable-learning':'Новых долговременных знаний нет','knowledge-store-absent':'База Knowledge не инициализирована'})[result.reason]??'Этап пропущен'
      if(result.coverage_complete===false){status='partial';detail+='; прежнее покрытие неполное'}
    }else{
      status=result.state==='COMPLETED_WITH_GAPS'||result.identity_complete===false?'partial':'pass'
      detail=before?[result.mode==='full'?'Полное сканирование':'Инкрементальное сканирование','Ветка: '+(result.branch?.replace(/^refs\/remotes\//,'')??'не определена'),result.revision?'Ревизия: '+result.revision.slice(0,12):'','Изменено: '+result.changed_count,'Обработано: '+result.processed_files,'Кандидатов: '+result.candidate_count,'Требуется отдельное согласование',result.failed_files?'Ошибок файлов: '+result.failed_files:'',result.partial_files?'Неполных файлов: '+result.partial_files:'',result.identity_complete===false?'Глобальная идентичность не подтверждена':''].filter(Boolean).join(' · ')
      :['Сохранено правил: '+result.saved_rules,'Уже известно: '+result.duplicate_rules,'Кандидатов: '+result.candidate_count,result.rejected?'Отклонено: '+result.rejected+' ('+(result.reasons??[]).join(', ')+')':''].filter(Boolean).join(' · ')
    }
    if(before&&result.remote==='cached')detail+=' · Fetch не подтверждён; использована локальная ссылка'
  }catch(error){
    detail=String(error).slice(0,1800)
    if(error?.name==='WindowsJobCleanupError')failProcessCleanup(run,error)
    if(run.signal.aborted)status='cancelled'
  }finally{
    journal.leave(run.id,id,{status,detail});log(run,{phase,detail})
    if(status==='blocked'||status==='partial')journal.diagnostic(run.id,{kind:'host-phase',agentId:id,phase,status,detail})
  }
  run.signal.throwIfAborted()
  return {status,detail,...(result?{branch:result.branch,revision:result.revision,remote:result.remote,scanId:result.scan_id,mode:result.mode,changedCount:result.changed_count,processedFiles:result.processed_files,candidateCount:result.candidate_count,savedRules:result.saved_rules,duplicateRules:result.duplicate_rules,rejected:result.rejected,instructions:result.project_rules}: {})}
}
