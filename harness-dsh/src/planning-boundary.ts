// Explicit continuation commands are interpreted only from a direct user event.
export function continuation(pending, request) {
  const reply=request.trim()
  const match=/^(APPROVE|CANCEL|REJECT|ANSWER|REVISE) ([a-f0-9-]{36})(?:\s+([\s\S]+))?$/.exec(reply)
  if(!match) {
    if(pending)return {action:'waiting'}
    if(/^(APPROVE|CANCEL|REJECT|ANSWER|REVISE)(?:\s|$)/.test(reply))return {action:'invalid'}
    return {action:'new'}
  }
  if(!pending||match[2]!==pending.token)return {action:'invalid'}
  const [,command,,body]=match
  if(['CANCEL','REJECT'].includes(command)&&!body)return {action:'cancel'}
  if(pending.kind==='approval'&&command==='APPROVE'&&!body)return {action:'approve'}
  if(pending.kind==='approval'&&command==='REVISE'&&body?.trim())return {action:'revise',text:body.trim()}
  if(pending.kind==='clarification'&&command==='ANSWER'&&body?.trim())return {action:'answer',text:body.trim()}
  return {action:'invalid'}
}

export function validateQuestions(raw) {
  if(!raw||!Array.isArray(raw.tasks))throw Error('planning must return tasks array')
  const questions=raw.questions===undefined?[]:raw.questions
  if(!Array.isArray(questions)||questions.length>10||questions.some(q=>typeof q!=='string'||!q.trim()||q.length>2000))throw Error('invalid planning questions')
  if(questions.length&&raw.tasks.length)throw new PlanScopeError('planning cannot return both tasks and clarification; return either tasks with no questions or questions with an empty tasks array')
  return questions
}

/** Native glob's basename-only patterns already search recursively. */
export function planningReadKey(name,args) {
  const a={...args}
  for(const k of ['path','file_path'])if(typeof a[k]==='string')a[k]=a[k].replaceAll('\\','/').replace(/^\.\//,'')
  if(name==='glob'&&typeof a.pattern==='string'&&/^\*\*\/[^/]+$/.test(a.pattern))a.pattern=a.pattern.slice(3)
  if(name==='glob'||name==='grep')a.path=a.path||'.'
  return name+':'+JSON.stringify(Object.fromEntries(Object.entries(a).sort(([a],[b])=>a.localeCompare(b))))
}
/** A bounded hint, not the authority used by path validation. */
export function planningTestHints(request,projects,limit=8) {
  const terms=[...new Set((request.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu)??[]).filter(x=>!['test','tests','project','projects','solution','create','application','console','existing','unit','using','support','framework'].includes(x)))]
  const score=p=>terms.reduce((n,t)=>n+(p.split('/').at(-1).toLowerCase().includes(t)?3:0),0)
  return [...projects].sort((a,b)=>score(b)-score(a)||a.localeCompare(b)).slice(0,limit)
}
export function planningReadDenial(name,args,byteSize,seen) {
  if(seen.has(planningReadKey(name,args)))return 'identical discovery already succeeded; reuse its result or narrow the query'
  if(name==='glob'&&typeof args.pattern==='string'&&(args.pattern.replaceAll('\\','/').trim()==='*'||/(?:^|\/)\*\*(?:\/\*)?\/?$/.test(args.pattern.replaceAll('\\','/'))))return 'unfiltered recursive glob includes generated binaries; use a specific name or extension such as *.csproj, *.cs or *.sln'
  if(name==='read'&&byteSize>32768&&(!Number.isInteger(args.limit)||args.limit<1||args.limit>200))return 'large file: use grep for relevant entries or read with limit <= 200'
  if(name==='grep'&&/\.slnx?$/i.test(args.path??'')&&(/TargetFramework|LangVersion|OutputType|PackageReference/i.test(args.pattern??'')||args.pattern==='Project\\("'))return 'search a specific project name in a solution; read project properties from .csproj or .props'
  return null
}

// Normalize only path separators, never resolve traversal, absolute paths or
// alternate streams into an authorized scope. The host still checks Git,
// symlinks/junctions, protected files and role ownership.
export function normalizePlanPath(value) {
  if(typeof value!=='string'||!value.trim()||/[\0\r\n:]/.test(value))throw Error('invalid plan path')
  const path=value.replaceAll('\\','/')
  if(path.split('/').some(p=>!p||p==='.'||p==='..'||p.endsWith('.')||p.endsWith(' ')))throw Error('invalid plan path: '+value)
  return path
}

// Only clear, imperative change requests are routed before root discovery.
// Ambiguous requests and read-only questions retain the existing read access.
// This is a routing optimization, not an authorization boundary.
export function directChangeRequest(request) {
  if(typeof request!=='string')return false
  const text=request.trim().replace(/^PLAN APPROVAL:\s*/i,'').replace(/^(?:please\s+|пожалуйста,?\s+)/i,'')
  if(/^(?:how|why|what|where|can|could|would|should|explain|review|analy[sz]e|inspect|show)\b/i.test(text))return false
  // Do not route explicitly requested informational artifacts as code edits.
  if(/^(?:write|create|add)\s+(?:(?:a|an|the)\s+)?(?:summary|report|list|explanation|review|description)\b/i.test(text)||/^(?:напиши|создай|добавь)\s+(?:отч[её]т|список|объяснение|описание|резюме)(?:\s|$)/iu.test(text))return false
  return /^(?:implement|create|add|fix|refactor|modify|update|remove|rename|write|change)\s+\S/i.test(text)||
    /^(?:реализуй|создай|добавь|исправь|почини|измени|обнови|удали|переименуй|перепиши|напиши|отрефактори)\s+\S/iu.test(text)
}

export function planApprovalResponse(pending) {
  const token=pending.token
  return {status:'awaiting_plan_approval',plan:pending.plan,protectedFiles:pending.controlFiles,
    approvalRequiredFor:pending.controlFiles.length?'Explicit approval of the listed protected files and frozen plan':'Plan review',
    approvalCommand:'APPROVE '+token,revisionInstructions:'REVISE '+token+' <changes>',
    cancelCommand:'CANCEL '+token,rejectCommand:'REJECT '+token}
}

// Recoverable plan contract defects, never an authorization grant.
export class PlanScopeError extends Error {}

export function scaffoldTask(task,writablePaths){
  return {...task,codingFiles:[...writablePaths],criteria:task.criteria.filter(c=>c.kind==='build'||c.kind==='test')}
}

export function scaffoldDiscoveryDenial(name,args,writablePaths,normalize){
  if(name!=='glob'&&name!=='grep'&&name!=='read')return null
  const raw=name==='read'?args.file_path:args.path
  if(typeof raw==='string'&&/\.slnx?$/i.test(raw)){
    let path;try{path=normalize(raw)}catch{return null}
    if(!writablePaths.includes(path))return 'scaffold does not own this solution; reuse planning context and read the relevant project/props instead. Do not register projects or satisfy final solution criteria here.'
  }
  if(name==='glob'&&typeof args.pattern==='string'&&/(?:^|[\\/])\*\*(?:[\\/]).*(?:Directory\.(?:Build|Packages)|\.slnx?)/i.test(args.pattern))return 'scaffold: use exact project/props paths in planning context or a targeted basename; do not scan unrelated repository trees'
  return null
}

// Only complete, small successful read results are shared across a correction.
// Denied/error outputs are never captured. No session-log rewriting.
export function rememberPlanningRead(entries,name,args,value){
  if(!['read','glob','grep'].includes(name)||typeof value!=='string'||!value.trim()||value.length>1800)return
  const key=planningReadKey(name,args)
  if(entries.some(e=>e.key===key)||entries.length>=6)return
  const item={key,name,args:{...args},value}
  if(JSON.stringify([...entries,item]).length>6000)return
  entries.push(item)
}
export function cleanPlanningContext(raw){
  if(!raw||!Array.isArray(raw.tasks))return raw
  return {...raw,tasks:raw.tasks.map(task=>{
    if(typeof task.context!=='string')return task
    const context=task.context.split(/\r?\n/).filter(line=>!/harness-dsh:.*(?:denied|outside the assigned role|frozen task scope|already succeeded|unfiltered recursive glob)|\b(?:UNKNOWN_TOOL|PERMISSION_DENIED|sandbox_permissions|danger-full-access)\b/i.test(line)).join('\n').trim()
    return {...task,context}
  })}
}
