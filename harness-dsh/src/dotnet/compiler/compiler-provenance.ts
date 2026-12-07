// FINAL-01/02: validate the SDK replay output and merge observed inputs.
// This is audit provenance, not a complete build closure or cache authority.
import {createHash} from 'node:crypto'
import {lstatSync,readFileSync,realpathSync} from 'node:fs'
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path'
import {observedInputInventory,verifyObservedInputs} from './observed-input-seal.ts'
import {canonical} from '../../core/testing/systematic-tdd-policy.ts'
const sha=b=>createHash('sha256').update(b).digest('hex')
const hex=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)
const inside=(root,p)=>{const rel=relative(root,p);return rel!==''&&rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel)}
const samePath=(a,b)=>a===b||process.platform==='win32'&&/^[a-z]:\\/i.test(a)&&/^[a-z]:\\/i.test(b)&&a[0].toUpperCase()===b[0].toUpperCase()&&a.slice(1)===b.slice(1)
export const compilerComparison=Symbol('observed compiler comparison')
function canonicalFile(root,path){
  if(typeof path!=='string'||!isAbsolute(path)||/[\0\r\n]/.test(path))throw Error('invalid compiler input path')
  const st=lstatSync(path),real=realpathSync.native(path)
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||!samePath(resolve(path),real))throw Error('noncanonical compiler input path: '+path)
  return {id:inside(root,real)?'workspace:'+relative(root,real).split(sep).join('/'):'external:'+real,real,size:st.size}
}
export function sealCompilerObservation(root,raw,{graph,binlogSha256,extraFiles=[],knownEntries=[],transientFiles=[],budgetMs=60000}){
  if(!Number.isFinite(budgetMs)||budgetMs<=0)throw Error('invalid compiler observation budget')
  const deadline=performance.now()+budgetMs
  const guard=()=>{if(performance.now()>=deadline)throw Error('compiler observation timed out')}
  root=realpathSync.native(root)
  if(raw?.schemaVersion!==1||raw.status!=='observed'||raw.replayEligible!==false||!hex(binlogSha256)||raw.binlogSha256!==binlogSha256||!Array.isArray(raw.compilerInvocations)||!raw.compilerInvocations.length||raw.compilerInvocations.length>256||!Number.isSafeInteger(raw.fileCount)||raw.fileCount<1||raw.fileCount>20000||!Number.isSafeInteger(raw.bytes)||raw.bytes<0||raw.bytes>512*1024*1024)throw Error('invalid compiler observation')
  if(graph?.status!=='observed'||graph.replayEligible!==false||!hex(graph.identity)||!Array.isArray(graph.entries)||!Array.isArray(graph.nodes))throw Error('compiler observation requires evaluated graph')
  const projects=new Set(graph.nodes.map(n=>n.project)),files=[],unique=new Map(),invocations=[]
  let count=0
  for(const invocation of raw.compilerInvocations){
    if(invocation?.finished!==true||!Array.isArray(invocation.parameters)||invocation.parameters.length>256)throw Error('incomplete compiler invocation')
    const project=canonicalFile(root,invocation.project).id
    if(!projects.has(project))throw Error('Csc invocation absent from project graph')
    const names=new Set(),parameters=[]
    for(const p of invocation.parameters){
      if(typeof p?.name!=='string'||!p.name||p.name.length>128||names.has(p.name.toLowerCase())||!Array.isArray(p.values)||p.count!==p.values.length)throw Error('invalid compiler parameter inventory')
      names.add(p.name.toLowerCase())
      const values=p.values.map(value=>{
        guard()
        if(++count>100000)throw Error('compiler observation item budget exceeded')
        if(hex(value?.valueHash)&&Object.keys(value).length===1){
          if(['sources','references','analyzers','additionalfiles','analyzerconfigfiles'].includes(p.name.toLowerCase()))throw Error('compiler file parameter has no bound file')
          return {valueHash:value.valueHash}
        }
        if(!hex(value?.sha256)||!hex(value.metadataHash)||!Number.isSafeInteger(value.bytes)||value.bytes<0)throw Error('invalid compiler file receipt')
        const file=canonicalFile(root,value.path)
        if(file.size!==value.bytes)throw Error('compiler input size changed')
        const old=unique.get(file.id)
        if(old&&(old.sha256!==value.sha256||old.bytes!==value.bytes))throw Error('conflicting compiler input identity')
        if(!old){unique.set(file.id,{sha256:value.sha256,bytes:value.bytes});files.push({id:file.id,sha256:value.sha256})}
        return {id:file.id,sha256:value.sha256,metadataHash:value.metadataHash}
      })
      if(['sources','references'].includes(p.name.toLowerCase())&&!values.length)throw Error('empty mandatory compiler parameter')
      parameters.push({name:p.name,values})
    }
    if(!names.has('sources')||!names.has('references'))throw Error('missing compiler sources/references')
    invocations.push({project,parameters})
  }
  if(unique.size!==raw.fileCount||[...unique.values()].reduce((sum,e)=>sum+e.bytes,0)!==raw.bytes)throw Error('compiler file accounting mismatch')
  if(!Array.isArray(extraFiles)||extraFiles.length>1024)throw Error('invalid supplementary file inventory')
  const supplementary=extraFiles.map(path=>{
    guard()
    const f=canonicalFile(root,path)
    if(f.size>32*1024*1024)throw Error('supplementary file exceeds budget')
    return {id:f.id,sha256:sha(readFileSync(f.real))}
  })
  const observed=observedInputInventory(graph.entries,files,supplementary,knownEntries)
  verifyObservedInputs(root,observed,{budgetMs:deadline-performance.now()})
  const transient=new Set(transientFiles.map(path=>canonicalFile(root,path).id))
  const observedInputs=transient.size?observedInputInventory(observed.entries.filter(e=>!transient.has(e.id))):observed
  const detail={graphIdentity:graph.identity,invocations,entries:observed.entries}
  const generated=[]
  for(const node of graph.nodes){
    if(!node.project.startsWith('workspace:'))continue
    const dir=dirname(resolve(root,node.project.slice('workspace:'.length)))
    for(const path of [node.properties?.TargetPath,node.properties?.TargetRefPath]){
      if(typeof path!=='string'||!isAbsolute(path)||!inside(root,path)||!inside(dir,path)||!/^(?:bin|obj)[\\/]/i.test(relative(dir,path)))continue
      generated.push({id:'workspace:'+relative(root,path).split(sep).join('/'),project:node.project})
    }
  }
  return {schemaVersion:1,status:'observed',replayEligible:false,cacheEligible:false,identity:sha(canonical(detail)),binlogSha256,compilerInvocations:invocations,observedInputs,compilerFiles:unique.size,
    [compilerComparison]:{nodes:graph.nodes,graphEntries:graph.entries,invocations,entries:observedInputs.entries,generated,transient,environmentIdentity:graph.environmentIdentity},
    reason:'post-build observed inputs only; arbitrary IO and pre-build dependency closure not qualified'}
}

// Compare the two actual observations. Only declared C# Compile inputs and
// compiler references to outputs of affected projects may change.
export function compilerDependencyDrift(red,green,codingPaths){
  const before=red?.[compilerComparison],after=green?.[compilerComparison]
  if(!before||!after)return 'RED and GREEN compiler comparison evidence is missing'
  if(!hex(before.environmentIdentity)||before.environmentIdentity!==after.environmentIdentity)return 'observed MSBuild environment is missing or changed'
  const allowed=new Set(codingPaths.map(p=>'workspace:'+p))
  const contents=side=>new Map(side.entries.map(e=>[e.id,e.sha256]))
  const redFiles=contents(before),greenFiles=contents(after)
  const changed=new Set([...allowed].filter(id=>redFiles.get(id)!==greenFiles.get(id)))
  const sources=(side,id)=>side.invocations.some(i=>i.parameters.some(p=>p.name.toLowerCase()==='sources'&&p.values.some(v=>v.id===id)))
  for(const id of changed){
    if(redFiles.has(id)&&!sources(before,id)||greenFiles.has(id)&&!sources(after,id))return 'observed change outside production compiler sources: '+id
  }
  const affected=new Set()
  for(const side of [before,after]){
    for(const i of side.invocations)if(i.parameters.some(p=>p.name.toLowerCase()==='sources'&&p.values.some(v=>changed.has(v.id))))affected.add(i.project)
  }
  if(affected.size){
    const nodes=[...before.nodes,...after.nodes]
    for(let count=-1;count!==affected.size;){
      count=affected.size
      for(const n of nodes)if(n.references?.some(id=>affected.has(id)))affected.add(n.project)
    }
  }
  const mutableOutputs=side=>new Set(side.generated.filter(entry=>affected.has(entry.project)).map(entry=>entry.id))
  const redOutputs=mutableOutputs(before),greenOutputs=mutableOutputs(after)
  const allFiles=new Set([...redFiles.keys(),...greenFiles.keys()])
  for(const id of allFiles){
    if(!changed.has(id)&&redFiles.has(id)!==greenFiles.has(id))return 'observed compiler dependency '+(!redFiles.has(id)?'introduced: ':'removed: ')+id
  }
  for(const id of allFiles){
    const a=redFiles.get(id),b=greenFiles.get(id)
    if(a===b||changed.has(id))continue
    if(!redOutputs.has(id)||!greenOutputs.has(id))return 'observed compiler dependency changed: '+id
  }
  const sorted=rows=>rows.map(canonical).sort()
  const projectGraph=side=>sorted(side.nodes.map(n=>({...n,items:{...n.items,Compile:n.items?.Compile?.filter(v=>!changed.has(v.file))??[]}})))
  if(canonical(projectGraph(before))!==canonical(projectGraph(after)))return 'evaluated build configuration or project dependency inventory changed'
  const invocations=(side,outputs)=>sorted(side.invocations.map(i=>({
    project:i.project,
    parameters:i.parameters.flatMap(p=>{
      const name=p.name.toLowerCase()
      if(name==='errorlog'&&side.transient.size)return []
      const values=p.values.flatMap(v=>{
        if(name==='sources'&&changed.has(v.id))return []
        if(name==='additionalfiles'&&side.transient.has(v.id))return [{...v,id:'host-semantic-scope'}]
        if(name==='references'&&outputs.has(v.id))return [{id:v.id,metadataHash:v.metadataHash}]
        return [v]
      })
      return [{name,values}]
    }).sort((a,b)=>a.name.localeCompare(b.name))
  })))
  if(canonical(invocations(before,redOutputs))!==canonical(invocations(after,greenOutputs)))return 'observed Csc inputs, order or options changed'
  for(const side of [before,after]){
    if(side.graphEntries.some(e=>changed.has(e.id)&&e.roles?.some(role=>role!=='Compile')))return 'production source also participates in the evaluated graph as a non-source input'
  }
  return null
}
