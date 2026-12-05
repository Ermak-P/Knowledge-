import { lstatSync, realpathSync, readFileSync, openSync, closeSync, fstatSync, writeSync, ftruncateSync, unlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { safePath } from './dotnet.ts'

// Only exact, pre-authorized scaffold files. No Git reset, recursive deletion,
// generated-file edits, or restoration after an unconfirmed native teardown.
const maxBytes=2*1024*1024
const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.nlink].map(String).join(':')
function snapshot(root,path){
  if(safePath(root,path)!==path)throw Error('invalid scaffold transaction path')
  const file=resolve(root,path)
  let before
  try{before=lstatSync(file,{bigint:true})}catch(e){if(e.code==='ENOENT')return null;throw e}
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size>BigInt(maxBytes)||realpathSync.native(file)!==file)throw Error('unsafe scaffold transaction file: '+path)
  const bytes=readFileSync(file),after=lstatSync(file,{bigint:true})
  if(stamp(before)!==stamp(after)||BigInt(bytes.length)!==before.size)throw Error('scaffold file changed during snapshot: '+path)
  return {stamp:stamp(after),bytes}
}
const same=(a,b)=>a===null||b===null?a===b:a.stamp===b.stamp&&a.bytes.equals(b.bytes)
export function createScaffoldTransaction(root,allowed,assertOwned){
  const scope=new Set(allowed),entries=new Map()
  let pending=null,closed=false,bytesRetained=0
  return {
    begin(path,key){
      assertOwned()
      if(closed||pending||!scope.has(path)||key==null)throw Error('scaffold transaction scope or pending mutation')
      const current=snapshot(root,path),old=entries.get(path)
      if(old&&(old.uncertain||!same(current,old.after)))throw Error('scaffold file changed outside owned mutation: '+path)
      if(!old){
        if(bytesRetained+(current?.bytes.length??0)>32*1024*1024)throw Error('scaffold transaction byte budget exceeded')
        bytesRetained+=current?.bytes.length??0
        entries.set(path,{before:current,after:current,uncertain:false})
      }
      pending={path,key,current}
    },
    settle(key,success){
      if(!pending||key!==pending.key)return
      const {path,current}=pending;pending=null
      const entry=entries.get(path)
      try{
        assertOwned()
        const after=snapshot(root,path)
        if(!success&&!same(current,after))entry.uncertain=true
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
