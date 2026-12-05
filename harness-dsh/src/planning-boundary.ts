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
  return /^(?:fix|implement|refactor|исправь|почини|реализуй|доработай)(?:[.!])?$/iu.test(text)||/^(?:implement|create|add|fix|refactor|modify|update|remove|rename|write|change)\s+\S/i.test(text)||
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

// Validate explicit C# console entry-point requirements before freezing the
// engineering contract. This is a targeted lexical check, not a C# compiler.
export function validateConsoleEntryPoints(tasks){
  for(const task of tasks){
    if(!task.codingFiles.some(p=>/\.cs$/i.test(p))||!task.criteria.some(c=>c.kind==='build'&&/\.csproj$/i.test(c.target)))continue
    const texts=[task.objective,...task.criteria.filter(c=>c.kind==='review').map(c=>c.desc)]
    const all=texts.join('\n')
    if(!/\b(?:console|entry[\s-]?point|OutputType\s*[:=]?\s*Exe)\b|консоль|точк[аиу]\s+входа/iu.test(all))continue
    const fail=detail=>{throw new PlanScopeError('invalid C# console entry-point contract for '+task.id+': '+detail+'. Keep static Main() or Main(string[] args) with void, int, Task or Task<int> return type; put injected I/O in a separate testable Run(TextReader, TextWriter) or equivalent method. Preserve the user behavior and scope.','PLAN_CONSOLE_ENTRY_POINT','tasks.'+task.id+'.criteria')}
    for(const text of texts){
      // Do not reject an explicitly non-entry-point overload where a valid
      // entry point is separately specified. The compiler is authoritative.
      const separateOverload=/\boverload\b|перегруз/iu.test(text)&&/\bMain\s*\(\s*(?:string\s*\[\s*\]\s*(?:\w+)?)?\s*\)/.test(text)
      if(separateOverload)continue
      for(const m of text.matchAll(/\bMain\s*\(([^()\r\n]{0,500})\)/g)){
        const params=m[1].trim()
        if(/,|\b(?:TextReader|TextWriter|StreamReader|StreamWriter|CancellationToken)\b/.test(params))fail('Main('+params+') cannot be the executable entry point')
        if(/^(?:(?:System\.)?(?:String|string)\b(?!\s*\[)|(?:int|bool|decimal|double|object|char|long)\b)/.test(params))fail('Main('+params+') has an unsupported entry-point parameter')
        const preceding=text.slice(Math.max(0,m.index-140),m.index)
        const declared=/\bstatic\s+(?:async\s+)?([\w.]+(?:\s*<\s*[\w.]+\s*>)?)\s+(?:[\w.]+\.)?$/.exec(preceding)
        if(declared&&!/^(?:void|int|System\.Void|System\.Int32|(?:System\.Threading\.Tasks\.)?Task(?:\s*<\s*(?:int|System\.Int32)\s*>)?)$/.test(declared[1]))fail('unsupported Main return type '+declared[1])
        if(/\bstatic\s+async\s+void\s+(?:[\w.]+\.)?$/.test(preceding))fail('async void Main is not a supported entry point')
        if(/\b(?:public|private|internal|protected)\s+(?:async\s+)?(?:void|int|(?:System\.Threading\.Tasks\.)?Task(?:\s*<\s*int\s*>)?)\s+(?:[\w.]+\.)?$/.test(preceding))fail('the entry point must be static')
      }
      const injected=/\bMain\b(?:\s*\([^()\r\n]*\))?\s+(?:method\s+)?(?:(?:must|should|will|can)\s+)?(?:accepts?|takes?|receives?)\b[^.;\r\n]{0,100}\b(?:TextReader|TextWriter|StreamReader|StreamWriter)\b/i.exec(text)
      if(injected&&!/\b(?:does not|must not|should not|no injected|without|delegates?)\b/i.test(injected[0]))fail('Main is required to accept injected I/O parameters')
    }
  }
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
export function plannedFramework(task){
  const found=[...new Set((String(task.objective??'').match(/\b(?:NUnit|MSTest|xUnit)\b/gi)??[]).map(x=>x.toLowerCase()))]
  if(task.testFramework&&found.length===1&&found[0]!==task.testFramework)throw new PlanScopeError('test framework field conflicts with objective for '+task.id,'PLAN_FRAMEWORK_CONFLICT','tasks.'+task.id+'.testFramework')
  return task.testFramework??(found.length===1?found[0]:null)
}
export function validateFrameworkContinuity(previous,next){
  if(!Array.isArray(previous))return
  for(const task of next){
    const old=previous.find(t=>t?.id===task.id),before=old&&plannedFramework(old),after=plannedFramework(task)
    if(before&&before!==after)throw new PlanScopeError('unrelated plan correction changed test framework for '+task.id+' from '+before+' to '+(after??'unspecified')+'; preserve the framework unless the user explicitly revises the requirement','PLAN_FRAMEWORK_DRIFT','tasks.'+task.id+'.testFramework')
  }
}
// Detect explicit cross-assembly contradictions, not every internal type.
export function validateTestableApiContracts(tasks){
  for(const task of tasks){
    if(!task.tdd||!task.testFiles.some(p=>/\.csproj$/i.test(p)))continue
    const reviews=task.criteria.filter(c=>c.kind==='review')
    const production=reviews.filter(c=>task.codingFiles.includes(c.target))
    const tests=reviews.filter(c=>task.testFiles.includes(c.target))
    const testNames=task.testFiles.filter(p=>/\.csproj$/i.test(p)).map(p=>p.split('/').at(-1).replace(/\.csproj$/i,''))
    const friend=production.some(c=>/\bInternalsVisibleTo(?:Attribute)?\b/.test(c.desc)&&testNames.some(n=>c.desc.includes(n))&&!/\b(?:no|without|not|avoid)\s+InternalsVisibleTo\b/i.test(c.desc))
    const directTests=behavioralDirectTestReviews(task)
    for(const c of production){
      const fail=detail=>{throw new PlanScopeError('invalid cross-assembly API contract for '+task.id+': '+detail+' in '+c.target+' is required for direct tests in a separate assembly. Correct the plan to expose an accessible API, or explicitly plan and verify a matching friend assembly in approved files. Preserve a legal Main and all requested behavior; do not expand write scope silently.','PLAN_CROSS_ASSEMBLY_API','tasks.'+task.id+'.criteria.'+String(c.id??c.target))}
      const types=[...c.desc.matchAll(/\b(internal|file)\s+(?:(?:static|sealed|abstract)\s+)*(?:(?:class|struct|record(?:\s+class|\s+struct)?)\s+(\w+)|(\w+)\s+class)\b/g)]
      for(const t of types){
        const type=t[2]??t[3]
        // A distinct explicitly qualified facade is not the internal Program.
        const qualified=directTests.some(v=>new RegExp('\\b'+type+'\\.\\w+\\s*\\(').test(v.desc))
        const distinctRun=/\b(?!Program\b)\w+\.Run\s*\(/.test(c.desc)&&type==='Program'&&!/\bProgram\.Run\s*\(/.test(c.desc)
        const declaredRun=/\b(?:testable\s+(?:Program\.)?Run|(?:public|internal|private|protected)\s+(?:static\s+)?(?:void|int|Task(?:\s*<\s*int\s*>)?)\s+(?:Program\.)?Run)\s*\(/i.test(c.desc)
        const directRun=!distinctRun&&declaredRun&&directTests.some(v=>/\bRun\s*\(\s*(?:System\.IO\.)?TextReader\b/.test(v.desc))
        const structured=task.testApi?.some(a=>a.path===c.target&&a.type.split('.').at(-1)===type)
        const exposed=directTests.length>0&&declaredTestMembers(c.desc,type).length>0
        if((qualified||directRun||structured||exposed)&&(t[1]==='file'||!friend))fail(t[1]+' '+type)
      }
      for(const m of c.desc.matchAll(/\b(private|internal|protected)\s+(?:static\s+)?(?:void|int|decimal|bool|string|Task(?:<int>)?)\s+(\w+)\s*\(/g)){
        if(m[2]==='Main')continue
        if(directTests.some(v=>new RegExp('\\b'+m[2]+'\\s*\\(').test(v.desc))&&(m[1]!=='internal'||!friend))fail(m[1]+' '+m[2])
      }
    }
  }
}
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
export function rememberPlanningRead(entries,name,args,value){
  if(!['read','glob','grep'].includes(name))return
  // Native DSH versions may return text blocks rather than a string.
  // Retain only complete successful text; never truncate a source excerpt.
  const blocks=Array.isArray(value)?value:Array.isArray(value?.content)?value.content:null
  if(blocks&&blocks.every(b=>b?.type==='text'&&typeof b.text==='string'))value=blocks.map(b=>b.text).join('\n')
  if(typeof value!=='string'||!value.trim()||value.length>10000||/^\s*Error:/i.test(value))return
  const key=planningReadKey(name,args)
  if(entries.some(e=>e.key===key)||entries.length>=20)return
  const item={key,name,args:{...args},value}
  if(JSON.stringify([...entries,item]).length>28000)return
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
