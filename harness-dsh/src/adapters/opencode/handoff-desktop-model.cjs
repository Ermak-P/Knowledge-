// Display-only projection. Shared by server snapshot and Desktop renderer.
const labels={main:'Координатор',planning:'Планировщик',coding:'Разработчик',testing:'Тестировщик',refactoring:'Специалист по рефакторингу',verification:'Проверяющий',reviewing:'Рецензент'}
const stageLabels={
  planning:'Планирование','plan-correction':'Исправление плана','plan-coverage-review':'Проверка плана',
  scaffold:'Подготовка каркаса','scaffold-repair':'Исправление каркаса',implementation:'Реализация','coding-repair':'Исправление реализации',
  'test-authoring':'Написание тестов и проверка ожидаемых падений','quality-repair':'Исправление качества тестов','red-compile-repair':'Исправление компиляции новых тестов','baseline-compile-repair':'Исправление компиляции исходных тестов',
  'coverage-review':'Независимое ревью тестов','coverage-review-correction':'Исправление результата ревью тестов','coverage-repair':'Дополнение покрытия тестами',
  'red-contract':'Уточнение ожидаемых падений тестов','red-selector-correction':'Уточнение имён тестов','red-outcome-repair':'Исправление причин неожиданных падений тестов','red-repair':'Исправление новых тестов',
  'green-diagnosis':'Диагностика падения тестов после реализации','green-diagnosis-correction':'Уточнение диагноза падения тестов',
  'green-test-repair':'Исправление тестов после реализации','test-repair-review':'Независимое ревью исправленных тестов','frozen-test-proposal':'Подготовка кандидата исправления тестов','test-assessment':'Оценка тестов',
  refactor:'Рефакторинг','refactor-repair':'Исправление после рефакторинга',verification:'Проверка критериев','verification-correction':'Уточнение проверки критериев',reviewing:'Финальное ревью'
}
const label=s=>(stageLabels[s.stage]??labels[s.role]??'Служебный этап')+(s.retry&&!(s.stageAttempt>1)?' (повтор)':'')
const phases={
  'frozen-test-recovery':'Восстановление тестов после реализации','green-after-test-repair':'Повторная проверка всех тестов','frozen-test-recovered':'Исправление тестов принято','frozen-test-proposal':stageLabels['frozen-test-proposal'],
  'tdd-checkpoint':'Сохранение состояния до реализации','semantic-compilation':'Семантическая компиляция тестов','red-selector-correction':stageLabels['red-selector-correction'],'red-contract-correction':stageLabels['red-contract'],
  scaffold:stageLabels.scaffold,'scaffold-repair':stageLabels['scaffold-repair'],'scaffold-build':'Сборка каркаса','scaffold-api-validation':'Проверка программных интерфейсов каркаса','scaffold-rollback':'Откат изменений каркаса',
  'red-test-outcome-repair':stageLabels['red-outcome-repair'],'red-verification':'Проверка ожидаемых падений тестов до реализации','tdd-baseline':'Проверка исходного состояния тестов','red-compile-repair':stageLabels['red-compile-repair'],'baseline-compile-repair':stageLabels['baseline-compile-repair'],
  'red-compile-owner-change':'Определение владельца ошибки компиляции','red-test-quality-repair':stageLabels['quality-repair'],'red-test-coverage-repair':stageLabels['coverage-repair'],'test-coverage':stageLabels['coverage-review'],
  'green-diagnosis':stageLabels['green-diagnosis'],'green-verification':'Проверка прохождения всех тестов после реализации','green-failure':'Тесты после реализации не прошли','green-test-repair':stageLabels['green-test-repair'],'test-repair-review':stageLabels['test-repair-review'],
  'api-contract-repair':'Исправление программного интерфейса','coding-no-change':'Реализация не изменилась','semantic-correction':'Уточнение проверки требований','sandbox-plan-preflight':'Проверка разрешений плана','sandbox-preflight':'Проверка рабочей среды',
  'refactor-repair':stageLabels['refactor-repair'],'refactor-rollback':'Откат рефакторинга','refactor-no-change':'Рефакторинг: изменения не нужны','refactor-verification':'Проверка после рефакторинга','refactor-skipped':'Рефакторинг пропущен',
  setup:'Подготовка',planning:stageLabels.planning,'plan-coverage-review':stageLabels['plan-coverage-review'],coding:stageLabels.implementation,testing:'Тестирование',verification:stageLabels.verification,gate:'Проверка критериев',accepted:'Задача принята',repair:'Возврат на исправление','repair-attempt':'Повторная попытка',refactor:stageLabels.refactor,'final-verification':'Повторная итоговая проверка',reviewing:stageLabels.reviewing,'review-outcome':'Результат ревью',
  completed:'Завершено',blocked:'Заблокировано',cancelled:'Остановлено',awaiting_clarification:'Ожидание уточнения',awaiting_plan_approval:'Ожидание подтверждения плана'
}
const phaseLabel=phase=>phases[phase]??stageLabels[phase]??'Служебная проверка'
const states={running:'Работает',validating:'Harness проверяет ответ',completed:'Ответ принят',pass:'Проверка пройдена',rework:'Нужна доработка',rejected:'Ответ отклонён Harness',blocked:'Заблокировано',cancelled:'Остановлено',awaiting_clarification:'Ожидание уточнения',awaiting_plan_approval:'Ожидание подтверждения плана'}

const rows=v=>Array.isArray(v)?v:[]
const str=(v,n=2000)=>typeof v==='string'?v.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,' ').slice(0,n):''
const num=v=>Number.isFinite(v)?v:null
const text=(v,n)=>str(v,n)
const tone=status=>['running','validating','awaiting_clarification','awaiting_plan_approval'].includes(status)?'active':['completed','pass'].includes(status)?'good':['blocked','cancelled','rejected','rework'].includes(status)?'bad':'neutral'
const statusLabel=status=>Object.hasOwn(states,status)?states[status]:'Неизвестное состояние'
const phaseName=phase=>Object.hasOwn(phases,phase)?phases[phase]:Object.hasOwn(stageLabels,phase)?stageLabels[phase]:str(phase,100)||'Служебная проверка'
function projectRun(run){
  if(!run)return null
  const steps=rows(run.steps).slice(-256).map(s=>({
    id:str(s.id,100),order:num(s.order),taskId:str(s.taskId,200),role:str(s.role,80),stage:str(s.stage,80),
    title:(Object.hasOwn(stageLabels,s.stage)?stageLabels[s.stage]:Object.hasOwn(labels,s.role)?labels[s.role]:str(s.stage,100)||'Служебный этап'),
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
  const groups=new Map()
  const add=(key,title,taskId='')=>{if(!groups.has(key))groups.set(key,{key,title,taskId,objective:'',steps:[],tone:'neutral'});return groups.get(key)}
  add('plan','Общие этапы · Планирование')
  for(const [index,t] of rows(run.tasks).entries()){const g=add('task:'+t.id,'Задача '+(index+1)+' из '+run.tasks.length,t.id);g.objective=t.objective}
  for(const s of rows(run.steps)){
    const key=s.role==='planning'||s.stage==='plan-coverage-review'?'plan':s.role==='reviewing'?'review':s.taskId?'task:'+s.taskId:'review'
    const g=add(key,key==='review'?'Общие этапы · Итоговая проверка':key==='plan'?'Общие этапы · Планирование':'Задача '+s.taskId,s.taskId)
    g.steps.push(s);if(!g.objective&&g.taskId)g.objective=s.objective
  }
  // Host-only gates have no agent activation. Show actual phase, never fabricate a completed step.
  const active=rows(run.steps).some(s=>['running','validating'].includes(s.status))
  const terminalBad=['blocked','cancelled'].includes(run.status)
  if((run.status==='running'&&!active)||terminalBad){
    const task=terminalBad?run.lastWorkTaskId:run.taskId
    const phase=terminalBad?run.lastWorkPhase:run.phase
    const key=task?'task:'+task:phase==='planning'||phase==='setup'||phase==='plan-coverage-review'?'plan':'review'
    const g=add(key,task?'Задача '+task:key==='plan'?'Общие этапы · Планирование':'Общие этапы · Итоговая проверка',task)
    g.steps.push({id:'@host',title:'Harness · '+phaseName(phase),status:run.status,detail:terminalBad?run.failure?.reason??run.detail:run.detail,host:true})
  }
  for(const g of groups.values()){
    const last=g.steps.at(-1)
    g.tone=g.steps.some(s=>['running','validating'].includes(s.status))?'active':last?.host&&terminalBad?'bad':g.taskId&&rows(run.acceptedTaskIds).includes(g.taskId)?'good':last&&tone(last.status)==='bad'?'bad':!g.taskId&&last&&tone(last.status)==='good'?'good':'neutral'
  }
  return [...groups.values()].filter(g=>g.steps.length||g.taskId).sort((a,b)=>a.key==='plan'?-1:b.key==='plan'?1:a.key==='review'?1:b.key==='review'?-1:0)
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
module.exports={projectRun,groupRun,tone,statusLabel,phaseName,persistedResult}
