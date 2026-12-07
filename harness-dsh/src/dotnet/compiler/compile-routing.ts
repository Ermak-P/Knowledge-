import {behavioralDirectTestReviews,declaredTestMembers} from '../../core/planning/planning-boundary.ts'
// Deliberately conservative source inspection. Not a C# binder.
export function publicApiFacts(path,source,includeModifiers=false,includeClassKind=false){
  if(typeof source!=='string'||source.length>131072||source.includes('"""'))return []
  // Keep braces in actual code only; this is a bounded lexical hint.
  const code=source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,' ')
  const namespaces=[...code.matchAll(/\bnamespace\s+([\w.]+)\s*[;{]/g)]
  if(namespaces.length>1||/\bpartial\s+(?:class|struct|record)\b/.test(code))return []
  const ns=namespaces[0]?.[1],facts=[]
  const types=[...code.matchAll(/\b(?:(public|internal|file)\s+)?(?:(?:static|sealed|abstract|readonly)\s+)*(?:class|struct|record(?:\s+class|\s+struct)?)\s+(\w+)[^;{}]*\{/g)]
  let lastEnd=-1
  for(const t of types){
    if(t.index<lastEnd)return [] // nested public types are ambiguous
    const start=t.index+t[0].length
    let depth=1,i=start
    for(;i<code.length&&depth;i++){if(code[i]==='{')depth++;else if(code[i]==='}')depth--}
    if(depth)return []
    lastEnd=i
    const body=code.slice(start,i-1),type=t[2],qualifiedName=(ns?ns+'.':'')+type
    if(/\b(?:class|struct|record|interface)\s+\w+/.test(body))return []
    const methods=[]
    // Limit declarations to immediate members. Unknown overloads, nested
    // types, preprocessor branches and partial declarations remain advisory.
    if(/^\s*#/m.test(source))return []
    for(const m of body.matchAll(/\b(public|internal|private|protected)(?:\s+(internal|protected|private))?\s+(?:(?:static|virtual|override|async|sealed|new)\s+)*(?:(?:[\w.]+(?:<[^;{}()]+>)?(?:\[\])?|\([^;{}()]+\))\??)\s+(\w+)\s*\(/g)){
      let level=0
      for(const ch of body.slice(0,m.index)){if(ch==='{')level++;if(ch==='}')level--}
      if(level===0)methods.push({name:m[3],access:[m[1],m[2]].filter(Boolean).join(' '),...(includeModifiers?{isStatic:/\bstatic\b/.test(m[0])}:{})})
    }
    const members=[...new Set(methods.filter(m=>m.access==='public').map(m=>m.name))]
    facts.push({path,type,qualifiedName,access:t[1]??'internal',members,methods,...(includeClassKind?{isClass:/^(?:(?:public|internal|file|static|sealed|abstract|readonly)\s+)*(?:class|record\s+class)\s+/.test(t[0])}:{})})
  }
  return facts
}
// Only explicit source attributes or SDK items naming the exact test assembly
// are candidates. Conditional/inherited items and signing still need the compiler.
export function friendAssemblyFacts(sources,assembly){
  if(!assembly)return []
  const result=[]
  for(const {path,source} of sources){
    if(typeof source!=='string'||source.length>131072)continue
    const clean=source.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,'')
    if(/\.cs$/i.test(path)){
      if(/^\s*#/m.test(clean))continue
      for(const m of clean.matchAll(/\[\s*assembly\s*:\s*(?:System\.Runtime\.CompilerServices\.)?InternalsVisibleTo(?:Attribute)?\s*\(\s*"([^"]+)"\s*\)\s*\]/g))
        if(m[1].split(',')[0].trim()===assembly)result.push({path,assembly,declaration:m[1],kind:'attribute-candidate'})
    }else if(/\.csproj$/i.test(path)&&!/\bCondition\s*=|\bGenerateAssemblyInfo\s*>\s*false/i.test(clean)){
      for(const m of clean.matchAll(/<InternalsVisibleTo\s+Include\s*=\s*["']([^"']+)["']\s*\/>/gi))
        if(m[1]===assembly)result.push({path,assembly,declaration:m[1],kind:'sdk-item-candidate'})
    }
  }
  return result
}
export function plannedInternalType(requirements,type){
  return requirements.some(c=>new RegExp('\\binternal\\s+(?:(?:static|sealed|abstract)\\s+)*(?:class\\s+)?'+type+'\\b|\\binternal\\s+'+type+'\\s+class\\b').test(String(c.desc??'')))
}
function repairableAccess(a,m,requirements,friends){
  if(friends.length||plannedInternalType(requirements,a.type)||a.access==='file')return false
  if(requirements.some(c=>new RegExp('\\b(?:internal|private|protected)\\s+(?:(?:static|async|virtual)\\s+)*(?:[\\w.]+(?:<[^>]+>)?)\\s+'+m.name+'\\s*\\(').test(c.desc??'')))return false
  if(a.access==='internal'&&m.access==='public')return true
  // Widen a member only if its public accessibility is explicitly required.
  return a.access==='public'&&m.access!=='public'&&requirements.some(c=>new RegExp('\\bpublic\\s+(?:(?:static|async|virtual)\\s+)*(?:[\\w.]+(?:<[^>]+>)?)\\s+(?:'+a.qualifiedName.replace(/\./g,'\\.')+'\\.)?'+m.name+'\\s*\\(').test(c.desc??''))
}
// New class visibility is a project convention, not a model-authored API list.
export function newPublicClassIssues(path,source,previousSource){
  if(typeof source!=='string'||previousSource===undefined)return []
  const current=publicApiFacts(path,source,false,true)
  const prior=previousSource===null?[]:publicApiFacts(path,previousSource,false,true)
  // An unrecognized existing source shape is not authorization to widen it.
  if(typeof previousSource==='string'&&previousSource.trim()&&!prior.length)return []
  const existing=new Set(prior.map(t=>t.qualifiedName))
  return current.filter(t=>t.isClass&&t.access!=='public'&&!existing.has(t.qualifiedName)).map(t=>({path,type:t.qualifiedName,typeAccess:t.access,reason:'New C# class must be public; preserve pre-existing visibility',repairable:t.access!=='file'}))
}
// Explicit public architecture contract, independent of prose heuristics.
export function declaredPublicApiIssues(task,apis){
  const issues=[]
  for(const api of task.testApi??[]){
    const types=apis.filter(a=>a.path===api.path&&a.qualifiedName===api.type)
    const members=types.length===1?(types[0].methods??[]).filter(m=>m.name===api.member):[]
    if(types.length===1&&types[0].access==='public'&&members.some(m=>m.access==='public'))continue
    issues.push({...api,reason:'Declared public API member missing or inaccessible',repairable:types.length===1&&members.length<=1&&types[0].access!=='file'})
  }
  return issues
}
export function accessibilityIssues(task,apis,friends=[]){
  const reviews=task.criteria.filter(c=>c.kind==='review'),testReviews=behavioralDirectTestReviews(task)
  const issues=[]
  for(const a of apis){
    if(!task.codingFiles.includes(a.path))continue
    const declarations=reviews.filter(c=>c.target===a.path)
    // Direct-call intent must be established independently from actual source.
    for(const m of a.methods??[]){
      if(m.name==='Main'||(a.methods??[]).filter(x=>x.name===m.name).length!==1)continue
      const qualified=a.qualifiedName.replace(/\./g,'\\.')
      const explicit=declarations.some(c=>new RegExp('\\b'+qualified+'\\.'+m.name+'\\s*\\(').test(c.desc??''))
      const direct=declarations.some(c=>new RegExp('\\b'+m.name+'\\s*\\(').test(c.desc??''))&&testReviews.some(c=>!/\b(?:process integration|reflection|black.box)\b/i.test(c.desc??'')&&new RegExp('(?:^|[^\\w.])(?:'+qualified+'\\.|'+a.type+'\\.)?'+m.name+'\\s*\\(').test(c.desc??''))
      const structured=task.testApi?.some(api=>api.path===a.path&&api.type===a.qualifiedName&&api.member===m.name)
      const exposed=testReviews.length>0&&declarations.some(c=>declaredTestMembers(c.desc,a.type).includes(m.name))
      if(!explicit&&!direct&&!structured&&!exposed)continue
      const publicType=a.access==='public',publicMember=m.access==='public'
      if(publicType&&publicMember)continue
      const sameAssemblyPossible=['public','internal','protected internal'].includes(m.access)&&['public','internal'].includes(a.access)
      if(sameAssemblyPossible&&friends.length)continue // candidate, actual RED compiler decides
      issues.push({path:a.path,type:a.qualifiedName,member:m.name,typeAccess:a.access,memberAccess:m.access,reason:'direct cross-assembly test API is not accessible; no matching friend declaration established',repairable:repairableAccess(a,m,declarations,friends)})
    }
  }
  for(const api of task.testApi??[]){
    const candidates=apis.filter(a=>a.path===api.path&&a.qualifiedName===api.type)
    const methods=candidates.flatMap(a=>a.methods??[]).filter(m=>m.name===api.member)
    if(candidates.length!==1||!methods.length)issues.push({path:api.path,type:api.type,member:api.member,reason:'planned direct test API absent or not established by bounded source inspection; verify exact declaration',repairable:candidates.length===1})
    else if(methods.length>1&&(candidates[0].access!=='public'||methods.every(m=>m.access!=='public'))&&!friends.length)issues.push({path:api.path,type:api.type,member:api.member,reason:'direct test overloads or their containing type are inaccessible; resolve exact binding before Testing',repairable:false})
  }
  return issues.slice(0,20)
}
export function compileOwner(errors,apis,requirements,readLine,friends=[]){
  if(!errors?.length)return {owner:'testing',reason:'no located compiler diagnostics'}
  const planned=requirements.map(c=>String(c.desc??'')).join('\n')
  const routes=errors.map(e=>{
    if(e.code==='CS0122'){
      const symbol=/'([^']+)' is inaccessible due to its protection level/.exec(e.message??'')?.[1]
      const line=readLine(e.path,e.line)??''
      if(!symbol)return {owner:'testing',reason:'unresolved accessibility diagnostic'}
      const candidates=apis.filter(a=>[a.type,a.qualifiedName].includes(symbol)||symbol.startsWith(a.type+'.')||symbol.startsWith(a.qualifiedName+'.'))
      if(candidates.length!==1)return {owner:'testing',reason:'inaccessible declaration not uniquely established'}
      const a=candidates[0],escaped=a.qualifiedName.replace(/\./g,'\\.')
      const call=new RegExp('\\b'+escaped+'\\s*\\.\\s*(\\w+)\\s*\\(').exec(line)
      const methods=(a.methods??[]).filter(m=>m.name===call?.[1])
      const planned=requirements.filter(c=>c.target===a.path||!c.target)
      const intended=call&&planned.some(c=>new RegExp('\\b(?:'+escaped+'\\.)?'+call[1]+'\\s*\\(').test(String(c.desc??'')))
      if(intended&&methods.length===1&&repairableAccess(a,methods[0],planned,friends))return {owner:'coding',path:a.path,reason:'planned API '+a.qualifiedName+'.'+call[1]+' is not accessible; correct type/member accessibility within assigned scaffold'}
      if(intended&&(a.access!=='public'||methods.length===1&&methods[0].access!=='public'))return {owner:'blocked',reason:'inaccessible planned API '+a.qualifiedName+'; frozen access contract or friend assembly requires review, not namespace edits'}
      return {owner:'testing',reason:'inspect actual type/member accessibility and binding; do not assume InternalsVisibleTo'}
    }
    if(e.code==='CS0234'){
      const line=readLine(e.path,e.line)??''
      const missing=/'([^']+)' does not exist in the namespace '([^']+)'/.exec(e.message??'')
      if(missing){
        const [,member,ns]=missing
        const candidates=apis.filter(a=>a.qualifiedName===ns+'.'+a.type&&a.type===ns.split('.').at(-1)&&a.methods?.some(m=>m.name===member))
        if(candidates.length===1){
          const a=candidates[0],m=a.methods.filter(m=>m.name===member)
          const call=new RegExp('\\b'+a.type+'\\s*\\.\\s*'+member+'\\s*\\(').test(line)
          const declarations=requirements.filter(c=>c.target===a.path||!c.target)
          const intended=declarations.some(c=>declaredTestMembers(c.desc,a.type).includes(member)||new RegExp('\\b'+member+'\\s*\\(').test(c.desc??''))
          if(call&&intended&&m.length===1&&a.access!=='public'&&!friends.length&&!repairableAccess(a,m[0],declarations,friends))
            return {owner:'blocked',reason:'namespace collision hides inaccessible frozen API '+a.qualifiedName+'.'+member+'; global:: cannot grant internal access'}
        }
      }
      return {owner:'testing',reason:'inspect actual qualified API name and accessibility before changing namespace binding'}
    }
    if(e.code!=='CS0117')return {owner:'testing',reason:'test-source compiler diagnostic'}
    const missing=/'([^']+)' does not contain a definition for '([^']+)'/.exec(e.message??'')
    if(!missing)return {owner:'testing',reason:'unproven missing production member'}
    const [,type,member]=missing
    const candidates=apis.filter(a=>a.type===type||a.qualifiedName===type)
    const line=readLine(e.path,e.line)??''
    if(candidates.length!==1)return {owner:'testing',reason:'production type not uniquely established'}
    const a=candidates[0],escaped=a.qualifiedName.replace(/\./g,'\\.')
    const call=new RegExp('\\b'+escaped+'\\s*\\.\\s*(\\w+)\\s*\\(').exec(line)
    if(call&&a.members.includes(call[1]))return {owner:'testing',reason:'existing public API '+a.qualifiedName+'.'+call[1]+'; inspect namespace/type shadowing and qualify with global::'}
    if(a.members.includes(member))return {owner:'testing',reason:'member already declared; inspect binding and accessibility'}
    // Require the exact planned fully qualified member and actual source call.
    // A compiler code or an unqualified name alone is never authority to edit production.
    const wanted=a.qualifiedName+'.'+member
    const explicitlyPlanned=new RegExp('(?:^|[^\\w.])'+wanted.replace(/\./g,'\\.')+'\\s*\\(').test(planned)
    const qualifiedCall=new RegExp('\\bglobal::'+escaped+'\\s*\\.\\s*'+member+'\\s*\\(').test(line)
    if(explicitlyPlanned&&call?.[1]===member&&qualifiedCall)return {owner:'coding',reason:'planned qualified API absent in simple scaffold declaration: '+wanted,path:a.path}
    return {owner:'testing',reason:'missing production API not proved; inspect test binding before changing scaffold'}
  })
  if(routes.some(r=>r.owner==='blocked'))return {owner:'blocked',reason:routes.map(r=>r.reason).join('; ')}
  return routes.every(r=>r.owner==='coding')?{owner:'coding',reason:routes.map(r=>r.reason).join('; '),paths:[...new Set(routes.map(r=>r.path))]}:{owner:'testing',reason:routes.map(r=>r.reason).join('; ')}
}

// Only report a proven contradiction in a simple, uniquely identified source
// declaration. This is not a Roslyn symbol binder and deliberately abstains
// for overloads, partial/nested types, conditional declarations or unclear prose.
export function explicitApiModifierIssues(task,apis){
  const issues=[]
  for(const criterion of task.criteria.filter(c=>['file','review'].includes(c.kind)&&/\.cs$/i.test(c.target))){
    for(const declaration of String(criterion.desc??'').matchAll(/\b(?:(public|internal|private|protected)\s+)?static\s+(?:async\s+)?[\w.]+(?:<[^>()]+>)?(?:\[\])?\s+([\w.]+)\s*\(/g)){
      const [,access,name]=declaration
      const candidates=apis.filter(a=>a.path===criterion.target).flatMap(a=>(a.methods??[]).filter(m=>name===m.name||name===a.type+'.'+m.name||name===a.qualifiedName+'.'+m.name).map(m=>({a,m})))
      if(candidates.length!==1)continue
      const {a,m}=candidates[0]
      if(m.isStatic===false||access&&m.access!==access)issues.push({path:a.path,type:a.qualifiedName,member:m.name,criterionId:criterion.id,expected:([access,'static'].filter(Boolean).join(' ')),actual:m.access+(m.isStatic?' static':' instance'),reason:'explicit planned API modifier mismatch',repairable:true})
    }
  }
  return issues.slice(0,20)
}

// Only inspect freshly scaffolded files, and only explicitly planned public
// methods with a literal success/default body. Never rewrite existing code.
export function scaffoldDefaultStubIssues(task,sources){
  const issues=[]
  for(const {path,source} of sources){
    if(typeof source!=='string'||source.length>131072||source.includes('"""')||/^\s*#/m.test(source))continue
    const code=source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,' ')
    const requirements=task.criteria.filter(c=>['file','review'].includes(c.kind)&&c.target===path)
    const apis=publicApiFacts(path,source,true)
    for(const api of apis)for(const member of api.methods??[]){
      if(member.access!=='public'||member.name==='Main'||api.methods.filter(m=>m.name===member.name).length!==1||apis.filter(a=>a.methods?.some(m=>m.name===member.name)).length!==1)continue
      const name=member.name
      if(!requirements.some(c=>new RegExp('\\bpublic\\s+(?:(?:static|async|virtual)\\s+)*[\\w.]+(?:<[^>]+>)?(?:\\[\\])?\\??\\s+(?:[\\w.]+\\.)?'+name+'\\s*\\(').test(c.desc??'')))continue
      const value='(?:[-+]?0(?:\\.0+)?[mMdDfFlLuU]*|false|null|default(?:\\s*\\([^()]+\\))?)'
      const body=new RegExp('\\bpublic\\s+(?:(?:static|virtual|async)\\s+)*[\\w.]+(?:<[^>]+>)?(?:\\[\\])?\\??\\s+'+name+'\\s*\\([^()]*\\)\\s*(?:\\{\\s*return\\s+'+value+'\\s*;\\s*\\}|=>\\s*'+value+'\\s*;)').exec(code)
      if(body)issues.push({path,type:api.qualifiedName,member:name,line:code.slice(0,body.index).split('\n').length,kind:'scaffold-default-success-stub',reason:'New planned behavior is represented by a default/success return, which can accidentally satisfy RED. Replace only this unimplemented body with throw new System.NotImplementedException(); preserve the signature and actual Main delegation.',repairable:true})
    }
  }
  return issues.slice(0,20)
}
