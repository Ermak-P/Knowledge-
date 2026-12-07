import {windowsProcessFailure} from '../../core/recovery/run-failure.ts'

export function classifyTest(shell, trx){
  if(shell.aborted)return 'cancelled'
  if(shell.timedOut)return 'timed_out'
  if(shell.signal)return 'crashed'
  if(infrastructureFailure(shell))return 'infra_failure'
  if(!trx)return 'infra_failure'
  if(trx.passed+trx.failed===0)return 'not_discovered'
  if(trx.skipped>0)return 'infra_failure'
  if(shell.exitCode===0&&trx.failed===0&&trx.passed>0)return 'test_pass'
  if(shell.exitCode!==0&&trx.failed>0)return 'test_failure'
  return 'infra_failure'
}
// Repair eligibility requires located C# errors in the assigned scope.
export function sdkFailureDiagnostics(text){
  const rows=[],seen=new Set()
  for(const line of String(text).split(/\r?\n/)){
    const match=/\berror\s+((?:CS|MSB|NETSDK|NU)\d+)\s*:/i.exec(line)
    if(!match)continue
    const message=line.trim().slice(0,1000),code=match[1].toUpperCase()
    if(seen.has(message))continue
    seen.add(message)
    if(rows.length<100)rows.push({code,message})
  }
  return rows
}
export function compileInventoryDiagnosis(project,inputs){
  const counts=new Map()
  for(const p of inputs)counts.set(p,(counts.get(p)??0)+1)
  const unique=[...counts.keys()]
  const repeated=unique.filter(p=>counts.get(p)>1).slice(0,20)
  const generated=unique.filter(p=>/(?:^|[\\/])(?:obj|bin)(?:[\\/]|$)|(?:\.AssemblyInfo|\.AssemblyAttributes|\.GlobalUsings|\.g)\.cs$/i.test(p)).slice(0,30)
  return {project,kind:'evaluated-compile-items',compileCount:inputs.length,repeated,generated,
    conclusion:repeated.length?'repeated evaluated Compile items':generated.length?'generated-looking files are explicitly present in evaluated Compile; inspect provenance/exclusion rules':'evaluation found no repeated/generated-looking Compile items; actual compiler target inputs may differ'}
}
export function compilerDiagnostics(text,normalize){
  const found=new Map(),warnings=new Map(),entryErrors=new Map()
  const projectOf=message=>{
    const project=/\s+\[([^\]\r\n]+\.csproj)\]\s*$/i.exec(message)?.[1]
    if(!project)return null
    try{return normalize(project)||undefined}catch{return undefined}
  }
  for(const line of String(text).split(/\r?\n/)){
    const warning=/^\s*(.+?\.cs)\((\d+)(?:,(\d+))?(?:,\d+){0,2}\)\s*:\s*warning\s+CS0028\s*:\s*(.+)$/i.exec(line)
    if(warning){
      let path;try{path=normalize(warning[1].trim())}catch{continue}
      const project=projectOf(warning[4])
      if(!path||project===undefined)continue
      const row={path,line:Number(warning[2]),column:Number(warning[3]??1),project,message:warning[4].trim().slice(0,400)}
      warnings.set(JSON.stringify(row),row)
      continue
    }
    if(!/\berror\s+[A-Z]+\d+\s*:/i.test(line))continue
    const unlocated=/^\s*CSC\s*:\s*error\s+CS5001\s*:\s*(.+)$/i.exec(line)
    if(unlocated){
      const project=projectOf(unlocated[1]);if(!project)return []
      const row={project,message:unlocated[1].trim().slice(0,400)}
      entryErrors.set(JSON.stringify(row),row);continue
    }
    const match=/^\s*(.+?\.cs)\((\d+)(?:,(\d+))?(?:,\d+){0,2}\)\s*:\s*error\s+(CS\d+)\s*:\s*(.+)$/i.exec(line)
    if(!match)return []
    let path
    try{path=normalize(match[1].trim())}catch{return []}
    if(!path)return []
    const item={path,line:Number(match[2]),column:Number(match[3]??1),code:match[4].toUpperCase(),message:match[5].trim().slice(0,400)}
    found.set(JSON.stringify(item),item)
    // The bounded SDK output has already been checked for truncation. Keep all
    // unique locations, including errors beyond the old 30-row limit.
  }
  // Do not guess the location of an unlocated error. Only the unique
  // located warning from the same project can authorize an exact source repair.
  for(const e of entryErrors.values()){
    const candidates=[...warnings.values()].filter(w=>w.project===e.project)
    if(candidates.length!==1)return []
    const w=candidates[0]
    const item={path:w.path,line:w.line,column:w.column,code:'CS5001',message:e.message,relatedCode:'CS0028',relatedMessage:w.message,...(w.project?{project:w.project}:{})}
    found.set(JSON.stringify(item),item)
  }
  return [...found.values()]
}
export function scopedCompileRepair(errors,paths){
  return Array.isArray(errors)&&errors.length>0&&errors.every(e=>typeof e.path==='string'&&paths.includes(e.path))?errors:[]
}
// Real errors take precedence over warnings even when SDK output is very noisy.
// Keep the diagnostic useful through the tighter RED and blocked-result limits.
export function testDiagnosticSummary(parseError,classifier,trx,exitCode,text,shell={}){
  const counts='exitCode='+exitCode+'; '+classifier+'; TRX='+(trx?'parsed':parseError?'unavailable':'unknown')+'; passed='+(trx?.passed??0)+' failed='+(trx?.failed??0)+' skipped='+(trx?.skipped??0)
  if(!parseError&&classifier!=='infra_failure'&&classifier!=='not_discovered')return counts
  const lines=[...new Set(String(text).split(/\r?\n/).map(l=>l.trim()).filter(Boolean))]
  const warnings=lines.filter(l=>/\bwarning\b/i.test(l)&&!/\berror\s+(?:[A-Z]+\d+\s*:|:)/i.test(l))
  const warningSet=new Set(warnings)
  const rest=lines.filter(l=>!warningSet.has(l))
  const fatal=rest.filter(l=>/\berror\b|exception|denied|failed|not found|no test|abort|crash/i.test(l)&&!/\b0\s+Error\(s\)/i.test(l))
  const flags=[shell.sandbox?.denied?'sandbox denied':'',shell.sandbox?.runnerFailed?'sandbox runner failed':'',shell.signal?'signal='+shell.signal:'',shell.stdout?.truncated?'stdout truncated':'',shell.stderr?.truncated?'stderr truncated':''].filter(Boolean)
  const auditCount=warnings.filter(l=>/\bNU1900\b/.test(l)).length
  const notes=[...flags, ...(warnings.length?['distinct warnings='+warnings.length+(auditCount?' (NU1900='+auditCount+')':'')]:[])]
  const detail=(fatal.length?fatal:rest.slice(-8)).map(l=>l.slice(0,550)).join('\n').slice(0,950)
  return [windowsProcessFailure(text),counts,parseError&&String(parseError).slice(0,180),...notes,detail||(!fatal.length?'No fatal diagnostic captured in SDK output.':''),!fatal.length&&warnings.length?'Example warning: '+warnings.at(-1).slice(0,240):''].filter(Boolean).join('\n').slice(0,1500)
}
export function infrastructureFailure(shell){
  return shell.aborted||shell.timedOut||shell.signal||shell.sandbox?.denied||shell.sandbox?.runnerFailed||
    !Number.isInteger(shell.exitCode)||[126,127].includes(shell.exitCode)||
    /\bCommandNotFoundException\b/.test(String(shell.stderr?.text??''))
}
