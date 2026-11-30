// Deliberately conservative source inspection. Not a C# binder.
export function publicApiFacts(path,source){
  if(typeof source!=='string'||source.length>131072)return []
  // Keep braces in actual code only; this is a bounded lexical hint.
  const code=source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|@"(?:[^"]|"")*"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,' ')
  const namespaces=[...code.matchAll(/\bnamespace\s+([\w.]+)\s*[;{]/g)]
  if(namespaces.length>1||/\bpartial\s+(?:class|struct|record)\b/.test(code))return []
  const ns=namespaces[0]?.[1],facts=[]
  const types=[...code.matchAll(/\bpublic\s+(?:(?:static|sealed|abstract|readonly)\s+)*(?:class|struct|record(?:\s+class|\s+struct)?)\s+(\w+)[^;{}]*\{/g)]
  let lastEnd=-1
  for(const t of types){
    if(t.index<lastEnd)return [] // nested public types are ambiguous
    const start=t.index+t[0].length
    let depth=1,i=start
    for(;i<code.length&&depth;i++){if(code[i]==='{')depth++;else if(code[i]==='}')depth--}
    if(depth)return []
    lastEnd=i
    const body=code.slice(start,i-1),type=t[1],qualifiedName=(ns?ns+'.':'')+type
    if(/\b(?:class|struct|record|interface)\s+\w+/.test(body))return []
    const members=[...new Set([...body.matchAll(/\bpublic\s+(?:(?:static|virtual|override|async|sealed|new)\s+)*(?:[\w.]+(?:<[^;{}()]+>)?(?:\[\])?\??)\s+(\w+)\s*\(/g)].map(m=>m[1]))]
    facts.push({path,type,qualifiedName,members})
  }
  return facts
}
export function compileOwner(errors,apis,requirements,readLine){
  if(!errors?.length)return {owner:'testing',reason:'no located compiler diagnostics'}
  const planned=requirements.map(c=>String(c.desc??'')).join('\n')
  const routes=errors.map(e=>{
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
  return routes.every(r=>r.owner==='coding')?{owner:'coding',reason:routes.map(r=>r.reason).join('; '),paths:[...new Set(routes.map(r=>r.path))]}:{owner:'testing',reason:routes.map(r=>r.reason).join('; ')}
}
