import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs'
import {basename,dirname,isAbsolute,join,resolve} from 'node:path'

export function readCheckArtifact(file,maxBytes){
  const st=lstatSync(file,{bigint:true})
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1n||st.size>BigInt(maxBytes)||realpathSync.native(file)!==file)throw Error('invalid MSBuild check artifact: '+basename(file))
  const bytes=readFileSync(file),after=lstatSync(file,{bigint:true})
  if(BigInt(bytes.length)!==st.size||['dev','ino','size','mtimeNs','ctimeNs','nlink'].some(key=>after[key]!==st[key]))throw Error('MSBuild check artifact changed during read: '+basename(file))
  return bytes
}
export function observedSdkBuildFiles(graph,root){
  const files=new Set(),sdkDirectories=new Set()
  for(let dir=root;;dir=dirname(dir)){
    const global=join(dir,'global.json')
    if(existsSync(global)){files.add(global);break}
    if(dirname(dir)===dir)break
  }
  for(const node of graph.nodes){
    const directory=dirname(node.project),properties=node.properties
    const projectName=basename(node.project).replace(/\.csproj$/i,'')
    const locks=properties.NuGetLockFilePath?[properties.NuGetLockFilePath]:['packages.lock.json','packages.'+projectName+'.lock.json']
    for(const file of [properties.ProjectAssetsFile,...locks])if(file)files.add(resolve(directory,file))
    if(properties.MSBuildToolsPath&&isAbsolute(properties.MSBuildToolsPath))sdkDirectories.add(properties.MSBuildToolsPath)
  }
  for(const directory of sdkDirectories){
    for(const file of ['.version','MSBuild.dll','Microsoft.Build.dll','Microsoft.Build.Framework.dll'])files.add(join(directory,file))
    for(const file of ['csc.dll','csc.deps.json','csc.runtimeconfig.json','Microsoft.CodeAnalysis.dll','Microsoft.CodeAnalysis.CSharp.dll'])files.add(join(directory,'Roslyn','bincore',file))
  }
  return [...files].filter(existsSync)
}
