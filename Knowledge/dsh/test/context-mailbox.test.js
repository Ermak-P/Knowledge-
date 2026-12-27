import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createContextMailbox,MAX_DEFERRED_CONTEXTS} from '../context-mailbox.js';

test('K44 session mailbox isolates overlapping requests, cancellation and workspace disposal',()=>{
  const mailbox=createContextMailbox(),session={},a={},b={},other={};
  const make=(requestId,agent)=>({requestId,agent,controller:new AbortController()});
  const first=make('one',a),second=make('two',a),third=make('three',b),isolated=make('one',b);
  assert.ok(mailbox.add(session,first));assert.ok(mailbox.add(session,second));
  assert.ok(mailbox.add(session,third));assert.ok(mailbox.add(other,isolated));
  assert.deepEqual(mailbox.forAgent(session,a),[first,second]);
  first.controller.abort();mailbox.remove(session,first);
  assert.equal(second.controller.signal.aborted,false);
  assert.deepEqual(mailbox.forAgent(session,b),[third]);
  mailbox.abort(session);
  assert.equal(second.controller.signal.aborted,true);
  assert.equal(third.controller.signal.aborted,true);
  assert.equal(isolated.controller.signal.aborted,false);
  for(let i=0;i<MAX_DEFERRED_CONTEXTS;i++)assert.ok(mailbox.add(session,make(String(i),a)));
  assert.equal(mailbox.add(session,make('overflow',a)),false);
  mailbox.abort(session);
});
