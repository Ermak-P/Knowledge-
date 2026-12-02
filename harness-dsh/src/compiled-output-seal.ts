// Seal the actual built test runtime directories before --no-build execution.
// The receipt is bound to the workspace and evaluated target separately.
// Never cache a binary identity based on a DLL timestamp alone.
import {createHash} from 'node:crypto'
import {lstatSync,readdirSync,readFileSync,realpathSync} from 'node:fs'
import {relative,isAbsolute,sep,dirname,join,resolve} from 'node:path'
import {performance} from 'node:perf_hooks'

const inside=(root,p)=>{const r=relative(root,p);return r!==''&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
// TRX provenance intentionally normalizes only the drive letter on Windows.
// Accept that spelling, never a different directory/filename, short-name
// alias, or redirected path. Keep canonical names for the actual seal.
export function sameCompiledPath(a,b,platform=process.platform){
  if(typeof a!=='string'||typeof b!=='string')return false
  if(a===b)return true
  return platform==='win32'&&/^[A-Za-z]:[\\/]/.test(a)&&/^[A-Za-z]:[\\/]/.test(b)&&a[0].toUpperCase()===b[0].toUpperCase()&&a.slice(1)===b.slice(1)
}
const stamp=st=>[st.dev,st.ino,st.size,st.mode,st.mtimeNs,st.ctimeNs].map(String).join(':')
export function sealCompiledOutputs(root,project,{maxFiles=4096,maxBytes=512*1024*1024,budgetMs=30000}={}){
  if(!Number.isSafeInteger(maxFiles)||maxFiles<1||!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isFinite(budgetMs)||budgetMs<=0)throw Error('invalid compiled output budget')
  root=realpathSync.native(root)
  if(!Array.isArray(project?.targets)||!project.targets.length||project.targets.length>32)throw Error('evaluated compiled targets unavailable')
  const started=performance.now(),dirs=new Set(),records=new Map(),outputs=[]
  let bytes=0
  const guard=()=>{if(performance.now()-started>budgetMs)throw Error('compiled output seal timed out')}
  const check=(path,dir)=>{
    const st=lstatSync(path,{bigint:true})
    if(st.isSymbolicLink()||(dir?!st.isDirectory():!st.isFile()||st.nlink!==1n)||realpathSync.native(path)!==path||!inside(root,path))throw Error('unsupported compiled output path: '+path)
    return st
  }
  const rel=p=>relative(root,p).split(sep).join('/')
  const visit=dir=>{
    guard();const before=stamp(check(dir,true))
    const entries=readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)
    for(const entry of entries){
      guard()
      const path=join(dir,entry.name)
      if(entry.isDirectory()&&!entry.isSymbolicLink()){visit(path);continue}
      const st=check(path,false),key=rel(path)
      if(records.has(key)||records.size>=maxFiles||st.size>BigInt(maxBytes-bytes))throw Error('compiled output seal exceeds inventory budget')
      const data=readFileSync(path)
      if(BigInt(data.length)!==st.size||stamp(check(path,false))!==stamp(st))throw Error('compiled output changed during read: '+key)
      bytes+=data.length
      records.set(key,createHash('sha256').update(data).digest('hex'))
    }
    if(stamp(check(dir,true))!==before)throw Error('compiled output directory changed during seal')
  }
  for(const t of project.targets){
    guard()
    if(typeof t?.source!=='string'||!isAbsolute(t.source)||typeof t.framework!=='string'||!t.framework)throw Error('invalid compiled target')
    const requested=resolve(t.source)
    const original=lstatSync(requested,{bigint:true})
    if(!original.isFile()||original.isSymbolicLink()||original.nlink!==1n)throw Error('unsupported compiled output path: '+requested)
    const source=realpathSync.native(requested)
    if(!sameCompiledPath(requested,source))throw Error('unsupported compiled output path: noncanonical compiled test target: '+requested)
    // Check original and resolved identities, then seal using canonical paths.
    if(stamp(check(source,false))!==stamp(original))throw Error('compiled test target changed during canonicalization: '+requested)
    const dir=dirname(source)
    if(dirs.has(dir)||[...dirs].some(other=>inside(other,dir)||inside(dir,other)))throw Error('overlapping compiled output directories')
    dirs.add(dir);visit(dir)
    const key=rel(source)
    if(!records.has(key))throw Error('compiled test target missing from seal')
    outputs.push({framework:t.framework,path:key})
  }
  guard()
  const entries=[...records].sort(([a],[b])=>a<b?-1:a>b?1:0)
  return {digest:createHash('sha256').update(JSON.stringify([outputs,entries])).digest('hex'),files:entries.length,bytes,targets:outputs}
}
export function validatePreparedCompilation(receipt,criterion,before,compare,seal,verifyInputs=undefined){
  if(!receipt||receipt.kind!=='build'||receipt.outcome!=='pass'||receipt.semanticCompilation?.completeConsole!==true||receipt.semanticCompilation.target!==criterion.target||compare(receipt.fingerprint,before)!=='same')return 'prepared semantic compilation is missing or stale'
  const semantic=receipt.semanticCompilation
  if(semantic.facts||semantic.evaluatedGraph||semantic.observedInputs){
    if(!semantic.observedInputs||typeof verifyInputs!=='function')return 'prepared observed compilation inputs unavailable'
    try{if(verifyInputs(semantic.observedInputs)!==true)return 'prepared observed compilation inputs changed'}catch(error){return 'prepared observed compilation inputs changed: '+String(error)}
  }
  const output=receipt.semanticCompilation.outputs
  if(!output?.digest||!receipt.semanticCompilation.project)return 'prepared compilation output identity unavailable'
  try{if(seal(receipt.semanticCompilation.project).digest!==output.digest)return 'prepared test binaries changed'}catch(e){return 'prepared test binaries unavailable: '+String(e)}
  return null
}
