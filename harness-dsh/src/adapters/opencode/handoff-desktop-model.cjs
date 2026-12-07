// Display-only projection. Shared by server snapshot and Desktop renderer.
const shared=require('../../core/ui/handoff-view.cjs')()
const {stageTitle,statusLabel,phaseLabel:phaseName,tone,colors,nodeColors}=shared
const rows=v=>Array.isArray(v)?v:[]
const str=(v,n=2000)=>typeof v==='string'?v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,' ').slice(0,n):''
const num=v=>Number.isFinite(v)?v:null
const text=(v,n)=>str(v,n)
function projectRun(run){
  if(!run)return null
  const steps=rows(run.steps).slice(-256).map(s=>({
    id:str(s.id,100),order:num(s.order),taskId:str(s.taskId,200),role:str(s.role,80),stage:str(s.stage,80),
    title:stageTitle(s),attempt:num(s.attempt),
    status:str(s.status,60),stageAttempt:num(s.stageAttempt),repairAttempt:num(s.repairAttempt),retry:s.retry===true,
    startedAt:num(s.startedAt),endedAt:num(s.endedAt),objective:str(s.objective,300),reason:str(s.reason,1000),detail:str(s.detail,2000),
    diagnosticCodes:rows(s.diagnosticCodes).slice(0,8).map(c=>str(c,32))
  }))
  const tasks=rows(run.plannedTasks).slice(0,256).map(t=>({id:str(t.id,200),objective:str(t.objective,300)}))
  const diagnostics=rows(run.diagnostics).slice(-60).map(d=>({
    count:num(d.count),at:num(d.at),event:{
      kind:str(d.event?.kind,80),taskId:str(d.event?.taskId,200),agentId:str(d.event?.agentId,100),tool:str(d.event?.tool,100),
      code:str(d.event?.code,80),phase:str(d.event?.phase,80),detail:str(d.event?.detail,2000),
      check:d.event?.check?{kind:str(d.event.check.kind,80),classifier:str(d.event.check.classifier,100),outcome:str(d.event.check.outcome,80),summary:str(d.event.check.summary,1000),passed:num(d.event.check.passed),failed:num(d.event.check.failed),skipped:num(d.event.check.skipped)}:null
    }
  }))
  return {id:str(run.id,100),revision:num(run.revision),status:str(run.status,60),phase:str(run.phase,100),lastWorkPhase:str(run.lastWorkPhase,100),taskId:str(run.taskId,200),lastWorkTaskId:str(run.lastWorkTaskId,200),startedAt:num(run.startedAt),endedAt:num(run.endedAt),updatedAt:num(run.updatedAt),detail:str(run.detail,4000),totalSteps:num(run.totalSteps),truncated:run.truncated===true,omittedDiagnostics:num(run.omittedDiagnostics),tasks,acceptedTaskIds:rows(run.acceptedTaskIds).slice(0,256).map(x=>str(x,200)),steps,diagnostics,
    failure:run.failure?{failedStage:str(run.failure.failedStage,100),failureClass:str(run.failure.failureClass,200),reason:str(run.failure.reason,4000),recommendedAction:str(run.failure.recommendedAction,1000)}:null}
}
function groupRun(run){
  const source={...run,plannedTasks:run.tasks}
  return shared.routeGroups(source).map(g=>({
    ...g,title:g.taskId?shared.taskLabel(g.taskId,source):g.key==='common:plan'?'Общие этапы · Планирование':'Общие этапы · Итоговая проверка',
    ...shared.groupState(g,source),steps:g.steps.map(s=>({...s,title:s.title??stageTitle(s)}))
  }))
}
function persistedResult(messages){
  for(const m of [...rows(messages)].reverse())for(const p of [...rows(m?.content)].reverse()){
    if(p?.type!=='tool'||p.name!=='harness_run')continue
    if(p.state?.status!=='completed')return null
    const c=p.state.content,v=typeof c==='string'?c:rows(c).filter(x=>x?.type==='text').map(x=>x.text).join('\n')
    try{const r=JSON.parse(v);if(!['completed','blocked','cancelled','awaiting_clarification','awaiting_plan_approval'].includes(r.status))return null;return {status:r.status,summary:str(r.hostSummary??r.reason,4000),runId:str(r.runId,100)}}catch{return null}
  }
  return null
}
module.exports={projectRun,groupRun,tone,statusLabel,phaseName,persistedResult,colors,nodeColors,taskProgress:shared.taskProgress}
