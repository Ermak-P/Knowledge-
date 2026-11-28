import assert from 'node:assert/strict'
import {test} from 'node:test'
import {continuation,validateQuestions,planningReadKey,planningReadDenial,planningTestHints} from '../src/planning-boundary.ts'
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

test('planning reuses equivalent recursive glob and successful identical queries',()=>{
  const first=planningReadKey('glob',{pattern:'*.sln'})
  assert.equal(first,planningReadKey('glob',{pattern:'**/*.sln',path:'.'}))
  const seen=new Set([first,planningReadKey('grep',{pattern:'TargetFramework',path:'IPM\\Src\\Ipm.sln'})])
  assert.match(planningReadDenial('glob',{pattern:'**/*.sln'},0,seen),/already succeeded/)
  assert.match(planningReadDenial('grep',{path:'IPM/Src/Ipm.sln',pattern:'TargetFramework'},0,seen),/already succeeded/)
  assert.equal(planningReadDenial('grep',{pattern:'Calculator',path:'App.sln'},0,seen),null)
  assert.match(planningReadDenial('read',{file_path:'Directory.Packages.props'},33000,seen),/large file/)
  assert.equal(planningReadDenial('read',{file_path:'Directory.Packages.props',limit:100},33000,seen),null)
})
test('planning hints are bounded without altering authoritative project discovery',()=>{
  const projects=Array.from({length:54},(_,i)=>'Src/Project'+i+'Tests.csproj').concat('Tools/Calculator.UnitTests.csproj')
  const hints=planningTestHints('Create Calculator application',projects)
  assert.equal(hints.length,8);assert.equal(hints[0],'Tools/Calculator.UnitTests.csproj')
  assert.equal(projects.length,55)
})
