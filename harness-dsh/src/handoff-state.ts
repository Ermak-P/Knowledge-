// Host-derived activation purpose; permission roles remain unchanged.
export function handoffStage(role,extra={}){
  const mode=extra.mode
  if(role==='planning')return extra.correction?'plan-correction':'planning'
  if(role==='coding')return mode==='scaffold'?(extra.scaffoldRepair?'scaffold-repair':'scaffold'):mode==='refactor'?(extra.repairEvidence?'refactor-repair':'refactor'):mode==='repair'?'coding-repair':'implementation'
  if(role==='testing'){
    if(mode==='prepare-tests')return 'testing-preparation'
    if(mode==='frozen-test-proposal')return 'frozen-test-proposal'
    if(mode==='RED-repair')return extra.compileRepair?(extra.baselineCompileRepair?'baseline-compile-repair':'red-compile-repair'):extra.coverageIssues?'coverage-repair':extra.qualityIssues?'quality-repair':extra.observedRed?'red-outcome-repair':'red-repair'
    return mode==='RED-contract'?(extra.selectorCorrection?'red-selector-correction':'red-contract'):mode==='RED'?'test-authoring':'test-assessment'
  }
  if(role==='verification')return mode==='plan-coverage'?'plan-coverage-review':mode==='green-diagnosis'?'green-diagnosis':mode==='test-coverage'?'coverage-review':mode==='semantic-correction'?'verification-correction':'verification'
  return role
}

// Passive, bounded host facts. No model calls, workspace writes or task authority.
export function createHandoffJournal({maxRuns=8,maxSteps=256,clock=Date.now}={}){
  const runs=new Map()
  let revision=0
  const text=(v,n=800)=>typeof v==='string'?v.slice(0,n):''
  const changed=r=>{r.updatedAt=clock();r.revision++;revision++}
  return {
    get revision(){return revision},
    start({runId,sessionId,workspace}){
      const now=clock()
      const r={id:runId,sessionId,workspace,startedAt:now,updatedAt:now,revision:0,status:'running',phase:'setup',lastWorkPhase:'setup',taskId:null,detail:'',steps:[],totalSteps:0,truncated:false}
      runs.set(runId,r)
      revision++
      while(runs.size>maxRuns)runs.delete(runs.keys().next().value)
    },
    phase(id,p){const r=runs.get(id);if(!r)return;r.phase=text(p.phase,80);if(!['blocked','cancelled','completed'].includes(r.phase))r.lastWorkPhase=r.phase;r.taskId=p.taskId??null;r.detail=text(p.detail);changed(r)},
    enter(id,{agentId,role,taskId=null,objective='',attempt=null,reason='',stage=role,retry=false,repairAttempt=null,diagnosticCodes=[]}){
      const r=runs.get(id);if(!r)return
      const previous=r.steps.at(-1)
      r.steps.push({id:agentId,order:++r.totalSteps,from:previous?.id??r.sessionId,role,stage:text(stage,80),retry:retry===true,repairAttempt:Number.isInteger(repairAttempt)&&repairAttempt>0?repairAttempt:null,diagnosticCodes:[...new Set((Array.isArray(diagnosticCodes)?diagnosticCodes:[]).filter(c=>typeof c==='string'&&/^[A-Z]+\d+$/.test(c)))].slice(0,8),taskId,objective:text(objective,300),attempt,reason:text(reason),startedAt:clock(),endedAt:null,status:'running',detail:''})
      if(r.steps.length>maxSteps){r.steps.shift();r.truncated=true}
      changed(r)
    },
    leave(id,agentId,{status='completed',detail=''}={}){
      const r=runs.get(id),s=r?.steps.find(s=>s.id===agentId)
      if(!s||s.endedAt!==null)return
      s.endedAt=clock();s.status=['completed','pass','rework','blocked','cancelled'].includes(status)?status:'blocked';s.detail=text(detail);changed(r)
    },
    verifyCompileRepair(id,agentId,taskId,{status,detail}){
      const r=runs.get(id),s=r?.steps.find(s=>s.id===agentId)
      if(!s||s.taskId!==taskId||s.endedAt===null||s.status!=='completed'||!['baseline-compile-repair','red-compile-repair'].includes(s.stage)||!['pass','rework'].includes(status))return false
      s.status=status;s.detail=text(detail);changed(r);return true
    },
    finish(id,status,detail=''){
      const r=runs.get(id);if(!r)return
      r.status=['completed','cancelled','blocked','awaiting_clarification','awaiting_plan_approval'].includes(status)?status:'blocked';r.detail=text(detail)
      for(const s of r.steps)if(s.endedAt===null){s.endedAt=clock();s.status=r.status==='cancelled'?'cancelled':'blocked'}
      r.endedAt=clock();changed(r)
    },
    snapshot(){return structuredClone({runs:[...runs.values()].reverse()})}
  }
}

export const handoffJournal=createHandoffJournal()
