// Compare multiplicities, not a Set: duplicate display names still represent distinct test executions.
export function preservesTestInventory(actual,required){const counts=new Map();for(const name of actual)counts.set(name,(counts.get(name)??0)+1);for(const name of required){const n=counts.get(name)??0;if(!n)return false;counts.set(name,n-1)}return true}

// Retain the maximum observed multiplicity of each identity across repairs.
export function mergeTestInventory(required,rows){
  const counts=new Map()
  for(const name of required)counts.set(name,(counts.get(name)??0)+1)
  const next=new Map()
  for(const r of rows)next.set(r.name,(next.get(r.name)??0)+1)
  for(const [name,n] of next)counts.set(name,Math.max(n,counts.get(name)??0))
  return [...counts].flatMap(([name,n])=>Array(n).fill(name))
}
