import {freeze} from '../planning/plan-validator.ts'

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
export class EvidenceBook {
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

