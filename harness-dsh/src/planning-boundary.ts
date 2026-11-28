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
  if(questions.length&&raw.tasks.length)throw Error('planning cannot return both tasks and clarification')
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
  if(name==='read'&&byteSize>32768&&(!Number.isInteger(args.limit)||args.limit<1||args.limit>200))return 'large file: use grep for relevant entries or read with limit <= 200'
  if(name==='grep'&&/\.slnx?$/i.test(args.path??'')&&(/TargetFramework|LangVersion|OutputType|PackageReference/i.test(args.pattern??'')||args.pattern==='Project\\("'))return 'search a specific project name in a solution; read project properties from .csproj or .props'
  return null
}
