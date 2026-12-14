// Pure handoff presentation shared by DSH browser and OpenCode Desktop/TUI.
// Self-contained factory can be embedded in the DSH page and GUI distribution.
// No filesystem, transport, model calls or acceptance authority.
function createHandoffView(){
  const labels={main:'Координатор',knowledge:'Служебный этап',planning:'Планировщик',coding:'Разработчик',testing:'Тестировщик',refactoring:'Специалист по рефакторингу',verification:'Проверяющий',reviewing:'Рецензент'}
  const stageLabels={
    'knowledge-before':'Актуализация Knowledge','knowledge-after':'Обучение Knowledge',
    planning:'Планирование','plan-correction':'Исправление плана','plan-coverage-review':'Проверка плана',
    scaffold:'Подготовка каркаса','scaffold-repair':'Исправление каркаса',implementation:'Реализация','coding-repair':'Исправление реализации',
    'test-authoring':'Написание тестов и проверка ожидаемых падений','quality-repair':'Исправление качества тестов','red-compile-repair':'Исправление компиляции новых тестов','baseline-compile-repair':'Исправление компиляции исходных тестов',
    'coverage-review':'Независимое ревью тестов','coverage-review-correction':'Исправление результата ревью тестов','coverage-repair':'Дополнение покрытия тестами',
    'red-contract':'Уточнение ожидаемых падений тестов','red-selector-correction':'Уточнение имён тестов','red-outcome-repair':'Исправление причин неожиданных падений тестов','red-repair':'Исправление новых тестов',
    'green-diagnosis':'Диагностика падения тестов после реализации','green-diagnosis-correction':'Уточнение диагноза падения тестов',
    'green-test-repair':'Исправление тестов после реализации','test-repair-review':'Независимое ревью исправленных тестов','test-assessment':'Оценка тестов',
    refactor:'Рефакторинг','refactor-repair':'Исправление после рефакторинга',verification:'Проверка критериев','verification-correction':'Уточнение проверки критериев',reviewing:'Финальное ревью'
  }
  const stageTitle=s=>Object.hasOwn(stageLabels,s.stage)?stageLabels[s.stage]:Object.hasOwn(labels,s.role)?labels[s.role]:'Служебный этап'
  const label=s=>stageTitle(s)+(s.retry&&!(s.stageAttempt>1)?' (повтор)':'')
  const phases={
    'testing-restart':'Возврат на исправление тестов','testing-restart-unavailable':'Безопасный возврат в тестирование недоступен',
    'semantic-compilation':'Семантическая компиляция тестов','red-selector-correction':stageLabels['red-selector-correction'],'red-contract-correction':stageLabels['red-contract'],
    scaffold:stageLabels.scaffold,'scaffold-repair':stageLabels['scaffold-repair'],'scaffold-build':'Сборка каркаса','scaffold-api-validation':'Проверка программных интерфейсов каркаса','scaffold-rollback':'Откат изменений каркаса',
    'red-test-outcome-repair':stageLabels['red-outcome-repair'],'red-verification':'Проверка ожидаемых падений тестов до реализации','tdd-baseline':'Проверка исходного состояния тестов','red-compile-repair':stageLabels['red-compile-repair'],'baseline-compile-repair':stageLabels['baseline-compile-repair'],
    'red-compile-owner-change':'Определение владельца ошибки компиляции','red-test-quality-repair':stageLabels['quality-repair'],'red-test-coverage-repair':stageLabels['coverage-repair'],'test-coverage':stageLabels['coverage-review'],
    'green-diagnosis':stageLabels['green-diagnosis'],'green-verification':'Проверка прохождения всех тестов после реализации','green-failure':'Тесты после реализации не прошли','green-test-repair':stageLabels['green-test-repair'],'test-repair-review':stageLabels['test-repair-review'],
    'api-contract-repair':'Исправление программного интерфейса','coding-no-change':'Реализация не изменилась','semantic-correction':'Уточнение проверки требований','sandbox-plan-preflight':'Проверка разрешений плана','sandbox-preflight':'Проверка рабочей среды',
    'refactor-repair':stageLabels['refactor-repair'],'refactor-rollback':'Откат рефакторинга','refactor-no-change':'Рефакторинг: изменения не нужны','refactor-verification':'Проверка после рефакторинга','refactor-skipped':'Рефакторинг пропущен',
    setup:'Подготовка',planning:stageLabels.planning,'plan-coverage-review':stageLabels['plan-coverage-review'],coding:stageLabels.implementation,testing:'Тестирование',verification:stageLabels.verification,gate:'Проверка критериев',accepted:'Задача принята',repair:'Возврат на исправление','repair-attempt':'Повторная попытка',refactor:stageLabels.refactor,'final-verification':'Повторная итоговая проверка',reviewing:stageLabels.reviewing,'review-outcome':'Результат ревью',
    completed:'Завершено',blocked:'Заблокировано',cancelled:'Остановлено',awaiting_clarification:'Ожидание уточнения',awaiting_plan_approval:'Ожидание подтверждения плана'
  }
  const phaseLabel=phase=>Object.hasOwn(phases,phase)?phases[phase]:Object.hasOwn(stageLabels,phase)?stageLabels[phase]:'Служебная проверка'
  const states={running:'Работает',skipped:'Пропущено',partial:'Неполное покрытие',validating:'Harness проверяет ответ',completed:'Ответ принят',pass:'Проверка пройдена',rework:'Нужна доработка',rejected:'Ответ отклонён Harness',blocked:'Заблокировано',cancelled:'Остановлено',awaiting_clarification:'Ожидание уточнения',awaiting_plan_approval:'Ожидание подтверждения плана'}
  const taskLabel=(id,run)=>{
    if(!id)return 'План целиком'
    const tasks=run?.plannedTasks??[],index=tasks.findIndex(t=>t.id===id)
    if(index>=0)return tasks.length===1?'Задача':'Задача '+(index+1)+' из '+tasks.length
    return typeof id==='string'&&/^task-\d+$/.test(id)?'Задача '+id.slice(5):'Задача '+id
  }
  const taskProgress=run=>{
    const tasks=run?.plannedTasks??[]
    if(!tasks.length)return ''
    const accepted=run.status==='completed'?tasks.length:tasks.filter(t=>run.acceptedTaskIds?.includes(t.id)).length
    return 'Задачи: выполнено '+accepted+' из '+tasks.length+' · осталось '+(tasks.length-accepted)
  }
  const statusLabel=status=>Object.hasOwn(states,status)?states[status]:'Неизвестное состояние'
  const runLabel=status=>'Harness: '+(status==='completed'?'Завершено':statusLabel(status))
  // Presentation only: retain global order numbers and original chronological
  // history. All activations of a task share one group, even after a revisit.
  const groupKey=s=>s.role==='main'||s.role==='planning'||s.stage==='knowledge-before'||s.stage==='plan-coverage-review'?'common:plan':s.role==='reviewing'?'common:review':s.taskId?'task:'+s.taskId:'common:review'
  function routeGroups(run){
    const groups=new Map()
    const add=(key,step)=>{
      let g=groups.get(key)
      if(!g){g={key,taskId:key.startsWith('task:')?key.slice(5):null,steps:[],objective:''};groups.set(key,g)}
      g.steps.push(step)
      if(g.taskId&&!g.objective&&step.objective)g.objective=step.objective
      return g
    }
    add('common:plan',{role:'main',status:'completed',order:0})
    for(const task of run.plannedTasks??[])groups.set('task:'+task.id,{key:'task:'+task.id,taskId:task.id,steps:[],objective:task.objective??''})
    for(const step of run.steps)add(groupKey(step),step)
    const current=run.steps.find(s=>['running','validating'].includes(s.status))
    const shownPhase=['blocked','cancelled'].includes(run.status)?run.lastWorkPhase??run.phase:run.phase
    if(run.status==='running'&&!current){
      const key=run.taskId?'task:'+run.taskId:run.steps.some(s=>s.taskId)?'common:review':'common:plan'
      add(key,{host:true,status:'running',title:'Harness · '+phaseLabel(shownPhase),detail:'Выполняется проверка'})
    }
    if(['blocked','cancelled'].includes(run.status)){
      const taskId=run.lastWorkTaskId??run.taskId
      const key=taskId?'task:'+taskId:current?groupKey(current):groupKey(run.steps.at(-1)??{role:'main'})
      add(key,{host:true,status:run.status,title:runLabel(run.status),detail:phaseLabel(shownPhase)})
    }
    const result=[...groups.values()]
    // Planning is always first; final review is separate. Keep task order by
    // first observed activation; never infer task completion from a child pass.
    return [...result.filter(g=>g.key==='common:plan'),...result.filter(g=>g.taskId),...result.filter(g=>g.key==='common:review')]
  }
  function groupState(group,run){
    if(group.steps.some(s=>['running','validating'].includes(s.status)))return {tone:'active',text:'Работает'}
    if(group.steps.some(s=>s.host&&['blocked','cancelled'].includes(s.status)))return {tone:'bad',text:run.status==='cancelled'?'Остановлена':'Заблокирована'}
    if(group.taskId&&(run.status==='completed'||run.acceptedTaskIds?.includes(group.taskId)))return {tone:'good',text:'Задача принята'}
    if(group.taskId&&!group.steps.length)return {tone:'pending',text:'Ожидает выполнения'}
    const last=group.steps.at(-1)
    if(last?.role==='knowledge'&&last.status==='blocked'&&run.status==='completed')return {tone:'bad',text:'Задача принята; обучение Knowledge не выполнено'}
    if(['blocked','cancelled','rework','rejected'].includes(last?.status))return {tone:'bad',text:states[last.status]}
    if(!group.taskId&&run.status==='completed')return {tone:'good',text:'Завершено'}
    return {tone:'pending',text:'Этапы выполнены'}
  }
  const groupDuration=(g,now)=>g.steps.reduce((sum,s)=>sum+(Number.isFinite(s.startedAt)?Math.max(0,(s.endedAt??now)-s.startedAt):0),0)
  const formatDuration=ms=>{
    const seconds=Math.max(0,Math.floor(ms/1000))
    return seconds<60?seconds+' с':Math.floor(seconds/60)+' мин '+seconds%60+' с'
  }
  const formatOutputTokens=usage=>Number.isSafeInteger(usage?.outputTokens)&&usage.outputTokens>=0?'Выход: '+(usage.estimated?'≈':'')+usage.outputTokens.toLocaleString('ru-RU')+' ток.':''
  const formatContextUsage=usage=>{
    if(!usage)return ''
    const hasTokens=Number.isSafeInteger(usage.tokens)&&usage.tokens>=0
    const hasWindow=Number.isSafeInteger(usage.contextWindow)&&usage.contextWindow>0
    if(!hasTokens&&!hasWindow)return ''
    const fmt=n=>n.toLocaleString('ru-RU')
    const used=hasTokens?(usage.estimated?'≈':'')+fmt(usage.tokens):'—'
    return 'Контекст: '+used+(hasWindow?' / '+fmt(usage.contextWindow)+(hasTokens?' ('+(100*usage.tokens/usage.contextWindow).toLocaleString('ru-RU',{maximumFractionDigits:1})+'%)':''):' ток.')
  }
  const counters=s=>[s.attempt>1?'цикл '+s.attempt:'',s.stageAttempt>1?'попытка этапа '+s.stageAttempt:''].filter(Boolean)
  const tone=status=>['running','validating','awaiting_clarification','awaiting_plan_approval'].includes(status)?'active':['completed','pass'].includes(status)?'good':['rework','rejected','blocked','cancelled'].includes(status)?'bad':'pending'
  const colors={pending:['transparent','#64748b'],active:['#443719','#d2b16a'],good:['#153e27','#65c991'],bad:['#400d16','#e46a75']}
  const nodeColors={pending:colors.pending,active:['#c49a36','#d2b16a'],good:['seagreen','#86efac'],bad:['maroon','#fda4af']}
  return {labels,stageLabels,phases,states,label,stageTitle,phaseLabel,statusLabel,taskLabel,taskProgress,runLabel,routeGroups,groupState,groupDuration,formatDuration,formatOutputTokens,formatContextUsage,counters,tone,colors,nodeColors}
}
module.exports=createHandoffView
