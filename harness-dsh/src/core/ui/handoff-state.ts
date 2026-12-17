import {diagnosticText,diagnosticEvent,terminalDiagnostic} from './handoff-diagnostics.ts'

// Host-derived activation purpose; permission roles remain unchanged.
export function handoffStage(role,extra={}){
  const mode=extra.mode
  if(role==='planning')return extra.correction?'plan-correction':'planning'
  if(role==='refactoring')return extra.repairEvidence?'refactor-repair':'refactor'
  if(role==='coding')return mode==='scaffold'?(extra.scaffoldRepair?'scaffold-repair':'scaffold'):mode==='repair'?'coding-repair':'implementation'
  if(role==='testing'){
    if(mode==='GREEN-test-repair')return 'green-test-repair'
    if(mode==='RED-repair')return extra.compileRepair?(extra.baselineCompileRepair?'baseline-compile-repair':'red-compile-repair'):extra.coverageIssues?'coverage-repair':extra.qualityIssues?'quality-repair':extra.observedRed?'red-outcome-repair':'red-repair'
    return mode==='RED-contract'?(extra.selectorCorrection?'red-selector-correction':'red-contract'):mode==='RED'?'test-authoring':'test-assessment'
  }
  if(role==='verification')return mode==='test-repair-review'?'test-repair-review':mode==='plan-coverage'?'plan-coverage-review':mode==='green-diagnosis'?(extra.reviewCorrection?'green-diagnosis-correction':'green-diagnosis'):mode==='test-coverage'?(extra.reviewCorrection?'coverage-review-correction':'coverage-review'):mode==='semantic-correction'?'verification-correction':'verification'
  return role
}

// Passive, bounded host facts. No model calls, workspace writes or task authority.
export function createHandoffJournal({maxRuns=8,maxSteps=256,maxDiagnostics=60,clock=Date.now}={}){
  const runs=new Map(),stageCounts=new WeakMap(),streamUsage=new WeakMap(),listeners=new Set()
  let revision=0
  const text=(v,n=4000)=>diagnosticText(v,n)
  const publish=()=>{revision++;for(const listener of [...listeners])try{listener()}catch{/* UI observers never affect Host acceptance */}}
  const changed=r=>{r.updatedAt=clock();r.revision++;publish()}
  // A provider can report cumulative usage more than once per response.
  // Until it does, show a labeled character-based estimate, never a budget.
  const validCount=n=>Number.isSafeInteger(n)&&n>=0
  const estimate=chars=>Math.ceil(chars/4)
  const output=u=>({outputTokens:u.completed+(u.reported??0)+estimate(u.chars),estimated:u.estimated||u.chars>0})
  const contextUsage=u=>{
    const base=u.context
    if(!base)return undefined
    const tokens=validCount(base.tokens)?base.tokens+(u.contextOpen?(u.reported??0)+estimate(u.chars):0):undefined
    const contextWindow=base.contextWindow
    if(tokens===undefined&&contextWindow===undefined)return undefined
    return {tokens,contextWindow,estimated:base.estimated||u.contextOpen&&u.chars>0}
  }
  const contextSample=sample=>{
    if(!sample)return undefined
    const tokens=validCount(sample.tokens)?sample.tokens:undefined
    const contextWindow=validCount(sample.contextWindow)&&sample.contextWindow>0?sample.contextWindow:undefined
    return tokens!==undefined||contextWindow!==undefined?{tokens,contextWindow,estimated:true}:undefined
  }
  const publishUsage=(r,s,u,force=false)=>{
    const next=u.seen?output(u):undefined,context=contextUsage(u),now=clock()
    const old=s.contextUsage
    if(s.tokenUsage?.outputTokens===next?.outputTokens&&s.tokenUsage?.estimated===next?.estimated&&old?.tokens===context?.tokens&&old?.contextWindow===context?.contextWindow&&old?.estimated===context?.estimated)return
    if(!force&&u.publishedAt!==null&&now-u.publishedAt<1000)return
    if(next)s.tokenUsage=next
    s.contextUsage=context;u.publishedAt=now;changed(r)
  }
  return {
    get revision(){return revision},
    subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener)},
    start({runId,sessionId,workspace}){
      const now=clock()
      const r={id:runId,sessionId,workspace,startedAt:now,updatedAt:now,revision:0,status:'running',phase:'setup',lastWorkPhase:'setup',lastWorkTaskId:null,taskId:null,detail:'',acceptedTaskIds:[],plannedTasks:[],steps:[],totalSteps:0,truncated:false,diagnostics:[],omittedDiagnostics:0}
      runs.set(runId,r)
      while(runs.size>maxRuns)runs.delete(runs.keys().next().value)
      publish()
    },
    phase(id,p){const r=runs.get(id);if(!r)return;r.phase=text(p.phase,80);if(!['blocked','cancelled','completed'].includes(r.phase)){r.lastWorkPhase=r.phase;r.lastWorkTaskId=p.taskId??null}r.taskId=p.taskId??null;if(r.taskId&&r.phase==='accepted'&&!r.acceptedTaskIds.includes(r.taskId))r.acceptedTaskIds.push(r.taskId);if(r.taskId&&['repair','repair-attempt','green-failure','frozen-test-recovery'].includes(r.phase))r.acceptedTaskIds=r.acceptedTaskIds.filter(id=>id!==r.taskId);r.detail=text(p.detail);changed(r)},
    // Replace the display plan only for an explicitly Host-approved replan.
    planReady(id,plan,replacement=false){
      const r=runs.get(id);if(!r||r.plannedTasks.length&&!replacement||!Array.isArray(plan)||!plan.length)return
      const tasks=plan.map(t=>({id:t.id,objective:text(t.objective,300)}))
      if(tasks.some(t=>typeof t.id!=='string'||!t.id)||new Set(tasks.map(t=>t.id)).size!==tasks.length)return
      if(replacement&&r.acceptedTaskIds.some(id=>!tasks.some(t=>t.id===id&&t.objective===r.plannedTasks.find(p=>p.id===id)?.objective)))return
      r.plannedTasks=tasks;changed(r)
    },
    diagnostic(id,v){
      const r=runs.get(id);if(!r)return
      const event=diagnosticEvent(v),last=r.diagnostics.at(-1)
      if(last&&JSON.stringify(last.event)===JSON.stringify(event)){last.count++;last.lastAt=clock();changed(r);return}
      r.diagnostics.push({at:clock(),lastAt:clock(),count:1,event})
      if(r.diagnostics.length>maxDiagnostics){r.diagnostics.shift();r.omittedDiagnostics++}
      changed(r)
    },
    enter(id,{agentId,role,taskId=null,objective='',attempt=null,reason='',stage=role,retry=false,repairAttempt=null,diagnosticCodes=[]}){
      const r=runs.get(id);if(!r)return
      const previous=r.steps.at(-1)
      if(taskId&&['coding','testing','refactoring'].includes(role))r.acceptedTaskIds=r.acceptedTaskIds.filter(id=>id!==taskId)
      const group=stage==='coverage-review-correction'?'coverage-review':stage==='green-diagnosis-correction'?'green-diagnosis':stage==='verification-correction'?'verification':stage
      let counts=stageCounts.get(r);if(!counts){counts=new Map();stageCounts.set(r,counts)}
      const key=JSON.stringify([taskId,attempt,group]),stageAttempt=(counts.get(key)??0)+1;counts.set(key,stageAttempt)
      r.steps.push({id:agentId,order:++r.totalSteps,from:previous?.id??r.sessionId,role,stage:text(stage,80),stageAttempt,retry:retry===true||stageAttempt>1,repairAttempt:Number.isInteger(repairAttempt)&&repairAttempt>0?repairAttempt:null,diagnosticCodes:[...new Set((Array.isArray(diagnosticCodes)?diagnosticCodes:[]).filter(c=>typeof c==='string'&&/^[A-Z]+\d+$/.test(c)))].slice(0,8),taskId,objective:text(objective,300),attempt,reason:text(reason),startedAt:clock(),endedAt:null,status:'running',detail:''})
      if(r.steps.length>maxSteps){r.steps.shift();r.truncated=true}
      changed(r)
    },
    stream(id,agentId,frame,sample){
      const r=runs.get(id),s=r?.steps.findLast(s=>s.id===agentId)
      if(!s||s.endedAt!==null||r.status!=='running')return
      const c=frame?.type==='chunk'?frame.chunk:undefined
      const delta=c?.type==='text-delta'||c?.type==='reasoning-delta'?c.text:c?.type==='tool-call-delta'?c.argumentsDelta:undefined
      const reported=c?.type==='usage'&&validCount(c.usage?.outputTokens)
      const boundary=frame?.type==='start'||['end','finish','error'].includes(frame?.type)||c?.type==='finish'
      if(!boundary&&!reported&&(typeof delta!=='string'||!delta.length))return
      let u=streamUsage.get(s)
      if(!u){u={completed:0,reported:null,chars:0,estimated:false,seen:false,publishedAt:null};streamUsage.set(s,u)}
      if(frame.type==='start'){
        const previous=output(u)
        u.completed=previous.outputTokens;u.estimated=previous.estimated;u.reported=null;u.chars=0
        u.context=contextSample(sample);u.contextOpen=true
      }else if(reported){
        // Replace this response's estimate with the latest cumulative count.
        u.reported=c.usage.outputTokens;u.chars=0;u.seen=true
        const {inputTokens,cacheReadTokens=0,cacheWriteTokens=0}=c.usage
        if([inputTokens,cacheReadTokens,cacheWriteTokens].every(validCount)){
          const tokens=inputTokens+cacheReadTokens+cacheWriteTokens
          if(validCount(tokens))u.context={tokens,contextWindow:u.context?.contextWindow,estimated:false}
          u.contextOpen=true
        }
      }else if(typeof delta==='string'&&delta.length){
        u.chars+=delta.length;u.seen=true
      }
      if(frame.type==='end'){
        const settled=contextSample(sample)
        if(validCount(settled?.tokens)){u.context=settled;u.contextOpen=false}
      }
      publishUsage(r,s,u,boundary||reported)
    },
    leave(id,agentId,{status='completed',detail='',usage}={}){
      const r=runs.get(id),s=r?.steps.find(s=>s.id===agentId)
      if(!s||s.endedAt!==null)return
      const live=streamUsage.get(s)
      if(live?.seen)s.tokenUsage=output(live)
      if(live)s.contextUsage=contextUsage(live)
      if(validCount(usage?.outputTokens)&&usage.settledAttempts>0){
        const complete=usage.unmeasuredAttempts===0
        s.tokenUsage={outputTokens:complete?usage.outputTokens:Math.max(usage.outputTokens,s.tokenUsage?.outputTokens??0),estimated:!complete}
      }
      streamUsage.delete(s)
      s.endedAt=clock();s.status=['completed','pass','rework','blocked','cancelled','validating','rejected','skipped','partial'].includes(status)?status:'blocked';s.detail=text(detail);changed(r)
    },
    settleReview(id,agentId,{status,detail}){
      const r=runs.get(id),s=r?.steps.find(s=>s.id===agentId)
      if(!s||s.endedAt===null||s.status!=='validating'||!['pass','completed','rework','blocked','rejected','cancelled'].includes(status))return false
      s.status=status;s.detail=text(detail);changed(r);return true
    },
    verifyCompileRepair(id,agentId,taskId,{status,detail}){
      const r=runs.get(id),s=r?.steps.find(s=>s.id===agentId)
      if(!s||s.taskId!==taskId||s.endedAt===null||s.status!=='completed'||!['baseline-compile-repair','red-compile-repair'].includes(s.stage)||!['pass','rework'].includes(status))return false
      s.status=status;s.detail=text(detail);changed(r);return true
    },
    finish(id,status,detail='',result){
      const r=runs.get(id);if(!r)return
      r.status=['completed','cancelled','blocked','awaiting_clarification','awaiting_plan_approval'].includes(status)?status:'blocked';r.detail=text(detail,8000)
      if(['blocked','cancelled'].includes(r.status))r.failure=terminalDiagnostic(result,detail,r.status)
      for(const s of r.steps)if(s.endedAt===null){const live=streamUsage.get(s);if(live?.seen)s.tokenUsage=output(live);if(live)s.contextUsage=contextUsage(live);streamUsage.delete(s);s.endedAt=clock();s.status=r.status==='cancelled'?'cancelled':'blocked'}
      for(const s of r.steps)if(s.status==='validating'){s.status=r.status==='cancelled'?'cancelled':'rejected';s.detail=text(detail||'Host did not accept the result')}
      r.endedAt=clock();changed(r)
    },
    snapshot(sessionId=undefined){return structuredClone({runs:[...runs.values()].reverse().filter(r=>sessionId===undefined||r.sessionId===sessionId)})}
  }
}

export const handoffJournal=createHandoffJournal()
