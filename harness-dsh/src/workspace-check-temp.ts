// Native checks need scratch space writable by the existing workspace sandbox.
// Never edit .gitignore, broaden privileges, or hide source inputs from Git.
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep, join } from 'node:path'

function directory(path){
  const st=lstatSync(path)
  if(!st.isDirectory()||st.isSymbolicLink()||relative(path,realpathSync.native(path))!=='')throw Error('unsafe check scratch directory: '+path)
}
function git(root,args,input=undefined){
  const r=spawnSync('git',args,{cwd:root,input,encoding:'utf8',timeout:10000,windowsHide:true})
  if(r.error||![0,1].includes(r.status))throw Error('cannot validate Git-ignored check scratch: '+String(r.error??r.stderr??r.status).slice(0,500))
  return r
}
export function createWorkspaceCheckTemp(root,target){
  root=realpathSync.native(root)
  const project=dirname(resolve(root,target)),rel=relative(root,project)
  if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('check scratch target outside workspace')
  directory(root);directory(project)
  // Prefer TestResults, which dotnet clean does not normally remove. obj is a
  // last resort; deletion during a check is never accepted as evidence.
  const id='harness-dsh-job-'+randomUUID()
  const parents=[...new Set([join(project,'TestResults'),join(root,'TestResults'),join(project,'obj')])]
  const candidates=parents.filter(parent=>{
    try{directory(parent);return true}catch(error){
      if(error.code==='ENOENT')return true
      if(String(error).includes('unsafe check scratch directory:'))return false
      throw error
    }
  }).map(parent=>({parent,path:join(parent,id)}))
  if(!candidates.length)return null
  const key=path=>relative(root,path).split(sep).join('/')+'/'
  const ignored=git(root,['check-ignore','--stdin','-z'],candidates.map(c=>key(c.path)).join('\0')+'\0')
  if(ignored.status===1)return null
  const matches=new Set(ignored.stdout.split('\0').filter(Boolean))
  for(const {parent,path} of candidates){
    if(!matches.has(key(path)))continue
    // The exact unique subdirectory must not contain tracked entries.
    const tracked=git(root,['--literal-pathspecs','ls-files','--cached','-z','--',key(path)])
    if(tracked.status!==0||tracked.stdout)throw Error('check scratch overlaps tracked Git input: '+path)
    try{mkdirSync(parent)}catch(error){if(error.code!=='EEXIST')throw error}
    directory(parent)
    mkdirSync(path) // exclusive creation; never reuse an old check directory
    directory(path)
    return path
  }
  return null
}
