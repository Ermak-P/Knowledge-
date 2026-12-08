import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync,symlinkSync,utimesSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {sealCompiledOutputs,validatePreparedCompilation,sameCompiledPath} from '../../src/dotnet/compiler/compiled-output-seal.ts'
import {semanticScope,parseCompilerFacts,sourceTextHash} from '../../src/dotnet/compiler/semantic-facts.ts'

function fixture(t){
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-facts-test-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return root
}
test('prepared output seal binds every runtime file, not just assembly name or timestamp',t=>{
  const root=fixture(t),dir=join(root,'bin','net10.0');mkdirSync(dir,{recursive:true})
  const source=join(dir,'Tests.dll'),dep=join(dir,'Dependency.dll')
  writeFileSync(source,'tests');writeFileSync(dep,'good')
  const project={targets:[{source,framework:'net10.0'}]}
  const original=sealCompiledOutputs(root,project)
  assert.equal(original.files,2);assert.equal(sealCompiledOutputs(root,project).digest,original.digest)
  const receipt={kind:'build',outcome:'pass',fingerprint:{tree:'source'},semanticCompilation:{completeConsole:true,target:'Tests.csproj',project,outputs:original}}
  const criterion={kind:'test',target:'Tests.csproj'},compare=(a,b)=>a?.tree&&a.tree===b?.tree?'same':'different',seal=p=>sealCompiledOutputs(root,p)
  assert.equal(validatePreparedCompilation(receipt,criterion,receipt.fingerprint,compare,seal),null)
  assert.match(validatePreparedCompilation(receipt,criterion,{tree:'changed'},compare,seal),/stale/)
  assert.match(validatePreparedCompilation(receipt,{target:'Other.csproj'},receipt.fingerprint,compare,seal),/stale/)
  const before=statSync(dep);writeFileSync(dep,'evil');utimesSync(dep,before.atime,before.mtime)
  assert.notEqual(seal(project).digest,original.digest)
  assert.match(validatePreparedCompilation(receipt,criterion,receipt.fingerprint,compare,seal),/binaries changed/)
  writeFileSync(dep,'good');writeFileSync(join(dir,'new.dll'),'extra')
  assert.notEqual(seal(project).digest,original.digest)
  assert.throws(()=>sealCompiledOutputs(root,project,{maxFiles:1}),/budget/)
})
test('prepared output seal rejects missing, overlapping, and escaping targets',t=>{
  const root=fixture(t),dir=join(root,'bin');mkdirSync(dir)
  const source=join(dir,'Tests.dll');writeFileSync(source,'test')
  assert.throws(()=>sealCompiledOutputs(root,{targets:[{source,framework:'net10.0'},{source,framework:'net9.0'}]}),/overlapping/)
  assert.throws(()=>sealCompiledOutputs(root,{targets:[{source:join(dir,'absent.dll'),framework:'net10.0'}]}))
  if(process.platform!=='win32'){
    symlinkSync(source,join(dir,'link.dll'))
    assert.throws(()=>sealCompiledOutputs(root,{targets:[{source,framework:'net10.0'}]}),/unsupported/)
  }
})
function observed(scope){
  const results=[{ruleId:'DSHF0002',message:{text:JSON.stringify({version:1,complete:true,scopeHash:scope.scopeHash,assembly:'Tests',compilerVersion:'5.0.0',observedFiles:[...scope.sources.values()].map(s=>s.file)})}}]
  for(const s of scope.sources.values())results.push({ruleId:'DSHF0001',message:{text:JSON.stringify({version:1,complete:true,file:s.file,sourceHash:s.sourceHash,facts:[{line:1,column:1,resolved:true,target:'Assert.Contains',arguments:[{parameterType:'IEnumerable<string>'}]}]})}})
  return {runs:[{tool:{driver:{name:'C# compiler'}},results}]}
}
test('compiler facts require the host scope, a real source hash and complete per-file canaries',t=>{
  const root=fixture(t);writeFileSync(join(root,'A.cs'),'class A {}');writeFileSync(join(root,'B.cs'),'class B {}')
  const scope=semanticScope(root,['A.cs','B.cs']),doc=observed(scope)
  assert.equal(parseCompilerFacts(doc,scope).files.length,2)
  const missing=structuredClone(doc);missing.runs[0].results.pop();assert.throws(()=>parseCompilerFacts(missing,scope),/missing/)
  const duplicate=structuredClone(doc);duplicate.runs[0].results.push(duplicate.runs[0].results[1]);assert.throws(()=>parseCompilerFacts(duplicate,scope),/duplicate/)
  const failure=structuredClone(doc);failure.runs[0].results.push({ruleId:'AD0001'});assert.throws(()=>parseCompilerFacts(failure,scope),/execution failed/)
  const error=structuredClone(doc);error.runs[0].results.push({ruleId:'CS0117',level:'error'});assert.throws(()=>parseCompilerFacts(error,scope),/compiler reported errors/)
  writeFileSync(join(root,'A.cs'),'class A { int X; }');assert.throws(()=>parseCompilerFacts(doc,semanticScope(root,['A.cs','B.cs'])),/stale/)
  assert.throws(()=>semanticScope(root,['../A.cs']),/invalid/)
  assert.throws(()=>semanticScope(root,['A.cs','A.cs']),/duplicate/)
})
test('Roslyn text hash accepts BOM encodings without silently accepting malformed UTF-8',()=>{
  assert.equal(sourceTextHash(Buffer.from('class A {}')),sourceTextHash(Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from('class A {}')])))
  assert.equal(sourceTextHash(Buffer.from('class A {}')),sourceTextHash(Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from('class A {}','utf16le')])))
  assert.throws(()=>sourceTextHash(Buffer.from([0xff])))
})


test('compiled target provenance accepts only Windows drive-letter case normalization',t=>{
  assert.equal(sameCompiledPath('c:\\Work\\Tests.dll','C:\\Work\\Tests.dll','win32'),true)
  assert.equal(sameCompiledPath('C:\\Work\\Tests.dll','c:\\Work\\Tests.dll','win32'),true)
  for(const alias of ['d:\\Work\\Tests.dll','c:\\Other\\Tests.dll','c:\\WORK\\Tests.dll','c:\\WORK~1\\Tests.dll','c:\\Work\\Other.dll'])assert.equal(sameCompiledPath(alias,'C:\\Work\\Tests.dll','win32'),false)
  assert.equal(sameCompiledPath('c:\\Work\\Tests.dll','C:\\Work\\Tests.dll','linux'),false)
  const root=fixture(t),dir=join(root,'bin');mkdirSync(dir)
  const source=join(dir,'Tests.dll');writeFileSync(source,'compiled')
  const seal=p=>sealCompiledOutputs(root,{targets:[{source:p,framework:'net10.0'}]})
  const expected=seal(source)
  if(process.platform==='win32'){
    const drive=source[0],other=drive===drive.toUpperCase()?drive.toLowerCase():drive.toUpperCase()
    assert.deepEqual(seal(other+source.slice(1)),expected)
  }
  // A junction is creatable on Windows without granting symlink privilege.
  const alias=join(root,'redirected')
  symlinkSync(dir,alias,process.platform==='win32'?'junction':'dir')
  assert.throws(()=>seal(join(alias,'Tests.dll')),/noncanonical|unsupported/)
  if(process.platform!=='win32'){
    const leaf=join(root,'alias.dll');symlinkSync(source,leaf)
    assert.throws(()=>seal(leaf),/unsupported/)
  }
})
