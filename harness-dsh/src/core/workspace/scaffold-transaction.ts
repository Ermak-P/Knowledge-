import { lstatSync, realpathSync, readFileSync, openSync, closeSync, fstatSync, writeSync, ftruncateSync, unlinkSync } from 'node:fs'
import { resolve, relative } from 'node:path'
import { safePath } from '../../dotnet/index.ts'

// Only exact, pre-authorized scaffold files. No Git reset, recursive deletion,
// generated-file edits, or restoration after an unconfirmed native teardown.
const maxBytes=2*1024*1024
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.nlink].map(String).join(':')
// Windows may canonicalize drive-letter or directory spelling. Accept only
// path-equivalent names with a matching regular-file identity; safePath
// independently rejects symlinks and junctions along the workspace path.
function canonicalFile(file,before){
  const actual=realpathSync.native(file)
  if(actual===file)return true
  if(process.platform!=='win32'||relative(file,actual)!=='')return false
  const st=lstatSync(actual,{bigint:true})
  return st.isFile()&&!st.isSymbolicLink()&&st.nlink===1n&&before.ino!==0n&&st.dev===before.dev&&st.ino===before.ino
}
function snapshot(root,path){
  if(safePath(root,path)!==path)throw Error('invalid scaffold transaction path')
  const file=resolve(root,path)
  let before
  try{before=lstatSync(file,{bigint:true})}catch(e){if(e.code==='ENOENT')return null;throw e}
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size>BigInt(maxBytes)||!canonicalFile(file,before))throw Error('unsafe scaffold transaction file: '+path+' (regular='+before.isFile()+', symlink='+before.isSymbolicLink()+', links='+before.nlink+', size='+before.size+')')
  const bytes=readFileSync(file),after=lstatSync(file,{bigint:true})
  if(stamp(before)!==stamp(after)||BigInt(bytes.length)!==before.size)throw Error('scaffold file changed during snapshot: '+path)
  return {stamp:stamp(after),bytes}
}
const same=(a,b)=>a===null||b===null?a===b:a.stamp===b.stamp&&a.bytes.equals(b.bytes)
export function expectedScaffoldBytes(current,mutation){
  if(mutation?.name==='write'&&typeof mutation.args?.content==='string')return [Buffer.from(mutation.args.content,'utf8')]
  if(mutation?.name!=='edit'||!current||typeof mutation.args?.old_string!=='string'||typeof mutation.args?.new_string!=='string'||!mutation.args.old_string)return []
  const original=current.bytes.toString('utf8')
  if(!Buffer.from(original,'utf8').equals(current.bytes))return []
  const variants=new Set()
  for(const [old,replacement] of [[mutation.args.old_string,mutation.args.new_string],[mutation.args.old_string.replace(/\r?\n/g,'\r\n'),mutation.args.new_string.replace(/\r?\n/g,'\r\n')],[mutation.args.old_string.replace(/\r\n/g,'\n'),mutation.args.new_string.replace(/\r\n/g,'\n')]]){
    const at=original.indexOf(old)
    if(at<0)continue
    if(mutation.args.replace_all===true)variants.add(original.split(old).join(replacement))
    else if(original.indexOf(old,at+old.length)<0)variants.add(original.slice(0,at)+replacement+original.slice(at+old.length))
  }
  return [...variants].map(value=>Buffer.from(value,'utf8'))
}
export function scaffoldRepairDecision(result,paths){
  if(result?.outcome==='pass')return {writablePaths:[],handoff:false}
  const errors=result?.compileErrors??[],allowed=new Set(paths)
  const exact=[...new Set(errors.map(e=>e.path))]
  if(result?.outcome!=='fail'||!exact.length||exact.some(p=>typeof p!=='string'||!/\.cs$/i.test(p)||!allowed.has(p)))return {writablePaths:[],handoff:true}
  return {writablePaths:exact,handoff:false}
}
export function createScaffoldTransaction(root,allowed,assertOwned,{captureAll=false}={}){
  root=realpathSync.native(root)
  const scope=new Set(allowed),entries=new Map()
  let pending=null,closed=false,bytesRetained=0
  if(captureAll)for(const path of scope){
    assertOwned();const before=snapshot(root,path)
    bytesRetained+=before?.bytes.length??0
    if(bytesRetained>32*1024*1024)throw Error('task-local rollback byte budget exceeded')
    entries.set(path,{before,after:before,uncertain:false})
  }
  return {
    assertRestorable(){
      assertOwned()
      if(closed||pending)throw Error('task-local rollback has unsettled mutations')
      for(const [path,entry] of entries)if(entry.uncertain||!same(snapshot(root,path),entry.after))throw Error('task-local rollback conflict: '+path)
    },
    begin(path,key,mutation){
      assertOwned()
      if(closed||pending||!scope.has(path)||key==null)throw Error('scaffold transaction scope or pending mutation')
      const current=snapshot(root,path),old=entries.get(path)
      if(old&&(old.uncertain||!same(current,old.after)))throw Error('scaffold file changed outside owned mutation: '+path)
      if(!old){
        if(bytesRetained+(current?.bytes.length??0)>32*1024*1024)throw Error('scaffold transaction byte budget exceeded')
        bytesRetained+=current?.bytes.length??0
        entries.set(path,{before:current,after:current,uncertain:false})
      }
      const expected=expectedScaffoldBytes(current,mutation)
      if(!expected.length||expected.some(bytes=>bytes.length>maxBytes))throw Error('scaffold mutation content cannot be established safely: '+path)
      pending={path,key,current,expected}
    },
    settle(key,success){
      if(!pending||key!==pending.key)return
      const {path,current,expected}=pending;pending=null
      const entry=entries.get(path)
      try{
        assertOwned()
        const after=snapshot(root,path)
        if(!same(current,after)&&(!success||!after||!expected.some(bytes=>bytes.equals(after.bytes))))entry.uncertain=true
        entry.after=after
      }catch{entry.uncertain=true}
    },
    commit(){assertOwned();if(pending||[...entries.values()].some(x=>x.uncertain))throw Error('scaffold transaction has uncertain mutations');for(const [path,entry] of entries)if(!same(snapshot(root,path),entry.after))throw Error('scaffold changed before commit: '+path);closed=true;entries.clear()},
    rollback(){
      assertOwned()
      if(closed)return {status:'not-needed',restored:[],conflicts:[]}
      closed=true
      const restored=[],conflicts=[]
      if(pending){entries.get(pending.path).uncertain=true;pending=null}
      for(const [path,entry] of [...entries].reverse()){
        try{
          if(entry.uncertain||!same(snapshot(root,path),entry.after))throw Error('file changed or mutation not settled')
          if(same(entry.before,entry.after))continue
          const file=resolve(root,path)
          if(entry.before===null){
            // Only a file created by a settled owned write; never delete dirs.
            if(entry.after!==null){unlinkSync(file);if(snapshot(root,path)!==null)throw Error('new-file rollback verification failed')}
          }else{
            if(entry.after===null)throw Error('file missing; cannot restore identity safely')
            const fd=openSync(file,'r+')
            try{
              if(stamp(fstatSync(fd,{bigint:true}))!==entry.after.stamp||!readFileSync(fd).equals(entry.after.bytes)||stamp(fstatSync(fd,{bigint:true}))!==entry.after.stamp)throw Error('file changed before restoration')
              let offset=0
              while(offset<entry.before.bytes.length){const n=writeSync(fd,entry.before.bytes,offset,entry.before.bytes.length-offset,offset);if(n<=0)throw Error('rollback write incomplete');offset+=n}
              ftruncateSync(fd,entry.before.bytes.length)
            }finally{closeSync(fd)}
            if(!snapshot(root,path)?.bytes.equals(entry.before.bytes))throw Error('rollback verification failed')
          }
          restored.push(path)
        }catch(error){conflicts.push({path,reason:String(error).slice(0,300)})}
      }
      return {status:conflicts.length?'conflict':'restored',restored,conflicts}
    }
  }
}


// Host-owned exact additive shared registration. Caller must first authorize
// the role/path and validate the complete proposed bytes using solution policy.
// This never opens a new file or follows a different file identity.
export function writeOwnedExistingFile(root,path,before,after,assertOwned){
  assertOwned()
  root=realpathSync.native(root)
  const initial=snapshot(root,path)
  if(!initial||!initial.bytes.equals(before)||after.length>maxBytes)throw Error('shared registration preimage changed or exceeds byte budget')
  const file=resolve(root,path),fd=openSync(file,'r+')
  try{
    const st=fstatSync(fd,{bigint:true})
    if(!st.isFile()||st.nlink!==1n||stamp(st)!==initial.stamp||!readFileSync(fd).equals(before)||stamp(fstatSync(fd,{bigint:true}))!==initial.stamp||!same(snapshot(root,path),initial))throw Error('shared registration file identity changed before write')
    assertOwned()
    let offset=0
    while(offset<after.length){
      const n=writeSync(fd,after,offset,after.length-offset,offset)
      if(n<=0)throw Error('shared registration write incomplete')
      offset+=n
    }
    ftruncateSync(fd,after.length)
    const written=fstatSync(fd,{bigint:true}),atPath=snapshot(root,path)
    if(!atPath||atPath.stamp!==stamp(written)||!atPath.bytes.equals(after))throw Error('shared registration postimage mismatch')
  }finally{closeSync(fd)}
}
