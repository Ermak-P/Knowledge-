// Bounded display-only projection. Never infer run acceptance from native idle.
const labels={planning:'Планирование','plan-correction':'Исправление плана','plan-coverage-review':'Проверка плана',scaffold:'Подготовка каркаса','scaffold-repair':'Исправление каркаса','test-authoring':'Написание тестов и RED','red-repair':'Исправление новых тестов','coverage-review':'Независимое ревью тестов',implementation:'Реализация','coding-repair':'Исправление реализации',refactor:'Рефакторинг',verification:'Проверка критериев',reviewing:'Финальное ревью','green-diagnosis':'Диагностика GREEN','frozen-test-proposal':'Подготовка исправления тестов'}
const clean=(value,n=100)=>String(value??'').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,n)
export function handoffProgress(run){
  const steps=(run.steps??[]).slice(-8).map(s=>({task:clean(s.taskId),stage:labels[s.stage]??clean(s.stage),status:clean(s.status),attempt:s.stageAttempt??1}))
  return 'Harness: '+clean(run.phase)+(run.taskId?' / '+clean(run.taskId):'')+' | handoffs '+JSON.stringify(steps)
}
export function readHandoffProgress(status){
  if(typeof status!=='string'||!status.startsWith('Harness: '))return null
  const i=status.indexOf(' | handoffs ')
  if(i<0)return {phase:clean(status,250),steps:[]}
  try{
    const rows=JSON.parse(status.slice(i+12))
    if(!Array.isArray(rows)||rows.length>8||rows.some(r=>typeof r.stage!=='string'||typeof r.status!=='string'||typeof r.task!=='string'))return null
    return {phase:clean(status.slice(0,i),250),steps:rows.map(r=>({stage:clean(r.stage),task:clean(r.task),status:clean(r.status),attempt:Number.isSafeInteger(r.attempt)?r.attempt:1}))}
  }catch{return null}
}
export function latestHarnessResult(messages){
  for(const m of [...(messages??[])].reverse())for(const p of [...(m.content??[])].reverse()){
    if(p.type!=='tool'||p.name!=='harness_run')continue
    if(p.state?.status!=='completed')return {status:'unconfirmed'}
    const c=p.state.content
    const text=typeof c==='string'?c:Array.isArray(c)?c.filter(x=>x.type==='text').map(x=>x.text).join('\n'):''
    try{const r=JSON.parse(text);return {status:clean(r.status),phase:clean(r.failedStage),summary:clean(r.hostSummary??r.reason,500)}}catch{return {status:'unconfirmed'}}
  }
  return null
}
