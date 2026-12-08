// Only compact the model-facing repair payload AFTER the host has checked
// the complete diagnostic inventory against the assigned write scope.
export function compactCompileDiagnostics(errors){
  const groups=new Map()
  for(const e of errors){
    const key=JSON.stringify([e.path,e.code])
    let group=groups.get(key)
    if(!group){group={...e,count:0,locations:[],examples:[]};groups.set(key,group)}
    group.count++
    if(group.locations.length<8)group.locations.push({line:e.line,column:e.column})
    if(group.examples.length<3&&!group.examples.includes(e.message))group.examples.push(e.message)
  }
  return [...groups.values()]
}
// A non-TDD build failure in assigned production C# is a Coding repair,
// not a test-authoring failure. Require the complete trusted diagnostic
// inventory; never route unknown, mixed, out-of-scope or pre-RED failures.
export function canReturnBuildFailureToCoding(task,receipt,verdict){
  if(task?.tdd!==false||verdict!=='rework'||receipt?.kind!=='build'||receipt.outcome!=='fail'||receipt.classifier!=='compile_failure')return false
  const errors=receipt.compileErrors
  return Array.isArray(errors)&&errors.length>0&&errors.every(e=>typeof e.path==='string'&&/\.cs$/i.test(e.path)&&/^CS\d+$/i.test(e.code)&&task.codingFiles?.includes(e.path)&&!task.testFiles?.includes(e.path))
}
// Host-owned pre-RED observations, independent of the model's verdict.
// Preserve multiplicity and stable diagnostic identity across line movement.
export function createCompileRepairHistory(){
  const entries=[]
  const countsOf=errors=>{
    const counts=new Map()
    for(const e of errors){
      const key=JSON.stringify([e.path,e.code,String(e.message??'').replace(/\s+\[[^\]]+\.csproj\]\s*$/i,'').trim()])
      counts.set(key,(counts.get(key)??0)+1)
    }
    return counts
  }
  const signature=counts=>JSON.stringify([...counts].sort(([a],[b])=>a<b?-1:a>b?1:0))
  return {
    observe(errors,digest){
      const counts=countsOf(errors),key=signature(counts),prior=entries.at(-1)
      const compact=compactCompileDiagnostics(errors).map(e=>({path:e.path,code:e.code,count:e.count,locations:e.locations,examples:e.examples.map(x=>String(x??'').slice(0,500))}))
      if(entries.some(e=>digest!==undefined&&digest!==null&&e.digest===digest))throw Error('RED compilation repair repeated a previously rejected test input; no diagnostic progress')
      if(prior){
        const persistent=[...counts].reduce((n,[k,v])=>n+Math.min(v,prior.counts.get(k)??0),0)
        const previous=[...prior.counts.values()].reduce((a,b)=>a+b,0)
        if(persistent>=previous)throw Error('RED compilation repair made no diagnostic progress: '+JSON.stringify(compact).slice(0,3000))
        if(entries.some(e=>e.key===key))throw Error('RED compilation repair cycle: returned to previously rejected diagnostics; '+JSON.stringify(compact).slice(0,3000))
      }
      entries.push({digest,counts,key,compact})
    },
    previous:()=>entries.slice(0,-1).map((e,i)=>({attempt:i+1,diagnostics:e.compact})),
    reset:()=>{entries.length=0}
  }
}
export function compilerRepairGuidance(errors,framework){
  const codes=new Set(errors.map(e=>e.code)),hints=[]
  if(codes.has('CS0182')){
    hints.push('CS0182: C# attribute arguments must be permitted attribute types and compile-time constants; decimal is NOT a permitted attribute argument type, even with the m suffix. Changing the attribute name, removing null cases, casting to double, or changing only sample locations does not fix decimal attribute arguments.')
    if(framework==='nunit')hints.push('Confirmed NUnit: use [TestCaseSource(nameof(Cases))] with a static TestCaseData[] or IEnumerable<TestCaseData> member. Example: private static readonly TestCaseData[] Cases = { new TestCaseData(2.5m, 3.5m, 6.0m) }; [TestCaseSource(nameof(Cases))] public void Check(decimal a, decimal b, decimal expected) { /* preserve existing body */ }. Move EVERY original row and its exact decimal expressions into the runtime data source. Preserve method names, explicit names and metadata where supported; do not alter unaffected attributes or assertions. Use a distinct source member per method. Never invent LegacyTestCase.')
    else if(framework==='xunit')hints.push('Confirmed xUnit: use [MemberData(nameof(Cases))] and a static IEnumerable<object[]> or TheoryData member with exact original values; retain Theory and existing assertions.')
    else if(framework==='mstest')hints.push('Confirmed MSTest: use [DynamicData(nameof(Cases))] and a static runtime data source supported by the installed MSTest version; preserve all exact values and cases.')
    else hints.push('Verify the installed test framework from project facts before selecting its runtime data source API; do not invent attributes.')
  }
  if(codes.has('CS0246')||codes.has('CS0234'))hints.push('Resolve the exact missing type/namespace against observed source and installed package APIs. Do not invent an attribute or restore an earlier invalid attribute argument; check all previous compiler diagnostics before editing.')
  if(codes.has('CS0122'))hints.push('Check both the declaring type and member accessibility. Do not use reflection, add friend grants or change production from Testing; report a proven frozen-contract or production defect.')
  return hints
}

// Advisory diagnosis only: never authorize a source edit or replace actual test evidence.
// Narrow, non-writing candidate generator, not a C# parser.
// Only plain NUnit rows at compiler-reported locations qualify. Unsupported
// syntax and metadata are left to the scoped agent and real compiler.
export function nunitDecimalCaseEdits(source,diagnostics){
  if(typeof source!=='string'||source.length>131072||!/^\s*using\s+NUnit\.Framework\s*;/m.test(source)||/\/\*|"""|@"|^\s*#/m.test(source))return []
  const eol=source.includes('\r\n')?'\r\n':'\n',lines=source.split(/\r?\n/)
  const affected=new Set(diagnostics.filter(e=>e.code==='CS0182'&&Number.isInteger(e.line)).map(e=>e.line))
  const row=/^([ \t]*)\[TestCase\((.*)\)\][ \t]*$/
  const decimal=/^[+-]?\d+(?:\.\d+)?[mM]$/
  const literal=/(?:[+-]?\d+(?:\.\d+)?[mM]?|"(?:[^"\\\r\n]|\\["\\nrt])*"|true|false)/.source
  const values=new RegExp('^\\s*'+literal+'(?:\\s*,\\s*'+literal+')*\\s*$')
  const tokens=new RegExp(literal,'g')
  const edits=[]
  for(let i=0;i<lines.length;i++){
    if(!row.test(lines[i]))continue
    const start=i,rows=[]
    while(i<lines.length){
      const m=row.exec(lines[i]);if(!m)break
      rows.push({indent:m[1],args:m[2],line:i+1});i++
    }
    const method=/^[ \t]*(?:public|internal|private|protected)\s+(?:static\s+)?(?:void|Task|System\.Threading\.Tasks\.Task)\s+([A-Za-z_]\w*)\s*\(/.exec(lines[i]??'')
    // A preceding attribute could otherwise be moved onto the new field.
    const previous=lines.slice(0,start).reverse().find(l=>l.trim())
    if(!method||previous?.trim().endsWith(']')||!rows.every(r=>values.test(r.args)&&r.indent===rows[0].indent)||!rows.some(r=>affected.has(r.line)&&(r.args.match(tokens)??[]).some(v=>decimal.test(v)))){i--;continue}
    let member='HarnessCases_'+method[1],suffix=2
    while(new RegExp('\\b'+member+'\\b').test(source)||edits.some(e=>e.member===member))member='HarnessCases_'+method[1]+'_'+suffix++
    const indent=rows[0].indent
    const replacement=[
      indent+'private static readonly TestCaseData[] '+member+' =',
      indent+'{',
      ...rows.map(r=>indent+'    new TestCaseData('+r.args+'),'),
      indent+'};',
      '',
      indent+'[TestCaseSource(nameof('+member+'))]'
    ].join(eol)
    edits.push({member,firstLine:start+1,lastLine:i,before:lines.slice(start,i).join(eol),after:replacement,caseCount:rows.length})
    i--
  }
  return edits
}
