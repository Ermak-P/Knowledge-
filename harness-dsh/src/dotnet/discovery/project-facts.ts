// Bounded advisory project discovery. Evaluation is performed by the existing
// supervised native .NET runner. These facts are NOT build/test receipts.
import { planningPlacementHints, PlanScopeError, plannedFramework } from '../../core/planning/planning-boundary.ts'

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
const knownValue=(value,allowed)=>typeof value==='string'&&allowed.includes(value.toLowerCase())?value:''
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
    const languageVersion=text(p.LangVersion,40)??''
    variants.push({framework,outputType:knownValue(p.OutputType,['library','exe','winexe','module','appcontainerexe','winmdobj']),isTestProject:String(p.IsTestProject).toLowerCase()==='true',implicitUsings:knownValue(p.ImplicitUsings,['enable','disable','true','false']),nullable:knownValue(p.Nullable,['enable','disable','annotations','warnings']),languageVersion:/^(?:default|latest|latestMajor|preview|\d+(?:\.\d+)?)$/i.test(languageVersion)?languageVersion:'',references:[...new Set(references)].sort(),externalReferences,packages,testFrameworks:frameworksDetected})
  }
  return {project,source:'msbuild-evaluation',variants,qualification:'Evaluated properties/items only; package resolution, imported targets and build/test success are not certified.'}
}

/** Facts constrain an existing, unchanged test project only. New projects
 * and an explicitly scoped framework migration are still planning decisions.
 * Do not rewrite a framework already selected by the user/model. */
export function applyKnownProjectFacts(raw,facts){
  if(!facts?.length||!Array.isArray(raw?.tasks))return raw
  return {...raw,tasks:raw.tasks.map((task,index)=>{
    if(!task||!Array.isArray(task.criteria)||!Array.isArray(task.testFiles))return task
    const tests=task.criteria.filter(c=>c?.kind==='test')
    if(tests.length!==1||typeof tests[0].target!=='string')return task
    const target=tests[0].target.replaceAll('\\','/')
    if(task.testFiles.some(p=>typeof p==='string'&&p.replaceAll('\\','/')===target))return task
    const fact=facts.find(f=>f.project===target)
    if(!fact?.variants?.length||!fact.variants.every(v=>v.isTestProject&&v.testFrameworks.length===1))return task
    const actual=fact.variants[0].testFrameworks[0]
    if(!fact.variants.every(v=>v.testFrameworks[0]===actual))return task
    const chosen=plannedFramework(task)
    if(chosen&&chosen!==actual)throw new PlanScopeError('Existing test project '+target+' evaluates to '+actual+', not '+chosen+'. Preserve the existing test framework; explicitly scope the project file only for an authorized migration.','PLAN_FRAMEWORK_FACT_CONFLICT','tasks['+index+'].testFramework')
    return task.testFramework?task:{...task,testFramework:actual}
  })}
}


// Source hints only. Resolve the closest standard control file independently
// for each project, including not-yet-created projects. Do not walk the tree,
// assume conditional/imported values, or authorize changes to these files.
export function nearestProjectControls(projects,exists){
  const found=new Set()
  for(const project of [...new Set(projects)].slice(0,32)){
    if(typeof project!=='string'||!/\.csproj$/i.test(project)||project.includes('\\')||project.split('/').some(p=>!p||p==='.'||p==='..'||p.includes(':')))continue
    const parts=project.split('/').slice(0,-1)
    for(const name of ['Directory.Build.props','Directory.Packages.props']){
      for(let depth=parts.length;depth>=0;depth--){
        const path=[...parts.slice(0,depth),name].join('/')
        if(exists(path)){found.add(path);break}
      }
    }
  }
  return [...found]
}


// Exact targets of a validated tentative plan, not guessed project names.
export function existingTestFactTargets(plan,knownProjects){
  const known=new Set(knownProjects)
  return [...new Set(plan.flatMap(task=>[...task.criteria.filter(c=>c.kind==='test').map(c=>c.target),...task.testFiles.filter(p=>/\.csproj$/i.test(p))]).filter(p=>known.has(p)))].sort()
}
// A missing package-provided IsTestProject may be a pre-restore evaluation.
export function needsTestIdentityRestore(fact){
  return fact?.source==='msbuild-evaluation'&&Array.isArray(fact.variants)&&fact.variants.length>0&&!verifiedTestIdentity(fact)&&fact.variants.every(v=>v.packages?.some(p=>p.name.toLowerCase()==='microsoft.net.test.sdk')&&v.testFrameworks?.length===1)
}
export function testIdentityDiagnostic(fact){
  return (fact?.variants??[]).map(v=>({framework:v.framework,isTestProject:v.isTestProject,testFrameworks:v.testFrameworks,hasTestSdk:!!v.packages?.some(p=>p.name.toLowerCase()==='microsoft.net.test.sdk')}))
}
export function verifiedTestIdentity(fact){
  return fact?.source==='msbuild-evaluation'&&Array.isArray(fact.variants)&&fact.variants.length>0&&fact.variants.every(v=>v.isTestProject===true)
}


// Only unconditional, literal ProjectReference paths. MSBuild evaluates
// properties, imports, conditions, globs and external references itself.
export function literalProjectReferences(project,source){
  if(typeof source!=='string'||source.length>2*1024*1024)return []
  const xml=source.replace(/<!--[\s\S]*?-->/g,m=>m.replace(/[^\r\n]/g,' '))
  if(/<\s*(?:Choose|Target)\b|\bCondition\s*=/i.test(xml))return []
  const refs=[]
  for(const m of xml.matchAll(/<ProjectReference\b[^>]*\bInclude\s*=\s*(["'])([^"']+)\1[^>]*>/gi)){
    const value=m[2]
    if(!/\.csproj$/i.test(value)||/^[\\/]|[:$@%*?;&<>\0\r\n]/.test(value))continue
    const parts=project.split('/').slice(0,-1)
    let escaped=false
    for(const item of value.replaceAll('\\','/').split('/')){
      if(!item||item==='.')continue
      if(item==='..'){if(!parts.length){escaped=true;break}parts.pop()}else parts.push(item)
    }
    if(!escaped)refs.push({include:value,target:parts.join('/'),line:xml.slice(0,m.index).split('\n').length})
  }
  return refs
}
export function relativeProjectReference(project,target){
  const from=project.split('/').slice(0,-1),to=target.split('/')
  while(from.length&&to.length&&from[0].toLowerCase()===to[0].toLowerCase()){from.shift();to.shift()}
  return [...from.map(()=> '..'),...to].join('\\')
}
export function projectReferenceIssues(project,source,exists,knownTargets=[]){
  const issues=[]
  for(const ref of literalProjectReferences(project,source)){
    if(exists(ref.target))continue
    const matches=[...new Set(knownTargets)].filter(p=>p.split('/').at(-1).toLowerCase()===ref.target.split('/').at(-1).toLowerCase()&&exists(p))
    issues.push({path:project,line:ref.line,kind:'missing-project-reference',detail:'ProjectReference '+ref.include+' resolves to missing '+ref.target+(matches.length===1?'; verified candidate Include="'+relativeProjectReference(project,matches[0])+'"':'')+'. Correct the reference before compiling; do not change C# namespaces to compensate.'})
  }
  return issues
}
