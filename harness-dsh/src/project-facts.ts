// Bounded advisory project discovery. Evaluation is performed by the existing
// supervised native .NET runner. These facts are NOT build/test receipts.
import { planningPlacementHints } from './planning-boundary.ts'

export function selectProjectFactPaths(request, projects, testProjects, limit=2){
  const lower=String(request).toLowerCase().replaceAll('\\','/')
  const names=new Set(lower.split(/[^\p{L}\p{N}_.-]+/u).filter(Boolean))
  const testSet=new Set(testProjects)
  const stem=p=>p.split('/').at(-1).replace(/\.csproj$/i,'').toLowerCase()
  const productStem=p=>stem(p).replace(/[._-]?(?:unit|integration)?tests?$/i,'')
  const explicit=projects.filter(p=>lower.includes(p.toLowerCase())||names.has(stem(p))||names.has(stem(p)+'.csproj'))
  const candidates=explicit.length?[...explicit,...projects.filter(p=>testSet.has(p)&&explicit.some(q=>productStem(p)===productStem(q)))]:planningPlacementHints(request,projects,projects.length)
  const production=candidates.find(p=>!testSet.has(p)),test=candidates.find(p=>testSet.has(p)&&production&&productStem(p)===productStem(production))??candidates.find(p=>testSet.has(p))
  return [...new Set([...explicit,production,test].filter(Boolean))].slice(0,limit)
}
const text=(value,max=300)=>typeof value==='string'&&value.length<=max&&!/[\0\r\n]/.test(value)?value:undefined
export function projectFactsFromEvaluation(project,frameworks,docs,normalize){
  if(!Array.isArray(frameworks)||!frameworks.length||frameworks.length!==docs.length)throw Error('incomplete evaluated project facts')
  const variants=[]
  for(const [i,doc] of docs.entries()){
    const p=doc?.Properties,items=doc?.Items,framework=frameworks[i]
    if(!p||normalize(p.MSBuildProjectFullPath)!==project||
      (framework.startsWith('legacy:')?'legacy:'+p.TargetFrameworkVersion!==framework:p.TargetFramework!==framework))throw Error('evaluated project identity differs from requested project')
    if(!Array.isArray(items?.ProjectReference)||!Array.isArray(items?.PackageReference)||items.ProjectReference.length>256||items.PackageReference.length>256)throw Error('project facts item inventory unavailable or too large')
    const references=[],packages=[]
    let externalReferences=0
    for(const item of items.ProjectReference){
      if(typeof item?.FullPath!=='string')throw Error('project reference lacks evaluated FullPath')
      try{references.push(normalize(item.FullPath))}catch{externalReferences++}
    }
    for(const item of items.PackageReference){
      // Never transfer arbitrary MSBuild metadata, absolute paths or feeds.
      const name=text(item?.Identity,150)
      if(!name||!/^[A-Za-z0-9_.-]+$/.test(name))continue
      const version=text(item.Version,100)
      packages.push({name,...(version&&/^[0-9A-Za-z.,()[\] *+_-]+$/.test(version)?{version}:{})})
    }
    const packageNames=packages.map(x=>x.name.toLowerCase())
    const frameworksDetected=[...(packageNames.some(x=>x==='nunit')?['nunit']:[]),...(packageNames.some(x=>x==='mstest'||x==='mstest.testframework')?['mstest']:[]),...(packageNames.some(x=>x==='xunit'||x==='xunit.v3'||x==='xunit.core')?['xunit']:[])]
    variants.push({framework,outputType:text(p.OutputType,40)??'',isTestProject:String(p.IsTestProject).toLowerCase()==='true',implicitUsings:text(p.ImplicitUsings,20)??'',nullable:text(p.Nullable,20)??'',languageVersion:text(p.LangVersion,40)??'',references:[...new Set(references)].sort(),externalReferences,packages,testFrameworks:frameworksDetected})
  }
  return {project,source:'msbuild-evaluation',variants,qualification:'Evaluated properties/items only; package resolution, imported targets and build/test success are not certified.'}
}
