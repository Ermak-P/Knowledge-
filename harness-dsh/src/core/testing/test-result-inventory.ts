// Compare multiplicities, not a Set: duplicate display names still represent distinct test executions.
export function preservesTestInventory(actual:readonly string[],required:readonly string[]):boolean{const counts=new Map<string,number>();for(const name of actual)counts.set(name,(counts.get(name)??0)+1);for(const name of required){const n=counts.get(name)??0;if(!n)return false;counts.set(name,n-1)}return true}

// Retain the maximum observed multiplicity of each identity across repairs.
export function mergeTestInventory(required:readonly string[],rows:readonly {name:string}[]):string[]{
  const counts=new Map<string,number>()
  for(const name of required)counts.set(name,(counts.get(name)??0)+1)
  const next=new Map<string,number>()
  for(const r of rows)next.set(r.name,(next.get(r.name)??0)+1)
  for(const [name,n] of next)counts.set(name,Math.max(n,counts.get(name)??0))
  return [...counts].flatMap(([name,n])=>Array<string>(n).fill(name))
}
