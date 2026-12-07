import test from 'node:test'
import assert from 'node:assert/strict'
import {canonical,relativeInput,mintDefectProof,validateDefectProof,assertMintedDefectProof,checkpointManifest,validateReplay,semanticCacheKey,createSemanticCache,optionalMutationDecision,validatePropertyPlan} from '../../src/core/testing/systematic-tdd-policy.ts'
import {classifyGreen,greenDiagnosticInput,validateGreenDiagnosis,groundedGreenInput,validateGroundedGreenDiagnosis,coverageAuditInput,validateCoverageAudit} from '../../src/core/testing/test-review-policy.ts'
import {controlledTestRepair,consumePublishedRepair,diagnosedRepairPaths,repairedInventoryIssue} from '../../src/core/testing/controlled-test-repair.ts'
// Explicit deterministic test double for the injected digest function.
// The disk-store tests exercise real SHA-256.
const h=s=>{let n=2166136261;for(const c of s)n=Math.imul(n^c.charCodeAt(0),16777619)>>>0;return n.toString(16).padStart(8,'0').repeat(8)}
const hex='a'.repeat(64),other='b'.repeat(64)
const task={id:'parser',criteria:[{id:'parse',desc:'preserve tokens'}],codingFiles:['Src/Parser.cs'],testFiles:['Tests/ParserTests.cs']}
const row={source:'Tests.dll',method:'ParserTests.Parse',adapter:'xunit',framework:'net10.0',name:'Parse',message:'Expected tokens',stackTrace:'at ParserTests.Parse()'}
const g={status:'fail',reason:'test failed',run:{fingerprint:{available:true,tree:'current'},classifier:'test_failure',failed:1,passed:1,failures:[row]},failure:{classifier:'test_failure',signature:hex}}
const evidence=greenDiagnosticInput(g)
const oldContract={testIdentities:[evidence.failures[0].identity],expectedFailures:[evidence.failures[0].identity],criterionIds:['parse'],commandHash:hex}
const live={runId:'run',taskId:'parser',testContractId:h(canonical(oldContract)),checkpointId:hex,checkpointHash:hex,frozenTestHash:hex,commandHash:hex,workspaceFingerprint:'tree',verifierIdentity:'v',testingIdentity:'t',codingIdentity:'c',independentVerifier:true,criterionIds:['parse'],failedIdentities:[evidence.failures[0].identity],testPaths:task.testFiles,productionPaths:task.codingFiles,evidenceArtifacts:[{id:'trx',sha256:hex}]}
const diagnosis={evidenceType:'requirement-contradiction',criterionIds:live.criterionIds,testIdentities:live.failedIdentities,authorizedPaths:task.testFiles,justification:'Token count expectation contradicts the request'}
const proof=mintDefectProof(live,diagnosis,{proofId:'p',now:100,ttlMs:1000},h)
test('trusted GREEN routing distinguishes compile, test and infrastructure evidence',()=>{
  assert.equal(classifyGreen(g,task),'review')
  assert.equal(classifyGreen({...g,status:'blocked'},task),'blocked')
  assert.equal(classifyGreen({...g,run:{...g.run,fingerprint:{available:false}}},task),'blocked')
  const compile={...g,run:{...g.run,classifier:'compile_failure'},failure:{classifier:'compile_failure',compileErrors:[{path:task.codingFiles[0]}]}}
  assert.equal(classifyGreen(compile,task),'production-defect')
  assert.equal(classifyGreen({...compile,failure:{...compile.failure,compileErrors:[{path:task.testFiles[0]}]}},task),'blocked')
  assert.equal(greenDiagnosticInput({...g,run:{...g.run,failed:2}}),null)
  assert.equal(evidence.failures[0].stackTrace,row.stackTrace)
})
test('independent GREEN diagnosis binds observed paths, all failures and frozen requirements',()=>{
  const d={classification:'test-defect',detail:'Expected count violates requirement',criterionIds:['parse'],testIdentities:live.failedIdentities,paths:[...task.testFiles,...task.codingFiles]}
  const r={structured:d,observedPaths:d.paths}
  assert.equal(validateGreenDiagnosis(task,evidence,r),null)
  assert.match(validateGreenDiagnosis(task,evidence,{...r,observedPaths:task.testFiles}),/unobserved/)
  assert.match(validateGreenDiagnosis(task,evidence,{...r,structured:{...d,testIdentities:[]}}),/incomplete/)
  assert.match(validateGreenDiagnosis(task,evidence,{...r,structured:{...d,criterionIds:['invented']}}),/unknown/)
  assert.match(validateGreenDiagnosis(task,evidence,{...r,structured:{...d,paths:task.testFiles}}),/both/)
  assert.equal(validateGreenDiagnosis(task,evidence,{...r,structured:{...d,classification:'contract-defect'}}),null)
  assert.match(validateGreenDiagnosis(task,evidence,{...r,structured:{...d,classification:'contract-defect',testIdentities:[]}}),/bound criteria and failures/)
})
test('proof rejects expiry, stale fingerprints, foreign actors and changed artifacts',()=>{
  assert.equal(validateDefectProof(proof,live,h,100),null)
  assert.match(validateDefectProof(proof,live,h,1100),/expired/)
  assert.match(validateDefectProof(proof,{...live,workspaceFingerprint:'changed'},h,100),/stale/)
  for(const key of ['runId','taskId','testContractId','checkpointHash','commandHash','frozenTestHash','verifierIdentity'])assert.match(validateDefectProof(proof,{...live,[key]:other},h,100),/stale/)
  assert.match(validateDefectProof(proof,{...live,evidenceArtifacts:[{id:'trx',sha256:other}]},h,100),/artifacts changed/)
  assert.match(validateDefectProof(proof,{...live,testingIdentity:'v'},h,100),/independent/)
  assert.match(validateDefectProof({...proof,authorizedPaths:['../a.cs']},live,h,100),/unauthorized/)
  assert.match(validateDefectProof({...proof,authorizedPaths:task.codingFiles},live,h,100),/unauthorized/)
  assert.match(validateDefectProof({...proof,evidenceType:'mutation-score'},live,h,100),/unsupported/)
})
test('checkpoint requires qualified closure and records absent files and original fingerprint',()=>{
  const params={runId:'r',taskId:'t',sourceFingerprint:'tree',closure:{qualified:true,identity:hex},entries:[{path:'Z.cs',kind:'missing'},{path:'A.cs',kind:'file',sha256:hex,bytes:10}],externalInputs:[{id:'sdk',sha256:hex}],commandHash:hex}
  const result=checkpointManifest(params,h)
  assert.equal(result.manifest.sourceFingerprint,'tree')
  assert.deepEqual(result.manifest.entries.map(e=>e.path),['A.cs','Z.cs'])
  assert.equal(result.checkpointHash,checkpointManifest({...params,entries:[...params.entries].reverse()},h).checkpointHash)
  assert.notEqual(result.checkpointHash,checkpointManifest({...params,sourceFingerprint:'changed'},h).checkpointHash)
  assert.throws(()=>checkpointManifest({...params,closure:{qualified:false,identity:hex}},h),/not qualified/)
  assert.throws(()=>checkpointManifest({...params,entries:[...params.entries,{path:'a.cs',kind:'missing'}]},h),/invalid/)
  for(const p of ['../A.cs','C:/x.cs','a\\x.cs','.git/config','CON','/root','x.'])assert.equal(relativeInput(p),false)
})
test('cache keys invalidate every compilation input and reject missing or stale receipts',()=>{
  const inputs=Object.fromEntries(['sources','references','framework','compilerOptions','msbuildInputs','analyzerConfig','analyzerBinaries','roslynBinaries','toolchain'].map(k=>[k,hex]))
  const key=semanticCacheKey(inputs,h),cache=createSemanticCache(h,2)
  assert.equal(cache.put(inputs,{verified:true,inputKey:key,status:'pass'}),true)
  assert.equal(cache.get(inputs).status,'pass')
  for(const k of Object.keys(inputs)){
    assert.equal(cache.get({...inputs,[k]:other}),undefined)
    assert.equal(semanticCacheKey({...inputs,[k]:undefined},h),null)
  }
  assert.equal(cache.put(inputs,{verified:false,inputKey:key,status:'pass'}),false)
  assert.equal(cache.put(inputs,{verified:true,inputKey:other,status:'pass'}),false)
})
test('optional mutation and property policies never substitute for trusted acceptance',()=>{
  const opt={enabled:true,green:{status:'pass',fingerprint:'tree'},available:true,budgetMs:2000,scope:task.codingFiles}
  assert.equal(optionalMutationDecision(opt).status,'eligible')
  assert.equal(optionalMutationDecision({...opt,green:{status:'fail'}}).status,'skipped')
  assert.equal(optionalMutationDecision({...opt,available:false}).status,'skipped')
  assert.equal(optionalMutationDecision({...opt,scope:['../bad.cs']}).status,'skipped')
  const prop={id:'roundtrip',criterionId:'parse',statement:'parse(render(tokens)) preserves tokens',requirementBasis:'preserve tokens',counterexample:'a renderer that drops tokens',independentReview:'accepted'}
  assert.equal(validatePropertyPlan([prop],['parse']),null)
  assert.match(validatePropertyPlan([{...prop,criterionId:'other'}],['parse']),/lacks/)
  assert.match(validatePropertyPlan([{...prop,counterexample:''}],['parse']),/lacks/)
})
function repairFixture(options={}){
  const calls=[],terminal=[]
  const signal={aborted:false}
  let now=100
  const receipt=(kind,extra)=>({kind,verified:true,candidateHash:other,evidenceHash:hex,...extra})
  const adapter={qualified:true,
    stage:async()=>{calls.push('stage');if(options.stagingCrash)throw Error('materialization interrupted');return {isolated:true,checkpointHash:hex}},
    repair:async()=>{calls.push('repair');return {candidateHash:other,paths:options.badScope?task.codingFiles:task.testFiles}},
    analyze:async()=>{calls.push('analyze');return receipt('semantic',{status:'pass'})},
    red:async()=>{calls.push('red');return receipt('red',{status:options.badRed?'valid_green':'valid_red',checkpointHash:hex,redFingerprint:other,testPatchHash:other,contract:options.drop?{...oldContract,testIdentities:[]}:oldContract,failedTestIdentities:options.wrongRedFailure?['unexpected failure']:oldContract.expectedFailures})},
    negative:async()=>{calls.push('negative');return receipt('negative',{status:options.survived?'valid_green':'valid_red',contract:oldContract,mutantHash:other,criterionIds:options.wrongRequirement?['other']:proof.criterionIds,failedTestIdentities:options.unrelatedFailure?['other']:proof.testIdentities,candidateHash:options.foreignCandidate?hex:other})},
    review:async(_staging,_key,{red})=>{calls.push('review');if(options.rewriteRed)red.contract.expectedFailures.push('unverified case');return receipt('review',{status:'pass',redEvidenceHash:hex,negativeEvidenceHash:options.staleReview?other:hex,greenEvidenceHash:hex,independent:true,requirementsPreserved:true,assertionsPreserved:!options.weaken})},
    green:async()=>{calls.push('green');if(options.expire)now=1100;return receipt('green',{status:'valid_green',contract:oldContract})},
    publish:async(_staging,data)=>{calls.push('publish');if(options.crash)throw Error('uncertain commit');if(!options.unboundIntent)data.bindIntent(hex);return {committed:true,candidateHash:other,receiptsInvalidated:true,workspaceFingerprint:'published-tree',journal:'private-publication'}},
    dispose:async()=>{calls.push('dispose');if(options.cleanupCrash)throw Error('cleanup interrupted');if(options.cancelOnDispose)signal.aborted=true;if(options.expireOnDispose)now=1100}
  }
  const phases=[]
  const store={reserve:()=>{calls.push('reserve');return {record:(phase,data)=>phases.push([phase,data.candidateHash]),finish:s=>terminal.push(s)}}}
  return {calls,terminal,phases,run:()=>controlledTestRepair({adapter,store,proof,oldContract:options.foreignContract?{...oldContract,expectedFailures:['changed']}:oldContract,live:()=>live,hash:h,clock:()=>now,signal,defectSignature:hex})}
}
test('controlled test repair requires re-RED, targeted negative control, GREEN, and independent verification before publication',async()=>{
  const x=repairFixture()
  assert.equal((await x.run()).status,'published')
  assert.deepEqual(x.calls,['reserve','stage','repair','analyze','red','negative','green','review','publish','dispose'])
  assert.deepEqual(x.phases,[['stage',null],...['candidate','semantic','red','negative','green','review','publication','settled'].map(phase=>[phase,other])])
  assert.deepEqual(x.terminal,['published'])
})
test('a changed frozen contract cannot consume a repair reservation',async()=>{
  const x=repairFixture({foreignContract:true})
  assert.match((await x.run()).reason,/contract differs/)
  assert.deepEqual(x.calls,[])
})
test('unsafe changes, lost tests, invalid RED, weaker tests and expired evidence cannot publish',async()=>{
  for(const options of [{badScope:true},{badRed:true},{drop:true},{wrongRedFailure:true},{weaken:true},{expire:true},{survived:true},{wrongRequirement:true},{unrelatedFailure:true},{foreignCandidate:true},{staleReview:true},{rewriteRed:true}]){
    const x=repairFixture(options);assert.equal((await x.run()).status,'blocked');assert.equal(x.calls.includes('publish'),false);assert.deepEqual(x.terminal,['rejected'])
  }
  assert.match(validateReplay(oldContract,{...oldContract,criterionIds:['changed']}),/criterionIds/)
})
test('uncertain publication retains evidence and does not mark the transaction complete',async()=>{
  const x=repairFixture({crash:true}),r=await x.run()
  assert.equal(r.status,'blocked');assert.equal(r.manualRecovery,true);assert.deepEqual(x.terminal,[]);assert.equal(x.calls.includes('dispose'),false)
})
test('a publisher cannot claim completion without binding the durable intent',async()=>{
  const x=repairFixture({unboundIntent:true}),r=await x.run()
  assert.equal(r.status,'blocked');assert.equal(r.manualRecovery,true);assert.deepEqual(x.terminal,[])
})
test('uncertain materialization or disposal keeps the repair reservation pending',async()=>{
  for(const option of ['stagingCrash','cleanupCrash','cancelOnDispose','expireOnDispose']){
    const x=repairFixture({[option]:true}),r=await x.run()
    assert.equal(r.status,'blocked')
    assert.equal(r.manualRecovery,true)
    assert.deepEqual(x.terminal,[])
  }
})

// Persisted proofs are audit evidence, not transferable live authority.
test('only an original immutable host-issued proof grants repair authority',async()=>{
  assert.doesNotThrow(()=>assertMintedDefectProof(proof))
  assert.ok(Object.isFrozen(proof)&&Object.isFrozen(proof.authorizedPaths)&&Object.isFrozen(proof.evidenceArtifacts[0]))
  assert.throws(()=>{proof.authorizedPaths.push('Tests/Other.cs')},TypeError)
  const copy=JSON.parse(JSON.stringify(proof))
  assert.equal(validateDefectProof(copy,live,h,100),null)
  assert.throws(()=>assertMintedDefectProof(copy),/not issued/)
  assert.throws(()=>assertMintedDefectProof({...proof,justification:'different rationale'}),/not issued/)
  let called=false
  const adapter={qualified:true,...Object.fromEntries(['stage','repair','analyze','red','negative','review','green','publish','dispose'].map(k=>[k,async()=>{called=true}]))}
  const result=await controlledTestRepair({adapter,store:{reserve(){called=true}},proof:copy,oldContract,live:()=>live,hash:h,clock:()=>100,defectSignature:hex})
  assert.equal(result.status,'blocked');assert.match(result.reason,/not issued/);assert.equal(called,false)
})

test('GREEN diagnosis binds exact runner messages and source anchors, not invented values or repair paths',()=>{
  const actual={...row,message:"System.FormatException : The input string '' was not in a correct format."}
  const e=greenDiagnosticInput({...g,run:{...g.run,failures:[actual]}})
  const inventory=groundedGreenInput(e),sources={'Src/Parser.cs':'writer.WriteLine(result);','Tests/ParserTests.cs':'decimal.Parse(lines.Last());'}
  const anchor=(path)=>({path,line:1,excerpt:sources[path]})
  const analysis={failureIds:['F1'],diagnostic:actual.message,classification:'test-defect',criterionIds:['parse'],anchors:Object.keys(sources).map(anchor),repairPath:'Tests/ParserTests.cs',detail:'Test parses final empty token; labelled output is a separate concern.'}
  const validate=(a,classification='test-defect',observedPaths=Object.keys(sources),input=inventory)=>validateGroundedGreenDiagnosis(task,e,input,{structured:{classification,detail:'Actual failure interpreted separately',analyses:[a]},observedPaths},p=>sources[p])
  assert.deepEqual(validate(analysis).structured.repairPaths,task.testFiles)
  assert.deepEqual(validate(analysis).structured.testIdentities,e.failures.map(x=>x.identity))
  assert.match(validate({...analysis,diagnostic:"System.FormatException : The input string 'Result: 4' was not in a correct format."}).error,/changed the observed diagnostic/)
  assert.match(validate({...analysis,anchors:[anchor('Src/Parser.cs'),{...anchor('Tests/ParserTests.cs'),line:2}]}).error,/does not match/)
  assert.match(validate({...analysis,repairPath:'Src/Parser.cs'}).error,/repair source/)
  assert.match(validate(analysis,'production-defect').error,/overall/)
  assert.match(validate(analysis,'test-defect',task.testFiles).error,/unobserved/)
  assert.match(validate(analysis,'test-defect',Object.keys(sources),inventory.map(x=>({...x,truncated:true}))).error,/complete observed/)
  const other={...analysis,failureIds:['F2'],classification:'production-defect',repairPath:''}
  const mixed=validateGroundedGreenDiagnosis(task,{...e,failures:[...e.failures,{...e.failures[0],identity:'other'}]},[...inventory,{...inventory[0],id:'F2',identity:'other'}],{structured:{classification:'insufficient-evidence',detail:'Mixed causes',analyses:[analysis,other]},observedPaths:Object.keys(sources)},p=>sources[p])
  assert.equal(mixed.structured.classification,'insufficient-evidence')
  assert.deepEqual(mixed.structured.repairPaths,[])
})

test('pre-freeze coverage audit accounts for all methods, parameterized rows and semantic criteria',()=>{
  const t={...task,criteria:[{id:'api',kind:'review',target:'Src/Parser.cs',desc:'Parser consumes each token'},{id:'coverage',kind:'review',target:'Tests/ParserTests.cs',desc:'Test each token'}]}
  const red={failureEvidence:{failed:3,groups:[{message:'NotImplementedException',tests:[{...row,name:'Parse(1)'},{...row,name:'Parse(2)'},{...row,name:'Other',method:'ParserTests.Other'}]}]}}
  const input=coverageAuditInput(t,red)
  assert.deepEqual(input.tests,[{id:'T1',method:'ParserTests.Other',cases:1},{id:'T2',method:'ParserTests.Parse',cases:2}])
  const text='void Other() { Assert.Equal(2, Call()); }\nvoid Parse() { Assert.Equal(3, Call()); }'
  const tests=input.tests.map((x,i)=>({id:x.id,verdict:'pass',positive:'Correct output reaches expected value',negative:'Wrong output fails equality',anchors:[{path:t.testFiles[0],line:i+1,excerpt:text.split('\n')[i]}]}))
  const criteria=input.criteria.map(x=>({id:x.id,status:'covered',testIds:['T1','T2'],detail:'Every required token checked'}))
  const d={verdict:'pass',detail:'Traced test witnesses',tests,criteria}
  const validate=structured=>validateCoverageAudit(t,input,{structured,observedPaths:t.testFiles},()=>text)
  assert.equal(validate(d),null)
  assert.match(validate({...d,tests:tests.slice(0,1)}),/omitted/)
  assert.match(validate({...d,criteria:criteria.slice(0,1)}),/omitted/)
  assert.match(validate({...d,criteria:[criteria[0],{...criteria[1],status:'structural',testIds:[]}]}),/cannot be waived/)
  assert.match(validate({...d,criteria:[{...criteria[0],status:'structural',testIds:[]},criteria[1]]}),/cannot be waived/)
  const structure={...t,criteria:t.criteria.map(c=>c.id==='api'?{...c,coverage:'structural'}:c)}
  const structureInput=coverageAuditInput(structure,red)
  assert.equal(validateCoverageAudit(structure,structureInput,{structured:{...d,criteria:[{...criteria[0],status:'structural',testIds:[]},criteria[1]]},observedPaths:t.testFiles},()=>text),null)
  assert.match(validate({...d,tests:[tests[0],{...tests[1],anchors:tests[0].anchors}]}),/does not cite/)
  assert.match(validate({...d,tests:[tests[0],{...tests[1],anchors:[{...tests[1].anchors[0],excerpt:'invented assertion'}]}]}),/does not match/)
  assert.match(validate({...d,criteria:[criteria[0],{...criteria[1],status:'gap'}]}),/overall verdict/)
  assert.equal(validate({...d,verdict:'rework',criteria:[criteria[0],{...criteria[1],status:'gap'}]}),null)
  assert.equal(coverageAuditInput(t,{failureEvidence:{...red.failureEvidence,failed:4}}),null)
})


test('live continuation consumes only the original completed protocol and exact replacement RED',async()=>{
  const x=repairFixture(),published=await x.run()
  const previousRed={valid:true,checkpoint:{replayEligible:true,checkpointHash:hex},commandHash:hex,testPatchHash:hex,
    redResults:['T'],redExpected:['T'],redCaseInventory:['identity'],baseline:[],testProject:{targets:[],inputs:[]},newProject:true}
  const nextRed={...previousRed,checkpoint:{replayEligible:true,checkpointHash:other},testPatchHash:other,fingerprint:other,
    workspaceFingerprint:{available:true,tree:'red-control'},failureEvidence:{groups:[{message:'stub',tests:[{name:'T'}]}]},redDiagnostic:{classifier:'test_failure'}}
  const args={runId:live.runId,taskId:live.taskId,previousRed,nextRed,paths:task.testFiles}
  assert.throws(()=>consumePublishedRepair({...published},args),/not issued/)
  assert.throws(()=>consumePublishedRepair(published,{...args,runId:'foreign'}),/different frozen contract/)
  assert.throws(()=>consumePublishedRepair(published,{...args,paths:['Tests/Other.cs']}),/authorized test scope/)
  assert.throws(()=>consumePublishedRepair(published,{...args,nextRed:{...nextRed,redCaseInventory:['different']}}),/changed redCaseInventory/)
  assert.throws(()=>consumePublishedRepair(published,{...args,nextRed:{...nextRed,checkpoint:{...nextRed.checkpoint,replayEligible:false}}}),/checkpoint invalid/)
  assert.deepEqual(consumePublishedRepair(published,args),{candidateHash:other,workspaceFingerprint:'published-tree',journal:'private-publication',paths:task.testFiles})
  assert.throws(()=>consumePublishedRepair(published,args),/already consumed/)
})

test('test repair scope is bound to independently observed sources and every frozen task',()=>{
  const state={red:{valid:true},task:{testFiles:['Tests.cs'],codingFiles:['App.cs']}}
  const review={structured:{classification:'test-defect',paths:['Tests.cs','App.cs'],repairPaths:['Tests.cs']},producer:{agentId:'v',sessionId:'v'},observedPaths:['Tests.cs','App.cs']}
  const otherTask={red:{valid:true,testProject:{inputs:['tests.cs']}},task:{testFiles:['Other.cs']}}
  assert.deepEqual(diagnosedRepairPaths(state,[state],review,false),['Tests.cs'])
  assert.deepEqual(diagnosedRepairPaths(state,[state,otherTask],review,true),[])
  assert.deepEqual(diagnosedRepairPaths(state,[state],{...review,structured:{...review.structured,repairPaths:['App.cs']}},false),[])
  assert.deepEqual(diagnosedRepairPaths(state,[state],{...review,observedPaths:['App.cs']},false),[])
})

test('fresh live GREEN preserves every previously executed test case',()=>{
  const old={classifier:'test_failure',results:[{name:'a(1)',method:'a',outcome:'Failed'},{name:'a(2)',method:'a',outcome:'Passed'}]}
  const good={classifier:'test_pass',outcome:'pass',failed:0,passed:2,results:old.results.map(r=>({...r,outcome:'Passed'})).reverse()}
  assert.equal(repairedInventoryIssue(old,good),null)
  assert.match(repairedInventoryIssue(old,{...good,results:[good.results[0]]}),/complete previous GREEN inventory/)
  assert.match(repairedInventoryIssue(old,{...good,results:[good.results[0],{...good.results[1],name:'a(3)'}]}),/identities or case counts changed/)
  assert.match(repairedInventoryIssue(old,{...good,results:[good.results[0],{...good.results[1],outcome:'NotExecuted'}]}),/pass every case/)
})

test('NUnit parameterized method metadata is grouped for semantic review without losing case identities',()=>{
  const task={codingFiles:['App.cs'],testFiles:['Tests.cs'],criteria:[{id:'review',kind:'review',target:'Tests.cs'}]}
  const rows=Array.from({length:24},(_,i)=>{
    const method='Check'+Math.floor(i/4),name=method+'('+i+', 1.5d)'
    return {name,method:'Tests.ExampleTests.'+name,source:'Example.Tests.dll'}
  })
  const red={failureEvidence:{failed:rows.length,groups:[{message:'stub',tests:rows}]}}
  const input=coverageAuditInput(task,red)
  assert.equal(input.caseCount,24)
  assert.equal(input.tests.length,6)
  assert.ok(input.tests.every(t=>t.cases===4&&t.caseNames.length===4))
  assert.deepEqual(input.tests.flatMap(t=>t.caseNames).sort(),rows.map(r=>r.name).sort())
  const separate=coverageAuditInput(task,{failureEvidence:{failed:2,groups:[{message:'stub',tests:[rows[0],{...rows[0],source:'Other.dll'}]}]}})
  assert.equal(separate.tests.length,2)
  assert.equal(coverageAuditInput(task,{failureEvidence:{failed:2,groups:[{message:'stub',tests:[rows[0],rows[0]]}]}}),null)
})
