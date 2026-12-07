import {createHash} from 'node:crypto'
// Reuse the sorted path representation only if a fresh independent Git
// enumeration has identical path/status membership. Never reuse file
// metadata, content, Git output, or a fingerprint across calls.
export function sealInventory(paths,previous){
  if(previous&&paths.size===previous.paths.length&&previous.paths.every((p,i)=>paths.get(p)===previous.membership[i]))return {paths:previous.paths,membership:previous.membership,reused:true}
  const sorted=[...paths.keys()].sort()
  return {paths:sorted,membership:sorted.map(p=>paths.get(p)).join(''),reused:false}
}

// Hash the exact ordered Git index records with the same NUL framing as
// the original one-update-per-entry implementation. Batches reduce native
// hash calls, never omit a record or reuse a previous index digest.
export function createIndexSeal(){
  const hash=createHash('sha256').update('dsh-git-index-v1\0')
  let pending:string[]=[],batches=0
  const flush=()=>{if(pending.length){hash.update(pending.join('\0')+'\0');pending=[];batches++}}
  return {
    append(entry:string){pending.push(entry);if(pending.length===512)flush()},
    digest(){flush();return hash.digest()},
    batches:()=>batches
  }
}
