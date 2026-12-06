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
  if(!raw||!Array.isArray(raw.tasks))throw new PlanValidationError('PLAN_TASKS','tasks','planning must return tasks array')
  const questions=raw.questions===undefined?[]:raw.questions
  if(!Array.isArray(questions)||questions.length>10||questions.some(q=>typeof q!=='string'||!q.trim()||q.length>2000))throw new PlanValidationError('PLAN_QUESTIONS','questions','invalid planning questions')
  if(questions.length&&raw.tasks.length)throw new PlanValidationError('PLAN_MIXED_OUTPUT','questions','planning cannot return both tasks and clarification; return either tasks with no questions or questions with an empty tasks array')
  return questions
}

/** Native glob's basename-only patterns already search recursively. */
export function planningReadKey(name,args) {
  if(typeof args==='string')try{args=JSON.parse(args)}catch{args={}}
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
// Only actual discovered project paths are ranked; never invent a directory.
export function planningPlacementHints(request,projects,limit=6){
  if(!/\b(?:console|command.line|cli|utility|standalone|tool)\b|консоль|утилит/iu.test(request))return []
  if(/\b(?:backend|service|server|worker)\b|сервис/iu.test(request))return []
  return [...new Set(projects)].filter(p=>/(?:^|\/)(?:Tools|Utilities|Cli|ConsoleApps)(?:\/|$)/i.test(p)).sort().slice(0,limit)
}
// Derive actual source roots from observed project path components; do not
// assume Src or Tools is a direct child of the repository root.
export function planningSourceRoots(request,projects,limit=6){
  if(!/\b(?:console|command.line|cli|utility|standalone|tool)\b|консоль|утилит/iu.test(request))return []
  const roots=new Map()
  for(const p of projects){
    const parts=p.split('/')
    for(let i=0;i<parts.length-1;i++)if(/^(?:src|source|sources)$/i.test(parts[i])){
      const prefix=parts.slice(0,i+1).join('/')
      roots.set(prefix,(roots.get(prefix)??0)+1)
    }
  }
  return [...roots].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,limit).map(([p])=>p)
}
export function planningReadDenial(name,args,byteSize,seen) {
  if(seen.has(planningReadKey(name,args)))return 'identical discovery already succeeded; reuse its result or narrow the query'
  if(name==='glob'&&typeof args.pattern==='string'&&(args.pattern.replaceAll('\\','/').trim()==='*'||/(?:^|\/)\*\*(?:\/\*)?\/?$/.test(args.pattern.replaceAll('\\','/'))))return 'unfiltered recursive glob includes generated binaries; use a specific name or extension such as *.csproj, *.cs or *.sln'
  if(name==='read'&&byteSize>32768&&(!Number.isInteger(args.limit)||args.limit<1||args.limit>200))return 'large file: use grep for relevant entries or read with limit <= 200'
  if(name==='read'&&/(?:^|[\\/])Directory\.Packages\.props$/i.test(args.file_path??'')&&(!Number.isInteger(args.limit)||args.limit<1||args.limit>200))return 'central package catalogue: use supplied project conventions or targeted grep/read with limit <= 200'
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
  return /^(?:fix|implement|refactor|исправь|почини|реализуй|доработай)(?:[.!])?$/iu.test(text)||/^(?:implement|create|add|fix|refactor|modify|update|remove|rename|write|change|extend|complete|continue)\s+\S/i.test(text)||
    /^(?:реализуй|создай|добавь|исправь|почини|измени|обнови|удали|переименуй|перепиши|напиши|отрефактори|расширь|продолжи|заверши)\s+\S/iu.test(text)
}

export function planApprovalResponse(pending) {
  const token=pending.token
  return {status:'awaiting_plan_approval',plan:pending.plan,protectedFiles:pending.controlFiles,
    approvalRequiredFor:pending.controlFiles.length?'Explicit approval of the listed protected files and frozen plan':'Plan review',
    approvalCommand:'APPROVE '+token,revisionInstructions:'REVISE '+token+' <changes>',
    cancelCommand:'CANCEL '+token,rejectCommand:'REJECT '+token}
}

// Recoverable plan contract defects, never an authorization grant.
export class PlanScopeError extends Error {
  constructor(message,code='PLAN_SCOPE',path=null){
    super(message)
    this.name='PlanScopeError';this.code=code;this.path=path
  }
}
export class PlanValidationError extends PlanScopeError {
  constructor(code,path,detail){
    super(code+' at '+path+': '+detail,code,path)
    this.name='PlanValidationError'
  }
}
export function planningDiagnostic(error){
  return {code:error.code??'PLAN_SCOPE',path:error.path??null,reason:error.message}
}
// Acceptance IDs are local to a task and have no cross-references in planSchema.
// Canonicalize only collisions in a tentative plan, keeping every criterion and
// reserving all original IDs so a generated suffix cannot steal a later ID.
export function uniqueCriterionIds(criteria,onRename=()=>{}){
  const reserved=new Set(criteria.map(c=>c.id)),used=new Set()
  return criteria.map((c,index)=>{
    if(!used.has(c.id)){used.add(c.id);return c}
    let suffix=2,id
    do{const tail='-'+suffix++;id=c.id.slice(0,48-tail.length)+tail}while(reserved.has(id)||used.has(id))
    used.add(id);onRename({index,originalId:c.id,id})
    return {...c,id}
  })
}

// Direct cross-assembly calls are an explicit frozen contract; older plans
// still receive conservative checks of their actual API declarations.
export function validateDirectTestApis(task,path){
  if(task.testApi===undefined)return undefined
  const fail=(field,detail)=>{throw new PlanValidationError('PLAN_TEST_API',path+'.testApi'+field,detail)}
  if(!Array.isArray(task.testApi)||task.testApi.length>64)fail('','expected bounded array')
  const keys=new Set()
  return task.testApi.map((api,i)=>{
    const field='['+i+']'
    if(!api||typeof api.path!=='string'||!task.codingFiles.includes(api.path)||!/\.cs$/i.test(api.path))fail(field+'.path','must identify an assigned production C# source')
    if(typeof api.type!=='string'||!/^\w+(?:\.\w+)*$/.test(api.type)||api.type.length>300||typeof api.member!=='string'||!/^\w+$/.test(api.member)||api.member.length>100)fail(field,'expected qualified type and exactly ONE bare member identifier (e.g. Execute); no signature, parameters, modifiers, combined declarations or prose. Put behavior and signatures in review criteria, one testApi row per member')
    const key=JSON.stringify([api.path,api.type,api.member])
    if(keys.has(key))fail(field,'duplicate API')
    keys.add(key);return {path:api.path,type:api.type,member:api.member}
  })
}
export function declaredTestMembers(desc,type){
  return [...String(desc??'').matchAll(/\bpublic\s+(?:(?:static|async|virtual|override|sealed|new)\s+)*[\w.]+(?:\s*<[^;()]+>)?(?:\[\])?\??\s+([\w.]+)\s*\(/g)].map(m=>m[1]).filter(n=>n.split('.').at(-1)!=='Main'&&(!n.includes('.')||n.split('.').at(-2)===type)).map(n=>n.split('.').at(-1))
}
export function behavioralDirectTestReviews(task){
  return task.criteria.filter(c=>c.kind==='review'&&task.testFiles.includes(c.target)&&!/\b(?:process integration|reflection|black.box|process.only|end.to.end executable)\b/i.test(c.desc??''))
}
// Only an explicit structured choice is authoritative; evaluated project facts
// may supply a missing value. Prose mentions are never framework selection.
export function plannedFramework(task){return task?.testFramework??null}
export function scaffoldTask(task,writablePaths){
  return {...task,codingFiles:[...writablePaths],criteria:task.criteria.filter(c=>c.kind==='build'||c.kind==='test')}
}

export function scaffoldDiscoveryDenial(name,args,writablePaths,normalize,testProjects=[]){
  if(name!=='glob'&&name!=='grep'&&name!=='read')return null
  const raw=name==='read'?args.file_path:args.path
  if(typeof raw==='string'&&/(?:^|[\\/])(?:obj|bin)(?:[\\/]|$)/i.test(raw))return 'generated output is read-only Host diagnostics; do not inspect or edit build artifacts during scaffold'
  if(typeof raw==='string'&&/\.slnx?$/i.test(raw)){
    let path;try{path=normalize(raw)}catch{return null}
    if(!writablePaths.includes(path))return 'scaffold does not own this solution; reuse planning context and read the relevant project/props instead. Do not register projects or satisfy final solution criteria here.'
  }
  if(name==='read'&&typeof raw==='string'&&/\.csproj$/i.test(raw)){
    let path;try{path=normalize(raw)}catch{return null}
    if(!writablePaths.includes(path)&&(testProjects.includes(path)||/(?:^|[./_-])(?:Tests|UnitTests|IntegrationTests)\.csproj$/i.test(path)))return 'scaffold: test project conventions are for Testing; reuse confirmed production project facts instead'
  }
  if(typeof raw==='string'&&/(?:^|[\\/])Directory\.Packages\.props$/i.test(raw)){
    let path;try{path=normalize(raw)}catch{return null}
    if(!writablePaths.includes(path)){
      if(name==='read')return 'scaffold: do not read the central package catalogue; use confirmed project facts or targeted grep for a necessary production package'
      if(name==='grep'&&/MSTest|NUnit|xunit|FluentAssertions|Microsoft\.NET\.Test\.Sdk|Test\.Sdk/i.test(args.pattern??''))return 'scaffold: test dependencies belong to Testing; do not research them during production scaffolding'
    }
  }
  if(name==='glob'&&typeof args.pattern==='string'&&/(?:^|[\\/])\*\*(?:[\\/]).*(?:Directory\.(?:Build|Packages)|\.slnx?)/i.test(args.pattern))return 'scaffold: use exact project/props paths in planning context or a targeted basename; do not scan unrelated repository trees'
  return null
}

// Only complete, small successful read results are shared across a correction.
// Denied/error outputs are never captured. No session-log rewriting.
export function planningObservationText(value,depth=0){
  if(depth>5||value===null||value===undefined)return undefined
  if(typeof value==='string')return value
  if(Array.isArray(value)){
    if(value.length&&value.every(b=>b?.type==='text'&&typeof b.text==='string'))return value.map(b=>b.text).join('\n')
    return undefined
  }
  if(typeof value!=='object'||value.isError===true||value.kind==='error'||value.error)return undefined
  for(const k of ['content','message','value','result','output','text','data','payload']){
    const candidate=planningObservationText(value[k],depth+1)
    if(typeof candidate==='string'&&candidate.trim()&&!/^\s*Error:/i.test(candidate))return candidate
  }
  return undefined
}
export function rememberPlanningRead(entries,name,args,value){
  if(!['read','glob','grep'].includes(name))return false
  if(typeof args==='string')try{args=JSON.parse(args)}catch{return false}
  if(!args||typeof args!=='object'||Array.isArray(args))return false
  value=planningObservationText(value)
  if(typeof value!=='string'||!value.trim()||value.length>10000||/^\s*Error:/i.test(value))return false
  const key=planningReadKey(name,args)
  if(entries.some(e=>e.key===key))return true
  const item={key,name,args:{...args},value}
  // Keep the actual read evidence first; broad grep/glob results must not
  // crowd out the project files the architect inspected.
  const next=[...entries,item]
  while(next.length>20||JSON.stringify(next).length>28000){
    const index=next.findIndex(e=>e!==item&&e.name!=='read')
    if(index<0){if(name!=='read')return false;next.shift()}
    else next.splice(index,1)
  }
  if(!next.includes(item))return false
  entries.splice(0,entries.length,...next)
  return true
}
export function cleanPlanningContext(raw){
  if(!raw||!Array.isArray(raw.tasks))return raw
  return {...raw,tasks:raw.tasks.map(task=>{
    if(typeof task.context!=='string')return task
    const context=task.context.split(/\r?\n/).filter(line=>!/harness-dsh:.*(?:denied|outside the assigned role|frozen task scope|already succeeded|unfiltered recursive glob)|\b(?:UNKNOWN_TOOL|PERMISSION_DENIED|sandbox_permissions|danger-full-access)\b/i.test(line)).join('\n').trim()
    return {...task,context}
  })}
}


// DSH v4 immutable session events carry calls and settled messages separately.
// Reconstruct only this child's observed read-only calls; never replay tools.
export function rememberPlanningSessionReads(entries,events){
  const calls=new Map(),paths=[]
  for(const event of (Array.isArray(events)?events.slice(-2048):[])){
    const data=event?.data
    if(event?.type==='tool/call'&&['read','glob','grep'].includes(data?.name)&&typeof data.callId==='string'){
      let args=data.arguments
      if(typeof args==='string')try{args=JSON.parse(args)}catch{continue}
      if(args&&typeof args==='object'&&!Array.isArray(args))calls.set(data.callId,{name:data.name,args})
    }else if(event?.type==='tool/result'){
      const message=data?.message,call=calls.get(message?.toolCallId??message?.source?.callId)
      if(!call||message?.isError!==false)continue
      rememberPlanningRead(entries,call.name,call.args,message)
      if(call.name==='read'&&typeof call.args.file_path==='string')paths.push(call.args.file_path)
    }
  }
  return [...new Set(paths)]
}


// Share bounded observed evidence from all three discovery tools. Reserve
// room per tool so file reads do not crowd out searches or project inventory.
export function planAuditEvidence(entries){
  const valid=(Array.isArray(entries)?entries:[]).filter(r=>['read','grep','glob'].includes(r?.name)&&typeof r.value==='string'&&r.value.trim()&&r.args&&typeof r.args==='object'&&!Array.isArray(r.args)&&JSON.stringify(r.args).length<=1000)
  const selected=new Set()
  for(const name of ['read','grep','glob'])for(const row of valid.filter(r=>r.name===name).slice(0,4))selected.add(row)
  for(const row of valid){if(selected.size>=12)break;selected.add(row)}
  return valid.filter(row=>selected.has(row)).map(({name,args,value})=>({tool:name,args:{...args},excerpt:value.slice(0,1200),truncated:value.length>1200}))
}
