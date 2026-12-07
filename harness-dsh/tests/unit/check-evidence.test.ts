import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {evidenceBase,createCheckEvidence} from '../../src/core/evidence/check-evidence.ts'
test('private retained evidence preserves raw TRX bytes and checksums, refuses workspace paths and bounds retention',t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-evidence-test-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const workspace=join(root,'workspace'),base=join(root,'outside')
  mkdirSync(workspace);mkdirSync(base)
  assert.throws(()=>evidenceBase(workspace,workspace),/outside/)
  assert.throws(()=>evidenceBase(workspace,'relative'),/absolute/)
  assert.equal(evidenceBase(workspace,undefined),null)
  const raw=Buffer.from('<TestRun>fixture</TestRun>','utf8'),trx=join(root,'input.trx');writeFileSync(trx,raw)
  const collector=createCheckEvidence(evidenceBase(workspace,base),{maxBytes:100,maxChecks:2})
  const check={criterion:{id:'test',kind:'test',target:'Tests/Tests.csproj'},shell:{exitCode:1,stdout:{text:'failed'},stderr:{text:''}},phase:'test_failure',files:[trx]}
  const first=collector.capture(check)
  assert.equal(first.status,'saved')
  assert.deepEqual(readFileSync(join(first.directory,'result-001.trx')),raw)
  const manifest=JSON.parse(readFileSync(join(first.directory,'manifest.json'),'utf8'))
  assert.equal(manifest.entries.find(e=>e.name==='result-001.trx').sha256,createHash('sha256').update(raw).digest('hex'))
  assert.equal(manifest.exitCode,1)
  const second=collector.capture({...check,shell:{stdout:{text:'x'.repeat(101)}}})
  assert.equal(second.status,'partial')
  assert.equal(existsSync(join(second.directory,'stdout.txt')),false)
  assert.equal(collector.capture(check).status,'limit')
  assert.ok(collector.stats().bytes<=100)
})

test('retained RED contract names the exact check range and is omitted when no check ran',t=>{
  const base=mkdtempSync(join(tmpdir(),'dsh-contract-test-'));t.after(()=>rmSync(base,{recursive:true,force:true}))
  const collector=createCheckEvidence(base)
  const expected=[{name:'A.Tests.Case',message:'NotImplementedException'}]
  const result={valid:true,reason:'verified'}
  const common={taskId:'task',expected,baselineFailures:[],baselineRows:[],result}
  collector.contract({...common,firstCheck:0,lastCheck:0})
  assert.equal(existsSync(join(collector.directory,'red-contract-0001.json')),false)
  collector.capture({criterion:{id:'test',kind:'test',target:'Tests.csproj'},phase:'test_failure',shell:{exitCode:1}})
  collector.contract({...common,firstCheck:0,lastCheck:1})
  const contract=JSON.parse(readFileSync(join(collector.directory,'red-contract-0001.json'),'utf8'))
  assert.equal(contract.lastCheck,1);assert.deepEqual(contract.expected,expected)
  assert.equal(existsSync(join(collector.directory,'0001','manifest.json')),true)
})
