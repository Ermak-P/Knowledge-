// Adapt older test fixtures to the architect's public compact contract.
// This helper is never imported by the production plugin.
export function compactFixture(raw){
  return {tasks:raw.tasks.map(task=>{
    const {id,requirements=[],criteria,consoleInput,...rest}=task
    const used=new Set()
    return {...rest,checks:criteria.map(c=>{
      const expectations=requirements.filter(r=>c.covers?.includes(r.id)&&!used.has(r.id)).map(r=>{used.add(r.id);return {quote:r.quote,expected:r.description,kind:r.kind}})
      return {kind:c.kind,target:c.target,purpose:c.desc,expectations}
    })}
  }),...(raw.questions?{questions:raw.questions}:{})}
}
