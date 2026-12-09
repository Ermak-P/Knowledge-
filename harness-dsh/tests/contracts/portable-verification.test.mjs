import test from 'node:test'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {verifyPortableVerification} from '../../tools/release/portable-verification.mjs'
import * as portable from '../../src/core/evidence/portable-verification.mjs'
import * as upstream from '@bpc-oss/dsh-verification'

test('portable verification is extracted byte-for-byte from pinned upstream',()=>{
  verifyPortableVerification(fileURLToPath(new URL('../../vendor/dsh-verification-1.0.0.tgz',import.meta.url)),fileURLToPath(new URL('../../src/core/evidence/portable-verification.mjs',import.meta.url)))
})
test('portable and DSH upstream verdicts and gates agree on real positive/negative oracles',async()=>{
  const identity={sessionId:'session',contractId:'contract',revision:0,contractContentHash:'x',basisHash:'y'}
  const ac={id:'a',desc:'build'}
  for(const [klass,type,payloads] of [['CommandExitOracle','command_output',[{exitCode:0},{exitCode:1}]],['FileExistsOracle','file_exists',[{exists:true},{exists:false}]],['TestRunOracle','test_run',[{exitCode:0,failCount:0},{exitCode:0,failCount:1},{exitCode:1,failCount:0}]]]){
    for(const payload of payloads){
      const evidence=[{acId:'a',callId:'c',evidenceType:type,payload}]
      const p=await new portable.VerificationEngine([new portable[klass]()]).verify(ac,evidence,identity)
      const u=await new upstream.VerificationEngine([new upstream[klass]()]).verify(ac,evidence,identity)
      assert.deepEqual(p,u)
      assert.deepEqual(new portable.CompletionGate().evaluate({acceptanceCriteria:[ac]},new Map([['a',p]]),[]),new upstream.CompletionGate().evaluate({acceptanceCriteria:[ac]},new Map([['a',u]]),[]))
    }
  }
})
