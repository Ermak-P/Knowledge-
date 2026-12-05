// Translate historical scripted fixtures into the public architecture contract.
// Production must never use this adapter.
const normalize=p=>p.replaceAll('\\','/')
const dir=p=>normalize(p).split('/').slice(0,-1).join('/')
export function compactFixture(raw){
  return {tasks:raw.tasks.map(task=>{
    const dotnet=task.tdd||task.codingFiles.some(p=>/\.(cs|csproj)$/i.test(p))
    const sharedFiles=dotnet?task.codingFiles.filter(p=>/\.sln$/i.test(p)).map(normalize):[]
    const testRoots=[...new Set([...(task.testFiles??[]),...task.criteria.filter(c=>c.kind==='test').map(c=>c.target)].filter(p=>!/\.sln$/i.test(p)).map(dir).filter(Boolean))]
    const context=[task.context,...task.criteria.filter(c=>c.kind==='review').map(c=>c.desc)].filter(Boolean).join('\n')
    return {objective:task.objective,codingFiles:task.codingFiles.map(normalize).filter(p=>!sharedFiles.includes(p)),testRoots,sharedFiles,tdd:task.tdd,...(task.refactor!==undefined?{refactor:task.refactor}:{}),requirements:(task.requirements??[]).map(r=>({quote:r.quote,expected:r.description,kind:r.kind})),...(context?{context}:{})}
  }),...(raw.questions?{questions:raw.questions}:{})}
}
export function testingFixture(task){
  const target=task.criteria.find(c=>c.kind==='test')?.target??''
  const testFiles=(task.testFiles??[]).filter(p=>!/\.sln$/i.test(p)).map(normalize)
  const buildTargets=[...new Set([...task.codingFiles,...task.criteria.filter(c=>c.kind==='build').map(c=>c.target)].filter(p=>/\.csproj$/i.test(p)&&p!==target).map(normalize))]
  if(target&&!buildTargets.length&&task.codingFiles.includes('App/Calculator.cs'))buildTargets.push('App/App.csproj')
  return {verdict:'pass',detail:'Selected concrete fixture inputs',testFiles,testTarget:normalize(target),buildTargets,...(target?{testFramework:task.testFramework??'xunit'}:{})}
}
