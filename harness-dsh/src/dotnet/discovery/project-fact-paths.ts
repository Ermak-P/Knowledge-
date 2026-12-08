import {lstatSync,realpathSync} from 'node:fs'
import {dirname,isAbsolute,relative,resolve} from 'node:path'
import {gitFiles,safePath} from './workspace-paths.ts'

// Resolve evaluated project identities without widening Git or junction scope.
export function createProjectFactPathNormalizer(root){
  const known=new Set(gitFiles(root))
  // Use the same native resolver for both ends of the scope comparison.
  // On Windows a caller's realpath spelling can differ from the native
  // long path returned for MSBuild's project (notably Unicode temp roots).
  const canonicalRoot=realpathSync.native(root)
  return value=>{
    if(typeof value!=='string'||!isAbsolute(value))throw Error('MSBuild path is not absolute')
    // Use canonical filesystem identity, not the case or DOS spelling
    // returned by MSBuild. Validate the original descendant path too;
    // canonicalization must not turn a junction into an admitted input.
    let real,relativePath
    try{real=realpathSync.native(value)}catch(error){throw Error('MSBuild project path cannot be resolved: '+String(error?.code??'UNKNOWN').replace(/[^A-Z0-9_]/g,'').slice(0,32))}
    try{relativePath=safePath(canonicalRoot,real,'hash')}catch{throw Error('MSBuild canonical project path is outside approved root')}
    if(!known.has(relativePath)||!lstatSync(real).isFile())throw Error('MSBuild project is outside sealed workspace scope')
    try{
      const raw=safePath(canonicalRoot,value,'hash')
      if(raw!==relativePath&&(process.platform!=='win32'||raw.toLowerCase()!==relativePath.toLowerCase()))throw Error('different raw path')
    }catch(error){
      if(process.platform!=='win32')throw Error('MSBuild raw project path is unsafe')
      // A short-name or extended-length root alias is acceptable only
      // when its exact ancestor resolves to the already approved root
      // and the remaining relative path passes the normal path guard.
      let aliasRoot=value
      for(const _ of relativePath.split('/'))aliasRoot=dirname(aliasRoot)
      let aliasIdentity
      try{aliasIdentity=realpathSync.native(aliasRoot)}catch{throw Error('MSBuild raw project path is unsafe')}
      if(relative(canonicalRoot,aliasIdentity)!==''||lstatSync(aliasRoot).isSymbolicLink())throw Error('MSBuild raw project path is unsafe')
      let raw
      try{raw=safePath(aliasRoot,value,'hash')}catch{throw Error('MSBuild raw project path is unsafe')}
      if(raw.toLowerCase()!==relativePath.toLowerCase()||relative(realpathSync.native(resolve(aliasRoot,raw)),real)!=='')throw Error('MSBuild raw project path is unsafe')
    }
    return relativePath
  }
}
