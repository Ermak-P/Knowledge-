import {compactFailureLocation} from '../evidence/red-evidence.ts'
import {redFailureCause} from '../testing/red-cause-policy.ts'

// All scope additions derive from the approved architecture and trusted
// observations. These helpers grant no permissions on their own.
export function missingScaffoldPaths(task,exists,tracked){
  if(!task?.tdd)return []
  const result=[]
  for(const p of task.codingFiles){
    if(!/\.(?:cs|csproj)$/i.test(p)||exists(p))continue
    if(tracked(p))throw Error('Planned scaffold file is tracked but deleted; preserve user deletion and request a new plan: '+p)
    result.push(p)
  }
  return result
}
export function missingScaffoldTypeRoute(task,errors,readLine,isMissing){
  if(!task?.tdd||!Array.isArray(errors)||!errors.length)return null
  const planned=[task.objective,task.context,...(task.requirements??[]).flatMap(r=>[r.quote,r.description])].filter(Boolean).join('\n')
  const paths=new Set()
  for(const error of errors){
    if(error.code!=='CS0246'||!task.testFiles.includes(error.path))return null
    const symbol=/'([A-Za-z_]\w*)' could not be found/.exec(error.message??'')?.[1]
    if(!symbol||!new RegExp('\\b'+symbol+'\\b').test(planned)||!new RegExp('\\b'+symbol+'\\b').test(readLine(error.path,error.line)??''))return null
    const candidates=task.codingFiles.filter(p=>p.split('/').at(-1)===symbol+'.cs'&&isMissing(p))
    if(candidates.length!==1)return null
    paths.add(candidates[0])
  }
  return {owner:'coding',paths:[...paths],reason:'Compiler and approved architecture establish missing production type declaration(s): '+[...paths].join(', ')}
}
export function conflictScope(task,proposal,hints,inspect){
  if(!Array.isArray(proposal?.testFiles))return {proposal,findings:[]}
  const selected=hints.find(h=>h.project===proposal.testTarget)
  if(!selected)return {proposal,findings:[]}
  const findings=selected.sources.flatMap(path=>inspect(path).map(f=>({path,...f})))
  const paths=[...new Set(findings.map(f=>f.path))]
  return {proposal:{...proposal,testFiles:[...new Set([...proposal.testFiles,...paths])]},findings}
}
export function scopeExpansionIssue(task,proposal,allowed){
  if(!task||!proposal||proposal.verdict!=='pass'||!Array.isArray(proposal.testFiles)||proposal.buildTargets!==undefined&&!Array.isArray(proposal.buildTargets))return 'Submit the complete current scope and additional exact test sources.'
  const target=task.criteria.find(c=>c.kind==='test')?.target
  const builds=task.criteria.filter(c=>c.kind==='build').map(c=>c.target)
  if(proposal.testTarget!==target||proposal.buildTargets!==undefined&&JSON.stringify(proposal.buildTargets)!==JSON.stringify(builds)||proposal.testFramework!==undefined&&proposal.testFramework!==task.testFramework)return 'Do not change the selected project, framework or build checks.'
  if(task.testFiles.some(p=>!proposal.testFiles.includes(p)))return 'Existing test sources cannot be removed from scope.'
  const additions=proposal.testFiles.filter(p=>!task.testFiles.includes(p))
  if(!additions.length||additions.some(p=>!allowed.includes(p)))return 'Only host-confirmed conflicting existing test sources may be added.'
  return null
}

export function plannedScaffoldClassIssue(task,path,apis){
  const name=path.split('/').at(-1).replace(/\.cs$/i,'')
  if(!/^[A-Za-z_]\w*$/.test(name))return null
  const text=[task.objective,task.context,...(task.requirements??[]).map(r=>r.description)].filter(Boolean).join('\n')
  if(!new RegExp('\\b(?:class|record)\\s+'+name+'\\b').test(text))return null
  const candidates=apis.filter(a=>a.type===name)
  if(candidates.length===1&&candidates[0].access==='public')return null
  return {path,kind:'planned-scaffold-type',reason:'Explicit planned type '+name+' is missing or not public in its assigned scaffold file',repairable:true}
}

// Auto-select only an unambiguous existing project and an existing exact
// test filename corresponding to an approved production type. A directory
// hint alone never grants arbitrary write rights or chooses a test strategy.
export function automaticTestingProposal(task,projects,hints,buildTargets,{resumed=false}={}){
  if(!task?.tdd||!task.testRoots?.length||!buildTargets?.length)return null
  const under=(p,r)=>p.toLowerCase().startsWith(r.toLowerCase()+'/')
  const candidates=projects.filter(p=>task.testRoots.some(r=>under(p,r)))
  if(candidates.length!==1||hints.length!==1||hints[0].project!==candidates[0])return null
  const names=new Set(task.codingFiles.filter(p=>/\.cs$/i.test(p)).map(p=>p.split('/').at(-1).replace(/\.cs$/i,'')+'Tests.cs'))
  const files=hints[0].sources.filter(p=>names.has(p.split('/').at(-1)))
  if(!files.length||new Set(files.map(p=>p.split('/').at(-1))).size!==files.length||!resumed&&files.length!==names.size)return null
  // Do not automatically assume that all changed classes have corresponding
  // tests. The author still has to cover every behavior and can request a
  // normal scope when no exact reusable test source is established.
  return {verdict:'pass',detail:'Host-selected existing test project and exact matching test sources',testFiles:files,testTarget:candidates[0],buildTargets:[...new Set(buildTargets)],testFramework:'nunit'}
}
export function autoProjectReferenceIssue(fact,targets){
  if(fact?.source!=='msbuild-evaluation'||!fact.variants?.length||!fact.variants.every(v=>v.isTestProject===true&&v.testFrameworks?.length===1&&v.testFrameworks[0]==='nunit'&&targets.every(p=>v.references?.includes(p))))return 'Automatic selection requires evaluated NUnit identity and direct references to every affected production project.'
  return null
}
// Historical passing cases may become provisional RED only when a separate
// source-grounded transition is explicitly approved for independent review.
export function resumedInventoryIssue(original,current,reviewableKeys=[]){
  if(!Array.isArray(original)||!original.length||!Array.isArray(current)||!current.length)return 'missing trusted case inventory'
  const map=new Map(current.map(row=>[row.key,row.outcome]))
  if(map.size!==current.length||new Set(original.map(row=>row.key)).size!==original.length||current.some(row=>!['Passed','Failed'].includes(row.outcome))||original.some(row=>!['Passed','Failed'].includes(row.outcome)))return 'ambiguous or skipped case inventory'
  for(const row of original){
    if(!map.has(row.key))return 'previously executed case removed: '+row.key
    if(row.outcome==='Passed'&&map.get(row.key)!=='Passed'&&!reviewableKeys.includes(row.key))return 'previously passing case regressed: '+row.key
  }
  return null
}
export function testingRoleRetry(error,role,mode,retry,limit,alreadyUsed,unsafe){
  return !unsafe&&!alreadyUsed&&role==='testing'&&mode==='RED'&&retry<Math.min(limit,1)&&/^Testing repeated forbidden production writes:/.test(String(error?.message??error))
}

// Bounded conservative method extraction: no overloaded, nested, partial or
// preprocessor-dependent declaration guesses. Unknown syntax fails closed.
function testMethodBody(source,name,qualifiedMethod){
  if(typeof source!=='string'||source.length>131072||source.includes('"""')||/^\s*#/m.test(source))return null
  const masked=source.replace(/@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,m=>m.replace(/[^\r\n]/g,' '))
  const namespaces=[...masked.matchAll(/\bnamespace\s+([\w.]+)\s*[;{]/g)]
  const types=[...masked.matchAll(/\b(?:(?:public|internal|private|protected|sealed|static|abstract)\s+)*class\s+([A-Za-z_]\w*)\b/g)]
  if(namespaces.length>1||types.length!==1||/\bpartial\s+class\b/.test(masked))return null
  const owner=(namespaces[0]?namespaces[0][1]+'.':'')+types[0][1]
  if(qualifiedMethod!==owner+'.'+name)return null
  const declarations=[...masked.matchAll(new RegExp('\\b(?:public|private|internal|protected)\\s+(?:(?:static|async|virtual|override|sealed)\\s+)*(?:void|Task|ValueTask|[\\w.]+)\\s+'+name+'\\s*\\([^{};]*?\\)\\s*\\{','g'))]
  if(declarations.length!==1)return null
  const start=declarations[0].index+declarations[0][0].length-1
  let depth=1,i=start+1
  for(;i<masked.length&&depth;i++){if(masked[i]==='{')depth++;else if(masked[i]==='}')depth--}
  return depth?null:source.slice(start,i)
}
export function reviewableRedTransitions(original,current,sources,readSource){
  const currentMap=new Map(current.map(r=>[r.key,r.outcome])),out=[]
  for(const row of original){
    if(row.outcome!=='Passed'||currentMap.get(row.key)!=='Failed')continue
    let identity;try{identity=JSON.parse(row.key)}catch{continue}
    const method=identity?.[4],name=typeof method==='string'?method.split('.').at(-1):null
    if(!name||!/^[A-Za-z_]\w*$/.test(name))continue
    const matches=sources.flatMap(({path,source})=>{
      const before=testMethodBody(source,name,method),after=testMethodBody(readSource(path),name,method)
      return before!==null&&after!==null?[{path,before,after}]:[]
    })
    if(matches.length!==1||matches[0].before===matches[0].after)continue
    out.push({key:row.key,method,path:matches[0].path,from:'Passed',to:'Failed'})
  }
  return out
}
// Keep immutable evidence in the host; avoid duplicating it in author prompts.
export function compactRegisteredTestingPayload(payload){
  const {baselineFailureRows,confirmedProjectConventions,referencePaths,publicApiFacts,friendAssemblyCandidates,discoveredFacts,registeredScope,...rest}=payload
  // Requirements retain exact quotes; the full user request remains the
  // source of truth for qualifications outside the summarized architecture.
  const baseline=payload.baseline??{}
  const {recoveryFailures,...brief}=baseline
  return {...rest,registeredScope:true,baseline:{...brief,...(recoveryFailures?{recovery:true}:{}),failureCount:baseline.failures?.length??0},...(confirmedProjectConventions?.length?{confirmedProjectConventions}:{}),...(publicApiFacts?.length?{publicApiFacts}:{}),...(friendAssemblyCandidates?.length?{friendAssemblyCandidates}:{}),...(referencePaths?.length?{referencePaths:[...new Set(referencePaths)].slice(0,12)}:{})}
}

// Reject a proven dependency on a later-owned stub, without filtering the
// suite or assigning a failure from a filename/semantic guess. Shared files
// and assertion-only failures still require independent semantic review.
export function futureRedScopeIssue(task,futureTasks,failures){
  const owned=new Set((task.codingFiles??[]).map(p=>p.toLowerCase()))
  const later=[...new Set(futureTasks.flatMap(t=>t.codingFiles??[]))].filter(p=>/\.cs$/i.test(p)&&!owned.has(p.toLowerCase()))
  if(!later.length)return null
  for(const row of failures){
    if(redFailureCause(row,{codingFiles:later,testFiles:task.testFiles??[]})!=='not-implemented')continue
    const path=compactFailureLocation(row,{codingFiles:later}).production?.path
    if(path)return {path,testName:row.name,reason:'Existing RED crosses task boundary: '+row.name+' fails in later-owned '+path+'. Replan the inseparable recovery increment; preserve and execute the whole test project.'}
  }
  return null
}
