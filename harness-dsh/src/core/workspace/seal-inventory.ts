// Reuse the sorted path representation only if a fresh independent Git
// enumeration has identical path/status membership. Never reuse file
// metadata, content, Git output, or a fingerprint across calls.
export function sealInventory(paths,previous){
  if(previous&&paths.size===previous.paths.length&&previous.paths.every((p,i)=>paths.get(p)===previous.membership[i]))return {paths:previous.paths,membership:previous.membership,reused:true}
  const sorted=[...paths.keys()].sort()
  return {paths:sorted,membership:sorted.map(p=>paths.get(p)).join(''),reused:false}
}
