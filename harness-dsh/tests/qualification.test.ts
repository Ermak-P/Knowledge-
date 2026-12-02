import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {test} from 'node:test'
import {runQualificationCancellation,runQualificationProcess,qualificationVerdict} from '../scripts/qualification-process.mjs'
test('full architecture qualification never returns zero solely on testkit success',()=>{
  const passed=[{status:'passed'}]
  assert.deepEqual(qualificationVerdict(passed,false,'win32','x64'),{testkitStatus:'passed-native-windows-testkit',status:'testkit-passed-architecture-unverified',exitCode:2})
  assert.equal(qualificationVerdict(passed,true,'win32','x64').exitCode,0)
  for(const stages of [[],[{status:'failed'}],[{status:'passed'},{status:'blocked'}],[{status:'skipped'}]]){
    assert.equal(qualificationVerdict(stages,false).exitCode,1)
    assert.equal(qualificationVerdict(stages,true).exitCode,1)
  }
})
test('actual local qualification command is bounded and returns captured output',async t=>{
  const options={encoding:'utf8',timeout:15000,maxBuffer:1024*1024,windowsHide:true}
  const ok=runQualificationProcess(process.execPath,['-e','console.log("qualification")'],options)
  assert.equal(ok.error,undefined,String(ok.error??''))
  assert.equal(ok.status,0);assert.equal(ok.stdout.trim(),'qualification')
  if(process.platform==='win32'){
    const dir=mkdtempSync(join(tmpdir(),'dsh-qualification-unit-')),ready=join(dir,'ready.json')
    let cleanup=true
    t.after(()=>{if(cleanup)rmSync(dir,{recursive:true,force:true});else t.diagnostic('cleanup unconfirmed; retained fixture '+dir)})
    const command="require('node:fs').writeFileSync(process.argv[1],JSON.stringify({ready:true}));setInterval(()=>{},1000)"
    const cancelled=await runQualificationCancellation(process.execPath,['-e',command,ready],{...options,cwd:dir},ready)
    cleanup=!cancelled.cleanupUnverified
    if(!cleanup)t.diagnostic('cleanup unconfirmed; job control: '+cancelled.controlDirectory)
    assert.ifError(cancelled.error)
    assert.equal(cancelled.status,124)
    assert.equal(cancelled.done,'C')
    assert.equal(cancelled.cleanupUnverified,false)
  }else{
    const timed=runQualificationProcess(process.execPath,['-e','setTimeout(()=>{},10000)'],{...options,timeout:100})
    assert.ok(timed.error,'expected timeout')
    assert.equal(timed.cleanupUnverified,true)
  }
  assert.ok(runQualificationProcess(process.execPath,['-e','0'],{...options,timeout:0}).error)
})
