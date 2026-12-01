// Read actual compiler-emitted facts. The host chooses the exact scope and
// verifies source hashes; a successful build or an empty SARIF is not enough.
import {createHash} from 'node:crypto'
import {resolve,relative,isAbsolute,sep} from 'node:path'
import {readFileSync,lstatSync,realpathSync} from 'node:fs'

const sha=v=>createHash('sha256').update(v).digest('hex')
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const inside=(root,p)=>{const r=relative(root,p);return r!==''&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
const normalize=p=>process.platform==='win32'?resolve(p).toLowerCase():resolve(p)
export function sourceTextHash(bytes){
  let codec='utf-8'
  if(bytes[0]===0xff&&bytes[1]===0xfe)codec='utf-16le'
  if(bytes[0]===0xfe&&bytes[1]===0xff)codec='utf-16be'
  return sha(new TextDecoder(codec,{fatal:true}).decode(bytes))
}
export function semanticScope(root,paths){
  root=realpathSync.native(root)
  if(!Array.isArray(paths)||!paths.length||paths.length>100)throw Error('invalid semantic source scope')
  const sources=new Map()
  for(const p of paths){
    if(typeof p!=='string'||!p.toLowerCase().endsWith('.cs')||isAbsolute(p)||p.includes('\\')||p.split('/').some(s=>!s||s==='.'||s==='..'))throw Error('invalid semantic source path')
    const file=resolve(root,p),real=realpathSync.native(file),st=lstatSync(file)
    if(!inside(root,real)||real!==file||!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.size>2*1024*1024)throw Error('semantic source unavailable: '+p)
    const key=normalize(real)
    if(sources.has(key))throw Error('duplicate semantic source')
    sources.set(key,{path:p,file:real,sourceHash:sourceTextHash(readFileSync(real))})
  }
  const raw=JSON.stringify({Version:1,Files:[...sources.values()].map(s=>s.file)})
  return {raw,scopeHash:sha(raw),sources}
}
export function parseCompilerFacts(doc,scope){
  if(!Array.isArray(doc?.runs)||doc.runs.length!==1)throw Error('expected exactly one compiler SARIF run')
  const run=doc.runs[0],driver=run.tool?.driver
  if(typeof driver?.name!=='string'||!Array.isArray(run.results))throw Error('compiler SARIF missing tool or results')
  const facts=new Map()
  let compilation
  const diagnosticErrors=[]
  for(const result of run.results){
    const id=result.ruleId
    if(/^(?:AD000[12]|CS803[24]|CS9057|CS878[45])$/.test(id??''))throw Error('compiler/analyzer execution failed: '+id)
    if(id!=='DSHF0001'&&id!=='DSHF0002'){
      if(result.level==='error')diagnosticErrors.push(id)
      continue
    }
    const message=result.message?.text
    if(typeof message!=='string'||message.length>100000)throw Error('invalid compiler fact payload')
    let value
    try{value=JSON.parse(message)}catch{throw Error('compiler fact is not valid JSON')}
    if(value?.version!==1||value.complete!==true)throw Error('incomplete compiler facts')
    if(id==='DSHF0002'){
      if(compilation||value.scopeHash!==scope.scopeHash||typeof value.assembly!=='string'||!value.assembly||typeof value.compilerVersion!=='string'||!value.compilerVersion||!Array.isArray(value.observedFiles))throw Error('invalid compilation fact')
      const observed=value.observedFiles.map(normalize)
      if(observed.length!==scope.sources.size||new Set(observed).size!==observed.length||observed.some(p=>!scope.sources.has(p)))throw Error('compiler scope differs from host scope')
      compilation=value
    }else{
      if(typeof value.file!=='string'||!isAbsolute(value.file))throw Error('invalid source identity')
      const key=normalize(value.file),source=scope.sources.get(key)
      if(!source||facts.has(key)||!hex(value.sourceHash)||source.sourceHash!==value.sourceHash||!Array.isArray(value.facts)||value.facts.length>256)throw Error('unexpected, duplicate or stale compiler source fact')
      if(value.facts.some(f=>!Number.isSafeInteger(f?.line)||f.line<1||!Number.isSafeInteger(f.column)||f.column<1||typeof f.resolved!=='boolean'||f.resolved&&(typeof f.target!=='string'||!f.target||!Array.isArray(f.arguments))))throw Error('invalid bound invocation')
      facts.set(key,{path:source.path,sourceHash:source.sourceHash,invocations:value.facts})
    }
  }
  if(!compilation||facts.size!==scope.sources.size)throw Error('compiler facts missing (analyzer not loaded, suppressed or incomplete)')
  if(diagnosticErrors.length)throw Error('compiler reported errors: '+diagnosticErrors.join(','))
  // No custom rule or verdict here: facts do not prove the test expectation.
  return {status:'observed',assembly:compilation.assembly,compilerVersion:compilation.compilerVersion,scopeHash:scope.scopeHash,files:[...facts.values()].sort((a,b)=>a.path.localeCompare(b.path))}
}
