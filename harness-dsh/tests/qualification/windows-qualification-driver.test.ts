import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {cpSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import test from 'node:test'

const copies=['README.md','docs/INSTALL-WINDOWS.md','overlay.example.yml','.npmrc','package-lock.json','tsconfig.contracts.json']
const driver=new URL('../../tests/qualification/qualify-systematic-windows.ps1',import.meta.url)
const newerShell=process.env.DSH_QUALIFICATION_DRIVER_POWERSHELL
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const readJson=(file)=>JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''))

for(const mode of ['archive','git']){
  test('Windows qualification driver preserves '+mode+' identity and fails closed',{skip:process.platform!=='win32',timeout:120000},t=>{
    const base=mkdtempSync(join(tmpdir(),'dsh-driver-')),root=join(base,'harness-dsh'),output=join(base,'results')
    t.after(()=>rmSync(base,{recursive:true,force:true}))
    mkdirSync(root);mkdirSync(output)
    for(const name of ['src','tests','tests/qualification','tools','vendor','docs','type-tests'])mkdirSync(join(root,name))
    for(const name of copies)writeFileSync(join(root,name),'qualification driver smoke fixture\n')
    writeFileSync(join(root,'.gitignore'),'node_modules/\n')
    for(const name of ['fast-xml-parser','c8','xstate','@deepseek-ai/dsh-agent-loop-testkit']){
      mkdirSync(join(root,'node_modules',name),{recursive:true})
      writeFileSync(join(root,'node_modules',name,'package.json'),'{}')
    }
    cpSync(driver,join(root,'tests','qualification','qualify-systematic-windows.ps1'))
    const secret='fixture-secret-marker'
    const passed=mode==='archive'?'test("successful check",t=>t.diagnostic(\'{"status":"pilot-passed"}\'));':''
    writeFileSync(join(root,'tests','skip.test.mjs'),"import test from 'node:test'; "+passed+"test.skip('skipped mandatory test',()=>{});\n")
    writeFileSync(join(root,'tests','command-error.mjs'),"console.error('"+secret+"'); process.exit(7);\n")
    writeFileSync(join(root,'tests','cleanup.mjs'),"console.log('cleanup unconfirmed'); process.exit(1);\n")
    writeFileSync(join(root,'package.json'),JSON.stringify({scripts:{'test:appcontainer-isolation':'node --test tests/skip.test.mjs',test:'node tests/command-error.mjs','test:native':'node tests/cleanup.mjs'}}))
    const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true})
    let revision
    if(mode==='git'){
      git('init','-q');git('add','--all')
      git('-c','user.name=Qualification','-c','user.email=qualification@example.invalid','commit','-qm','Disposable driver fixture')
      revision=git('rev-parse','HEAD').trim()
    }else{
      // An archive can live in an ignored folder of a different checkout.
      // Its source identity must still come from its own manifest.
      execFileSync('git',['init','-q'],{cwd:base,windowsHide:true})
      writeFileSync(join(base,'.gitignore'),'harness-dsh/\nresults/\n')
    }
    const shell=newerShell??join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
    const result=spawnSync(shell,['-NoProfile','-ExecutionPolicy','Bypass','-File',join(root,'tests','qualification','qualify-systematic-windows.ps1'),
      '-OutputParent',output,...(mode==='archive'?['-ArchiveRevision','claimed-source-label']:[])],{encoding:'utf8',windowsHide:true,timeout:110000})
    assert.ifError(result.error);assert.equal(result.status,1,result.stdout+'\n'+result.stderr)
    const name=readdirSync(output).find(p=>p.endsWith('.zip'))
    assert.ok(name,'failure must preserve a ZIP diagnostic report: '+result.stdout+'\n'+result.stderr)
    const dir=join(output,name.slice(0,-4)),environment=readJson(join(dir,'environment.json')),rows=readJson(join(dir,'results.json'))
    assert.match(environment.powershell,newerShell?/^[7-9]\./:/^5\.1\./)
    assert.equal(environment.source.sourceMode,mode)
    if(mode==='archive'){
      const manifest=readFileSync(join(dir,'archive','SOURCE-SHA256SUMS'))
      assert.equal(environment.source.archiveRevision,'sha256:'+sha(manifest))
      assert.equal(environment.source.archiveLabel,'claimed-source-label')
      assert.equal(environment.source.gitRevision,undefined)
      assert.match(manifest.toString('utf8'),/ \*tests\/qualification\/qualify-systematic-windows\.ps1/)
    }else{
      assert.equal(environment.source.gitRevision,revision)
      assert.equal(environment.source.workingTree,'clean')
    }
    assert.equal(rows.find(r=>r.name==='appcontainer-isolation').status,'FAIL')
    assert.equal(rows.find(r=>r.name==='appcontainer-isolation').exitCode,0)
    if(mode==='archive')assert.match(rows.find(r=>r.name==='appcontainer-isolation').detail,/skipped required tests/,readFileSync(join(dir,'appcontainer-isolation.log'),'utf8'))
    assert.equal(rows.find(r=>r.name==='test').exitCode,7)
    assert.equal(rows.find(r=>r.name==='test-native').status,'BLOCKED')
    assert.equal(rows.find(r=>r.name==='test-library').status,'NOT RUN')
    assert.match(readFileSync(join(dir,'test.log'),'utf8'),new RegExp(secret))
    assert.ok(!readFileSync(join(dir,'archive','test.log'),'utf8').includes(secret))
  })
}
