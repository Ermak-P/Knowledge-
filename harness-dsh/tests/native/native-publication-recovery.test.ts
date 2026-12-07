import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import test from 'node:test'
import {inspectPublicationJournal} from '../../src/core/testing/publication-recovery.ts'
import {openTddStore} from '../../src/core/testing/tdd-checkpoint-store.ts'
import {buildNativeTasks} from '../fixtures/native-tasks.ts'

const worker=fileURLToPath(new URL('../fixtures/publication-crash.mjs',import.meta.url))
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')

test('native Windows recovery detects interrupted staging and publication and preserves later edits',
  {skip:process.platform!=='win32',timeout:180000},async t=>{
    const base=realpathSync.native(mkdtempSync(join(tmpdir(),'dsh-native-publish-crash-')))
    let cleanup=true
    t.after(()=>{if(cleanup)rmSync(base,{recursive:true,force:true});else t.diagnostic('cleanup unconfirmed; retained fixture '+base)})
    let helper
    try{helper=buildNativeTasks(base)}catch(error){if(error.cleanupUnverified)cleanup=false;throw error}
    for(const [phase,classification] of [
      ['before-reservation',null],['after-reservation',null],['during-materialization',null],
      ['after-intent','not-replaced'],['after-replacement','replaced-unverified'],['after-receipt','recorded-completion']
    ]){
      await t.test(phase,async()=>{
        const dir=join(base,phase),workspace=join(dir,'workspace'),staging=join(dir,'staging'),ready=join(dir,'ready')
        mkdirSync(workspace,{recursive:true});mkdirSync(staging)
        const target=join(workspace,'Test.cs')
        writeFileSync(target,'original');writeFileSync(join(staging,'Test.cs'),'corrected')
        writeFileSync(join(workspace,'Extra.cs'),'staged fixture')
        const store=()=>openTddStore(join(dir,'store'),()=>{})
        const journalParent=store().publicationDirectory()
        helper.assertUnchanged()
        const child=spawn(process.execPath,[worker,phase,workspace,staging,journalParent,ready,helper.assembly,helper.probe],
          {windowsHide:true,stdio:['ignore','ignore','pipe']})
        let ended=false,stderr=''
        child.stderr.on('data',chunk=>{stderr+=String(chunk).slice(0,4096)})
        const closed=new Promise((resolve,reject)=>{
          child.once('error',reject)
          child.once('close',()=>{ended=true;resolve(undefined)})
        })
        try{
          const deadline=performance.now()+35000
          while(!existsSync(ready)&&!ended&&performance.now()<deadline)await delay(50)
          if(!existsSync(ready)&&!ended)cleanup=false
          if(/cleanup unconfirmed/i.test(stderr))cleanup=false
          assert.ok(existsSync(ready),stderr||'controller never reached crash barrier')
          assert.equal(child.kill('SIGKILL'),true)
          await closed
        }finally{
          if(!ended){child.kill('SIGKILL');await closed}
        }
        helper.assertUnchanged()
        if(!classification){
          assert.equal(readFileSync(target,'utf8'),'original')
          const pending=store().pendingRepairs(workspace)
          assert.equal(pending.length,phase==='before-reservation'?0:1)
          if(phase==='during-materialization'){
            const partial=readdirSync(staging).find(name=>name.startsWith('harness-red-'))
            assert.ok(partial)
            assert.equal(readFileSync(join(staging,partial,'Extra.cs'),'utf8'),'staged fixture')
            assert.equal(existsSync(join(staging,partial,'Test.cs')),false)
          }
          return
        }
        const journal=join(journalParent,sha(phase))
        assert.equal(inspectPublicationJournal({workspace,journal}).classification,classification)
        const pending=store().pendingRepairs(workspace)
        assert.equal(pending.length,2)
        assert.ok(pending.some(entry=>entry.directory===journal))
        assert.ok(pending.some(entry=>entry.proofId===phase))
        assert.equal(readFileSync(target,'utf8'),phase==='after-intent'?'original':'corrected')
        writeFileSync(target,'later user edit')
        assert.equal(inspectPublicationJournal({workspace,journal}).classification,'live-conflict')
        assert.equal(readFileSync(target,'utf8'),'later user edit')
      })
      assert.ok(cleanup)
    }
  })
