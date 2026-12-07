// Repository-only tools for a platform without DSH's scoped filesystem tools.
import { openSync,closeSync,fstatSync,lstatSync,readFileSync,writeFileSync,mkdirSync,realpathSync,existsSync,constants } from 'node:fs'
import { resolve,dirname,relative,basename,matchesGlob } from 'node:path'
import { spawnSync } from 'node:child_process'
import { safePath,gitFiles } from '../../dotnet/index.ts'
import { writeOwnedExistingFile } from './scaffold-transaction.ts'

const limit=2*1024*1024
const obj=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false})
const str={type:'string'},positive={type:'integer'}
const pathArg={file_path:str}
function boundedText(root,name){
  const rel=safePath(root,name,'hash'),path=resolve(root,rel)
  if(realpathSync.native(path)!==path)throw Error('noncanonical file')
  const before=lstatSync(path,{bigint:true})
  if(!before.isFile()||before.nlink!==1n||before.size>BigInt(limit))throw Error('not a bounded regular repository file')
  const fd=openSync(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try{
    const stat=fstatSync(fd,{bigint:true})
    if(!stat.isFile()||stat.dev!==before.dev||stat.ino!==before.ino||stat.nlink!==1n||stat.size>BigInt(limit))throw Error('file identity changed')
    const bytes=readFileSync(fd),after=fstatSync(fd,{bigint:true})
    if(bytes.length>limit||after.size!==stat.size||after.mtimeNs!==stat.mtimeNs||after.ctimeNs!==stat.ctimeNs||realpathSync.native(path)!==path)throw Error('file changed while reading')
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
    if(text.includes('\0'))throw Error('binary file')
    return {rel,path,bytes,text}
  }finally{closeSync(fd)}
}
function scope(root,raw){
  if(raw===undefined||raw==='.'||resolve(root,raw)===root)return ''
  return safePath(root,raw,'hash')
}
function matches(path,pattern){
  if(typeof pattern!=='string'||!pattern||pattern.length>1024||pattern.includes('\\')||pattern.startsWith('/')||pattern.split('/').includes('..'))throw Error('invalid repository glob')
  return matchesGlob(pattern.includes('/')?path:basename(path),pattern)
}
function inventory(root,dir){
  return gitFiles(root).filter(p=>(!dir||p===dir||p.startsWith(dir+'/'))).filter(p=>{
    try{return safePath(root,p,'hash')===p&&lstatSync(resolve(root,p)).isFile()&&lstatSync(resolve(root,p)).nlink===1}catch{return false}
  }).sort()
}
function parents(root,path,authorize){
  const missing=[]
  for(let parent=dirname(path);parent!==root&&!existsSync(parent);parent=dirname(parent))missing.unshift(parent)
  for(const parent of missing){
    safePath(root,parent);authorize()
    mkdirSync(parent)
    if(realpathSync.native(parent)!==parent)throw Error('directory identity changed')
  }
}
function write(root,args,call,authorize,edit){
  const rel=safePath(root,args.file_path),path=resolve(root,rel),check=()=>{call.signal.throwIfAborted();authorize(call.agent,args);if(safePath(root,path)!==rel)throw Error('path changed')}
  check()
  let before=null
  try{before=boundedText(root,rel)}catch(e){if(e.code!=='ENOENT')throw e}
  let text=args.content
  if(edit){
    if(!before||!args.old_string||!before.text.includes(args.old_string))throw Error('exact old_string not found')
    const count=before.text.split(args.old_string).length-1
    if(count!==1&&!args.replace_all)throw Error('old_string is ambiguous; use an exact unique excerpt')
    text=args.replace_all?before.text.split(args.old_string).join(args.new_string):before.text.replace(args.old_string,()=>args.new_string)
  }
  const bytes=Buffer.from(text,'utf8')
  if(bytes.length>limit)throw Error('write exceeds repository tool size limit')
  check()
  if(before)writeOwnedExistingFile(root,rel,before.bytes,bytes,check)
  else{
    parents(root,path,check);check()
    const fd=openSync(path,'wx')
    try{
      const stat=fstatSync(fd)
      if(!stat.isFile()||stat.nlink!==1||realpathSync.native(path)!==path)throw Error('new file identity changed')
      writeFileSync(fd,bytes)
    }finally{closeSync(fd)}
  }
  if(!boundedText(root,rel).bytes.equals(bytes))throw Error('write postimage mismatch')
  return 'Wrote '+rel
}
export function workspaceTools(root,authorize){
  return [
    {name:'read',description:'Read an exact UTF-8 repository file. Lines start at 1.',parameters:obj({...pathArg,offset:positive,limit:positive},['file_path']),async execute(a){
      if([a.offset,a.limit].some(n=>n!==undefined&&(!Number.isSafeInteger(n)||n<1)))throw Error('invalid line range')
      const f=boundedText(root,a.file_path),lines=f.text.split(/\r?\n/),start=(a.offset??1)-1
      if(start>=lines.length)throw Error('offset outside file')
      const selected=lines.slice(start,start+(a.limit??2000)),out=selected.map((l,i)=>(start+i+1)+': '+l).join('\n')
      return f.rel+'\n'+out.slice(0,100000)+(out.length>100000||start+selected.length<lines.length?'\n[truncated; use offset and limit]':'')
    }},
    {name:'glob',description:'List authored Git workspace files matching a glob.',parameters:obj({pattern:str,path:str},['pattern']),async execute(a){
      const paths=inventory(root,scope(root,a.path)).filter(p=>matches(p,a.pattern))
      return paths.slice(0,200).join('\n')+(paths.length>200?'\n[truncated]':'')
    }},
    {name:'grep',description:'Search authored repository files using a Git extended regular expression.',parameters:obj({pattern:str,path:str,include:str},['pattern']),async execute(a,call){
      if(!a.pattern||a.pattern.length>2048||/[\0\r\n]/.test(a.pattern))throw Error('invalid search pattern')
      const dir=scope(root,a.path)
      call.signal.throwIfAborted()
      const args=['--no-pager','-c','core.quotePath=false','--literal-pathspecs','grep','--untracked','--exclude-standard','-n','-I','-E','-e',a.pattern,'--',...(dir?[dir]:[])]
      const r=spawnSync('git',args,{cwd:root,encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,windowsHide:true})
      if(r.error||![0,1].includes(r.status))throw Error('repository search incomplete')
      const rows=String(r.stdout??'').split('\n').filter(line=>{
        const m=/^([^:]+):[0-9]+:/.exec(line);if(!m)return false
        try{const p=safePath(root,m[1],'hash');return lstatSync(resolve(root,p)).nlink===1&&(!a.include||matches(p,a.include))}catch{return false}
      })
      return rows.slice(0,200).join('\n').slice(0,100000)+(rows.length>200?'\n[truncated]':'')
    }},
    {name:'write',description:'Write only an assigned repository file.',parameters:obj({...pathArg,content:str},['file_path','content']),execute:async(a,c)=>write(root,a,c,authorize,false)},
    {name:'edit',description:'Replace exact text in an assigned repository file.',parameters:obj({...pathArg,old_string:str,new_string:str,replace_all:{type:'boolean'}},['file_path','old_string','new_string']),execute:async(a,c)=>write(root,a,c,authorize,true)}
  ]
}
