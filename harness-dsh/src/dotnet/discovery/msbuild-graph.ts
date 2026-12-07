// Record the actual MSBuild evaluation graph, without inferring transitive
// dependencies from project names. This is an inventory, NOT a proof of
// arbitrary custom target or source generator reproducibility.
import {createHash} from 'node:crypto'
import {lstatSync,realpathSync,readFileSync} from 'node:fs'
import {relative,isAbsolute,sep,basename} from 'node:path'
import {canonical} from '../../core/testing/systematic-tdd-policy.ts'

const sha=x=>createHash('sha256').update(x).digest('hex')
const fields=['Compile','EmbeddedResource','AdditionalFiles','AnalyzerConfigFiles','ProjectReference','Reference','Analyzer','PackageReference']
const inTree=(root,p)=>{const r=relative(root,p);return r!==''&&r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.mode].map(String).join(':')
// An SDK-matched compiled helper must be configured explicitly by the host.
export function validateNativeTaskAssembly(root,file){
  if(typeof file!=='string'||!isAbsolute(file)||/[\0\r\n$%@;,*?'"`]/.test(file))throw Error('nativeTaskAssembly must be an absolute literal DLL path')
  const real=realpathSync.native(file),workspace=realpathSync.native(root),st=lstatSync(file)
  if(real===workspace||inTree(workspace,real)||basename(real)!=='Harness.NativeTasks.dll'||st.isSymbolicLink()||!st.isFile()||st.nlink!==1||st.size>16*1024*1024)throw Error('nativeTaskAssembly must be a trusted external Harness.NativeTasks.dll')
  return real
}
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
  const environmentIdentity=graph.environmentIdentity
  if(environmentIdentity!==undefined&&!/^[a-f0-9]{64}$/.test(environmentIdentity))throw Error('invalid evaluated graph environment identity')
  return {version:1,status:'observed',replayEligible:false,identity:sha(canonical({entries,nodes,environmentIdentity:environmentIdentity??null})),entries,nodes,bytes,environmentIdentity,reason:'evaluated graph only; resolved compiler/runtime dependencies and arbitrary target side effects not certified'}
}


// The task emits bounded base64-encoded UTF-8 records, not arbitrary command
// output. Parse strict grammar before using paths from the evaluated graph.
export function parseGraphRecords(text){
  if(typeof text!=='string'||Buffer.byteLength(text)>16*1024*1024)throw Error('evaluated graph output exceeds budget')
  const lines=text.replace(/\r\n/g,'\n').split('\n')
  if(lines.at(-1)==='')lines.pop()
  if(lines.length>100000)throw Error('evaluated graph record limit')
  const decode=v=>{
    const b=Buffer.from(v,'base64')
    if(b.toString('base64')!==v)throw Error('invalid evaluated graph record')
    return new TextDecoder('utf-8',{fatal:true}).decode(b)
  }
  let graph,node,item,done=false
  const unique=(o,k,v)=>{if(Object.hasOwn(o,k)||['__proto__','constructor','prototype'].includes(k))throw Error('duplicate or unsafe evaluated graph key');o[k]=v}
  for(const line of lines){
    if(done)throw Error('unexpected record after graph completion')
    const [kind,...raw]=line.split('\t'),v=raw.map(decode)
    const need=n=>{if(v.length!==n)throw Error('malformed evaluated graph '+kind)}
    if(kind==='header'){need(2);if(graph||v[0]!=='1'||!isAbsolute(v[1]))throw Error('invalid evaluated graph header');graph={version:1,entry:v[1],nodes:[]};continue}
    if(!graph)throw Error('missing evaluated graph header')
    if(kind==='environment'){need(1);if(node||graph.nodes.length||graph.environmentIdentity||!/^[a-f0-9]{64}$/.test(v[0]))throw Error('invalid evaluated graph environment record');graph.environmentIdentity=v[0];continue}
    if(kind==='node'){need(2);if(node||graph.nodes.length>=256)throw Error('invalid evaluated graph node boundary');node={project:v[0],framework:v[1],properties:{},imports:[],items:Object.fromEntries(fields.map(k=>[k,[]])),references:[]};item=undefined;continue}
    if(kind==='done'){need(1);if(node||!graph.nodes.length||Number(v[0])!==graph.nodes.length)throw Error('incomplete evaluated graph');done=true;continue}
    if(!node)throw Error('record outside evaluated graph node')
    if(kind==='metadata'){need(2);if(!item)throw Error('metadata outside evaluated item');unique(item.metadata,v[0],v[1]);continue}
    item=undefined
    if(kind==='property'){need(2);unique(node.properties,v[0],v[1])}
    else if(kind==='import'){need(1);node.imports.push(v[0])}
    else if(kind==='reference'){need(1);node.references.push(v[0])}
    else if(kind==='item'){need(3);if(!fields.includes(v[0]))throw Error('unexpected evaluated item type');item={identity:v[1],path:v[2]||null,metadata:{}};node.items[v[0]].push(item)}
    else if(kind==='end'){need(1);if(node.project!==v[0])throw Error('evaluated graph node identity mismatch');graph.nodes.push(node);node=undefined}
    else throw Error('unknown evaluated graph record')
  }
  if(!done)throw Error('evaluated graph completion missing')
  return graph
}

export function graphSummary(seal){
  if(seal?.status!=='observed'||seal.replayEligible!==false)throw Error('unqualified evaluated graph')
  return {status:seal.status,replayEligible:false,identity:seal.identity,projects:seal.nodes.length,entries:seal.entries,bytes:seal.bytes,reason:seal.reason}
}
