import assert from 'node:assert/strict'
import {test} from 'node:test'
import {runQualificationProcess,qualificationVerdict} from '../scripts/qualification-process.mjs'
test('full architecture qualification never returns zero solely on testkit success',()=>{
  const passed=[{status:'passed'}]
  assert.deepEqual(qualificationVerdict(passed,false,'win32','x64'),{testkitStatus:'passed-native-windows-testkit',status:'testkit-passed-architecture-unverified',exitCode:2})
  assert.equal(qualificationVerdict(passed,true,'win32','x64').exitCode,0)
  for(const stages of [[],[{status:'failed'}],[{status:'passed'},{status:'blocked'}],[{status:'skipped'}]]){
    assert.equal(qualificationVerdict(stages,false).exitCode,1)
    assert.equal(qualificationVerdict(stages,true).exitCode,1)
  }
})
test('actual local qualification command is bounded and returns captured output',()=>{
  const options={encoding:'utf8',timeout:15000,maxBuffer:1024*1024,windowsHide:true}
  const ok=runQualificationProcess(process.execPath,['-e','console.log("qualification")'],options)
  assert.equal(ok.error,undefined,String(ok.error??''))
  assert.equal(ok.status,0);assert.equal(ok.stdout.trim(),'qualification')
  const timed=runQualificationProcess(process.execPath,['-e','setTimeout(()=>{},10000)'],{...options,timeout:100})
  assert.ok(timed.error,'expected timeout')
  assert.equal(timed.cleanupUnverified,true)
  assert.ok(runQualificationProcess(process.execPath,['-e','0'],{...options,timeout:0}).error)
})
