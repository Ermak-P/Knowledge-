import assert from 'node:assert/strict'
import {test} from 'node:test'
import {continuation,validateQuestions} from '../src/planning-boundary.ts'
const token='12345678-1234-1234-1234-123456789abc'
const other='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const approval={kind:'approval',token}, clarification={kind:'clarification',token}
test('pending approval only accepts matching explicit direct-user command',()=>{
  assert.deepEqual(continuation(approval,'APPROVE '+token),{action:'approve'})
  assert.deepEqual(continuation(approval,'unrelated task'),{action:'waiting'})
  for(const text of ['APPROVE '+other,'APPROVE '+token+' extra','ANSWER '+token+' yes','REVISE '+token])assert.equal(continuation(approval,text).action,'invalid')
  assert.deepEqual(continuation(approval,'REVISE '+token+'\nchange behavior'),{action:'revise',text:'change behavior'})
})
test('clarification and cancellation are bound to pending token',()=>{
  assert.deepEqual(continuation(clarification,'ANSWER '+token+' yes'),{action:'answer',text:'yes'})
  assert.equal(continuation(clarification,'APPROVE '+token).action,'invalid')
  assert.equal(continuation(clarification,'CANCEL '+other).action,'invalid')
  assert.equal(continuation(clarification,'CANCEL '+token).action,'cancel')
  assert.equal(continuation(approval,'REJECT '+token).action,'cancel')
  assert.equal(continuation(approval,'CANCEL '+token+' extra').action,'invalid')
})
test('stale commands never start a new run',()=>{
  for(const command of ['APPROVE','ANSWER','REVISE','CANCEL','REJECT'])assert.equal(continuation(undefined,command+' '+token).action,'invalid')
  assert.equal(continuation(undefined,'APPROVE').action,'invalid')
  assert.equal(continuation(undefined,'Create Calculator').action,'new')
})
test('planning output states are mutually exclusive and bounded',()=>{
  assert.deepEqual(validateQuestions({tasks:[{}]}),[])
  assert.deepEqual(validateQuestions({tasks:[],questions:['Why?']}),['Why?'])
  for(const raw of [null,{}, {tasks:[],questions:null},{tasks:[{}],questions:['Why?']},{tasks:[],questions:['']},{tasks:[],questions:['x'.repeat(2001)]},{tasks:[],questions:Array(11).fill('x')}])assert.throws(()=>validateQuestions(raw))
})
