// Shared rendering for the native Conversation View and the opt-in legacy overlay.
export function mountHandoffPanel(options,view){
  const boot=()=>{
    const embedded=!!options.container,lifetime=new AbortController()
    const host=document.createElement('div')
    if(embedded){host.style.cssText='display:block;width:100%;height:100%;min-height:0';options.container.append(host)}
    else{document.getElementById('harness-dsh-handoffs')?.remove();host.id='harness-dsh-handoffs';document.body.append(host)}
    const shadow=host.attachShadow({mode:'open'})
    shadow.innerHTML=`<style>
      :host{all:initial;color-scheme:dark;font:14px system-ui,sans-serif;color:#e7edf7}
      *{box-sizing:border-box}button,select{font:inherit;color:inherit;background:#1a2538;border:1px solid #43536e;border-radius:9px;padding:8px 12px;cursor:pointer}
      button:focus-visible,select:focus-visible{outline:2px solid #73c9ff;outline-offset:3px}
      .launch{position:fixed;right:20px;bottom:76px;z-index:10000;box-shadow:0 8px 30px #0006}
      .panel{position:fixed;inset:7vh 4vw;z-index:10001;background:#0c1422;border:1px solid #34445d;border-radius:18px;box-shadow:0 24px 90px #0009;display:flex;flex-direction:column;overflow:hidden}
      [hidden]{display:none!important}header{display:flex;align-items:center;gap:14px;padding:18px 22px;border-bottom:1px solid #28374f}h2{font-size:18px;margin:0;flex:1}select{max-width:45%}
      .meta{padding:14px 22px;color:#aabbd2;line-height:1.6;overflow-wrap:anywhere}#phase{max-height:112px;overflow:auto;white-space:pre-wrap}.state{color:#8bd4ff;font-weight:600}.content{overflow:auto;padding:0 22px 24px;flex:1}
      .route{display:flex;flex-direction:column;gap:12px;margin:12px 0 24px}.route-group{min-width:0;border:1px solid #35465f;border-radius:13px;background:#101a2a;overflow:hidden}.route-group.active{border-color:#c49a36;background:#443719}.route-group.good{border-color:#65c991;background:#153e27}.route-group.bad{border-color:#e46a75;background:#400d16}.group-head{display:flex;align-items:center;gap:9px;padding:12px 14px;cursor:pointer;list-style:none}.group-head::-webkit-details-marker{display:none}.group-head:focus-visible{outline:2px solid #73c9ff;outline-offset:-3px}.group-head::before{content:'▸';color:#91a5c0}.route-group[open]>.group-head::before{content:'▾'}.group-title{min-width:0;flex:1;font-weight:650;overflow-wrap:anywhere}.group-meta{display:flex;align-items:center;gap:10px;flex-wrap:wrap;color:#91a5c0;font-size:12px}.group-status{font-weight:600}.group-status.good{color:#86efac}.group-status.active{color:#d2b16a}.group-status.bad{color:#fda4af}.route-group:is(.good,.active,.bad) .group-meta,.route-group:is(.good,.active,.bad) .group-head::before{color:#f1f5f9}.group-nodes{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:0 14px 14px}.route-group:not([open]) .group-head{padding-bottom:12px}.node{text-align:left;padding:12px 16px;border:1px solid #40516c;border-radius:12px;background:#172238;min-width:130px;max-width:100%;overflow-wrap:anywhere}.node[aria-expanded=true]{outline:2px solid #73c9ff;outline-offset:3px}.node small{display:block;color:#aabbd2;margin-top:5px}.node.active{border:2px solid #d2b16a;background:#c49a36;color:#211700;box-shadow:0 0 16px #c49a3620}.node.good{border:2px solid #86efac;background:seagreen;color:#000}.node.bad{border:2px solid #fda4af;background:maroon;color:#fff}.node.good small{color:#000}.node.bad small{color:#fff}.node.active small{color:#302200}.node.pending{border-color:#64748b}.node.rework{border-color:#f59e0b;background:#382a17}.arrow{color:#7b9cbd;font-size:24px}
      .handoff{display:grid;grid-template-columns:6px 1fr;gap:14px;background:#141e30;border:1px solid #2e405a;border-radius:12px;margin:10px 0;padding:14px}.bar{border-radius:4px;background:#4d698e}.handoff.active{border-color:#d2b16a;background:#c49a36;color:#211700}.handoff.good{border-color:#86efac;background:seagreen;color:#000}.handoff.bad{border-color:#fda4af;background:maroon;color:#fff}.handoff.active .bar{background:#795500}.handoff.good .bar{background:#bbf7d0}.handoff.bad .bar{background:#fecdd3}.handoff.rework .bar{background:#f59e0b}.top{display:flex;gap:12px;justify-content:space-between}.title{font-weight:650}.detail{color:#bdcbe0;white-space:pre-wrap;overflow-wrap:anywhere;margin-top:8px}.muted{color:#91a5c0;font-size:12px;line-height:1.5}.tag{display:inline-block;background:#23354e;border-radius:5px;padding:2px 6px;margin:6px 5px 0 0;font-size:12px}.handoff.good :is(.detail,.muted){color:#000}.handoff.bad :is(.detail,.muted){color:#fff}.handoff.good .tag{background:#ffffff40;color:#000}.handoff.bad .tag{background:#0003;color:#fff}.handoff.active :is(.detail,.muted){color:#302200}.handoff.active .tag{background:#79550026;color:#211700}
      .diagnostics{margin:12px 0 20px;padding:16px;border:1px solid #e46a75;border-radius:12px;background:#30141d;color:#fff;overflow-wrap:anywhere}.diagnostics h3{margin:0 0 10px;font-size:17px}.diagnostic-section{margin:9px 0;padding:10px;border:1px solid #64748b;border-radius:8px;background:#182334;color:#e7edf7}.diagnostic-section summary{cursor:pointer;font-weight:650}.diagnostic-line{white-space:pre-wrap;overflow-wrap:anywhere;margin:6px 0;font-size:13px;line-height:1.55}.diagnostic-link{display:inline-block;border:1px solid;border-radius:7px;font-size:12px;padding:4px 7px;margin-top:7px;background:#39121b;border-color:#fda4af;color:#fff}.diagnostic-link:focus-visible,.diagnostic-section summary:focus-visible{outline:2px solid #73c9ff}.diagnostic-title{font-weight:650;margin-top:10px}.note{border-top:1px solid #28374f;color:#91a5c0;font-size:12px;padding:12px 22px}.empty{padding:30px 0;color:#aabbd2}#connection{color:#aabbd2;font-size:12px}@media(max-width:650px){.panel{inset:2vh 2vw}header{flex-wrap:wrap}select{max-width:100%;width:100%}.node{min-width:110px}.group-head{flex-wrap:wrap}.group-meta{width:100%;padding-left:20px}.group-nodes{padding:0 10px 10px}}
      </style><button class="launch" type="button">⇄ Передача работы</button><section class="panel" role="dialog" aria-modal="true" aria-label="Передача работы между агентами" hidden><header><h2>Передача работы</h2><select aria-label="Запуск Harness"></select><button class="close" type="button" aria-label="Закрыть">Закрыть</button></header><div class="meta"><div id="connection">Подключение…</div><div id="status" class="state"></div><div id="workspace"></div><div id="phase"></div><div id="task-progress"></div></div><div class="content"><div class="route"></div><div id="failure-report"></div><div id="history"></div></div><div class="note">Кубики сгруппированы по задачам; номера сохраняют фактический порядок запуска. Общие этапы вынесены отдельно. Нажмите на кубик, чтобы увидеть подробности выбранного этапа; повторное нажатие скроет их. Агенты выполняют свои проверки через инструменты Harness. Harness независимо принимает результат. Ожидаемые падения до реализации подтверждают, что тесты обнаруживают отсутствующее поведение.</div></section>`
    const $=s=>shadow.querySelector(s),panel=$('.panel'),launch=$('.launch'),select=$('select')
    if(embedded){
      panel.style.cssText='position:relative;inset:auto;height:100%;border:0;border-radius:0;box-shadow:none'
      panel.removeAttribute('role');panel.removeAttribute('aria-modal');panel.hidden=false;launch.hidden=true;$('.close').hidden=true
    }
    // Keep localized display names separate from stable journal identifiers.
    const {labels,states,label,phaseLabel,taskLabel,taskProgress,runLabel,routeGroups,groupState,groupDuration,formatDuration,formatOutputTokens,formatContextUsage,counters,tone}=view
    let open=embedded,timer,controller,epoch=0,snapshot={runs:[]},selected='',revision='',priorFocus,followLatest=true,etag=''
    // Store user collapse choices across polling; bound by retained run IDs.
    const collapsedByRun=new Map()
    let displayedGroups=[],detailRun='',selectedStep=null
    const diagnosticChoices=new Map(),traceResults=new Map()
    const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e}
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
      if(x.kind==='tool-error'&&x.sessionId&&x.callId){
        const button=el('button','diagnostic-link','Найти событие DSH'),status=el('div','diagnostic-line')
        const key=JSON.stringify([run.id,x.sessionId,x.callId])
        button.type='button';status.textContent=traceResults.get(key)??'';parent.append(button,status)
        button.onclick=async()=>{
          button.disabled=true;status.textContent='Поиск в журнале DSH…'
          try{
            const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(5000)])
            let trace
            if(options.trace)trace=await options.trace(run.id,x.sessionId,x.callId,signal)
            else{
              const response=await fetch(options.path,{headers:{'x-harness-handoff-token':options.token,'x-harness-trace':encodeURIComponent(JSON.stringify([run.id,x.sessionId,x.callId]))},cache:'no-store',signal})
              if(!response.ok)throw Error('HTTP '+response.status)
              trace=await response.json()
            }
            const label='Сессия '+trace.sessionId+' · вызов #'+trace.callSeq+' · результат #'+trace.resultSeq
            traceResults.set(key,label);status.textContent=label
          }catch{status.textContent='Событие пока недоступно в журнале DSH.'}finally{button.disabled=false}
        }
      }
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
        const focused=shadow.activeElement?.dataset.stepKey
        if(detailRun!==selected){detailRun=selected;selectedStep=null}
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
        for(const k of diagnosticChoices.keys())if(!runs.some(x=>k.startsWith(x.id+':')))diagnosticChoices.delete(k)
        for(const key of traceResults.keys()){
          const [runId,sessionId,callId]=JSON.parse(key)
          if(!runs.some(r=>r.id===runId&&r.diagnostics?.some(d=>d.event?.sessionId===sessionId&&d.event?.callId===callId)))traceResults.delete(key)
        }
        displayedGroups=routeGroups(r)
        for(const id of collapsedByRun.keys())if(!runs.some(x=>x.id===id))collapsedByRun.delete(id)
        let choices=collapsedByRun.get(r.id);if(!choices){choices=new Map();collapsedByRun.set(r.id,choices)}
        let selectedCard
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
            const stepKey=s.host?'host:'+g.key+':'+s.title+':'+s.detail:'step:'+s.order
            const expanded=selectedStep===stepKey
            if(expanded)selectedCard=s
            const n=el('button','node '+tone(s.status),s.host?s.title:(s.role==='main'?'':'#'+s.order+' · ')+label(s))
            n.type='button';n.dataset.stepKey=stepKey;n.setAttribute('aria-expanded',String(expanded));n.setAttribute('aria-controls',s.host&&tone(s.status)==='bad'?'failure-report':'history')
            n.onclick=()=>{selectedStep=expanded?null:stepKey;render(true);if(selectedStep)$('#'+n.getAttribute('aria-controls')).firstElementChild?.scrollIntoView({block:'nearest'})}
            if(s.host)n.append(el('small','',s.detail))
            else if(s.role==='main')n.append(el('small','','Постановка задачи'))
            else{
              n.append(el('small','',[labels[s.role]??'Агент',...counters(s)].join(' · ')),el('small','',states[s.status]??'Неизвестное состояние'))
              if(s.role==='knowledge'||s.status==='running'){const time=el('small','');time.dataset.start=s.startedAt;if(s.endedAt!==null)time.dataset.end=s.endedAt;n.append(time)}
              if(s.role!=='knowledge'&&s.status==='running'){
                const context=el('small','',formatContextUsage(s.contextUsage)||'Контекст: —')
                context.title='Текущая занятость контекста агента / размер окна модели. ≈ — оценка DSH и незавершённой генерации; после сокращения истории значение может уменьшиться.'
                n.append(context)
              }
              if(s.repairAttempt>1||s.diagnosticCodes?.length)n.append(el('small','',[s.repairAttempt>1?'Исправление '+s.repairAttempt:'',...(s.diagnosticCodes??[])].filter(Boolean).join(' · ')))
            }
            if(!s.host&&s.role!=='main'&&tone(s.status)==='bad'){
              n.append(el('span','diagnostic-link','Почему не получилось?'))
            }
            if(s.host&&tone(s.status)==='bad')n.append(el('span','diagnostic-link','Причина остановки'))
            nodes.append(n)
          }
          group.append(nodes);$('.route').append(group)
        }
        if(!selectedCard)selectedStep=null
        else if(selectedCard.host){
          if(tone(selectedCard.status)==='bad')showFailure(r)
          else{const item=el('article','handoff active');item.append(el('div','bar'),el('div','title',selectedCard.title+' · '+selectedCard.detail));$('#history').append(item)}
        }else if(selectedCard.role==='main'){
          const body=el('div');body.append(el('div','title','Координатор · Постановка задачи'))
          line(body,'Начало запуска',new Date(r.startedAt).toLocaleTimeString());line(body,'Рабочая область',r.workspace);line(body,'Сессия',r.sessionId)
          const item=el('article','handoff good');item.append(el('div','bar'),body);$('#history').append(item)
        }else{
          const s=selectedCard,i=r.steps.findIndex(x=>x.order===s.order)
          const prior=r.steps[i-1],from=prior?label(prior):(r.truncated?'Предыдущий агент':labels.main)
          const item=el('article','handoff '+tone(s.status)),body=el('div'),top=el('div','top'),time=el('span','muted');time.dataset.start=s.startedAt;if(s.endedAt!==null)time.dataset.end=s.endedAt
          top.append(el('span','title',from+' → '+label(s)),time);body.append(top)
          body.append(el('span','tag','#'+s.order),el('span','tag',states[s.status]??s.status))
          if(s.taskId)body.append(el('span','tag',taskLabel(s.taskId,r)));if(s.attempt>1)body.append(el('span','tag','Цикл задачи '+s.attempt));if(s.stageAttempt>1)body.append(el('span','tag','Попытка этапа '+s.stageAttempt));body.append(el('span','tag','Роль: '+(labels[s.role]??s.role)));if(s.repairAttempt>1)body.append(el('span','tag','Исправление '+s.repairAttempt));for(const code of s.diagnosticCodes??[])body.append(el('span','tag',code))
          if(s.contextUsage)body.append(el('span','tag',formatContextUsage(s.contextUsage)))
          if(s.tokenUsage)body.append(el('span','tag',formatOutputTokens(s.tokenUsage)))
          if(s.objective)body.append(el('div','detail',s.objective))
          if(s.reason)body.append(el('div','detail','Передано: '+s.reason))
          if(s.detail)body.append(el('div','detail',(s.role==='knowledge'?'Результат Discovery: ':'Ответ агента / решение Harness: ')+s.detail))
          const events=(r.diagnostics??[]).filter(x=>x.event?.agentId===s.id)
          if(events.length||tone(s.status)==='bad'){
            const detail=section(body,r.id+':step:'+s.order,'Подробная диагностика этапа'+(events.length?' ('+events.length+')':''),tone(s.status)==='bad');detail.id='diagnostic-step-'+s.order
            line(detail,'Статус',states[s.status]);line(detail,'Что было передано',s.reason);line(detail,'Результат этапа',s.detail)
            for(const event of events)showEvent(detail,event,r)
            if(!events.length)line(detail,'Примечание','Отдельные диагностические события не сохранены; причина выше — доступное сообщение этапа.')
          }
          body.append(el('div','muted','Агент: '+s.id));item.append(el('div','bar'),body);$('#history').append(item)
        }
        if(focused)[...shadow.querySelectorAll('[data-step-key]')].find(n=>n.dataset.stepKey===focused)?.focus({preventScroll:true})
      }
      const now=Date.now(),durations=new Map(displayedGroups.map(g=>[g.key,groupDuration(g,now)]))
      shadow.querySelectorAll('[data-group-duration]').forEach(e=>{e.textContent='Время этапов: '+formatDuration(durations.get(e.dataset.groupDuration)??0)})
      shadow.querySelectorAll('[data-start]').forEach(e=>{e.textContent=formatDuration((e.dataset.end?Number(e.dataset.end):now)-Number(e.dataset.start))})
    }
    async function poll(){
      if(!open||document.hidden)return
      const mine=epoch,requestController=new AbortController();controller=requestController
      const deadline=setTimeout(()=>requestController.abort(),embedded?30000:5000)
      let connected=false
      try{
        let next,nextRevision=etag
        if(options.watch){
          next=await options.watch(etag,requestController.signal)
          if(!next||!Array.isArray(next.runs)||typeof next.revision!=='string')throw Error('Некорректный ответ DSH')
          nextRevision=next.revision
        }else{
          const headers={'x-harness-handoff-token':options.token};if(etag)headers['If-None-Match']=etag
          const response=await fetch(options.path,{headers,cache:'no-store',signal:requestController.signal})
          if(response.status!==304){
            if(!response.ok)throw Error('HTTP '+response.status)
            next=await response.json()
            if(!next||!Array.isArray(next.runs))throw Error('Некорректный ответ DSH')
            nextRevision=response.headers.get('ETag')??''
          }
        }
        if(mine===epoch){
          if(next){snapshot=next;etag=nextRevision}
          $('#connection').textContent='Наблюдение подключено';render();connected=true
        }
      }catch(e){if(mine===epoch)$('#connection').textContent='Связь потеряна: '+e.message+' · последнее состояние сохранено'}
      finally{clearTimeout(deadline);if(controller===requestController)controller=undefined;if(mine===epoch&&open&&!document.hidden)timer=setTimeout(poll,embedded&&connected?0:1000)}
    }
    function stop(){epoch++;clearTimeout(timer);controller?.abort();controller=undefined}
    function close(){open=false;panel.hidden=true;launch.hidden=false;stop();priorFocus?.focus?.()}
    launch.onclick=()=>{priorFocus=document.activeElement;open=true;panel.hidden=false;launch.hidden=true;$('.close').focus();poll()}
    $('.close').onclick=close
    select.onchange=()=>{selected=select.value;followLatest=select.selectedIndex===0;render(true)}
    const visibility=()=>{stop();if(open&&!document.hidden)poll()}
    const keys=e=>{if(!open)return;if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close()}else if(e.key==='Tab'){const xs=[select,$('.close'),...[...shadow.querySelectorAll('.group-head,.node,.diagnostic-section summary,button.diagnostic-link')].filter(e=>e.getClientRects().length)],at=shadow.activeElement;if(!e.shiftKey&&at===xs.at(-1)){e.preventDefault();xs[0].focus()}else if(e.shiftKey&&at===xs[0]){e.preventDefault();xs.at(-1).focus()}}}
    document.addEventListener('visibilitychange',visibility,{signal:lifetime.signal});if(!embedded)shadow.addEventListener('keydown',keys,{signal:lifetime.signal})
    window.addEventListener('pagehide',stop,{once:true,signal:lifetime.signal})
    const clock=embedded?setInterval(()=>{if(open&&!document.hidden)render()},1000):undefined
    if(embedded){render();poll()}
    return ()=>{open=false;stop();lifetime.abort();clearInterval(clock);host.remove()}
  }
  if(options.container||document.readyState!=='loading')return boot()
  document.addEventListener('DOMContentLoaded',boot,{once:true})
}
