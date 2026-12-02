// Record the actual MSBuild evaluation graph, without inferring transitive
// dependencies from project names. This is an inventory, NOT a proof of
// arbitrary custom target or source generator reproducibility.
import {createHash} from 'node:crypto'
import {lstatSync,realpathSync,readFileSync} from 'node:fs'
import {relative,isAbsolute,sep} from 'node:path'
import {canonical} from './systematic-tdd-policy.ts'

const sha=x=>createHash('sha256').update(x).digest('hex')
const fields=['Compile','EmbeddedResource','AdditionalFiles','AnalyzerConfigFiles','ProjectReference','Reference','Analyzer','PackageReference']
const inTree=(root,p)=>{const r=relative(root,p);return r!==''&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.mode].map(String).join(':')
export function sealEvaluatedGraph(root,graph,{maxFiles=20000,maxBytes=256*1024*1024,budgetMs=60000}={}){
  if(!Number.isSafeInteger(maxFiles)||maxFiles<1||!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isFinite(budgetMs)||budgetMs<=0)throw Error('invalid graph budget')
  root=realpathSync.native(root)
  if(graph?.version!==1||!Array.isArray(graph.nodes)||!graph.nodes.length||graph.nodes.length>256||!isAbsolute(graph.entry))throw Error('invalid evaluated graph')
  const start=performance.now(),files=new Map(),nodes=[],known=new Set(),links=[]
  let bytes=0
  const guard=()=>{if(performance.now()-start>budgetMs)throw Error('evaluated graph seal timed out')}
  const add=(path,role)=>{
    guard()
    if(typeof path!=='string'||!isAbsolute(path)||/[\0\r\n]/.test(path))throw Error('invalid evaluated graph input')
    const full=realpathSync.native(path),s=lstatSync(path,{bigint:true})
    if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1n)throw Error('unsupported graph file: '+path)
    const key=inTree(root,full)?'workspace:'+relative(root,full).split(sep).join('/'):'external:'+full
    const old=files.get(key)
    if(old){if(old.stamp!==stamp(s))throw Error('evaluated graph input changed: '+key);old.roles.add(role);return key}
    if(files.size>=maxFiles||s.size>BigInt(maxBytes-bytes))throw Error('evaluated graph exceeds input budget')
    const data=readFileSync(full)
    if(BigInt(data.length)!==s.size||stamp(lstatSync(full,{bigint:true}))!==stamp(s))throw Error('evaluated graph input changed: '+key)
    bytes+=data.length
    files.set(key,{path:full,sha256:sha(data),stamp:stamp(s),roles:new Set([role])})
    return key
  }
  for(const node of graph.nodes){
    if(!node||typeof node.framework!=='string'||!node.framework||!node.properties||!Array.isArray(node.imports)||!node.items||!Array.isArray(node.references))throw Error('incomplete evaluated graph node')
    const project=add(node.project,'project'),id=canonical([project,node.framework,node.properties])
    if(known.has(id))throw Error('duplicate evaluated graph node')
    known.add(id)
    const imports=node.imports.map(p=>add(p,'import')).sort()
    const items={}
    for(const name of fields){
      if(!Array.isArray(node.items[name]))throw Error('missing evaluated '+name+' inventory')
      items[name]=node.items[name].map(item=>{
        if(!item||typeof item.identity!=='string'||!item.metadata||Object.values(item.metadata).some(v=>typeof v!=='string'))throw Error('invalid evaluated '+name+' item')
        // Reference and PackageReference identities need not be paths.
        const file=name==='PackageReference'||name==='Reference'&&!item.path?null:add(item.path,name)
        return {identity:item.identity,metadata:item.metadata,file}
      })
    }
    const references=node.references.map(p=>add(p,'project-reference')).sort()
    links.push(...references)
    nodes.push({project,framework:node.framework,properties:node.properties,imports,items,references})
  }
  const projects=new Set(nodes.map(n=>n.project))
  if(!projects.has(add(graph.entry,'entry'))||links.some(p=>!projects.has(p)))throw Error('evaluated graph omits a project reference')
  for(const record of files.values()){guard();if(stamp(lstatSync(record.path,{bigint:true}))!==record.stamp)throw Error('evaluated graph input changed after capture')}
  const entries=[...files.entries()].map(([id,v])=>({id,sha256:v.sha256,roles:[...v.roles].sort()})).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)
  nodes.sort((a,b)=>canonical(a).localeCompare(canonical(b)))
  return {version:1,status:'observed',replayEligible:false,identity:sha(canonical({entries,nodes})),entries,nodes,bytes,reason:'evaluated graph only; resolved compiler/runtime dependencies and arbitrary target side effects not certified'}
}
