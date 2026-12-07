// Recheck only positively observed compiler/evaluation inputs. This must not
// be treated as a complete arbitrary MSBuild closure or a cross-run cache key.
import {createHash} from 'node:crypto'
import {lstatSync,realpathSync,readFileSync} from 'node:fs'
import {relative,resolve,isAbsolute,sep} from 'node:path'
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const inside=(root,file)=>{const r=relative(root,file);return r!==''&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
const stamp=s=>[s.dev,s.ino,s.size,s.mode,s.mtimeNs,s.ctimeNs].map(String).join(':')
export function observedInputInventory(...groups){
  const entries=new Map()
  for(const group of groups){
    if(!Array.isArray(group))throw Error('missing observed compilation input inventory')
    for(const e of group){
      if(typeof e?.id!=='string'||!hex(e.sha256)||!(/^(?:workspace|external):.+$/.test(e.id)))throw Error('invalid observed compilation input')
      if(entries.has(e.id)&&entries.get(e.id)!==e.sha256)throw Error('conflicting observed compilation input: '+e.id)
      entries.set(e.id,e.sha256)
      if(entries.size>20000)throw Error('observed compilation input count exceeds limit')
    }
  }
  if(!entries.size)throw Error('empty observed compilation input inventory')
  return {version:1,status:'observed',replayEligible:false,entries:[...entries].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([id,sha256])=>({id,sha256}))}
}
export function verifyObservedInputs(root,seal,{maxBytes=256*1024*1024,budgetMs=60000}={}){
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isFinite(budgetMs)||budgetMs<=0||seal?.version!==1||seal.status!=='observed'||seal.replayEligible!==false)throw Error('invalid observed compilation input seal')
  const inventory=observedInputInventory(seal.entries)
  if(inventory.entries.length!==seal.entries.length)throw Error('duplicate observed compilation input')
  root=realpathSync.native(root)
  const started=performance.now(),checked=[],seen=new Set()
  let bytes=0
  const budget=()=>{if(performance.now()-started>budgetMs)throw Error('observed compilation input verification timed out')}
  const state=file=>{const st=lstatSync(file,{bigint:true});if(st.isSymbolicLink()||!st.isFile()||st.nlink!==1n||realpathSync.native(file)!==file)throw Error('observed compilation input is not a private regular file: '+file);return st}
  for(const e of inventory.entries){
    budget()
    const prefix=e.id.startsWith('workspace:')?'workspace:':'external:',value=e.id.slice(prefix.length)
    if(/[\0\r\n]/.test(value)||prefix==='workspace:'&&(isAbsolute(value)||value.includes('\\')||value.split('/').some(p=>!p||p==='.'||p==='..'))||prefix==='external:'&&!isAbsolute(value))throw Error('invalid observed compilation path')
    const file=prefix==='workspace:'?resolve(root,value):value
    if(inside(root,file)!==(prefix==='workspace:')||file===root)throw Error('observed compilation path scope changed')
    const key=process.platform==='win32'?file.toLowerCase():file
    if(seen.has(key))throw Error('duplicate observed compilation physical path')
    seen.add(key)
    const st=state(file),before=stamp(st)
    if(st.size>BigInt(maxBytes-bytes))throw Error('observed compilation input byte budget exceeded')
    const data=readFileSync(file);bytes+=data.length
    if(BigInt(data.length)!==st.size||stamp(state(file))!==before||createHash('sha256').update(data).digest('hex')!==e.sha256)throw Error('observed compilation input changed: '+e.id)
    checked.push([file,before])
  }
  for(const [file,before] of checked){budget();if(stamp(state(file))!==before)throw Error('observed compilation input changed after verification: '+file)}
  return true
}
