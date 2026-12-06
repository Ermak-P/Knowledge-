import {planCoverageSchema,requirementTrace,compactPlanReviewSchema,acceptCompactPlanReview} from './requirement-trace.ts'
import {compactReviewSchema,compactFinalReviewSchema,compactReviewIssue} from './compact-review.ts'
import {planConfirmationSchema} from './compact-plan.ts'
import {architecturePlanSchema,testingPreparationSchema,needsTestPreparation} from './architecture-plan.ts'
import {freeze,validatePlan,validateFormalPlan,planError} from './plan-validator.ts'
import {frozenProposalSchema,compactFrozenProposalSchema,frozenProposalMode} from './repair-proposal.ts'
// Host-neutral task policy. All production evidence/oracles are supplied by the reviewed upstream packages.
import { PlanScopeError, scaffoldTask, planningDiagnostic, plannedFramework } from './planning-boundary.ts'
import { redExpectationError } from './reprolab/red-verifier.ts'
import { consumePublishedRepair } from './controlled-test-repair.ts'
import { greenDiagnosisSchema, classifyGreen, greenDiagnosticInput, validateGreenDiagnosis, groundedGreenDiagnosisSchema, groundedGreenInput, validateGroundedGreenDiagnosis, coverageAuditSchema, coverageAuditInput, validateCoverageAudit, compactAuthorCoverageSchema, compactGreenDiagnosisSchema, compactGreenEligible, compactGreenDiagnosis } from './test-review-policy.ts'


// Only compact the model-facing repair payload AFTER the host has checked
// the complete diagnostic inventory against the assigned write scope.
export function compactCompileDiagnostics(errors){
  const groups=new Map()
  for(const e of errors){
    const key=JSON.stringify([e.path,e.code])
    let group=groups.get(key)
    if(!group){group={...e,count:0,locations:[],examples:[]};groups.set(key,group)}
    group.count++
    if(group.locations.length<8)group.locations.push({line:e.line,column:e.column})
    if(group.examples.length<3&&!group.examples.includes(e.message))group.examples.push(e.message)
  }
  return [...groups.values()]
}
// Do not silently combine distinct tasks or relax the frozen-plan validator.
export function deduplicateIdenticalTasks(raw,onDuplicate=()=>{}){
  if(!raw||!Array.isArray(raw.tasks)||raw.tasks.length>32)return raw
  const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v
  const seen=new Map()
  const tasks=raw.tasks.filter((task,index)=>{
    if(!task||typeof task.id!=='string')return true
    const key=JSON.stringify(canonical(task))
    if(seen.get(task.id)?.has(key)){onDuplicate({id:task.id,index});return false}
    if(!seen.has(task.id))seen.set(task.id,new Set())
    seen.get(task.id).add(key);return true
  })
  return {...raw,tasks}
}

// Host-owned pre-RED observations, independent of the model's verdict.
// Preserve multiplicity and stable diagnostic identity across line movement.
export function createCompileRepairHistory(){
  const entries=[]
  const countsOf=errors=>{
    const counts=new Map()
    for(const e of errors){
      const key=JSON.stringify([e.path,e.code,String(e.message??'').replace(/\s+\[[^\]]+\.csproj\]\s*$/i,'').trim()])
      counts.set(key,(counts.get(key)??0)+1)
    }
    return counts
  }
  const signature=counts=>JSON.stringify([...counts].sort(([a],[b])=>a<b?-1:a>b?1:0))
  return {
    observe(errors,digest){
      const counts=countsOf(errors),key=signature(counts),prior=entries.at(-1)
      const compact=compactCompileDiagnostics(errors).map(e=>({path:e.path,code:e.code,count:e.count,locations:e.locations,examples:e.examples.map(x=>String(x??'').slice(0,500))}))
      if(entries.some(e=>digest!==undefined&&digest!==null&&e.digest===digest))throw Error('RED compilation repair repeated a previously rejected test input; no diagnostic progress')
      if(prior){
        const persistent=[...counts].reduce((n,[k,v])=>n+Math.min(v,prior.counts.get(k)??0),0)
        const previous=[...prior.counts.values()].reduce((a,b)=>a+b,0)
        if(persistent>=previous)throw Error('RED compilation repair made no diagnostic progress: '+JSON.stringify(compact).slice(0,3000))
        if(entries.some(e=>e.key===key))throw Error('RED compilation repair cycle: returned to previously rejected diagnostics; '+JSON.stringify(compact).slice(0,3000))
      }
      entries.push({digest,counts,key,compact})
    },
    previous:()=>entries.slice(0,-1).map((e,i)=>({attempt:i+1,diagnostics:e.compact})),
    reset:()=>{entries.length=0}
  }
}
export function compilerRepairGuidance(errors,framework){
  const codes=new Set(errors.map(e=>e.code)),hints=[]
  if(codes.has('CS0182')){
    hints.push('CS0182: C# attribute arguments must be permitted attribute types and compile-time constants; decimal is NOT a permitted attribute argument type, even with the m suffix. Changing the attribute name, removing null cases, casting to double, or changing only sample locations does not fix decimal attribute arguments.')
    if(framework==='nunit')hints.push('Confirmed NUnit: use [TestCaseSource(nameof(Cases))] with a static TestCaseData[] or IEnumerable<TestCaseData> member. Example: private static readonly TestCaseData[] Cases = { new TestCaseData(2.5m, 3.5m, 6.0m) }; [TestCaseSource(nameof(Cases))] public void Check(decimal a, decimal b, decimal expected) { /* preserve existing body */ }. Move EVERY original row and its exact decimal expressions into the runtime data source. Preserve method names, explicit names and metadata where supported; do not alter unaffected attributes or assertions. Use a distinct source member per method. Never invent LegacyTestCase.')
    else if(framework==='xunit')hints.push('Confirmed xUnit: use [MemberData(nameof(Cases))] and a static IEnumerable<object[]> or TheoryData member with exact original values; retain Theory and existing assertions.')
    else if(framework==='mstest')hints.push('Confirmed MSTest: use [DynamicData(nameof(Cases))] and a static runtime data source supported by the installed MSTest version; preserve all exact values and cases.')
    else hints.push('Verify the installed test framework from project facts before selecting its runtime data source API; do not invent attributes.')
  }
  if(codes.has('CS0246')||codes.has('CS0234'))hints.push('Resolve the exact missing type/namespace against observed source and installed package APIs. Do not invent an attribute or restore an earlier invalid attribute argument; check all previous compiler diagnostics before editing.')
  if(codes.has('CS0122'))hints.push('Check both the declaring type and member accessibility. Do not use reflection, add friend grants or change production from Testing; report a proven frozen-contract or production defect.')
  return hints
}
const planSchema = {
  "type": "object",
  "properties": {
    "questions": {"type":"array","items":{"type":"string"}},
    "tasks": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "objective": {
            "type": "string"
          },
          "codingFiles": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "testFiles": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "tdd": {
            "type": "boolean"
          },
            "refactor": {"type":"boolean"},
          "testApi":{"type":"array","description":"Direct cross-assembly test calls; empty for process-only. Assigned production source, fully qualified type and member.","items":{"type":"object","properties":{"path":{"type":"string"},"type":{"type":"string"},"member":{"type":"string","description":"One unqualified member identifier only, e.g. Execute. No modifiers, return type, parentheses, arguments, multiple members or exception prose."}},"required":["path","type","member"],"additionalProperties":false}},
          "testFramework":{"type":"string","enum":["nunit","mstest","xunit"]},
          "consoleInput":{"type":"string","description":"Legacy optional domain context; put behavior in requirements."},
          "requirements":{"type":"array","description":"User requirements, separate from checks. Each has an exact source quote, description, unique local ID and explicit kind.","items":{"type":"object","properties":{"id":{"type":"string"},"quote":{"type":"string"},"description":{"type":"string"},"kind":{"type":"string","enum":["behavior","structural"]}},"required":["id","quote","description","kind"],"additionalProperties":false}},
          "context": {"type":"string","description":"Optional repository facts only; aim for 600 characters; author validation rejects more than 2000. No repeated plan narration or contradictory API decisions."},
          "criteria": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "id": {
                  "type": "string"
                },
                "desc": {
                  "type": "string"
                },
                "kind": {
                  "type": "string",
                  "enum": [
                    "build",
                    "test",
                    "file",
                    "review"
                  ]
                },
                "target": {
                  "type": "string"
                },
                "coverage":{"type":"string","enum":["behavior","structural"],"description":"Optional explicit classification for a review criterion."},
                "covers":{"type":"array","description":"Local requirement IDs this check covers. A test check may cover multiple behavioral requirements.","items":{"type":"string"}}
              },
              "required": [
                "id",
                "desc",
                "kind",
                "target"
              ],
              "additionalProperties": false
            }
          }
        },
        "required": [
          "id",
          "objective",
          "codingFiles",
          "testFiles",
          "tdd",
          "criteria"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "tasks"
  ],
  "additionalProperties": false
}

const resultSchema = {
  "type": "object",
  "properties": {
    "verdict": {
      "type": "string",
      "enum": [
        "pass",
        "rework",
        "blocked"
      ]
    },
    "detail": {
      "type": "string"
    }
  },
  "required": [
    "verdict",
    "detail"
  ],
  "additionalProperties": false
}

const verificationSchema = {
  "type": "object",
  "properties": {
    "verdict": {
      "type": "string",
      "enum": [
        "pass",
        "rework",
        "blocked"
      ]
    },
    "detail": {
      "type": "string"
    },
    "criteria": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "verdict": {
            "type": "string",
            "enum": [
              "pass",
              "rework",
              "blocked"
            ]
          },
          "detail": {
            "type": "string"
          },
          "paths": {
            "type": "array",
            "items": {
              "type": "string"
            }
          }
        },
        "required": [
          "id",
          "verdict",
          "detail",
          "paths"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "verdict",
    "detail",
    "criteria"
  ],
  "additionalProperties": false
}

// Model-facing author schema: disposition only; independent Verification owns coverage evidence.
export const authorTestingSchema={
  type:'object',
  properties:{
    verdict:{type:'string',enum:['pass','rework','blocked']},
    detail:{type:'string'}
  },
  required:['verdict','detail'],
  additionalProperties:false
}
// Legacy internal/mock and read-only selector-correction contract.
const testingSchema = {
  "type": "object",
  "properties": {
    "coverage": coverageAuditSchema,
    "compactCoverage": compactAuthorCoverageSchema,
    "verdict": {
      "type": "string",
      "enum": [
        "pass",
        "rework",
        "blocked"
      ]
    },
    "detail": {
      "type": "string"
    },
    "expectedFailures": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "message": {
            "type": "string",
            "description": "Deprecated compatibility field; omit. Never used to match predicted failure text."
          },
          "caseCount": {
            "type": "integer",
            "description": "Optional exact count of failed parameterized TRX rows; integer 1 through 1024, validated by the host."
          }
        },
        "required": [
          "name"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "verdict",
    "detail",
    "expectedFailures"
  ],
  "additionalProperties": false
}

const reviewSchema = {
  "type": "object",
  "properties": {
    "verdict": {
      "type": "string",
      "enum": [
        "pass",
        "rework",
        "blocked"
      ]
    },
    "detail": {
      "type": "string"
    },
    "issues": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "taskId": {
            "type": "string"
          },
          "detail": {
            "type": "string"
          }
        },
        "required": [
          "taskId",
          "detail"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "verdict",
    "detail",
    "issues"
  ],
  "additionalProperties": false
}

// DSH Desktop accepts a deliberately small JSON Schema dialect. Validate
// every stage before Planning or any write, not only when a child is launched.
// Numeric bounds and other semantic constraints belong to host validators.
export function assertDshSchema(schema,path='schema'){
  const allowed=new Set(['type','oneOf','properties','required','additionalProperties','items','enum','const','description','title'])
  if(!schema||typeof schema!=='object'||Array.isArray(schema))throw Error('unsupported DSH output schema: '+path+' must be an object')
  for(const [key,value] of Object.entries(schema)){
    const at=path+'.'+key
    if(!allowed.has(key))throw Error('unsupported DSH output schema: '+at+' is not a supported keyword')
    if(key==='properties'){
      if(!value||typeof value!=='object'||Array.isArray(value))throw Error('unsupported DSH output schema: '+at+' must be a property map')
      for(const [name,child] of Object.entries(value))assertDshSchema(child,at+'.'+name)
    }
    if(key==='items')assertDshSchema(value,at)
    if(key==='oneOf'){
      if(!Array.isArray(value)||!value.length)throw Error('unsupported DSH output schema: '+at+' must be a nonempty array')
      value.forEach((child,i)=>assertDshSchema(child,at+'['+i+']'))
    }
    if(key==='additionalProperties'&&typeof value!=='boolean')assertDshSchema(value,at)
  }
}
export function assertEngineeringSchemas(nativeValidator){
  for(const [name,schema] of Object.entries({planSchema,architecturePlanSchema,testingPreparationSchema,planConfirmationSchema,planCoverageSchema,compactPlanReviewSchema,compactReviewSchema,compactFinalReviewSchema,resultSchema,verificationSchema,testingSchema,authorTestingSchema,reviewSchema,greenDiagnosisSchema,frozenProposalSchema,compactFrozenProposalSchema,groundedGreenDiagnosisSchema,coverageAuditSchema,compactGreenDiagnosisSchema})){
    if(typeof nativeValidator==='function'){
      try{nativeValidator(schema)}catch(error){throw Error('unsupported DSH output schema: '+name+': '+String(error))}
    }else assertDshSchema(schema,name)
  }
}
// Validation is atomic: never silently filter extra verdicts or accept a
// partial response. Every declared review criterion needs observed evidence.
export function semanticVerdictError(task,review,observedPaths){
  const expected=task.criteria.filter(c=>c.kind==='review'),ids=expected.map(c=>c.id)
  if(!Array.isArray(review?.criteria))return 'semantic verdict contract: criteria must be an array; expected='+JSON.stringify(ids)
  const actual=review.criteria.map(r=>r?.id),counts=new Map()
  for(const id of actual)counts.set(id,(counts.get(id)??0)+1)
  const missing=ids.filter(id=>!counts.has(id)),extra=[...counts.keys()].filter(id=>!ids.includes(id)),duplicate=[...counts].filter(([,n])=>n>1).map(([id])=>id)
  if(missing.length||extra.length||duplicate.length)return 'semantic verdict contract: missing='+JSON.stringify(missing)+'; unexpected='+JSON.stringify(extra)+'; duplicate='+JSON.stringify(duplicate)+'; expected='+JSON.stringify(ids)
  for(const c of expected){
    const r=review.criteria.find(x=>x.id===c.id)
    if(!['pass','rework','blocked'].includes(r.verdict)||typeof r.detail!=='string'||!r.detail.trim()||!Array.isArray(r.paths)||!r.paths.length||!Array.isArray(observedPaths)||!r.paths.every(p=>observedPaths.includes(p)))return 'semantic verdict contract: '+c.id+' lacks valid verdict or observed file evidence'
    if(!r.paths.includes(c.target))return 'semantic verdict contract: '+c.id+' target was not observed: '+c.target
  }
  const overall=review.criteria.some(r=>r.verdict==='blocked')?'blocked':review.criteria.some(r=>r.verdict==='rework')?'rework':'pass'
  if(review.verdict!==overall)return 'semantic verdict contract: overall verdict '+String(review.verdict)+' conflicts with criterion verdicts; expected '+overall
  return null
}
class EvidenceBook {
  constructor(lib, fingerprint){this.lib=lib;this.fingerprint=fingerprint;this.store=lib.v.createMemoryBlobStore();this.tasks=new Map();this.seq=0;this.pending=new Set()}
  add(task,runId,sessionId,basis){
    if(this.tasks.has(task.id))throw Error('duplicate task')
    const {v,e}=this.lib
    const criteria=task.criteria.map(c=>({id:c.id,desc:c.desc+(c.covers?.length?'\nLinked requirements: '+(task.requirements??[]).filter(r=>c.covers.includes(r.id)).map(r=>r.id+': '+r.description).join('; '):''),oracleHint:c.kind==='test'?'test':c.kind==='file'?'file':c.kind==='review'?'review':'run',...(c.kind==='review'?{}:{selector:{schemaVersion:1,toolIdentity:'harness_run_check',normalizedArgsHash:e.normalizedArgsHash({criterion_id:c.id}),evidenceType:c.kind==='test'?'test_run':c.kind==='file'?'file_exists':'command_output'}})}))
    const contract=freeze(e.TaskContractSchema.parse(v.mintContract({sessionId,origin:'model-self-declared',goal:runId+'/'+task.id+': '+task.objective,acceptanceCriteria:criteria,constraints:[],inputs:task.codingFiles.concat(task.testFiles,task.sharedFiles??[]),outOfScope:[],basis})))
    const state={task,contract,identity:freeze(e.contractIdentityOf(contract)),refs:[],failures:[],semantic:new Map(),attempts:0,red:null}
    this.tasks.set(task.id,state);return state
  }
  async qualify(state,task,runId,sessionId,basis){
    if(!state.architecturePending||state.red||state.task.id!==task.id||this.tasks.get(task.id)!==state)throw Error('invalid execution contract transition')
    await this.drain()
    const attempts=state.attempts
    this.tasks.delete(task.id)
    let replacement
    try{replacement=this.add(task,runId,sessionId,basis)}catch(error){this.tasks.set(task.id,state);throw error}
    // Keep the state object referenced by the running activation. No receipt,
    // verdict or provisional acceptance evidence survives this transition.
    Object.assign(state,replacement,{attempts,architecturePending:null,attemptStart:this.seq})
    this.tasks.set(task.id,state)
    return state
  }
  beginAttempt(state){
    state.attemptStart=this.seq
    state.semantic.clear()
  }
  // Publication changes the test contract for every potentially dependent
  // task. Invalidate the entire run conservatively, before any source write.
  // No previously accepted semantic review or deterministic receipt survives.
  async invalidateAfterTestRepair(){
    await this.drain()
    for(const state of this.tasks.values())this.beginAttempt(state)
    return this.tasks.size
  }
  capture(assignment,record){
    const state=this.tasks.get(assignment.taskId)
    if(!state||!['coding','testing','host'].includes(assignment.role)||record.name!=='harness_run_check')return
    const seq=++this.seq
    const job=this.captureOne(state,assignment,record,seq)
    this.pending.add(job);void job.finally(()=>this.pending.delete(job)).catch(()=>{})
    return job
  }
  async captureOne(state,assignment,record,seq){
    const {e,v}=this.lib
    const base={contractIdentity:state.identity,callId:String(record.callId),toolIdentity:record.name,normalizedArgsHash:e.normalizedArgsHash(record.arguments),resultSeq:seq,producerAgentId:assignment.agentId,producerSessionId:assignment.sessionId,taskId:state.task.id}
    const criterion=state.task.criteria.find(c=>c.id===record.arguments.criterion_id&&c.kind!=='review')
    if(!criterion)return
    // The distributed 1.0.0 binder also matches capture failures by evidence type.
    const evidenceType=state.contract.acceptanceCriteria.find(ac=>ac.id===criterion.id).selector.evidenceType
    const fail=(reason)=>state.failures.push({...base,evidenceType,error:reason})
    if(state.refs.length+state.failures.length>=200){state.captureOverflow=true;return}
    try{
      const value=record.value
      if(record.isError||!value||value.kind!==criterion.kind||!['pass','fail'].includes(value.outcome)||!value.fingerprint?.available||!value.fingerprint.tree){fail('failed, interrupted or unavailable check');return}
      let captured=e.deriveCaptured({...record,content:[],meta:undefined},{contractIdentity:state.identity,parseTestRuns:false})
      if(!captured){fail('cannot derive evidence');return}
      const payload=criterion.kind==='test'?{exitCode:value.exitCode,passCount:value.passed,failCount:value.failed,output:value.summary}:criterion.kind==='file'?{path:criterion.target,exists:value.exists}:{exitCode:value.exitCode,stdout:value.summary}
      if(criterion.kind==='test'&&(!Number.isInteger(value.passed)||!Number.isInteger(value.failed)||value.passed+value.failed===0||value.skipped!==0||(value.outcome==='pass'&&(value.failed!==0||value.passed===0)))){fail('no executed tests');return}
      if(criterion.kind!=='file'&&(!Number.isInteger(value.exitCode)||(value.outcome==='pass'&&value.exitCode!==0))){fail('missing or inconsistent exit status');return}
      captured=e.CapturedEvidenceSchema.parse({...captured,evidenceType,payload,failed:value.outcome!=='pass'})
      const stored=await v.storePayload(this.store,captured)
      if(stored.truncated){fail('truncated evidence');return}
      state.refs.push({...base,evidenceType:captured.evidenceType,blobHash:stored.blobKey,rawHash:stored.rawHash,originalLength:stored.originalLength,truncated:false,completeness:'complete',schemaVersion:1,summary:value.summary??'',fingerprint:freeze(structuredClone(value.fingerprint)),outcome:value.outcome})
    }catch(error){fail(String(error))}
  }
  async drain(){while(this.pending.size)await Promise.all([...this.pending])}
  recordSemantic(state,review,observedPaths,fingerprint,producer){
    const invalid=semanticVerdictError(state.task,review,observedPaths)
    if(invalid)throw Error(invalid)
    if(!fingerprint?.available||!fingerprint.tree)throw Error('semantic verdict contract: verification snapshot unavailable')
    const entries=new Map()
    for(const r of review.criteria)entries.set(r.id,freeze({verdict:r.verdict,detail:r.detail,paths:[...r.paths],fingerprint:structuredClone(fingerprint),producer}))
    state.semantic=entries
  }
  async evaluate(state){
    return (await this.evaluateMany([state]))[0]
  }
  // A gate without evidence cannot possibly accept. Avoid two workspace scans
  // just to discover that all checks are missing; runCheck and read-only role
  // entry still establish their own fresh snapshots before executing anything.
  async evaluateInitial(state){
    await this.drain()
    const start=state.attemptStart??0
    if(state.captureOverflow||state.semantic.size||state.refs.some(r=>r.resultSeq>start)||
       state.failures.some(r=>r.resultSeq>start))return this.evaluate(state)
    const details=state.task.criteria.map(c=>c.kind==='review'?
      {id:c.id,reason:'missing or stale independent semantic review'}:
      {id:c.id,reason:'missing evidence',recheck:true})
    return {status:'blocked',details,reasons:details.map(d=>d.reason)}
  }
  // A group is checked against one fresh pair. No snapshot is cached or reused
  // across mutations, role execution, command execution or separate gates.
  async evaluateMany(states,requiredSnapshot=undefined){
    await this.drain()
    const seq=this.seq,now=this.fingerprint()
    const compare=this.lib.s.compareFingerprints
    const invalid=reason=>states.map(()=>({status:'blocked',details:[{reason}],reasons:[reason],fingerprint:now}))
    if(!now?.available||!now.tree)return invalid('workspace freshness unavailable')
    if(requiredSnapshot&&compare(requiredSnapshot,now)!=='same')return invalid('review snapshot stale')
    const results=[]
    for(const state of states)results.push(await this.evaluateAt(state,now))
    const after=this.fingerprint()
    if(seq!==this.seq||compare(now,after)!=='same')return invalid('workspace or evidence changed, or freshness unavailable during gate')
    return results
  }
  async evaluateAt(state,now){
    const {v,e,s}=this.lib
    if(state.captureOverflow)return {status:'blocked',details:[{reason:'evidence limit reached'}],reasons:['evidence limit reached']}
    const verdicts=new Map(),details=[]
    let uncertain=false
    const failure=(ac,reason,blocked=true)=>{if(blocked)uncertain=true;details.push({id:ac.id,reason});verdicts.set(ac.id,{claimId:ac.id,acId:ac.id,result:blocked?'need_human':'fail',oracleTier:'T4',contractIdentity:state.identity,detail:reason})}
    const refs=state.refs.filter(r=>r.resultSeq>(state.attemptStart??0))
    const captureFailures=state.failures.filter(r=>r.resultSeq>(state.attemptStart??0))
    for(const ac of state.contract.acceptanceCriteria){
      if(ac.oracleHint==='review'){
        const r=state.semantic.get(ac.id)
        if(!r||s.compareFingerprints(r.fingerprint,now)!=='same'){failure(ac,'missing or stale independent semantic review');continue}
        if(r.verdict!=='pass'){failure(ac,r.detail,r.verdict==='blocked');continue}
        verdicts.set(ac.id,{claimId:ac.id,acId:ac.id,result:'pass',oracleTier:'T2',contractIdentity:state.identity,detail:r.detail});continue
      }
      const outcome=await v.bindSelectorForAc(ac,{contractIdentity:state.identity,refs,captureFailures,loadBlob:key=>this.store.read(key)},()=>ac.selector.evidenceType,{familyFallback:false})
      if(outcome.kind!=='bound'){failure(ac,outcome.reason??'missing evidence');if(outcome.kind==='no-evidence')details.at(-1).recheck=true;continue}
      const ref=state.refs.find(r=>r.resultSeq===outcome.resultSeq)
      if(!ref||ref.taskId!==state.task.id||s.compareFingerprints(ref.fingerprint,now)!=='same'){failure(ac,'missing or stale evidence');details.at(-1).recheck=true;continue}
      if(ref.outcome!=='pass'||outcome.evidence.failed){failure(ac,'actual check failed',false);continue}
      if(outcome.evidence.evidenceType!==ac.selector.evidenceType||!e.identitiesEqual(outcome.evidence.contractIdentity,state.identity)){failure(ac,'evidence identity/type mismatch');continue}
      try{
        const oracle=ac.oracleHint==='test'?new v.TestRunOracle():ac.oracleHint==='file'?new v.FileExistsOracle():new v.CommandExitOracle()
        const verdict=await new v.VerificationEngine([oracle]).verify(ac,[outcome.evidence],state.identity)
        if(verdict.result!=='pass')details.push({id:ac.id,reason:verdict.detail??'oracle rejected evidence'})
        verdicts.set(ac.id,verdict)
      }catch(error){failure(ac,String(error))}
    }
    const gate=new v.CompletionGate().evaluate(state.contract,verdicts,[])
    return {status:gate.status==='done'?'pass':gate.status==='failed'?'fail':'blocked',details,reasons:gate.reasons,fingerprint:now,uncertain}
  }
}

function preservesTestInventory(actual,required){const counts=new Map();for(const name of actual)counts.set(name,(counts.get(name)??0)+1);for(const name of required){const n=counts.get(name)??0;if(!n)return false;counts.set(name,n-1)}return true}

async function runEngineering(host,book,request,basis,runId,sessionId,signal,maxAttempts=3){
  let stage='setup',acceptedPlan,activeState
  const planningMetrics={activations:0,formalAttempts:0,formalRejected:0,auditAttempts:0,auditRejected:0,corrections:0,diagnosticCodes:{}}
  const progress=(phase,task,detail='')=>{stage=phase;host.progress({phase,taskId:task?.id??null,detail})}
  const check=()=>{if(signal.aborted)throw Error('cancelled')}
  const child=async(role,state,extra,schema)=>{
    check();progress(role==='verification'&&extra.mode==='plan-coverage'?'plan-coverage-review':role==='refactoring'&&extra.mode==='refactor'?(extra.repairEvidence?'refactor-repair':'refactor'):role==='coding'&&extra.mode==='scaffold'?(extra.scaffoldRepair?'scaffold-repair':'scaffold'):role==='verification'&&extra.mode==='green-diagnosis'?'green-diagnosis':role==='verification'&&extra.mode==='test-coverage'?'test-coverage':role==='testing'&&extra.mode===frozenProposalMode?'frozen-test-proposal':role==='testing'&&extra.mode==='RED-repair'?(extra.compileRepair?(extra.baselineCompileRepair?'baseline-compile-repair':'red-compile-repair'):extra.qualityIssues?'red-test-quality-repair':extra.coverageIssues?'red-test-coverage-repair':extra.observedRed?'red-test-outcome-repair':'testing'):role,state?.task)
    const result=await host.spawn(role,state,extra,schema,signal)
    check()
    if(!result||!result.structured)throw Error(role+' returned no validated structured result')
    // Trust the actual controlled check, not a child summary. In particular,
    // a blocked quality repair must not relabel absent TRX or a production
    // compilation failure as an assertion-quality failure.
    if(role==='testing'&&state){
      const receipt=state.lastTestingCheck
      if(!state.pendingScaffoldRepair&&(receipt?.outcome==='unverified'&&receipt.classifier!=='compile_failure'||receipt?.classifier==='compile_failure'&&result.structured.verdict!=='pass')){
        state.lastTestingFailure={...receipt,source:'Testing'}
        throw Error('Testing check '+(receipt.classifier??'infra_failure')+': '+String(receipt.summary??'controlled check unavailable').slice(0,3000))
      }
    }
    return result
  }
  const settleReview=(result,status,detail)=>host.settleReview?.(result,status,detail)
  // The immutable evidence contract stays host-side. The task already includes every scope and criterion; do not duplicate the contract and user basis in each child prompt.
  const taskPrompt=(s)=>({task:s.task})
  const rememberGreen=(s,g)=>{
    if(!g.failure)return
    const previous=s.lastGreenFailure
    const repeats=g.failure.signature&&previous?.source==='GREEN'&&previous.signature===g.failure.signature?(previous.repeats??1)+1:1
    s.lastGreenFailure={...g.failure,repeats,reason:g.reason,source:'GREEN'}
    s.greenPassed=false
    progress('green-failure',s.task,g.reason)
    // Shared Host history sees trusted failures before another writable
    // activation. The legacy same-signature guard remains only for hosts
    // without the policy or incomplete observations.
    if(host.recoveryPolicy){
      const observation=host.recoveryPolicy.observeGreen(s.task.id,g.run?g:{status:g.outcome==='fail'?'fail':'blocked',run:g,failure:g.failure,reason:g.reason},s.red?.commandHash??null)
      s.lastGreenFailure={...s.lastGreenFailure,recoveryProgress:observation.progress,...(observation.signature?{recoverySignature:observation.signature}:{})}
      if(observation.stop)throw Error('repeated GREEN failure after repair: '+observation.reason+'; '+g.reason)
    }
  }
  const repeatedGreen=s=>s.lastGreenFailure?.repeats>=2&&(!host.recoveryPolicy||s.lastGreenFailure.recoveryProgress==='unknown')
  const diagnose=async(s,g)=>{
    // Production composition opts into this route. Host-neutral historical
    // fixtures can still exercise the legacy loop without a real TRX oracle.
    if(!host.independentGreenDiagnosis)return g.reason
    const route=classifyGreen(g,s.task)
    const recovery=host.recoveryPolicy,id=s.task.id
    if(route==='production-defect'||route==='review')recovery?.beginGreenDiagnosis(id,route)
    if(route==='production-defect')return g.reason
    if(route!=='review')throw Error('GREEN diagnosis unavailable: '+g.reason)
    const evidence=greenDiagnosticInput(g)
    if(!evidence)throw Error('GREEN diagnosis: incomplete actual failure evidence; '+g.reason)
    if(!host.checkTdd?.(s,s.red))throw Error('GREEN diagnosis: frozen inputs changed')
    const strict=typeof host.readReviewSource==='function',diagnosticInventory=strict?groundedGreenInput(evidence):null
    if(strict&&!diagnosticInventory)throw Error('GREEN diagnosis: missing diagnostic inventory; '+g.reason)
    const compact=host.compactReviews&&strict&&compactGreenEligible(s.task,evidence)
    const payload={...taskPrompt(s),mode:'green-diagnosis',request,compactDiagnosis:compact,actualGreenFailures:evidence,sourceHints:g.failure.sourceHints??[],
      ...(strict?{diagnosticInventory}:{}),executionContext:{checkpointHash:s.red.checkpoint?.checkpointHash??null,commandHash:s.red.commandHash,
        redCompilerIdentity:s.red.semanticCompilation?.compilerProvenance?.identity??null,
        greenCompilerIdentity:g.run.semanticCompilation?.compilerProvenance?.identity??null}}
    let reviewed,invalid,diagnosticCorrection
    for(let attempt=0;attempt<(strict?2:1);attempt++){
      reviewed=await child('verification',s,{...payload,...(invalid||diagnosticCorrection?{reviewCorrection:invalid??diagnosticCorrection}: {})},compact?compactGreenDiagnosisSchema:strict?groundedGreenDiagnosisSchema:greenDiagnosisSchema)
      if(!reviewed.fingerprint?.available||book.lib.s.compareFingerprints(g.run.fingerprint,reviewed.fingerprint)!=='same'||!host.checkTdd(s,s.red))throw Error('GREEN diagnosis evidence stale; '+g.reason)
      if(strict){
        const validated=compact?compactGreenDiagnosis(s.task,evidence,reviewed,host.readReviewSource):validateGroundedGreenDiagnosis(s.task,evidence,diagnosticInventory,reviewed,host.readReviewSource)
        invalid=validated.error
        if(!invalid)reviewed={...reviewed,structured:validated.structured}
      }else invalid=validateGreenDiagnosis(s.task,evidence,reviewed)
      if(invalid)settleReview(reviewed,'rejected',invalid)
      if(!invalid){
        if(strict&&attempt===0&&reviewed.structured.classification==='insufficient-evidence'){
          settleReview(reviewed,'rework','Independent diagnosis was inconclusive; retry with missing evidence.')
          diagnosticCorrection='The first independent diagnosis was inconclusive. Identify missing evidence, reread the actual assigned sources and stack traces, distinguish mixed causes, and return insufficient-evidence again if no safe owner can be established. Do not invent facts or modify files.'
          continue
        }
        break
      }
    }
    if(invalid)throw Error('GREEN diagnosis evidence rejected: '+invalid+'; '+g.reason)
    if(strict&&host.confirmReviewSnapshot&&!host.confirmReviewSnapshot(reviewed.fingerprint,id))throw Error('GREEN diagnosis evidence stale after source binding; '+g.reason)
    const d=reviewed.structured
    settleReview(reviewed,['production-defect','test-defect'].includes(d.classification)?'rework':'completed','Independent diagnosis accepted: '+d.classification+'; '+d.detail)
    s.lastGreenFailure={...s.lastGreenFailure,independentDiagnosis:d}
    // The real adapter is deliberately absent until native qualification.
    // A qualified Host must return the original completed protocol result
    // and replacement RED; a serialized proposal cannot thaw frozen tests.
    if(d.classification==='test-defect'&&typeof host.recoverFrozenTest==='function'&&s.red.checkpoint?.replayEligible===true){
      if(typeof host.invalidateRepairReceipts!=='function'||typeof host.freshGreenAfterTestRepair!=='function'||typeof host.confirmReviewSnapshot!=='function')throw Error('qualified frozen repair continuation hooks unavailable')
      recovery?.classifyGreenRepair(id,'testing',{requiresPublication:true})
      const previousRed=s.red
      progress('frozen-test-recovery',s.task,'Qualified isolated recovery; no agent writes live tests')
      const ticket=recovery?.reserve({taskId:id,kind:'repair',role:'testing',stage:'frozen-test-recovery',signature:s.lastGreenFailure?.recoverySignature??'frozen test repair'})
      let repaired,deadline=signal
      try{
        deadline=recovery?.operationSignal(id,signal)??signal
        repaired=await host.recoverFrozenTest(s,g,evidence,reviewed,(extra,schema)=>child('testing',s,extra,schema),deadline)
      }
      finally{if(ticket)recovery.settle(ticket,null,repaired?.published?.status??'failed')}
      check();recovery?.assertRemaining(id)
      if(s.red!==previousRed)throw Error('frozen test contract changed outside Host acceptance')
      if(repaired?.published?.status!=='published')throw Error('controlled test repair blocked: '+String(repaired?.published?.reason??'unverified publication'))
      const nextRed=freeze(repaired.red)
      const publication=consumePublishedRepair(repaired.published,{runId,taskId:s.task.id,previousRed,nextRed})
      const {candidateHash,workspaceFingerprint}=publication
      // Only consumePublishedRepair can establish that the real staged
      // protocol issued the receipt for this run and replacement RED.
      recovery?.frozenStep(id,'ATTEMPT_APPLIED')
      recovery?.frozenStep(id,'VERIFICATION_PASSED',{candidateHash,verified:true,red:true,negative:true,green:true,independentReview:true})
      s.lastGreenFailure={...s.lastGreenFailure,testRepairPublication:publication}
      const snapshot={available:true,tree:publication.workspaceFingerprint}
      if(!host.confirmReviewSnapshot(snapshot,id)||!host.checkTdd(s,nextRed))throw Error('published test repair differs from live inputs')
      await book.invalidateAfterTestRepair()
      if(await host.invalidateRepairReceipts()!==true)throw Error('published test repair receipt invalidation unconfirmed')
      recovery?.frozenStep(id,'PUBLICATION_CONFIRMED',{candidateHash,receiptConfirmed:true,receiptsInvalidated:true})
      progress('green-after-test-repair',s.task,'Fresh live GREEN for the replacement frozen contract')
      const verified=await host.freshGreenAfterTestRepair(s,nextRed,deadline)
      check();recovery?.assertRemaining(id)
      if(verified?.status!=='pass'||verified.run?.classifier!=='test_pass'||!verified.run.fingerprint?.available||
        book.lib.s.compareFingerprints(snapshot,verified.run.fingerprint)!=='same'||!host.confirmReviewSnapshot(verified.run.fingerprint,id)||!host.checkTdd(s,nextRed))throw Error('published test repair fresh GREEN unverified: '+String(verified?.reason??'missing runner evidence'))
      recovery?.frozenStep(id,'LIVE_GREEN_CONFIRMED',{candidateHash,workspaceFingerprint,verified:true})
      recovery?.frozenStep(id,'CONTRACT_ACCEPTED',{candidateHash,workspaceFingerprint,contractAccepted:true})
      s.red=nextRed;s.greenPassed=true;s.lastGreenFailure=null
      progress('frozen-test-recovered',s.task,'Replacement RED contract accepted after fresh live GREEN')
      return {recoveredGreen:verified}
    }
    if(d.classification==='test-defect'&&typeof host.recoverReviewedTests==='function'){
      // Explicitly selected pragmatic recovery. Preserve historical RED
      // evidence; never claim isolated replay or negative-control qualification.
      recovery?.classifyGreenRepair(id,'testing')
      progress('frozen-test-recovery',s.task,'Scoped Testing repair followed by independent review and fresh GREEN')
      const ticket=recovery?.reserve({taskId:id,kind:'repair',role:'testing',stage:'frozen-test-recovery',signature:s.lastGreenFailure?.recoverySignature??'reviewed test repair'})
      let repaired
      try{
        repaired=await host.recoverReviewedTests(s,g,evidence,reviewed,(role,extra,schema)=>child(role,s,extra,schema),recovery?.operationSignal(id,signal)??signal)
      }finally{if(ticket)recovery.settle(ticket,null,repaired?.green?.status??'failed')}
      check()
      if(repaired?.green?.status!=='pass'||!repaired.red?.reviewedTestRepair||repaired.red.reviewedTestRepair.redReplayed!==false||!host.checkTdd(s,repaired.red))throw Error('Reviewed test repair did not establish a fresh frozen GREEN contract')
      s.red=freeze(repaired.red);s.greenPassed=true;s.lastGreenFailure=null
      recovery?.finishGreenAttempt(id,true)
      progress('frozen-test-recovered',s.task,'Reviewed test repair accepted; fresh GREEN; original RED retained as historical evidence')
      return {recoveredGreen:repaired.green}
    }
    if(d.classification==='test-defect'&&host.prepareFrozenTestProposal){
      progress('frozen-test-proposal',s.task,'Preparing one isolated source proposal; no live test writes')
      const proposed=await host.prepareFrozenTestProposal(s,g,evidence,reviewed,(extra,schema)=>child('testing',s,extra,schema),signal)
      check()
      if(!host.checkTdd(s,s.red))throw Error('frozen tests changed during proposal')
      if(proposed?.status!=='unverified-proposal'||typeof proposed.directory!=='string'||!proposed.directory||typeof proposed.proposalId!=='string')throw Error('frozen test proposal was not persisted')
      s.lastGreenFailure={...s.lastGreenFailure,testRepairProposal:{status:proposed.status,proposalId:proposed.proposalId,directory:proposed.directory,path:proposed.path}}
      throw Error('GREEN test-defect: unverified repair proposal saved at '+proposed.directory+'; isolated replay/publication not qualified; trusted GREEN: '+g.reason+'; independent interpretation: '+d.detail)
    }
    if(d.classification!=='production-defect'){
      // Frozen tests must remain immutable until a qualified isolated
      // replay/transaction adapter is available. Do not downgrade a defect
      // report to an ordinary Coding repair.
      throw Error('GREEN '+d.classification+': '+(d.classification==='test-defect'?'controlled test repair unavailable (isolated replay not qualified); ':'')+'trusted GREEN: '+g.reason+'; independent interpretation: '+d.detail+(s.red?.checkpoint?.reason?'; checkpoint: '+s.red.checkpoint.reason:''))
    }
    recovery?.classifyGreenRepair(id,'coding')
    return 'Trusted GREEN: '+g.reason+'; independent production-defect interpretation: '+d.detail
  }
  const verify=async(s,initialGate=undefined,advisorySnapshot=undefined)=>{
    progress('verification',s.task)
    const evaluate=async(initial=false)=>{
      const gate=initial?(initialGate??await book.evaluateInitial(s)):await book.evaluate(s)
      check()
      progress('gate',s.task,gate.status+(gate.details.length?': '+JSON.stringify(gate.details):''))
      return gate
    }
    // A snapshot from the immediately preceding trusted GREEN is advisory
    // only: use it to identify missing work without two additional scans.
    // No provisional verdict may authorize acceptance or a repair.
    let gate
    if(!initialGate&&advisorySnapshot?.available&&advisorySnapshot.tree&&host.check){
      await book.drain()
      const provisional=await book.evaluateAt(s,advisorySnapshot)
      if(provisional.status==='blocked'&&provisional.details.length&&provisional.details.every(d=>d.recheck||d.reason==='missing or stale independent semantic review'))gate=provisional
    }
    const advisory=!!gate
    if(!gate)gate=await evaluate(true)
    if(gate.status==='pass')return gate
    // Deterministic work is executed by the trusted host only when missing or stale.
    // Fresh failed evidence is not retried until Coding repairs it.
    if(host.check){
      const checks=s.task.criteria.filter(c=>gate.details.some(d=>d.id===c.id&&d.recheck))
      // A failed build can prevent tests from running at all. Repair it first.
      if(gate.details.some(d=>d.reason==='actual check failed'&&s.task.criteria.some(c=>c.id===d.id&&c.kind==='build')))return {...gate,status:'fail'}
      let lastCheckSnapshot
      for(const c of checks.sort((a,b)=>Number(b.kind==='build')-Number(a.kind==='build'))){
        check()
        const result=await host.check(s,c,signal)
        check()
        if(s.red&&c.kind==='test'&&result?.failure){
          rememberGreen(s,result)
          if(host.independentGreenDiagnosis&&result.outcome==='fail'){
            const diagnosed=await diagnose(s,{status:'fail',run:result,failure:result.failure,reason:result.reason})
            if(diagnosed?.recoveredGreen)return verify(s,undefined,diagnosed.recoveredGreen.run.fingerprint)
          }
          if(repeatedGreen(s))throw Error('repeated GREEN failure after repair: '+result.reason)
        }
        if(c.kind==='build'&&result?.outcome==='fail'){
          gate=await evaluate()
          return {...gate,status:'fail'}
        }
        if(result?.outcome==='unverified')return evaluate()
        if(c.kind==='test'&&result?.outcome==='pass')host.recoveryPolicy?.finishGreenAttempt(s.task.id,true)
        lastCheckSnapshot=result?.outcome==='pass'?result.fingerprint:undefined
      }
      if(checks.length){
        // Use the last trusted check only for scheduling a read-only semantic
        // role. It cannot authorize a pass, failure or skip of the final gate.
        let pendingReview
        if(lastCheckSnapshot?.available&&lastCheckSnapshot.tree){
          await book.drain()
          const candidate=await book.evaluateAt(s,lastCheckSnapshot)
          if(candidate.status==='blocked'&&candidate.details.length&&candidate.details.every(d=>s.task.criteria.some(c=>c.id===d.id&&c.kind==='review')&&d.reason==='missing or stale independent semantic review'))pendingReview=candidate
        }
        gate=pendingReview??await evaluate()
      }
      if(gate.status==='pass'||gate.status==='fail')return gate
      if(!s.task.criteria.some(c=>c.kind==='review'))return advisory&&!checks.length?evaluate():gate
    }
    const criteria=s.task.criteria.filter(c=>c.kind==='review')
    if(!criteria.length)return advisory?evaluate():gate
    const semanticTask={...s.task,criteria}
    const semanticIds=criteria.map(c=>c.id)
    const prompt={task:semanticTask,expectedCriterionIds:semanticIds,missing:gate.details.filter(d=>semanticIds.includes(d.id)),...(host.apiAdvisories?{apiAdvisories:host.apiAdvisories(s)}:{})}
    let correction
    for(let attempt=0;attempt<2;attempt++){
      const result=await child('verification',s,{...prompt,...(correction?{mode:'semantic-correction',correction}: {mode:'semantic'})},verificationSchema)
      if(host.compactReviews&&result.structured.verdict==='blocked'){
        settleReview(result,'blocked',result.structured.detail)
        throw Error('Independent semantic review blocked: '+result.structured.detail)
      }
      const invalid=semanticVerdictError(semanticTask,result.structured,result.observedPaths)
      if(invalid){
        settleReview(result,'rejected',invalid)
        if(attempt)throw Error(invalid)
        correction={reason:invalid,instruction:'Return exactly the expected semantic IDs once each. Independently read every cited file again; do not return build/test/file verdicts or invent observations.'}
        progress('semantic-correction',s.task,invalid)
        continue
      }
      book.recordSemantic(s,result.structured,result.observedPaths,result.fingerprint,result.producer)
      // Rework/blocked are also independently grounded, never trust an
      // inconsistent aggregate or an unverified semantic snapshot.
      const validated=await evaluate()
      settleReview(result,validated.status==='blocked'?'rejected':result.structured.verdict,validated.status==='blocked'?'Semantic evidence not accepted: '+JSON.stringify(validated.details??validated.reasons??[]).slice(0,2500):result.structured.detail)
      if(result.structured.verdict==='blocked')return {...validated,status:'blocked'}
      if(result.structured.verdict==='rework'&&!validated.uncertain&&validated.status==='fail')return {...validated,status:'fail'}
      return validated
    }
    throw Error('semantic verdict contract: correction limit reached')
  }
  const execute=async(s,reason)=>{
    activeState=s
    while(s.attempts<maxAttempts){
      check();s.attempts++
      host.recoveryPolicy?.retryUnverifiedGreenRepair(s.task.id)
      let greenSnapshot
      book.beginAttempt(s)
      if(s.attempts>1)progress('repair-attempt',s.task,String(s.attempts))
      if(s.task.tdd&&!s.red){
        const scaffoldPaths=host.scaffoldPaths?.(s)??[]
        const apiRequirements=s.task.criteria.filter(c=>['review','file'].includes(c.kind)&&scaffoldPaths.includes(c.target))
        if(scaffoldPaths.length){
          await host.beginScaffold?.(s,scaffoldPaths)
          let scaffoldRepair='Create only compile-ready project/API stubs and explicitly assigned approved controls. Build/test criteria describe future behavior, not scaffold completion. Do not implement behavior or create tests. Run the controlled production build and fix compilation errors before returning; do not satisfy final behavior criteria now.'
          let writable=scaffoldPaths,accessRepair=false
          for(let attempt=0;attempt<2;attempt++){
            const beforeRepair=attempt>0?(host.scaffoldRepairDigest?.(s,writable)??host.codingInputDigest?.(s)):undefined
            const friendsBefore=accessRepair?host.friendGrantDigest?.(s):undefined
            const scaffold=await child('coding',s,{task:scaffoldTask(s.task,writable),apiRequirements,mode:'scaffold',scaffoldRepair:attempt>0,writablePaths:writable,repair:scaffoldRepair},resultSchema)
            if(scaffold.structured.verdict!=='pass')throw Error(s.lastScaffoldFailure?'Scaffold check '+s.lastScaffoldFailure.classifier+': '+s.lastScaffoldFailure.summary:'TDD scaffold failed: '+scaffold.structured.detail)
            if(friendsBefore!==undefined&&host.friendGrantDigest(s)!==friendsBefore)throw Error('scaffold API repair changed friend-assembly declarations')
            if(beforeRepair!==undefined&&beforeRepair===(host.scaffoldRepairDigest?.(s,writable)??host.codingInputDigest?.(s)))throw Error('scaffold compilation repair made no changes; compilation not repeated; '+scaffoldRepair)
            progress('scaffold-build',s.task)
            const built=await host.scaffoldCheck?.(s,scaffoldPaths,signal)
            if(!built||built.outcome==='pass'){
              const issues=[...(host.scaffoldApiIssues?.(s)??[]),...(host.scaffoldStubIssues?.(s,scaffoldPaths)??[])]
              if(!issues.length){await host.commitScaffold?.(s);break}
              progress('scaffold-api-validation',s.task,JSON.stringify(issues))
              const paths=[...new Set(issues.map(i=>i.path))]
              if(attempt!==0||issues.some(i=>!i.repairable)||paths.some(p=>!scaffoldPaths.includes(p)||!/\.cs$/i.test(p)))throw Error('inaccessible scaffold test API: '+JSON.stringify(issues))
              writable=paths;accessRepair=true
              scaffoldRepair='Repair only the proven accessibility, explicit API signature/modifier or default-success scaffold stub defects in these assigned scaffold files. For an explicitly identified new placeholder replace its body with throw new System.NotImplementedException(); preserve Main delegation. Keep the frozen API contract, no new files or friend grants, no implementation, no test edits. '+JSON.stringify(issues)
              continue
            }
            if(attempt!==0||!built.compileErrors?.length)throw Error('TDD scaffold build failed: '+built.summary)
            writable=[...new Set(built.compileErrors.map(e=>e.path))]
            if(!writable.length||writable.some(p=>!scaffoldPaths.includes(p)||!/\.cs$/i.test(p)))throw Error('TDD scaffold build failed: unlocated or out-of-scope compilation repair; '+built.summary)
            scaffoldRepair='Fix only the reported C# compilation defects in these exact assigned source files; keep requested behavior unimplemented. CS5001 with related CS0028 means restore a legal static Main and keep injected I/O in a separate testable method. Do not change project files or invent API requirements. '+JSON.stringify(built.compileErrors)
          }
        }
        const recoverMissingScaffold=async(base,route)=>{
          if(s.missingScaffoldRecoveryUsed||!host.repairMissingScaffold||!route?.paths?.length)throw Error('Missing production scaffold repair not eligible: '+(route?.reason??'no trusted route'))
          s.missingScaffoldRecoveryUsed=true
          progress('scaffold-repair',s.task,route.reason)
          const repaired=await host.repairMissingScaffold(s,base,route,async()=>{
            const result=await child('coding',s,{task:scaffoldTask(s.task,route.paths),mode:'scaffold',scaffoldRepair:true,writablePaths:route.paths,repair:'Create ONLY the confirmed missing planned public type declarations and behavior-free NotImplementedException stubs. Preserve existing code, tests and API contracts. Do not register/implement requested behavior yet. '+JSON.stringify(route.errors??[])},resultSchema)
            if(result.structured.verdict!=='pass')throw Error('Missing production scaffold repair failed: '+result.structured.detail)
          },signal)
          s.pendingScaffoldRepair=undefined
          const next=base.comparable?repaired:await host.baseline(s,signal)
          if(s.registrationRequired)s.registrationBaseline=next
          return next
        }
        let initialTesting=null,baseline
        if(s.architecturePending&&host.autoRegisterTesting){
          const automatic=await host.autoRegisterTesting(s,signal)
          if(automatic)baseline=s.registrationBaseline
        }
        if(s.architecturePending){
          // Testing registers its execution scope and obtains a host baseline
          // inside the same activation, before any test mutation.
          initialTesting=await child('testing',s,{...taskPrompt(s),mode:'RED',registerTesting:true},testingSchema)
          baseline=s.registrationBaseline
          if(s.architecturePending||!baseline)throw Error('Testing did not register a qualified execution contract: '+initialTesting.structured.detail)
          const baselineRoute=!baseline.comparable?host.missingScaffoldRoute?.(s,baseline.compileErrors):null
          const missingRoute=s.pendingScaffoldRepair??(baselineRoute?{...baselineRoute,errors:baseline.compileErrors}:null)
          if(s.testingScopeExpanded)s.expandedBaselineConsumed=true
          if(missingRoute){baseline=await recoverMissingScaffold(baseline,missingRoute);initialTesting=null}
          if(baseline.comparable&&initialTesting&&initialTesting.structured.verdict!=='pass')throw Error('Testing did not prepare RED: '+initialTesting.structured.detail)
          if(initialTesting&&baseline.comparable&&host.rebaselineExtensionRecovery){baseline=await host.rebaselineExtensionRecovery(s,baseline,signal);s.registrationBaseline=baseline}
          if(!baseline.comparable)initialTesting=null // existing baseline repair route below
        }else if(!baseline){
          progress('tdd-baseline',s.task)
          baseline=await host.baseline(s,signal)
        }
        if(!baseline.comparable&&s.autoTestingScope){
          const route=host.missingScaffoldRoute?.(s,baseline.compileErrors)
          if(route)baseline=await recoverMissingScaffold(baseline,{...route,errors:baseline.compileErrors})
        }
        let contractCorrectionUsed=false,qualityRepairCount=0,lastQuality=null,outcomeRepairUsed=false,scaffoldRecoveryUsed=false,lastCompileOwner=null,expectedAfterScaffold,requiredInventory=[],requiredExpected=[],coverageRepairUsed=false,coverageCheckedDigest,selectorCorrectionUsed=false,requiredCaseInventory=[]
        if(initialTesting)expectedAfterScaffold=initialTesting.structured.expectedFailures
        let compileRepairs=0,pendingCompileRepair
        const compileHistory=createCompileRepairHistory()
        const registerCompile=errors=>{
          if(compileRepairs>=3)throw Error('RED compilation repair limit reached: '+JSON.stringify(compactCompileDiagnostics(errors)).slice(0,3000))
          compileHistory.observe(errors,host.testSourceDigest?.(s))
          compileRepairs++
        }
        const compileRepairPayload=(errors,routeReason)=>{
          const exactEdits=host.compileRepairSuggestions?.(s,errors)??[]
          const exactEditsComplete=errors.length>0&&errors.every(e=>e.code==='CS0182'&&exactEdits.some(edit=>edit.path===e.path&&e.line>=edit.firstLine&&e.line<=edit.lastLine))
          return {errors:compactCompileDiagnostics(errors),totalDiagnostics:errors.length,attempt:compileRepairs,routeReason,previousRejectedDiagnostics:compileHistory.previous(),strategyHints:compilerRepairGuidance(errors,plannedFramework(s.task)),exactEdits,exactEditsComplete,instruction:'Fix all occurrences of each observed compiler error in the listed files, not just sample locations. Read affected source and confirm framework and overloads. Apply supplied exactEdits when the before excerpt matches current source; do not substitute invented APIs. They are bounded source-derived candidates, not proof of success. When exactEditsComplete is true, apply only these edits, preserving every other byte where possible. Previous rejected diagnostics are real compiler observations; do not reintroduce them. Treat strategy hints as applicable only to matching source. Preserve every test case, exact data, identities and assertion intentions. Use framework-supported runtime case sources when attribute argument types are invalid. Do not change production or project controls or bypass accessibility. Host compiler verification alone establishes success.'}
        }
        const preserveInventory=rows=>{const counts=new Map();for(const name of requiredInventory)counts.set(name,(counts.get(name)??0)+1);const next=new Map();for(const r of rows)next.set(r.name,(next.get(r.name)??0)+1);for(const [name,n] of next)counts.set(name,Math.max(n,counts.get(name)??0));requiredInventory=[...counts].flatMap(([name,n])=>Array(n).fill(name))}
        const selectorKey=e=>JSON.stringify([e.name,e.caseCount??null])
        const preserveExpected=rows=>{if(Array.isArray(rows))requiredExpected=[...new Set([...requiredExpected,...rows.filter(e=>e&&typeof e.name==='string'&&e.name.trim()).map(selectorKey)])]}
        const repairTests=async extra=>{
          const paths=(extra.compileRepair?.errors??extra.qualityIssues)?.map(e=>e.path)
          const repair=()=>child('testing',s,{...taskPrompt(s),mode:'RED-repair',...extra},testingSchema)
          const before=extra.qualityIssues?host.testSourceDigest?.(s):undefined
          const result=await (host.repairTests?host.repairTests(s,repair,signal,paths?[...new Set(paths)]:undefined):repair())
          if(extra.qualityIssues&&result.structured.verdict==='pass'&&before!==undefined&&before===host.testSourceDigest?.(s))throw Error('RED test quality failed: repair made no source changes; tests not repeated')
          return result
        }
        // Do not confuse a broken existing test project with a new project.
        // Restore compilation in assigned test sources, then get real baseline evidence.
        while(!baseline.comparable&&baseline.compileErrors?.length&&baseline.compileRoute?.owner==='testing'){
          registerCompile(baseline.compileErrors)
          progress('baseline-compile-repair',s.task,baseline.reason)
          const before=host.testSourceDigest?.(s)
          const repaired=await repairTests({baselineCompileRepair:true,compileRepair:compileRepairPayload(baseline.compileErrors,baseline.compileRoute.reason),expectedFailures:[],baselineFailures:[]})
          if(repaired.structured.verdict!=='pass'||before!==undefined&&before===host.testSourceDigest?.(s))throw Error('TDD baseline compilation repair failed or made no changes: '+baseline.reason)
          progress('tdd-baseline',s.task)
          baseline=await host.baseline(s,signal)
          if(s.registrationRequired)s.registrationBaseline=baseline
          check()
          host.recordCompileRepairOutcome?.(s,repaired,baseline.comparable?{status:'pass',detail:'Baseline compiler and test execution verified'}:{status:'rework',detail:baseline.reason??'Baseline not verified'})
        }
        if(!baseline.comparable)throw Error('TDD baseline unavailable'+(baseline.reason?': '+baseline.reason:''))
        compileHistory.reset()
        // A moved line is not a new defect. Permit one further repair only
        // if the earlier findings made measurable progress and new findings
        // remain. Bound the whole pre-RED loop independently.
        const qualityCounts=issues=>{const counts=new Map();for(const q of issues){const k=JSON.stringify([q.path,q.scope??'',q.kind]);counts.set(k,(counts.get(k)??0)+1)}return counts}
        const registerQuality=issues=>{
          const next=qualityCounts(issues)
          if(qualityRepairCount>=2)throw Error('RED test quality failed: correction limit; '+JSON.stringify(issues.slice(0,8)))
          if(lastQuality){
            const persistent=[...next].reduce((n,[k,v])=>n+Math.min(v,lastQuality.get(k)??0),0)
            const previous=[...lastQuality.values()].reduce((a,b)=>a+b,0)
            if(persistent>=previous)throw Error('RED test quality failed: previous findings persist; '+JSON.stringify(issues.slice(0,8)))
          }
          qualityRepairCount++;lastQuality=next
        }
        const initialQuality=host.testQuality?.(s)??[]
        // Existing unfinished tests can be repaired directly, without an extra
        // authoring agent or blindly reusing the old failing contract.
        if(!initialTesting&&!s.autoTestingScope&&initialQuality.length&&baseline.recoveryFailures?.length){
          registerQuality(initialQuality)
          progress('red-test-quality-repair',s.task,JSON.stringify(initialQuality.slice(0,8)))
          const repaired=await repairTests({qualityIssues:initialQuality,expectedFailures:baseline.recoveryFailures,baselineFailures:baseline.failures,recoveryFailures:baseline.recoveryFailures})
          if(repaired.structured.verdict!=='pass')throw Error('RED test quality failed: '+repaired.structured.detail)
          if(host.rebaselineAfterQualityRepair)baseline=await host.rebaselineAfterQualityRepair(s,baseline,signal)
          expectedAfterScaffold=repaired.structured.expectedFailures
        }
        for(let attempt=0;attempt<10;attempt++){
          check()
          let expected=expectedAfterScaffold
          expectedAfterScaffold=undefined
          if(!expected){
            const tested=await child('testing',s,{...taskPrompt(s),mode:'RED',baseline:{comparable:baseline.comparable,newProject:baseline.newProject===true,failures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]},baselineFailureRows:baseline.baselineFailureRows,},testingSchema)
            if(s.pendingScaffoldRepair){baseline=await recoverMissingScaffold(s.registrationBaseline??baseline,s.pendingScaffoldRepair);continue}
            if(tested.structured.verdict!=='pass')throw Error('Testing did not prepare RED: '+tested.structured.detail)
            if(s.testingScopeExpanded&&s.registrationBaseline&&s.registrationBaseline!==baseline&&!s.expandedBaselineConsumed){baseline=s.registrationBaseline;s.expandedBaselineConsumed=true}
            if(host.rebaselineExtensionRecovery){baseline=await host.rebaselineExtensionRecovery(s,baseline,signal);if(s.registrationRequired)s.registrationBaseline=baseline}
            expected=tested.structured.expectedFailures
          }
          const quality=host.testQuality?.(s)??[]
          if(quality.length){
            registerQuality(quality)
            preserveExpected(expected)
            progress('red-test-quality-repair',s.task,JSON.stringify(quality.slice(0,8)))
            const repaired=await repairTests({qualityIssues:quality,expectedFailures:expected,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]})
            if(repaired.structured.verdict!=='pass')throw Error('RED test quality failed: '+repaired.structured.detail)
            if(host.rebaselineAfterQualityRepair)baseline=await host.rebaselineAfterQualityRepair(s,baseline,signal)
            if(s.registrationRequired)s.registrationBaseline=baseline
            expectedAfterScaffold=repaired.structured.expectedFailures
            continue
          }
          let invalid=redExpectationError(expected,baseline.failures,baseline.recoveryFailures)
          if(invalid&&!contractCorrectionUsed){
            contractCorrectionUsed=true
            const corrected=await child('testing',s,{...taskPrompt(s),mode:'RED-contract',reason:invalid,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]},testingSchema)
            if(corrected.structured.verdict!=='pass')throw Error('invalid RED contract: '+corrected.structured.detail)
            expected=corrected.structured.expectedFailures
            invalid=redExpectationError(expected,baseline.failures,baseline.recoveryFailures)
          }
          if(invalid)throw Error('invalid RED contract: '+invalid)
          if(!requiredExpected.every(key=>expected.some(e=>selectorKey(e)===key)))throw Error('invalid RED contract: repair omitted an originally expected failing test')
          progress('red-verification',s.task)
          const red=await host.red(s,baseline,expected,signal)
          if(pendingCompileRepair){
            host.recordCompileRepairOutcome?.(s,pendingCompileRepair,red.valid?{status:'pass',detail:'RED compiler and test execution verified'}:{status:'rework',detail:red.reason??'RED not verified'})
            pendingCompileRepair=undefined
          }
          if(red.valid){
            if(requiredInventory.length&&(!Array.isArray(red.redResults)||!preservesTestInventory(red.redResults,requiredInventory)))throw Error('RED repair removed previously executed tests')
            if(requiredCaseInventory.length&&(!Array.isArray(red.redCaseInventory)||!preservesTestInventory(red.redCaseInventory,requiredCaseInventory)))throw Error('RED repair removed previously executed test identities')
            // Review only a runnable RED suite. Coding is still blocked until
            // coverage has been independently accepted and the suite frozen.
            if(host.qualityAdvisories&&s.task.testFiles.some(p=>/\.cs$/i.test(p))&&(!host.coverageReview?.(s)||typeof host.readReviewSource!=='function'||typeof host.checkTdd!=='function'))throw Error('advisory test quality requires independent source-grounded RED review')
            if(s.resumedTestReview?.transitions?.length&&(!host.coverageReview?.(s)||typeof host.readReviewSource!=='function'||!host.checkTdd))throw Error('Changed legacy RED expectations require independent source-grounded coverage review')
            if(host.coverageReview?.(s)){
              const digest=host.testSourceDigest?.(s),apiDigest=host.codingInputDigest?.(s)
              const reviewKey=digest!==undefined&&apiDigest!==undefined?JSON.stringify([digest,apiDigest,red.workspaceFingerprint??null,red.fingerprint??null,red.failureEvidence??null,red.semanticCompilation?.facts??null,s.resumedTestReview??null]):undefined
              if(reviewKey===undefined||reviewKey!==coverageCheckedDigest){
                const strict=typeof host.readReviewSource==='function',auditInventory=strict?coverageAuditInput(s.task,red):null
                if(strict&&!auditInventory)throw Error('RED test quality failed: incomplete test audit inventory')
                const payload={...taskPrompt(s),mode:'test-coverage',request,...(s.resumedTestReview?{resumedTestReview:s.resumedTestReview}:{}),...(host.reviewProductionPaths?{productionReviewPaths:host.reviewProductionPaths(s)}:{}),expectedFailures:expected.map(e=>({name:e.name,...(e.caseCount!==undefined?{caseCount:e.caseCount}:{})})),actualRedFailures:red.failureEvidence??red.redDiagnostic,...(host.qualityAdvisories?{testQualityAdvisories:host.qualityAdvisories(s)}:{}),...(red.semanticCompilation?.facts?{compilerFacts:red.semanticCompilation.facts}:{}),...(strict?{auditInventory}:{}) ,...(host.compactReviews?{executedCases:red.redResults??[],executedCaseInventory:red.redCaseInventory??[]}: {})}
                let reviewed,invalid,auditAttempts=0
                for(let audit=0;audit<(strict?2:1);audit++){
                  auditAttempts++
                  reviewed=await child('verification',s,{...payload,...(invalid?{reviewCorrection:invalid}:{})},strict?coverageAuditSchema:resultSchema)
                  if(strict){
                    if(book.lib.s.compareFingerprints(red.workspaceFingerprint,reviewed.fingerprint)!=='same'||!host.checkTdd?.(s,red))throw Error('independent test review evidence stale since RED')
                    invalid=host.compactReviews?compactReviewIssue('coverage',payload,reviewed.structured,reviewed.observedPaths):validateCoverageAudit(s.task,auditInventory,reviewed,host.readReviewSource)
                  }
                  if(invalid)settleReview(reviewed,'rejected',invalid)
                  if(!invalid)break
                }
                if(invalid){host.recordTestingAudit?.(s,{accepted:false,attempts:auditAttempts,verdict:'invalid'});throw Error('RED test quality failed: structured coverage audit rejected: '+invalid)}
                if(strict&&host.confirmReviewSnapshot&&!host.confirmReviewSnapshot(reviewed.fingerprint,s.task.id))throw Error('independent test review evidence stale after source binding')
                const required=s.task.testFiles.filter(p=>/\.cs$/i.test(p))
                if(host.independentGreenDiagnosis&&reviewed.structured.verdict==='pass'){
                  const production=host.reviewProductionPaths?.(s)??s.task.codingFiles.filter(p=>/\.cs$/i.test(p))
                  if(production.some(p=>!reviewed.observedPaths?.includes(p)))throw Error('independent test review did not inspect every assigned production C# source')
                  if(!red.failureEvidence?.groups?.length)throw Error('independent test review missing actual RED causes')
                  if(book.lib.s.compareFingerprints(red.workspaceFingerprint,reviewed.fingerprint)!=='same')throw Error('independent test review evidence stale since RED')
                }
                if(reviewed.structured.verdict==='pass'&&required.some(p=>!reviewed.observedPaths?.includes(p)))throw Error('test coverage review did not inspect every assigned test source')
                settleReview(reviewed,reviewed.structured.verdict,reviewed.structured.detail)
                host.recordTestingAudit?.(s,{accepted:reviewed.structured.verdict==='pass',attempts:auditAttempts,verdict:reviewed.structured.verdict})
                if(reviewed.structured.verdict!=='pass'){
                  if(coverageRepairUsed||reviewed.structured.verdict==='blocked')throw Error('RED test quality failed: independent coverage review: '+reviewed.structured.detail)
                  coverageRepairUsed=true
                  const requalifyChangedContract=!!baseline.resumeAuthorGuard&&!!s.resumedTestReview&&typeof host.correctedRedSelectors==='function'
                  if(!requalifyChangedContract)preserveExpected(expected)
                  if(Array.isArray(red.redResults))preserveInventory(red.redResults.map(name=>({name})))
                  if(Array.isArray(red.redCaseInventory))requiredCaseInventory=[...red.redCaseInventory]
                  const coverageDetail=strict&&!host.compactReviews?JSON.stringify({summary:reviewed.structured.detail,tests:reviewed.structured.tests.filter(t=>t.verdict!=='pass'),criteria:reviewed.structured.criteria.filter(c=>['gap','blocked'].includes(c.status))}):reviewed.structured.detail
                  progress('red-test-coverage-repair',s.task,coverageDetail)
                  const repaired=await repairTests({coverageIssues:coverageDetail,expectedFailures:expected,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]})
                  if(repaired.structured.verdict!=='pass'||digest!==undefined&&digest===host.testSourceDigest?.(s))throw Error('RED test quality failed: coverage repair made no valid changes')
                  if(host.rebaselineAfterQualityRepair)baseline=await host.rebaselineAfterQualityRepair(s,baseline,signal)
                  if(s.registrationRequired)s.registrationBaseline=baseline
                  expectedAfterScaffold=requalifyChangedContract?host.correctedRedSelectors(baseline,repaired.structured.expectedFailures):repaired.structured.expectedFailures
                  // All original executed identities remain mandatory; a
                  // reviewed correction can make a prior failed case pass.
                  continue
                }
                coverageCheckedDigest=reviewKey
              }
            }
            if(host.coverageReview?.(s)&&host.checkTdd&&!host.checkTdd(s,red))throw Error('RED inputs changed during coverage review')
            if(host.captureCheckpoint){
              const checkpoint=await host.captureCheckpoint(s,red,signal)
              check()
              if(host.checkTdd&&!host.checkTdd(s,red))throw Error('RED test contract changed during checkpoint')
              s.red={...red,checkpoint}
            }else s.red=red
            break
          }
          // Only real complete execution evidence can drive a correction.
          // Selector corrections are read-only. Outcome defects need scoped
          // test repair, never automatic acceptance of observed errors.
          if(red.repairKind==='selector'&&red.correction&&red.evidence&&!selectorCorrectionUsed){
            selectorCorrectionUsed=true
            progress('red-selector-correction',s.task,red.reason)
            const proposed=red.correction.expectedFailures
            const corrected=await child('testing',s,{...taskPrompt(s),mode:'RED-contract',selectorCorrection:true,reason:red.reason,expectedFailures:expected,proposedExpectedFailures:proposed,selectorReplacements:red.correction.replacements,observedRed:red.evidence,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]},testingSchema)
            const canonical=rows=>JSON.stringify(rows.map(e=>JSON.stringify([e.name,e.caseCount??null])).sort())
            const next=corrected.structured.expectedFailures
            if(corrected.structured.verdict!=='pass'||redExpectationError(next,baseline.failures,baseline.recoveryFailures)||canonical(next)!==canonical(proposed)||s.task.testFiles.filter(p=>/\.cs$/i.test(p)).some(p=>!corrected.observedPaths?.includes(p)))throw Error('invalid RED contract: selector correction must independently confirm all exact observed methods and counts in assigned sources; '+red.reason)
            const replaced=new Set(red.correction.replacements.map(r=>selectorKey(r.original)))
            requiredExpected=requiredExpected.filter(key=>!replaced.has(key))
            preserveExpected(next)
            preserveInventory(red.evidence.results)
            requiredCaseInventory=red.evidence.results.map(r=>JSON.stringify([r.source??null,r.storage??null,r.adapter??null,r.framework??null,r.method??null,r.name]))
            expectedAfterScaffold=next
            continue
          }
          if(red.repairKind==='test'&&red.evidence&&!outcomeRepairUsed&&!baseline.recoveryFailures?.length){
            outcomeRepairUsed=true
            preserveExpected(expected)
            progress('red-test-outcome-repair',s.task,red.reason)
            const beforeOutcomeRepair=host.testSourceDigest?.(s)
            const repaired=await repairTests({reason:red.reason,expectedFailures:expected,observedRed:red.evidence,baselineFailures:baseline.failures??[]})
            if(repaired.structured.verdict!=='pass')throw Error('RED test outcome mismatch: '+red.reason+'; '+repaired.structured.detail)
            if(beforeOutcomeRepair!==undefined&&beforeOutcomeRepair===host.testSourceDigest(s))throw Error('RED test outcome mismatch: repair made no source changes; tests not repeated; '+red.reason)
            const next=repaired.structured.expectedFailures
            if(redExpectationError(next,baseline.failures,baseline.recoveryFailures)||!expected.every(e=>next.some(n=>selectorKey(n)===selectorKey(e))))throw Error('invalid RED contract: test repair must preserve every expected failing test; '+red.reason)
            preserveInventory(red.evidence.results)
            expectedAfterScaffold=next
            continue
          }
          if(!red.compileErrors?.length||attempt===9)throw Error('invalid RED: '+red.reason)
          // A missing member in a test can be a missing scaffold API, not a bad assertion.
          // Only a genuinely new test project with source files scaffolded in this run
          // is eligible. Never rebase an existing regression baseline.
          const missingRoute=host.missingScaffoldRoute?.(s,red.compileErrors)
          if(missingRoute){baseline=await recoverMissingScaffold(baseline,{...missingRoute,errors:red.compileErrors});continue}
          if(red.compileRoute?.owner==='blocked')throw Error('inaccessible scaffold test API: '+red.compileRoute.reason+'; '+red.reason)
          const sourcePaths=scaffoldPaths.filter(p=>/\.cs$/i.test(p)&&red.compileRoute?.paths?.includes(p))
          const owner=red.compileRoute?.owner??'testing'
          if(lastCompileOwner&&lastCompileOwner!==owner)progress('red-compile-owner-change',s.task,lastCompileOwner+' -> '+owner+': '+(red.compileRoute?.reason??'located test diagnostic'))
          lastCompileOwner=owner
          if(!scaffoldRecoveryUsed&&baseline.newProject===true&&sourcePaths.length&&host.repairScaffold&&red.compileRoute?.owner==='coding'){
            scaffoldRecoveryUsed=true
            baseline=await host.repairScaffold(s,baseline,red,sourcePaths,async()=>{
              const repaired=await child('coding',s,{task:scaffoldTask(s.task,sourcePaths),apiRequirements,mode:'scaffold',scaffoldRepair:true,writablePaths:sourcePaths,repair:'Inspect the existing assigned test sources and scaffold. Resolve only verified missing or inaccessible planned production API declarations reported by the compiler and compileRoute. Do not change a frozen explicit access modifier, add friend grants, or expand write scope. If the tests refer to the wrong type/member, return blocked rather than creating an unrelated API. Add only compile-ready signatures and behavior-free stubs; preserve existing behavior, test intentions and all expected RED failures. Never edit tests or implement requested behavior. '+JSON.stringify({errors:red.compileErrors,route:red.compileRoute}),expectedFailures:expected},resultSchema)
              if(repaired.structured.verdict!=='pass')throw Error('TDD scaffold API repair failed: '+repaired.structured.detail)
            },signal)
            expectedAfterScaffold=expected
            continue
          }
          if(red.compileRoute?.owner==='coding')throw Error('invalid RED: '+red.reason+'; '+(red.compileRoute?.reason??'test compilation repair not authorized'))
          registerCompile(red.compileErrors)
          progress('red-compile-repair',s.task,red.reason)
          const compileRepair=compileRepairPayload(red.compileErrors,red.compileRoute?.reason??'Inspect test binding; missing production API is not established.')
          preserveExpected(expected)
          const beforeCompileRepair=host.testSourceDigest?.(s)
          const repaired=await repairTests({compileRepair,expectedFailures:expected,baselineFailures:baseline.failures??[],recoveryFailures:baseline.recoveryFailures??[]})
          if(repaired.structured.verdict!=='pass')throw Error('RED compilation repair failed: '+repaired.structured.detail+'; '+red.reason)
          if(beforeCompileRepair!==undefined&&beforeCompileRepair===host.testSourceDigest(s))throw Error('RED compilation repair made no changes; compilation not repeated; '+red.reason)
          pendingCompileRepair=repaired
          expectedAfterScaffold=repaired.structured.expectedFailures
        }
        if(!s.red?.valid)throw Error('invalid RED: pre-RED repair limit reached')
      }
      const priorFailure=s.lastGreenFailure??(s.red?.recovered&&s.red.redDiagnostic?{...s.red.redDiagnostic,source:'recovered-RED'}:null)
      const mode=reason||priorFailure||s.attempts>1?'repair':'implementation'
      const before=s.red&&host.codingInputDigest?host.codingInputDigest(s):undefined
      const coded=await child('coding',s,{...taskPrompt(s),mode,repair:reason,...(priorFailure?{repairEvidence:priorFailure}:{}),...(s.red?{redVerified:true}: {})},resultSchema)
      const unchanged=before!==undefined&&before===host.codingInputDigest(s)
      let recoveredGreen
      // A non-pass model verdict must not bypass trusted GREEN routing. In
      // particular, rework and no-change exits after a failed child test used
      // to permit another Coding activation without independent diagnosis.
      if(s.red&&host.independentGreenDiagnosis&&host.hasFailedCodingCheck?.(s)&&(unchanged||coded.structured.verdict!=='pass')){
        const g=await host.green(s,s.red,signal)
        check()
        if(g.status==='fail'){
          s.greenPassed=false;rememberGreen(s,g);const diagnosed=await diagnose(s,g)
          if(diagnosed?.recoveredGreen)recoveredGreen=diagnosed.recoveredGreen
          else{reason=diagnosed;if(repeatedGreen(s))throw Error('repeated GREEN failure after repair: '+g.reason);continue}
        }
        if(g.status==='blocked')throw Error(g.reason)
        if(g.status==='pass')host.recoveryPolicy?.finishGreenAttempt(s.task.id,true)
      }
      if(!recoveredGreen&&unchanged&&s.red&&!s.greenPassed){
        const diagnostic=s.lastGreenFailure??(s.red.redDiagnostic?{...s.red.redDiagnostic,source:s.red.recovered?'recovered-RED':'RED',reason:'previous trusted RED failed'}:null)
        if(diagnostic)s.lastGreenFailure=diagnostic
        progress('coding-no-change',s.task,'Coding did not change assigned production inputs; GREEN not rerun.')
        if((priorFailure&&!host.recoveryPolicy)||s.attempts>=maxAttempts||coded.structured.verdict==='blocked')throw Error('Coding made no changes; unchanged failing inputs; '+(diagnostic?.reason??reason??'verified RED still unresolved'))
        reason='Coding made no changes after verified RED. Implement the actual behavior; do not return scaffold completion.'
        continue
      }
      if(!recoveredGreen&&coded.structured.verdict==='rework'){reason=coded.structured.detail;continue}
      if(!recoveredGreen&&coded.structured.verdict!=='pass'){
        throw Error('Coding did not complete: '+coded.structured.detail)
      }
      if(!s.task.tdd&&(s.architecturePending||s.task.testFiles.length||s.task.criteria.some(c=>c.kind==='test'))){
        const tested=await child('testing',s,{...taskPrompt(s),mode:'test and assess coverage',...(s.architecturePending?{registerTesting:true}:{})},testingSchema)
        if(s.architecturePending)throw Error('Testing did not register a qualified execution contract: '+tested.structured.detail)
        if(tested.structured.verdict==='rework'){reason='Testing self-check: '+tested.structured.detail;continue}
        if(tested.structured.verdict!=='pass')throw Error('Testing did not accept test quality: '+tested.structured.detail)
      }
      const apiContradictions=host.apiContractIssues?.(s)??[]
      if(apiContradictions.length){
        reason='Explicit API contract mismatch: '+JSON.stringify(apiContradictions)
        progress('api-contract-repair',s.task,reason)
        continue
      }
      if(s.red){
        progress('green-verification',s.task)
        let g=recoveredGreen??await host.green(s,s.red,signal)
        if(g.status==='blocked'){rememberGreen(s,g);throw Error(g.reason)}
        if(g.status==='fail'){
          s.greenPassed=false;rememberGreen(s,g);const diagnosed=await diagnose(s,g)
          if(diagnosed?.recoveredGreen)g=diagnosed.recoveredGreen
          else{reason=diagnosed;if(repeatedGreen(s))throw Error('repeated GREEN failure after repair: '+g.reason);continue}
        }
        host.recoveryPolicy?.finishGreenAttempt(s.task.id,true)
        s.greenPassed=true;s.lastGreenFailure=null;greenSnapshot=g.run?.fingerprint
        if(!s.refactored){
          const paths=host.refactorPaths?.(s)??[]
          const trigger='mandatory post-GREEN assessment'
          if(!paths.length)progress('refactor-skipped',s.task,'No eligible existing production C# sources.')
          if(paths.length){
            if(!host.runRefactor)throw Error('trusted refactor guard unavailable')
            s.refactored=true;progress('refactor',s.task,trigger)
            let lastRefactor
            const activateRefactor=async(extra)=>{
              lastRefactor=await child('refactoring',s,{...taskPrompt(s),mode:'refactor',writablePaths:paths,refactorReason:trigger,redVerified:true,...extra},resultSchema)
              return lastRefactor
            }
            const recovery={
              verify:async()=>{
                s.greenPassed=false;book.beginAttempt(s)
                progress('refactor-verification',s.task)
                const verified=await host.green(s,s.red,signal)
                if(verified.status==='pass'){
                  const issues=host.apiContractIssues?.(s)??[]
                  if(issues.length)return {...verified,status:'fail',reason:'Refactor changed explicit API contract: '+JSON.stringify(issues)}
                }
                return verified
              },
              repair:async(evidence)=>{
                progress('refactor-repair',s.task,JSON.stringify(evidence))
                settleReview(lastRefactor,'rework','Post-refactor GREEN failed: '+evidence.reason)
                return activateRefactor({repairEvidence:evidence,repair:'Repair only the verified regression introduced by refactoring. Preserve frozen tests, API and behavior; no further cleanup.'})
              }
            }
            const refined=await host.runRefactor(s,s.red,paths,greenSnapshot,()=>activateRefactor({}),signal,recovery)
            check()
            if(refined.verifiedGreen){
              if(refined.verifiedGreen.status!=='pass')throw Error('refactor transaction returned unverified GREEN')
              s.greenPassed=true;s.lastGreenFailure=null;greenSnapshot=refined.verifiedGreen.run?.fingerprint
              if(refined.rolledBack){
                settleReview(lastRefactor,'rejected','Refactoring rolled back; original GREEN independently restored.')
                s.refactorOutcome='rolled-back';progress('refactor-rollback',s.task,'Restored checkpoint and verified GREEN again.')
              }else{settleReview(lastRefactor,'pass','Refactoring accepted after independent GREEN.');s.refactorOutcome='changed'}
            }else if(refined.result?.structured?.verdict!=='pass')throw Error('refactor blocked: '+String(refined.result?.structured?.detail??'no successful verdict'))
            else if(!refined.changed){
              settleReview(lastRefactor,'pass','No justified changes; current GREEN retained. '+String(refined.result.structured.detail??''))
              s.refactorOutcome='no-change';progress('refactor-no-change',s.task,'No assigned inputs changed; final gate still checks live evidence.')
            }else{
              // Invalidate all earlier receipts, including build/semantic checks.
              // Only post-refactor GREEN and subsequent verification can accept.
              s.greenPassed=false;book.beginAttempt(s)
              progress('refactor-verification',s.task)
              const after=await host.green(s,s.red,signal)
              if(after.status!=='pass'){rememberGreen(s,after);progress('refactor-verification',s.task);throw Error('refactor verification failed: '+after.reason)}
              s.greenPassed=true;s.lastGreenFailure=null;greenSnapshot=after.run?.fingerprint
              settleReview(lastRefactor,'pass','Refactoring accepted after independent GREEN.');s.refactorOutcome='changed'
            }
          }
        }
      }
      const gate=await verify(s,undefined,greenSnapshot)
      if(gate.status==='pass'){s.lastAcceptedSnapshot=gate.fingerprint;host.recoveryPolicy?.verified(s.task.id);progress('accepted',s.task);return}
      if(gate.status==='blocked')throw Error('unverified '+s.task.id+': '+JSON.stringify(gate.details))
      reason=JSON.stringify(gate.details);progress('repair',s.task,reason)
    }
    throw Error('repair limit reached for '+s.task.id+(s.lastGreenFailure?.reason?'; last trusted failure: '+s.lastGreenFailure.reason:reason?'; last diagnostic: '+String(reason).slice(0,1200):''))
  }
  try{
    check()
    assertEngineeringSchemas(host.assertSupportedJsonSchema)
    const resumed=await host.resumePlan?.()
    let plan=resumed
    if(!plan){
      // Never mutate a frozen/approved plan. Repair only tentative read-only output.
      // Exactly one bounded correction, using the same validator as draft submission.
      let correction
      const defects=new Set(),maxPlanCorrections=1
      for(let attempt=0;attempt<=maxPlanCorrections;attempt++){
        planningMetrics.activations++
        const planned=await child('planning',null,{request,...(correction?{correction}:{})},host.compactPlanning?planConfirmationSchema:planSchema)
        plan=undefined
        let origin='formal'
        try{
          planningMetrics.formalAttempts++
          const normalized=deduplicateIdenticalTasks(planned.structured,change=>progress('planning',null,'PLAN_IDENTICAL_TASK_REMOVED '+JSON.stringify(change)))
          const result=host.validateDraft?await host.validateDraft(normalized,planned.fingerprint):validateFormalPlan(normalized,{request,requireRequirements:!!host.requirementAudit,prepare:host.preparePlan??(x=>x)})
          if(!result.valid)throw planError(result.diagnostics)
          if(result.clarification){
            if(!host.planningDecision)throw Error('planning clarification unavailable')
            return {...await host.planningDecision(planned.structured,null,planned.fingerprint),planningMetrics}
          }
          plan=result.plan
          if(!host.validateDraft)await host.validate(plan)
          if(host.requirementAudit){
            origin='semantic'
            planningMetrics.auditAttempts++
            const audit=await child('verification',null,{mode:'plan-coverage',request,plan},host.compactPlanning?compactPlanReviewSchema:planCoverageSchema)
            try{
              plan=freeze(host.compactPlanning?acceptCompactPlanReview(plan,audit.structured):requirementTrace(request,plan,audit.structured))
              settleReview(audit,'pass','Independent plan review accepted')
            }catch(error){settleReview(audit,audit.structured.verdict==='rework'?'rework':audit.structured.verdict==='blocked'?'blocked':'rejected',String(error));throw error}
            progress('planning',null,'Requirement trace verified')
          }
        }catch(error){
          if(!(error instanceof PlanScopeError))throw error
          check()
          const diagnostics=error.diagnostics??[planningDiagnostic(error)],diagnostic=diagnostics[0]
          if(origin==='formal')planningMetrics.formalRejected++
          else planningMetrics.auditRejected++
          for(const row of diagnostics)planningMetrics.diagnosticCodes[row.code]=(planningMetrics.diagnosticCodes[row.code]??0)+1
          const defect=JSON.stringify(diagnostics)
          progress('planning',null,JSON.stringify({origin,diagnostics}).slice(0,12000))
          if(origin==='formal'&&host.validateDraft||attempt===maxPlanCorrections||defects.has(defect))throw error
          defects.add(defect);planningMetrics.corrections++
          correction={origin,reason:error.message.slice(0,4000),diagnostic,diagnostics,attempt:attempt+1,previousPlan:planned.authorDraft?.tasks??plan??planned.structured.tasks,instruction:'Repair only identified architecture/requirement defects and dependent fields. Keep valid scope and expectations. task-N means the Nth delivery task. Validate the corrected compact candidate; return only the new planId. Do not repeat discovery. Ask only genuinely unresolved questions.'}
          progress('planning',null,'PLAN_REPAIR '+JSON.stringify({origin,diagnostics}).slice(0,12000))
          continue
        }
        await host.acceptPlan?.(plan)
        acceptedPlan=plan
        const decision=await host.planningDecision?.(planned.structured,plan,planned.fingerprint)
        if(decision)return {...decision,planningMetrics}
        break
      }
    }else {
      // Approved plan is immutable. Revalidate its structural scope without
      // altering already-audited requirement identities or re-running the LLM.
      if(host.validateDraft){const validated=await host.validateDraft({tasks:plan});if(!validated.valid)throw planError(validated.diagnostics);if(JSON.stringify(validated.plan)!==JSON.stringify(plan))throw Error('approved plan validation would change the frozen contract; obtain a new approval')}
      else await host.validate(plan)
      await host.acceptPlan?.(plan);acceptedPlan=plan
    }
    host.planReady?.(plan)
    let states
    if(host.beginArchitectureExecution&&plan.every(t=>t.architectureOnly===true)){
      const architecture=plan
      const provisional=await host.beginArchitectureExecution(architecture)
      if(host.preflightPlan){progress('sandbox-plan-preflight',null);await host.preflightPlan(provisional);check()}
      states=provisional.map((t,i)=>{
        const state=book.add(t,runId,sessionId,basis)
        if(needsTestPreparation(architecture[i])){state.architecturePending=architecture[i];state.registrationRequired=true}
        return state
      })
    }else{
      if(host.preflightPlan){progress('sandbox-plan-preflight',null);await host.preflightPlan(plan);check()}
      states=plan.map(t=>book.add(t,runId,sessionId,basis))
    }
    for(const s of states)await execute(s,'')
    if(states.some(s=>s.architecturePending))throw Error('unqualified Testing contract cannot enter final verification')
    plan=freeze(states.map(s=>s.task));acceptedPlan=plan
    for(let round=0;round<=maxAttempts*states.length;round++){
      check();progress('final-verification',null)
      for(const s of states)if(s.red&&host.checkTdd&&!host.checkTdd(s,s.red))throw Error('frozen TDD inputs changed: '+s.task.id)
      // Fast path: all tasks already have fresh independent acceptance evidence.
      // If any task needs work, refresh each affected task and recheck the whole
      // group afterward. Never retain a pass across a check or repair.
      let repaired=false,refreshed=false
      const initial=states.length>1?await book.evaluateMany(states):null
      for(let i=0;i<states.length;i++){
        const s=states[i]
        activeState=s
        if(initial&&!refreshed&&initial[i].status==='pass')continue
        // This is only scheduling the read-only final reviewer. A prior task
        // pass cannot authorize completion; the fresh post-review gate below
        // always verifies every receipt against current inputs.
        if(round===0&&states.length===1&&s.lastAcceptedSnapshot?.available&&s.lastAcceptedSnapshot.tree){
          await book.drain()
          const advisory=await book.evaluateAt(s,s.lastAcceptedSnapshot)
          if(advisory.status==='pass')continue
        }
        const gate=await verify(s,initial&&!refreshed?initial[i]:undefined)
        refreshed=true
        if(gate.status==='blocked')throw Error('final verification unavailable for '+s.task.id+(s.lastGreenFailure?.reason?'; last trusted failure: '+s.lastGreenFailure.reason:''))
        if(gate.status==='fail'){await execute(s,JSON.stringify(gate.details));repaired=true;break}
      }
      if(repaired)continue
      if(initial&&refreshed){
        const refreshedGates=await book.evaluateMany(states)
        const invalid=refreshedGates.flatMap((g,i)=>g.status==='pass'?[]:[{taskId:states[i].task.id,status:g.status,details:g.details}])
        if(invalid.length)throw Error('final verification evidence changed during refresh: '+JSON.stringify(invalid).slice(0,4000))
      }
      const reviewed=await child('reviewing',null,{request,plan,attempts:states.map(s=>({taskId:s.task.id,attempts:s.attempts})),changes:await host.changes(),...(host.apiAdvisories?{apiAdvisories:states.flatMap(s=>host.apiAdvisories(s))}:{})},reviewSchema)
      const r=reviewed.structured
      progress('review-outcome',null,r.verdict)
      if(r.verdict==='pass'&&Array.isArray(r.issues)&&!r.issues.length){
        if(!reviewed.fingerprint?.available||!reviewed.fingerprint.tree)throw Error('review snapshot stale')
        const gates=await book.evaluateMany(states,reviewed.fingerprint)
        if(gates.some(g=>g.status!=='pass'))throw Error('evidence changed after review: '+JSON.stringify(gates.flatMap(g=>g.details)))
        check()
        settleReview(reviewed,'pass',r.detail)
        progress('completed',null);return {status:'completed',planningMetrics,plan:acceptedPlan,tasks:states.map(s=>({id:s.task.id,attempts:s.attempts,tdd:s.task.tdd,redVerified:s.task.tdd?!!s.red?.valid:null,currentRedVerified:s.task.tdd?!!s.red?.valid&&!s.red?.reviewedTestRepair:null,...(s.refactorOutcome?{refactoring:s.refactorOutcome}:{}),...(s.red?.reviewedTestRepair?{reviewedTestRepair:{paths:s.red.reviewedTestRepair.paths,redReplayed:false,negativeControlsExecuted:false,verification:'pass'}}:{}),verification:'pass',review:'pass'}))}
      }
      if(r.verdict!=='rework'||!Array.isArray(r.issues)||!r.issues.length){settleReview(reviewed,r.verdict==='blocked'?'blocked':'rejected',r.detail);throw Error('review blocked: '+r.detail)}
      const affected=new Map()
      for(const issue of r.issues){const s=book.tasks.get(issue.taskId);if(!s||typeof issue.detail!=='string'||!issue.detail.trim())throw Error('invalid review finding');affected.set(s,(affected.get(s)??'')+'\n'+issue.detail)}
      settleReview(reviewed,'rework',r.detail)
      // Repair in approved delivery order, not in the reviewer's arbitrary order.
      // The next round refreshes the whole group, including earlier dependencies.
      for(const s of states)if(affected.has(s))await execute(s,affected.get(s))
    }
    throw Error('final review repair limit reached')
  }catch(error){
    const status=signal.aborted?'cancelled':'blocked',failedStage=stage
    let rollback
    if(activeState&&host.rollbackScaffold)try{rollback=await host.rollbackScaffold(activeState)}catch(restoreError){rollback={status:'unavailable',reason:String(restoreError)}}
    const scaffoldFailure=activeState?.lastScaffoldFailure
    const reason=scaffoldFailure&&!/^Error: Scaffold check /.test(String(error))?'Scaffold check '+scaffoldFailure.classifier+': '+scaffoldFailure.summary+'; handoff: '+String(error):String(error)
    if(activeState)host.recoveryPolicy?.endGreen(activeState.task.id,signal.aborted?'CANCELLED':error?.code==='BUDGET_EXHAUSTED'?'BUDGET_EXHAUSTED':'INFRASTRUCTURE_FAILURE',String(error))
    progress(status,null,reason)
    return {status,failedStage,reason,planningMetrics,...(rollback?{rollback}:{}),...(error instanceof PlanScopeError?{planningDiagnostic:planningDiagnostic(error),...(error.diagnostics?{planningDiagnostics:error.diagnostics}:{})}:{}),...(activeState?.lastGreenFailure||activeState?.lastTestingFailure||scaffoldFailure?{lastFailure:activeState.lastGreenFailure??activeState.lastTestingFailure??scaffoldFailure}:{}),...(acceptedPlan?{plan:acceptedPlan}: {})}
  }
}

export { freeze, validatePlan, planSchema, resultSchema, verificationSchema, testingSchema, reviewSchema, EvidenceBook, runEngineering }
