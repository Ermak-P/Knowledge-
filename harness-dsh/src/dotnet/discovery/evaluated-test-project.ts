import {realpathSync,statSync} from 'node:fs'
import {relative,isAbsolute,sep} from 'node:path'
import {gitFiles,safePath} from './workspace-paths.ts'
import {trxSource} from '../testing/trx.ts'
import {redRowKey} from '../../reprolab/red-verifier.ts'

// MSBuild evaluates the actual project and its inner framework builds. Never
// derive output assembly identity or linked source files from naming conventions.
export function evaluatedFrameworks(doc){
  const p=doc?.Properties
  if(!p||typeof p.TargetFrameworks!=='string'||typeof p.TargetFramework!=='string')throw Error('missing MSBuild framework properties')
  const values=p.TargetFrameworks.trim()?p.TargetFrameworks.split(';').map(x=>x.trim()):[p.TargetFramework.trim()||('legacy:'+String(p.TargetFrameworkVersion??'').trim())]
  if(!values.length||values.length>16||new Set(values).size!==values.length||values.some(x=>!(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(x)||/^legacy:v\d+(?:\.\d+){1,3}$/.test(x))))throw Error('unsupported or ambiguous MSBuild framework inventory')
  return values
}
// Compare evaluated Compile items, not directory names or guessed SDK globs.
export function evaluatedCompileInputs(frameworks,docs,project,canonical){
  if(frameworks.length!==docs.length||!docs.length)throw Error('incomplete Compile item evaluation')
  const inputs=new Set()
  for(const [i,doc] of docs.entries()){
    const p=doc?.Properties,framework=frameworks[i]
    if(!p||(framework.startsWith('legacy:')?'legacy:'+p.TargetFrameworkVersion!==framework:p.TargetFramework!==framework)||canonical(p.MSBuildProjectFullPath)!==canonical(project))throw Error('Compile item project/framework identity unavailable')
    if(!Array.isArray(doc.Items?.Compile))throw Error('missing evaluated Compile items')
    for(const item of doc.Items.Compile)inputs.add(canonical(item.FullPath))
  }
  return [...inputs].sort()
}
export function compileInputOverlap(testInputs,productionInputs){
  const production=new Set(productionInputs)
  return [...new Set(testInputs.filter(p=>production.has(p)))].sort()
}
export function evaluatedTestProject(root,frameworks,docs,tracked=gitFiles(root),requestedProject=undefined){
  root=realpathSync.native(root)
  if(frameworks.length!==docs.length)throw Error('incomplete MSBuild inner framework evaluation')
  const targets=[],inputs=new Set(),known=new Set(tracked)
  const inside=path=>{
    if(typeof path!=='string'||!isAbsolute(path))throw Error('MSBuild path is not absolute')
    const real=realpathSync.native(path),rel=relative(root,real)
    if(!rel||rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel)||!statSync(real).isFile())throw Error('MSBuild input/output outside workspace or not a file: '+path)
    return {real,rel:rel.split(sep).join('/')}
  }
  for(const [i,doc] of docs.entries()){
    const p=doc?.Properties,framework=frameworks[i]
    if(!p||String(p.IsTestProject).toLowerCase()!=='true'||(framework.startsWith('legacy:')?'legacy:'+p.TargetFrameworkVersion!==framework:p.TargetFramework!==framework))throw Error('MSBuild test-project/inner-framework identity unavailable: '+framework)
    if(requestedProject&&inside(p.MSBuildProjectFullPath).rel!==requestedProject)throw Error('MSBuild evaluated another project')
    const source=trxSource(inside(p.TargetPath).real)
    if(!source||targets.some(t=>t.source===source))throw Error('ambiguous shared test assembly output across frameworks')
    targets.push({framework,source})
    for(const kind of ['Compile','EmbeddedResource','AdditionalFiles','AnalyzerConfigFiles']){
      const items=doc.Items?.[kind]
      if(!Array.isArray(items))throw Error('missing MSBuild item inventory: '+kind)
      for(const item of items){
        const {rel}=inside(item.FullPath)
        if(safePath(root,item.FullPath,'hash')!==rel||safePath(root,rel,'hash')!==rel||!known.has(rel))throw Error('evaluated test input outside tracked workspace scope: '+rel)
        inputs.add(rel)
      }
    }
  }
  return {targets:targets.sort((a,b)=>a.framework.localeCompare(b.framework)),inputs:[...inputs].sort()}
}
// Use native filesystem identity to canonicalize ordinary Windows case aliases,
// without lowercasing distinct files on case-sensitive directories.
export function bindTrxToProject(trx,project,canonical=path=>trxSource(realpathSync.native(path))){
  const expected=new Map(project.targets.map(t=>[t.source,t.framework])),seen=new Set(),keys=new Set(),aliases=new Map()
  const canonicalOnce=path=>{
    if(!aliases.has(path)){
      try{aliases.set(path,canonical(path))}catch(error){if(error.code!=='ENOENT')throw error;aliases.set(path,null)}
    }
    return aliases.get(path)
  }
  const results=trx.results.map(row=>{
    if(!row.source)throw Error('test result missing binary source')
    const source=canonicalOnce(row.source),framework=expected.get(source)
    if(!framework)throw Error('TRX test assembly does not belong to evaluated project: '+row.source)
    if(row.storage){
      // VSTest lowercases UnitTest storage metadata. The independently bound
      // codeBase is required, and an existing storage path must agree with it.
      const storage=canonicalOnce(row.storage)
      if(storage!==source&&!(storage===null&&row.storage===row.source.toLowerCase()))throw Error('conflicting TRX storage and codebase')
    }
    const {storage,...rest}=row
    const bound={...rest,source,framework}
    const key=redRowKey(bound)
    if(keys.has(key))throw Error('ambiguous duplicate canonical test identity')
    keys.add(key)
    if(['Passed','Failed'].includes(row.outcome))seen.add(framework)
    return bound
  })
  if(project.targets.some(t=>!seen.has(t.framework)))throw Error('missing executed tests for evaluated target framework')
  return {...trx,results,failures:results.filter(x=>x.outcome==='Failed'),testProject:project,testAliases:[...aliases]}
}
