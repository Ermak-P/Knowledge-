// Pre-grant inventory, not a sandbox or proof against concurrent mutation.
// Call only on host-owned, quiescent staging trees before issuing ACL grants.
import {lstatSync,readdirSync,realpathSync} from 'node:fs'
import {resolve,relative,isAbsolute,sep,join} from 'node:path'
const inside=(root,p)=>{const r=relative(root,p);return r===''||r!=='..'&&!r.startsWith('..'+sep)&&!isAbsolute(r)}
const stamp=s=>[s.dev,s.ino,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].join(':')
export function inspectPrivateGrantTree({workspace,staging,maxEntries=20000,budgetMs=30000}){
  if(!isAbsolute(workspace)||!isAbsolute(staging)||!Number.isSafeInteger(maxEntries)||maxEntries<1||!Number.isFinite(budgetMs)||budgetMs<=0)throw Error('invalid grant tree configuration')
  const live=realpathSync.native(workspace),root=resolve(staging)
  if(inside(live,root)||inside(root,live))throw Error('grant tree overlaps live workspace')
  const started=performance.now(),records=[],pending=[root]
  let files=0,directories=0
  const budget=()=>{if(performance.now()-started>budgetMs)throw Error('grant tree inventory timed out')}
  function inspect(path){
    budget()
    const st=lstatSync(path,{bigint:true})
    if(st.isSymbolicLink()||realpathSync.native(path)!==path||!inside(root,path)||(!st.isDirectory()&&(!st.isFile()||st.nlink!==1n)))throw Error('linked, redirected or nonregular grant path: '+path)
    return st
  }
  while(pending.length){
    const path=pending.pop(),st=inspect(path)
    if(path===root&&!st.isDirectory())throw Error('grant root must be a directory')
    records.push([path,stamp(st)])
    if(st.isDirectory()){
      directories++
      const children=readdirSync(path)
      if(records.length+pending.length+children.length>maxEntries)throw Error('grant tree entry budget exceeded')
      for(const name of children)pending.push(join(path,name))
    }else files++
  }
  for(const [path,before] of records)if(stamp(inspect(path))!==before)throw Error('grant tree changed during inventory: '+path)
  return {status:'observed-private-tree',files,directories,authorizationEligible:false}
}
