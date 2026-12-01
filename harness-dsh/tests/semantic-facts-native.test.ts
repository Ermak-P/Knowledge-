// Real Roslyn analyzer canaries using the compiler of the installed SDK.
// The helper is built in a private temp tree, never in the user's project.
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,cpSync,writeFileSync,readFileSync,rmSync,realpathSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {runQualificationProcess} from '../scripts/qualification-process.mjs'
import {copyOfflineDotnetFixture} from './fixtures/offline-dotnet.ts'
import {semanticScope,parseCompilerFacts} from '../src/semantic-facts.ts'

test('actual SDK compiler binds string, collection and xUnit overloads', {timeout:300000},t=>{
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-roslyn-facts-')))
  let cleanupConfirmed=true
  t.after(()=>{if(cleanupConfirmed)rmSync(base,{recursive:true,force:true});else t.diagnostic('Retained '+base+' because process cleanup is unconfirmed')})
  const env={...process.env,DOTNET_CLI_TELEMETRY_OPTOUT:'1',DOTNET_NOLOGO:'1',DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE:'true',MSBUILDDISABLENODEREUSE:'1'}
  const run=(name,args,cwd=base)=>{
    if(!cleanupConfirmed)throw Error('previous process cleanup unconfirmed')
    const result=runQualificationProcess('dotnet',args,{cwd,env,encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024,windowsHide:true})
    if(result.cleanupUnverified)cleanupConfirmed=false
    assert.ifError(result.error)
    assert.equal(result.status,0,name+': '+result.stdout+'\n'+result.stderr)
    return result.stdout.trim()
  }
  const sdk=run('SDK',['--version'])
  assert.match(sdk,/^10\.\d+\.\d+$/,'select an installed stable .NET 10 SDK')
  writeFileSync(join(base,'global.json'),JSON.stringify({sdk:{version:sdk,rollForward:'disable',allowPrerelease:false}}))
  const tool=join(base,'analyzer'),root=join(base,'fixture'),empty=join(base,'empty-feed')
  mkdirSync(tool);mkdirSync(root);mkdirSync(empty)
  cpSync(fileURLToPath(new URL('../tools/semantic-facts/',import.meta.url)),tool,{recursive:true,filter:p=>!/[\\/](bin|obj)$/.test(p)})
  const escape=s=>s.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  const config=join(tool,'NuGet.Config')
  writeFileSync(config,'<configuration><packageSources><clear/><add key="empty" value="'+escape(empty)+'"/></packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders></configuration>')
  const project=join(tool,'SemanticFacts.csproj'),out=join(tool,'bin-out')
  run('restore analyzer',['restore',project,'--configfile',config,'--source',empty,'-p:NuGetAudit=false'],tool)
  run('build analyzer',['build',project,'--no-restore','--disable-build-servers','-o',out],tool)
  const analyzer=join(out,'Harness.SemanticFacts.dll')
  assert.ok(existsSync(analyzer))
  copyOfflineDotnetFixture(root)
  const rel='ArithmeticTests/BoundFacts.cs',source=join(root,rel)
  writeFileSync(source,'using System.Linq; using Xunit; namespace Qualification; public class BoundFacts { [Fact] public void Bound() { string text = "Invalid input"; string[] lines = {text}; Assert.True(text.Contains("Invalid")); Assert.True(Enumerable.Contains(lines,"Invalid")); Assert.Contains("Invalid",text); Assert.Contains("Invalid",lines); Assert.Equal(6,2+3); } }')
  const scope=semanticScope(root,[rel]),scopePath=join(base,'harness-semantic-scope.json'),sarif=join(base,'semantic.sarif')
  writeFileSync(scopePath,scope.raw)
  const testProject=join(root,'ArithmeticTests','ArithmeticTests.csproj')
  writeFileSync(testProject,readFileSync(testProject,'utf8').replace('</Project>','<ItemGroup><Analyzer Include="'+escape(analyzer)+'"/><AdditionalFiles Include="'+escape(scopePath)+'"/></ItemGroup><PropertyGroup><ErrorLog>'+escape(sarif)+',version=2.1</ErrorLog><RunAnalyzers>true</RunAnalyzers><RunAnalyzersDuringBuild>true</RunAnalyzersDuringBuild></PropertyGroup></Project>'))
  // Explicit local configuration and locked fixture packages.
  run('restore fixture',['restore',testProject,'--configfile',join(root,'NuGet.Config'),'--locked-mode','-p:NuGetAudit=false'],root)
  run('compile fixture',['build',testProject,'--no-restore','--disable-build-servers','--no-incremental','-p:RunAnalyzers=true','-p:RunAnalyzersDuringBuild=true','-p:UseSharedCompilation=false'],root)
  assert.ok(existsSync(sarif),'compiler did not emit SARIF')
  const doc=JSON.parse(readFileSync(sarif,'utf8').replace(/^\uFEFF/,''))
  const facts=parseCompilerFacts(doc,scope),calls=facts.files[0].invocations.filter(c=>c.resolved)
  const contains=calls.filter(c=>c.target.includes('Contains'))
  assert.ok(contains.some(c=>c.declaredReceiver==='string'||c.declaredReceiver?.endsWith('System.String')),JSON.stringify(contains))
  assert.ok(contains.some(c=>c.declaredReceiver?.endsWith('System.Linq.Enumerable')),JSON.stringify(contains))
  const asserts=contains.filter(c=>c.declaredReceiver?.endsWith('Xunit.Assert'))
  assert.ok(asserts.some(c=>c.arguments.some(a=>a.parameterType==='string'||a.parameterType?.endsWith('System.String'))),JSON.stringify(asserts))
  assert.ok(asserts.some(c=>c.arguments.some(a=>a.parameterType?.includes('IEnumerable'))),JSON.stringify(asserts))
  assert.ok(calls.some(c=>c.target.includes('Equal')&&c.arguments.some(a=>a.constant==='6')))
  writeFileSync(source,readFileSync(source,'utf8')+'\n// changed after actual compilation')
  assert.throws(()=>parseCompilerFacts(doc,semanticScope(root,[rel])),/stale/)
  t.diagnostic(JSON.stringify({sdk,compiler:facts.compilerVersion,invocations:calls.length,observed:true,scope:'native fixture only; no custom assertion rule'}))
})
