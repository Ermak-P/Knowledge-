// Self-contained browser function: injected by the optional observer, no bundle/build.
export function mountHandoffPanel(options){
  const boot=()=>{
    const old=document.getElementById('harness-dsh-handoffs')
    if(old)old.remove()
    const host=document.createElement('div');host.id='harness-dsh-handoffs';document.body.append(host)
    const shadow=host.attachShadow({mode:'open'})
    shadow.innerHTML=`<style>
      :host{all:initial;color-scheme:dark;font:14px system-ui,sans-serif;color:#e7edf7}
      *{box-sizing:border-box}button,select{font:inherit;color:inherit;background:#1a2538;border:1px solid #43536e;border-radius:9px;padding:8px 12px;cursor:pointer}
      button:focus-visible,select:focus-visible{outline:2px solid #73c9ff;outline-offset:3px}
      .launch{position:fixed;right:20px;bottom:76px;z-index:10000;box-shadow:0 8px 30px #0006}
      .panel{position:fixed;inset:7vh 4vw;z-index:10001;background:#0c1422;border:1px solid #34445d;border-radius:18px;box-shadow:0 24px 90px #0009;display:flex;flex-direction:column;overflow:hidden}
      [hidden]{display:none!important}header{display:flex;align-items:center;gap:14px;padding:18px 22px;border-bottom:1px solid #28374f}h2{font-size:18px;margin:0;flex:1}select{max-width:45%}
      .meta{padding:14px 22px;color:#aabbd2;line-height:1.6;overflow-wrap:anywhere}#phase{max-height:112px;overflow:auto;white-space:pre-wrap}.state{color:#8bd4ff;font-weight:600}.content{overflow:auto;padding:0 22px 24px;flex:1}
      .route{display:flex;flex-direction:column;gap:12px;margin:12px 0 24px}.route-group{min-width:0;border:1px solid #35465f;border-radius:13px;background:#101a2a;overflow:hidden}.route-group.active{border-color:#c49a36;background:#443719}.route-group.good{border-color:#65c991;background:#153e27}.route-group.bad{border-color:#e46a75;background:#400d16}.group-head{display:flex;align-items:center;gap:9px;padding:12px 14px;cursor:pointer;list-style:none}.group-head::-webkit-details-marker{display:none}.group-head:focus-visible{outline:2px solid #73c9ff;outline-offset:-3px}.group-head::before{content:'▸';color:#91a5c0}.route-group[open]>.group-head::before{content:'▾'}.group-title{min-width:0;flex:1;font-weight:650;overflow-wrap:anywhere}.group-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;color:#91a5c0;font-size:12px}.group-status{font-weight:600}.group-status.good{color:#86efac}.group-status.active{color:#d2b16a}.group-status.bad{color:#fda4af}.route-group:is(.good,.active,.bad) .group-meta,.route-group:is(.good,.active,.bad) .group-head::before{color:#f1f5f9}.group-nodes{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:0 14px 14px}.route-group:not([open]) .group-head{padding-bottom:12px}.node{padding:12px 16px;border:1px solid #40516c;border-radius:12px;background:#172238;min-width:130px;max-width:100%;overflow-wrap:anywhere}.node small{display:block;color:#aabbd2;margin-top:5px}.node.active{border:2px solid #d2b16a;background:#c49a36;color:#211700;box-shadow:0 0 16px #c49a3620}.node.good{border:2px solid #86efac;background:seagreen;color:#000}.node.bad{border:2px solid #fda4af;background:maroon;color:#fff}.node.good small{color:#000}.node.bad small{color:#fff}.node.active small{color:#302200}.node.pending{border-color:#64748b}.node.rework{border-color:#f59e0b;background:#382a17}.arrow{color:#7b9cbd;font-size:24px}
      .handoff{display:grid;grid-template-columns:6px 1fr;gap:14px;background:#141e30;border:1px solid #2e405a;border-radius:12px;margin:10px 0;padding:14px}.bar{border-radius:4px;background:#4d698e}.handoff.active{border-color:#d2b16a;background:#c49a36;color:#211700}.handoff.good{border-color:#86efac;background:seagreen;color:#000}.handoff.bad{border-color:#fda4af;background:maroon;color:#fff}.handoff.active .bar{background:#795500}.handoff.good .bar{background:#bbf7d0}.handoff.bad .bar{background:#fecdd3}.handoff.rework .bar{background:#f59e0b}.top{display:flex;gap:12px;justify-content:space-between}.title{font-weight:650}.detail{color:#bdcbe0;white-space:pre-wrap;overflow-wrap:anywhere;margin-top:8px}.muted{color:#91a5c0;font-size:12px;line-height:1.5}.tag{display:inline-block;background:#23354e;border-radius:5px;padding:2px 6px;margin:6px 5px 0 0;font-size:12px}.handoff.good :is(.detail,.muted){color:#000}.handoff.bad :is(.detail,.muted){color:#fff}.handoff.good .tag{background:#ffffff40;color:#000}.handoff.bad .tag{background:#0003;color:#fff}.handoff.active :is(.detail,.muted){color:#302200}.handoff.active .tag{background:#79550026;color:#211700}
      .diagnostics{margin:12px 0 20px;padding:16px;border:1px solid #e46a75;border-radius:12px;background:#30141d;color:#fff;overflow-wrap:anywhere}.diagnostics h3{margin:0 0 10px;font-size:17px}.diagnostic-section{margin:9px 0;padding:10px;border:1px solid #64748b;border-radius:8px;background:#182334;color:#e7edf7}.diagnostic-section summary{cursor:pointer;font-weight:650}.diagnostic-line{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0;font-size:13px;line-height:1.55}.diagnostic-link{font-size:12px;padding:4px 7px;margin-top:7px;background:#39121b;border-color:#fda4af;color:#fff}.diagnostic-link:focus-visible,.diagnostic-section summary:focus-visible{outline:2px solid #73c9ff}.diagnostic-title{font-weight:650;margin-top:10px}.note{border-top:1px solid #28374f;color:#91a5c0;font-size:12px;padding:12px 22px}.empty{padding:30px 0;color:#aabbd2}#connection{color:#aabbd2;font-size:12px}@media(max-width:650px){.panel{inset:2vh 2vw}header{flex-wrap:wrap}select{max-width:100%;width:100%}.node{min-width:110px}.group-head{flex-wrap:wrap}.group-meta{width:100%;padding-left:20px}.group-nodes{padding:0 10px 10px}}
      </style><button class="launch" type="button">⇄ Передача работы</button><section class="panel" role="dialog" aria-modal="true" aria-label="Передача работы между агентами" hidden><header><h2>Передача работы</h2><select aria-label="Запуск Harness"></select><button class="close" type="button" aria-label="Закрыть">Закрыть</button></header><div class="meta"><div id="connection">Подключение…</div><div id="status" class="state"></div><div id="workspace"></div><div id="phase"></div><div id="task-progress"></div></div><div class="content"><div id="failure-report"></div><div class="route"></div><div id="history"></div></div><div class="note">Кубики сгруппированы по задачам; номера сохраняют фактический порядок запуска. Общие этапы вынесены отдельно. Ниже — полная хронология. Агенты выполняют свои проверки через инструменты Harness. Harness независимо принимает результат. Ожидаемые падения до реализации подтверждают, что тесты обнаруживают отсутствующее поведение.</div></section>`
    const $=s=>shadow.querySelector(s),panel=$('.panel'),launch=$('.launch'),select=$('select')
    // Keep localized display names separate from stable journal identifiers.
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
    const runLabel=status=>'Harness: '+(status==='completed'?'Завершено':states[status]??'Неизвестное состояние')
    // Presentation only: retain global order numbers and original chronological
    // history. All activations of a task share one group, even after a revisit.
    const groupKey=s=>s.role==='main'||s.role==='planning'||s.stage==='plan-coverage-review'?'common:plan':s.role==='reviewing'?'common:review':s.taskId?'task:'+s.taskId:'common:review'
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
      if(['blocked','cancelled','rework','rejected'].includes(last?.status))return {tone:'bad',text:states[last.status]}
      if(!group.taskId&&run.status==='completed')return {tone:'good',text:'Завершено'}
      return {tone:'pending',text:'Этапы выполнены'}
    }
    const groupDuration=(g,now)=>g.steps.reduce((sum,s)=>sum+(Number.isFinite(s.startedAt)?Math.max(0,(s.endedAt??now)-s.startedAt):0),0)
    const counters=s=>[s.attempt>1?'цикл '+s.attempt:'',s.stageAttempt>1?'попытка этапа '+s.stageAttempt:''].filter(Boolean)
    let open=false,timer,controller,epoch=0,snapshot={runs:[]},selected='',revision='',priorFocus,followLatest=true,etag=''
    // Store user collapse choices across polling; bound by retained run IDs.
    const collapsedByRun=new Map()
    let displayedGroups=[]
    const diagnosticChoices=new Map()
    const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e}
    const seconds=(start,end)=>Math.max(0,Math.floor(((end??Date.now())-start)/1000))+' с'
    const tone=s=>['running','validating'].includes(s)?'active':['completed','pass'].includes(s)?'good':['rework','rejected','blocked','cancelled'].includes(s)?'bad':'pending'
    const failureLabels={
      'agent-no-progress':['Агент перестал продвигаться','Harness остановил повторяющиеся операции или генерацию без подтверждённого результата.'],
      'agent-output-limit':['Исчерпан лимит ответа модели','Агент не завершил структурированный ответ в пределах разрешённой генерации. Это не доказывает переполнение контекста.'],
      'recovery-budget-exhausted':['Исчерпан бюджет восстановления','Дальнейшие автоматические попытки запрещены установленной политикой.'],
      'csharp-compilation-failed':['Ошибка компиляции C#','Сборка не подтверждена; смотри коды ошибок и исходники.'],
      'dotnet-build-failed':['Ошибка сборки .NET','Сборка завершилась неуспешно.'],
      'nuget-restore-failed':['Ошибка восстановления NuGet','Не подтверждено восстановление зависимостей.'],
      'green-repeated-failure':['Повторное падение тестов после исправления','Harness не смог подтвердить исправление на повторных проверках.'],
      'green-repair-limit':['Исчерпаны попытки исправления GREEN','Последняя доверенная проверка не подтверждает прохождение тестов.'],
      'green-test-failure':['Тесты после реализации не прошли','Есть фактические падения тестов; причина в коде или тестах требует подтверждения.'],
      'green-test-defect':['Подтверждён дефект тестов','Диагностика указывает на тесты; исправление не было принято.'],
      'green-contract-defect':['Дефект контракта','Независимая диагностика выявила проблему контракта.'],
      'green-insufficient-evidence':['Недостаточно доказательств','Нельзя надёжно выбрать владельца исправления.'],
      'red-not-demonstrated':['Ожидаемое падение не подтверждено','Тесты не доказали отсутствие требуемого поведения до реализации.'],
      'invalid-red-contract':['Некорректный контракт RED','Harness не смог подтвердить допустимые ожидаемые падения.'],
      'red-test-quality-failed':['Не пройдена проверка качества тестов','Обнаружены дефекты тестов; переход к реализации не подтверждён.'],
      'red-test-inventory-changed':['Изменился набор тестов','Нельзя принять результат с потерянными или изменёнными обязательными сценариями.'],
      'planning-self-check-failed':['План не прошёл самопроверку','Planning не представил допустимый план в рамках разрешённых попыток.'],
      'invalid-plan-scope':['Некорректная область плана','Пути или критерии нарушают проверяемые ограничения.'],
      'plan-review-blocked':['План не прошёл независимое ревью','План не принят; реализация не разрешена.'],
      'testing-scope-no-progress':['Регистрация тестов без прогресса','Повторно отклонены одни и те же поля. Harness остановил цикл; смотри переданные параметры и точную причину.'],
      'testing-self-check-failed':['Тестирование не прошло самопроверку','Не получены необходимые подтверждения качества или исполнения тестов.'],
      'test-execution-unverified':['Выполнение тестов не подтверждено','Ошибка запуска или отсутствие результатов не считается RED или GREEN.'],
      'test-execution-timeout':['Истёк срок выполнения тестов','Не получен завершённый результат контролируемого запуска.'],
      'fingerprint-timeout':['Истёк срок проверки рабочего дерева','Harness не может подтвердить актуальность входных данных.'],
      'fingerprint-unavailable':['Проверка рабочего дерева недоступна','Актуальность результата не доказана.'],
      'concurrent-workspace-change':['Рабочее дерево изменилось во время проверки','Старые доказательства не могут быть приняты.'],
      'workspace-lock':['Рабочее дерево заблокировано','Harness не получил исключительное владение рабочей областью.'],
      'filesystem-access-failed':['Ошибка доступа к файлам','Изучите точный путь и диагностику операции.'],
      'access-denied-unclassified':['Отказано в доступе','Причина отказа не установлена; нельзя автоматически считать это ошибкой ACL.'],
      'process-monitoring-failed':['Ошибка наблюдения за процессом','Завершение процесса не удалось подтвердить.'],
      'process-start-failed':['Не удалось запустить процесс','Контролируемый процесс не был успешно запущен.'],
      'sandbox-preflight-failed':['Не пройдена проверка рабочей среды','Не подтверждены необходимые разрешения нативного sandbox.'],
      'cleanup-unconfirmed':['Очистка не подтверждена','Безопасное завершение операций Harness не доказано.']
    }
    const line=(parent,title,value)=>{if(value!==undefined&&value!==null&&value!=='')parent.append(el('div','diagnostic-line',title+': '+String(value)))}
    function section(parent,key,title,defaultOpen=false){
      const s=el('details','diagnostic-section'),h=el('summary','',title)
      s.open=diagnosticChoices.get(key)??defaultOpen;s.append(h)
      h.addEventListener('click',()=>diagnosticChoices.set(key,!s.open));parent.append(s);return s
    }
    function showCheck(parent,c){
      if(!c)return
      line(parent,'Проверка',[c.kind,c.classifier,c.outcome,c.status].filter(Boolean).join(' · '))
      line(parent,'Диагностика',c.summary??c.reason)
      const counts=[['Прошло',c.passed],['Упало',c.failed],['Пропущено',c.skipped]].filter(([,v])=>Number.isFinite(v)).map(([k,v])=>k+': '+v)
      if(counts.length)line(parent,'Тесты',counts.join(' · '))
      line(parent,'Код завершения',c.exitCode)
      for(const x of [...(c.compileErrors??[]),...(c.sdkDiagnostics??[])])line(parent,[x.code,x.path&&x.path+(x.line?':'+x.line:'')].filter(Boolean).join(' ')||'Ошибка сборки',x.message)
      for(const x of c.failures??[])line(parent,x.name||'Тест',x.message)
      if(c.omittedFailures)line(parent,'Дополнительные падения не показаны',c.omittedFailures)
      if(c.omittedCompileErrors)line(parent,'Дополнительные ошибки компиляции не показаны',c.omittedCompileErrors)
      if(c.independentDiagnosis){line(parent,'Независимая интерпретация агента',c.independentDiagnosis.classification);line(parent,'Обоснование',c.independentDiagnosis.detail??c.independentDiagnosis.reason)}
      if(c.repeats)line(parent,'Повторения',c.repeats)
      line(parent,'Прогресс восстановления',c.recoveryProgress)
    }
    function showEvent(parent,row,run){
      const x=row.event??{}
      const label={check:'Результат контролируемой проверки','green-verdict':'Решение Harness о GREEN','tool-error':'Ошибка инструмента',validation:'Отклонена валидация',recovery:'Восстановление','host-phase':'Решение Harness'}[x.kind]??'Диагностика'
      parent.append(el('div','diagnostic-title',new Date(row.at).toLocaleTimeString()+' · '+label+(row.count>1?' ×'+row.count:'')))
      line(parent,'Этап / инструмент',[x.phase&&phaseLabel(x.phase),x.tool,x.code,x.criterion,x.type].filter(Boolean).join(' · '))
      line(parent,'Задача',x.taskId&&taskLabel(x.taskId,run))
      line(parent,'Описание',x.detail)
      for(const d of x.diagnostics??[])line(parent,[d.code,d.path].filter(Boolean).join(' ')||'Валидация',d.reason??d.detail)
      showCheck(parent,x.check)
    }
    function showFailure(r){
      const target=$('#failure-report');target.replaceChildren()
      if(!['blocked','cancelled'].includes(r.status))return
      const v=r.failure??{reason:r.detail},root=el('section','diagnostics')
      const title=r.status==='cancelled'?'Почему выполнение остановлено':'Почему задача не завершилась'
      root.append(el('h3','',title))
      const code=v.failureClass,meaning=failureLabels[code]
      if(meaning){root.append(el('div','diagnostic-title',meaning[0]),el('div','diagnostic-line',meaning[1]))}
      else root.append(el('div','diagnostic-line','Точная первопричина не классифицирована. Ниже приведены наблюдения Harness.'))
      line(root,'Этап',phaseLabel(v.failedStage??r.lastWorkPhase));line(root,'Задача',r.lastWorkTaskId&&taskLabel(r.lastWorkTaskId,r))
      line(root,'Код причины',code);line(root,'Причина остановки (Harness)',v.reason??r.detail)
      const last=v.lastFailure
      if(last){const s=section(root,r.id+':last','Последняя подтверждённая диагностика',true);showCheck(s,last)}
      if(v.planningDiagnostics?.length||Object.keys(v.planningMetrics??{}).length){
        const s=section(root,r.id+':plan','Проверки плана')
        for(const [k,n] of Object.entries(v.planningMetrics??{}))line(s,({actualActivations:'Активации',restarts:'Перезапуски',selfChecks:'Самопроверки',rejectedSelfChecks:'Отклонённые самопроверки',reviewProtocolRejected:'Отклонения ревью',rejectedSubmissions:'Отклонённые планы'})[k]??k,n)
        for(const x of v.planningDiagnostics??[])line(s,[x.code,x.path].filter(Boolean).join(' ')||'План',x.reason??x.detail)
      }
      if(v.recovery?.length){
        const s=section(root,r.id+':recovery','Что Harness пытался исправить',true)
        for(const x of v.recovery){
          line(s,taskLabel(x.taskId,r),'попытки: '+(x.attempts??'—')+' · перезапуски: '+(x.restarts??'—')+' · повторные диагностики: '+(x.additionalDiagnoses??'—'))
          line(s,'Состояние восстановления',x.recoveryPhase)
          for(const h of x.history??[])line(s,h.kind??'Проверка','ошибок: '+(h.errors??'—')+' · прогресс: '+(h.progress??'не установлен'))
        }
      }
      if(v.fingerprint?.lastFailure?.reason){const s=section(root,r.id+':fp','Ошибка проверки рабочего дерева');line(s,'Операция',v.fingerprint.lastFailure.operation);line(s,'Причина',v.fingerprint.lastFailure.reason)}
      if(v.rollback){line(root,'Откат',v.rollback.status);line(root,'Диагностика отката',v.rollback.reason)}
      if(v.recommendedAction){const s=section(root,r.id+':action','Рекомендация Harness');line(s,'Исходная инструкция',v.recommendedAction)}
      const recent=(r.diagnostics??[]).filter(x=>!x.event?.agentId)
      if(recent.length){const s=section(root,r.id+':host','Хронология проверок и решений Harness ('+recent.length+')');for(const x of recent)showEvent(s,x,r)}
      if(r.omittedDiagnostics)line(root,'Более ранние события исключены из ограниченного журнала',r.omittedDiagnostics)
      target.append(root)
    }
    function render(force=false){
      const runs=snapshot.runs
      if(followLatest||!runs.some(r=>r.id===selected))selected=runs[0]?.id??''
      const r=runs.find(r=>r.id===selected),key=r?r.id+':'+r.revision:'empty'
      if(force||revision!==key){
        revision=key;select.replaceChildren(...runs.map(r=>{const o=el('option','',new Date(r.startedAt).toLocaleTimeString()+' · '+r.sessionId.slice(0,12));o.value=r.id;return o}));select.value=selected
        $('.route').replaceChildren();$('#history').replaceChildren();$('#failure-report').replaceChildren()
        if(!r){displayedGroups=[];$('#status').style.color='';$('#status').textContent='Ожидаем запуск Harness';$('#workspace').textContent='';$('#phase').textContent='';$('#task-progress').textContent='';$('#history').append(el('div','empty','Начни задачу через harness_run. Здесь появятся реальные передачи работы.'));return}
        $('#workspace').textContent=r.workspace+' · сессия '+r.sessionId
        const current=r.steps.find(s=>['running','validating'].includes(s.status))
        $('#status').style.color=r.status==='blocked'||r.status==='cancelled'?'#f87171':r.status==='completed'?'#4ade80':r.status==='running'?'#c49a36':'#8bd4ff'
        $('#status').textContent=(r.status!=='running'?runLabel(r.status):current?'Сейчас работает: '+label(current):'Сейчас работает Harness')
        const shownPhase=r.status==='blocked'?(r.lastWorkPhase??r.phase):r.phase
        $('#phase').textContent='Этап: '+phaseLabel(shownPhase)+(r.taskId?' · '+taskLabel(r.taskId,r):'')+(r.detail?' · '+r.detail:'')
        $('#task-progress').textContent=taskProgress(r)
        showFailure(r)
        for(const k of diagnosticChoices.keys())if(!runs.some(x=>k.startsWith(x.id+':')))diagnosticChoices.delete(k)
        displayedGroups=routeGroups(r)
        for(const id of collapsedByRun.keys())if(!runs.some(x=>x.id===id))collapsedByRun.delete(id)
        let choices=collapsedByRun.get(r.id);if(!choices){choices=new Map();collapsedByRun.set(r.id,choices)}
        for(const g of displayedGroups){
          const state=groupState(g,r),group=el('details','route-group '+state.tone),summary=el('summary','group-head')
          const heading=g.taskId?taskLabel(g.taskId,r)+(g.objective?' · '+g.objective:''):g.key==='common:plan'?'Общие этапы · Планирование':'Общие этапы · Итоговая проверка'
          const meta=el('span','group-meta'),duration=el('span','')
          duration.dataset.groupDuration=g.key
          meta.append(el('span','',g.steps.filter(s=>!s.host&&s.role!=='main').length+' эт.'),duration,el('span','group-status '+state.tone,state.text))
          summary.append(el('span','group-title',heading),meta)
          group.append(summary)
          group.open=choices.get(g.key)!==false
          // Record only explicit interaction, not synthetic toggle events caused
          // by rebuilding the DOM on each journal revision.
          summary.addEventListener('click',()=>choices.set(g.key,!group.open))
          const nodes=el('div','group-nodes')
          if(!g.steps.length)nodes.append(el('div','muted','Ещё не начата'))
          for(const [i,s] of g.steps.entries()){
            if(i)nodes.append(el('span','arrow','→'))
            const n=el('div','node '+tone(s.status),s.host?s.title:(s.role==='main'?'':'#'+s.order+' · ')+label(s))
            if(s.host)n.append(el('small','',s.detail))
            else if(s.role==='main')n.append(el('small','','Постановка задачи'))
            else{
              n.append(el('small','',[labels[s.role]??'Агент',...counters(s)].join(' · ')),el('small','',states[s.status]??'Неизвестное состояние'))
              if(s.repairAttempt>1||s.diagnosticCodes?.length)n.append(el('small','',[s.repairAttempt>1?'Исправление '+s.repairAttempt:'',...(s.diagnosticCodes??[])].filter(Boolean).join(' · ')))
            }
            if(!s.host&&s.role!=='main'&&tone(s.status)==='bad'){
              const b=el('button','diagnostic-link','Почему не получилось?');b.type='button';b.onclick=()=>{const target=shadow.getElementById('diagnostic-step-'+s.order);if(target){target.open=true;diagnosticChoices.set(r.id+':step:'+s.order,true);target.scrollIntoView({block:'center'});target.querySelector('summary')?.focus()}};n.append(b)
            }
            if(s.host&&tone(s.status)==='bad'){const b=el('button','diagnostic-link','Причина остановки');b.type='button';b.onclick=()=>$('#failure-report').scrollIntoView({block:'start'});n.append(b)}
            nodes.append(n)
          }
          group.append(nodes);$('.route').append(group)
        }
        if(r.truncated)$('#history').append(el('p','muted','Показаны последние '+r.steps.length+' запусков из '+r.totalSteps+'.'))
        for(const [i,s] of r.steps.entries()){
          const prior=r.steps[i-1],from=prior?label(prior):(r.truncated?'Предыдущий агент':labels.main)
          const item=el('article','handoff '+tone(s.status)),body=el('div'),top=el('div','top'),time=el('span','muted');time.dataset.start=s.startedAt;if(s.endedAt!==null)time.dataset.end=s.endedAt
          top.append(el('span','title',from+' → '+label(s)),time);body.append(top)
          body.append(el('span','tag','#'+s.order),el('span','tag',states[s.status]??s.status))
          if(s.taskId)body.append(el('span','tag',taskLabel(s.taskId,r)));if(s.attempt>1)body.append(el('span','tag','Цикл задачи '+s.attempt));if(s.stageAttempt>1)body.append(el('span','tag','Попытка этапа '+s.stageAttempt));body.append(el('span','tag','Роль: '+(labels[s.role]??s.role)));if(s.repairAttempt>1)body.append(el('span','tag','Исправление '+s.repairAttempt));for(const code of s.diagnosticCodes??[])body.append(el('span','tag',code))
          if(s.objective)body.append(el('div','detail',s.objective))
          if(s.reason)body.append(el('div','detail','Передано: '+s.reason))
          if(s.detail)body.append(el('div','detail','Ответ агента / решение Harness: '+s.detail))
          const events=(r.diagnostics??[]).filter(x=>x.event?.agentId===s.id)
          if(events.length||tone(s.status)==='bad'){
            const detail=section(body,r.id+':step:'+s.order,'Подробная диагностика этапа'+(events.length?' ('+events.length+')':''),false);detail.id='diagnostic-step-'+s.order
            line(detail,'Статус',states[s.status]);line(detail,'Что было передано',s.reason);line(detail,'Результат этапа',s.detail)
            for(const event of events)showEvent(detail,event,r)
            if(!events.length)line(detail,'Примечание','Отдельные диагностические события не сохранены; причина выше — доступное сообщение этапа.')
          }
          body.append(el('div','muted','Агент: '+s.id));item.append(el('div','bar'),body);$('#history').append(item)
        }
      }
      const now=Date.now(),durations=new Map(displayedGroups.map(g=>[g.key,groupDuration(g,now)]))
      shadow.querySelectorAll('[data-group-duration]').forEach(e=>{e.textContent='Работа агентов: '+Math.floor((durations.get(e.dataset.groupDuration)??0)/1000)+' с'})
      shadow.querySelectorAll('[data-start]').forEach(e=>{e.textContent=seconds(Number(e.dataset.start),e.dataset.end?Number(e.dataset.end):null)})
    }
    async function poll(){
      if(!open||document.hidden)return
      const mine=epoch,requestController=new AbortController();controller=requestController
      const deadline=setTimeout(()=>requestController.abort(),5000)
      try{
        const headers={'x-harness-handoff-token':options.token};if(etag)headers['If-None-Match']=etag
        const response=await fetch(options.path,{headers,cache:'no-store',signal:requestController.signal})
        if(response.status===304){if(mine===epoch){$('#connection').textContent='Наблюдение подключено';render()}return}
        if(!response.ok)throw Error('HTTP '+response.status)
        const next=await response.json();if(mine===epoch){snapshot=next;etag=response.headers.get('ETag')??'';$('#connection').textContent='Наблюдение подключено';render()}
      }catch(e){if(mine===epoch)$('#connection').textContent='Связь потеряна: '+e.message+' · последнее состояние сохранено'}
      finally{clearTimeout(deadline);if(controller===requestController)controller=undefined;if(mine===epoch&&open&&!document.hidden)timer=setTimeout(poll,1000)}
    }
    function stop(){epoch++;clearTimeout(timer);controller?.abort();controller=undefined}
    function close(){open=false;panel.hidden=true;launch.hidden=false;stop();priorFocus?.focus?.()}
    launch.onclick=()=>{priorFocus=document.activeElement;open=true;panel.hidden=false;launch.hidden=true;$('.close').focus();poll()}
    $('.close').onclick=close
    select.onchange=()=>{selected=select.value;followLatest=select.selectedIndex===0;render(true)}
    const visibility=()=>{stop();if(open&&!document.hidden)poll()}
    const keys=e=>{if(!open)return;if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close()}else if(e.key==='Tab'){const xs=[select,$('.close'),...shadow.querySelectorAll('.group-head,.diagnostic-link,.diagnostic-section summary')],at=shadow.activeElement;if(!e.shiftKey&&at===xs.at(-1)){e.preventDefault();xs[0].focus()}else if(e.shiftKey&&at===xs[0]){e.preventDefault();xs.at(-1).focus()}}}
    document.addEventListener('visibilitychange',visibility);shadow.addEventListener('keydown',keys)
    window.addEventListener('pagehide',stop,{once:true})
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});else boot()
}
