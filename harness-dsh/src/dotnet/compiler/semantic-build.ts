// Host-owned, opt-in compiler observation. No workspace project edits.
// An explicit external analyzer DLL is required; never load model-selected code.
import {createHash} from 'node:crypto'
import {existsSync,lstatSync,readFileSync,realpathSync,writeFileSync,readdirSync} from 'node:fs'
import {join,relative,isAbsolute,sep,resolve,basename} from 'node:path'
import {semanticScope,parseCompilerFacts} from './semantic-facts.ts'
const sha=data=>createHash('sha256').update(data).digest('hex')
const inside=(root,p)=>{const rel=relative(root,p);return rel===''||rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel)}
const xml=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&apos;")
// Reject MSBuild expansion and list metacharacters, independently of shell quoting.
const literal=p=>{if(typeof p!=='string'||!isAbsolute(p)||/[\0\r\n$%@;*?'"\x60]/.test(p))throw Error('unsupported semantic MSBuild path');return xml(p.replaceAll('\\','/'))}
function readBounded(file,limit){
  const st=lstatSync(file)
  if(st.isSymbolicLink()||!st.isFile()||st.nlink!==1||st.size>limit)throw Error('invalid semantic artifact: '+basename(file))
  return readFileSync(file)
}
export function validateAnalyzerPath(root,file){
  if(typeof file!=='string'||!isAbsolute(file))throw Error('semanticFactsAnalyzer must be an absolute path to a trusted external analyzer DLL')
  const real=realpathSync.native(file)
  if(inside(realpathSync.native(root),real)||basename(real)!=='Harness.SemanticFacts.dll'||lstatSync(file).isSymbolicLink())throw Error('semanticFactsAnalyzer must be outside workspace and named Harness.SemanticFacts.dll')
  literal(real)
  return real
}
export function assertDefaultSemanticHooks(graph){
  const seen=new Set(),sdkImports=new Set()
  for(const {project,properties:p} of graph.nodes){
    const base=p.MSBuildExtensionsPath,version=p.MSBuildToolsVersion,hook=p.CustomAfterMicrosoftCommonTargets
    if(!base||!isAbsolute(base)||!version||!hook||!isAbsolute(hook)||
      relative(resolve(base,'v'+version,'Custom.After.Microsoft.Common.targets'),resolve(hook))!==''){
      throw Error('semantic facts require the SDK default CustomAfterMicrosoftCommonTargets in '+basename(project))
    }
    for(const name of ['Microsoft.Common.CurrentVersion.targets','NuGet.targets','runtimes/any/native/NuGet.targets']){
      if(p.MSBuildToolsPath&&isAbsolute(p.MSBuildToolsPath))sdkImports.add(resolve(p.MSBuildToolsPath,name))
    }
  }
  let remainingBytes=128*1024*1024
  for(const {project,imports} of graph.nodes){
    for(const candidate of [project,...imports]){
      const path=resolve(candidate)
      if(sdkImports.has(path)||seen.has(path))continue
      seen.add(path)
      if(seen.size>20000||remainingBytes<=0)throw Error('MSBuild hook inspection exceeded input budget')
      const bytes=readBounded(path,Math.min(16*1024*1024,remainingBytes))
      remainingBytes-=bytes.length
      const encoding=bytes[0]===0xff&&bytes[1]===0xfe?'utf-16le':bytes[0]===0xfe&&bytes[1]===0xff?'utf-16be':'utf-8'
      const content=new TextDecoder(encoding,{fatal:true}).decode(bytes)
      // A conditional assignment may be inert during ProjectGraph and
      // active in an ordinary build. Reject declarations before overriding.
      if(/<(?:[\w.-]+:)?CustomAfterMicrosoftCommonTargets(?:\s|\/?>)/i.test(content)){
        throw Error('semantic facts require the SDK default CustomAfterMicrosoftCommonTargets; declaration in '+basename(path))
      }
    }
  }
}
export function prepareSemanticFacts(root,target,temp,settings){
  const analyzer=validateAnalyzerPath(root,settings.analyzer)
  const sourceHash=sha(readBounded(analyzer,16*1024*1024))
  const scope=semanticScope(root,settings.paths),project=realpathSync.native(resolve(root,target))
  const dir=realpathSync.native(temp),scopePath=join(dir,'harness-semantic-scope.json'),hook=join(dir,'harness-semantic.targets')
  // CustomAfterMicrosoftCommonTargets is an explicitly selected opt-in hook.
  // Preserve the SDK's normal default import if present; no arbitrary custom
  // hooks are replaced by this feature without maintainer approval.
  const defaultHook='$(MSBuildExtensionsPath)/v$(MSBuildToolsVersion)/Custom.After.Microsoft.Common.targets'
  const text='<Project>\n'+
    '<Import Project="'+defaultHook+'" Condition="Exists(\''+defaultHook+'\')" />\n'+
    '<Target Name="HarnessObserveTestInvocations" BeforeTargets="CoreCompile" Condition="\'$(MSBuildProjectFullPath)\' == \''+literal(project)+'\' Or \'$(MSBuildProjectFullPath)\' == \''+xml(project)+'\'">\n'+
    '<Error Condition="\'$(TargetFramework)\' == \'\'" Text="Harness semantic facts require an SDK inner target framework." />\n'+
    '<Error Condition="\'$(ErrorLog)\' != \'\'" Text="Harness semantic facts cannot replace an existing compiler ErrorLog." />\n'+
    '<ItemGroup><Analyzer Include="'+literal(analyzer)+'" /><AdditionalFiles Include="'+literal(scopePath)+'" /></ItemGroup>\n'+
    '<PropertyGroup><ErrorLog>'+literal(dir)+'/facts-$(TargetFramework).sarif,version=2.1</ErrorLog></PropertyGroup>\n'+
    '</Target>\n</Project>\n'
  writeFileSync(scopePath,scope.raw,{flag:'wx',mode:0o600})
  writeFileSync(hook,text,{flag:'wx',mode:0o600})
  return {hook,scopePath,read(projectInfo){
    if(sha(readBounded(analyzer,16*1024*1024))!==sourceHash||sha(readBounded(scopePath,128*1024))!==scope.scopeHash||readBounded(hook,128*1024).toString('utf8')!==text)throw Error('semantic analyzer or instrumentation changed during compilation')
    const current=semanticScope(root,settings.paths)
    if(current.scopeHash!==scope.scopeHash||[...current.sources].some(([p,v])=>scope.sources.get(p)?.sourceHash!==v.sourceHash))throw Error('semantic source changed during compilation')
    const frameworks=projectInfo?.targets?.map(t=>t.framework)
    if(!Array.isArray(frameworks)||!frameworks.length||new Set(frameworks).size!==frameworks.length||frameworks.some(f=>!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(f)))throw Error('unsupported semantic framework inventory')
    const names=frameworks.map(f=>'facts-'+f+'.sarif').sort()
    if(JSON.stringify(readdirSync(dir).filter(n=>/^facts-.*\.sarif$/.test(n)).sort())!==JSON.stringify(names))throw Error('semantic SARIF inventory differs from evaluated test frameworks')
    const facts=frameworks.map(framework=>({framework,...parseCompilerFacts(JSON.parse(readBounded(join(dir,'facts-'+framework+'.sarif'),4*1024*1024).toString('utf8').replace(/^\uFEFF/,'')),scope)}))
    const value={status:'observed',analyzerHash:sourceHash,frameworks:facts}
    // Do not silently truncate required facts or exceed the reviewer budget.
    if(Buffer.byteLength(JSON.stringify(value))>48000)throw Error('semantic facts exceed independent review budget')
    return value
  }}
}
export function semanticBuildArgument(quote,hook){
  if(typeof hook!=='string'||!isAbsolute(hook)||basename(hook)!=='harness-semantic.targets')throw Error('invalid host semantic hook')
  literal(hook)
  return ' '+quote('-p:CustomAfterMicrosoftCommonTargets='+hook)
}
