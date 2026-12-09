import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {test} from 'node:test'
import {suites,validateInventory} from '../runner/run-tests.mjs'
import {zstdCompressSync} from 'node:zlib'
import {runQualificationCancellation,runQualificationProcess,qualificationVerdict} from '../../tests/qualification/qualification-process.mjs'
import {analyzeArchive,compareArchives} from '../../tools/diagnostics/compare-dsh-sessions.mjs'

test('archive comparison counts native session generations, cache buckets, and inherited history once',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dsh-compare-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const archive=(name,inputTokens)=>{
    const path=join(dir,name),root=join(path,'root'),child=join(path,'child')
    mkdirSync(root,{recursive:true});mkdirSync(child)
    const lines=(...rows)=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n'
    const header={type:'session',id:'root'}
    const usage={type:'assistant/message',data:{usage:{inputTokens,cacheReadTokens:30,outputTokens:5}}}
    const result={status:'completed',runId:'run',recovery:[]}
    writeFileSync(join(root,'session.v3.jsonl'),lines(header,usage))
    writeFileSync(join(root,'session.v4.jsonl.zstd'),Buffer.concat([
      zstdCompressSync(lines(header)),zstdCompressSync(lines(usage,
        {type:'tool/call',time:100,data:{name:'harness_run',callId:'1'}},
        {type:'tool/result',time:500,data:{message:{toolCallId:'1',content:[{type:'text',text:JSON.stringify(result)}]}}}))
    ]))
    writeFileSync(join(child,'session.v4.jsonl'),lines({...header,id:'child',parentSession:'root'},usage,
      {type:'session/end-seed',data:{inherited:true}},{type:'assistant/message',data:{usage:{inputTokens:20,outputTokens:5}}}))
    writeFileSync(join(path,'harness.log'),'[harness-dsh-agent] '+JSON.stringify({agentId:'child',role:'coding',toolResults:1,promptChars:100,usage:{inputTokens:20,outputTokens:5,settledAttempts:1}})+'\n')
    return analyzeArchive(path)
  }
  const before=archive('baseline',50),after=archive('current',20)
  assert.equal(before.sessions,2);assert.equal(before.sessionUsage.logicalInputTokens,100)
  assert.equal(before.delegatedUsage.logicalInputTokens,20)
  assert.equal(before.successRate,1);assert.equal(before.medianRunMs,400);assert.equal(before.retries,0)
  assert.ok(Math.abs(compareArchives(before,after).logicalInputReductionPercent-30)<1e-9)
})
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

// The removed duplicate Windows driver stages must remain covered by npm test.
test('default test suite covers every consolidated qualification suite',()=>{
  const inventory=validateInventory()
  assert.ok(inventory.files>0)
  const baseline=new Set(suites.test)
  for(const name of ['test:unit','test:recovery','test:recovery-fsm','test:systematic-tdd','test:final-unit']){
    const omitted=suites[name].filter(path=>!baseline.has(path))
    assert.deepEqual(omitted,[],name+' must not require a separate qualification run')
  }
})
