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
      .route{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:12px 0 24px}.node{padding:12px 16px;border:1px solid #40516c;border-radius:12px;background:#172238;min-width:130px}.node small{display:block;color:#aabbd2;margin-top:5px}.node.active{border:2px solid #facc15;background:#423614;box-shadow:0 0 20px #facc1530}.node.good{border-color:#22c55e;background:#153526}.node.bad{border:2px solid #ef4444;background:#431e28;color:#fecaca}.node.pending{border-color:#64748b}.node.rework{border-color:#f59e0b;background:#382a17}.arrow{color:#7b9cbd;font-size:24px}
      .handoff{display:grid;grid-template-columns:6px 1fr;gap:14px;background:#141e30;border:1px solid #2e405a;border-radius:12px;margin:10px 0;padding:14px}.bar{border-radius:4px;background:#4d698e}.handoff.active{border-color:#facc15}.handoff.good{border-color:#22c55e}.handoff.bad{border-color:#ef4444}.handoff.active .bar{background:#facc15}.handoff.good .bar{background:#22c55e}.handoff.bad .bar{background:#ef4444}.handoff.rework .bar{background:#f59e0b}.top{display:flex;gap:12px;justify-content:space-between}.title{font-weight:650}.detail{color:#bdcbe0;white-space:pre-wrap;overflow-wrap:anywhere;margin-top:8px}.muted{color:#91a5c0;font-size:12px;line-height:1.5}.tag{display:inline-block;background:#23354e;border-radius:5px;padding:2px 6px;margin:6px 5px 0 0;font-size:12px}
      .note{border-top:1px solid #28374f;color:#91a5c0;font-size:12px;padding:12px 22px}.empty{padding:30px 0;color:#aabbd2}#connection{color:#aabbd2;font-size:12px}@media(max-width:650px){.panel{inset:2vh 2vw}header{flex-wrap:wrap}select{max-width:100%;width:100%}.node{min-width:110px}}
      </style><button class="launch" type="button">⇄ Передача работы</button><section class="panel" role="dialog" aria-modal="true" aria-label="Передача работы между агентами" hidden><header><h2>Передача работы</h2><select aria-label="Запуск Harness"></select><button class="close" type="button" aria-label="Закрыть">Закрыть</button></header><div class="meta"><div id="connection">Подключение…</div><div id="status" class="state"></div><div id="workspace"></div><div id="phase"></div></div><div class="content"><div class="route"></div><div id="history"></div></div><div class="note">Фактические активации по порядку: номер, назначение, роль и результат. Агенты выполняют свои проверки через инструменты Harness. Harness независимо принимает результат. Ожидаемые падения до реализации подтверждают, что тесты обнаруживают отсутствующее поведение.</div></section>`
    const $=s=>shadow.querySelector(s),panel=$('.panel'),launch=$('.launch'),select=$('select')
    // Keep localized display names separate from stable journal identifiers.
    const labels={main:'Координатор',planning:'Планировщик',coding:'Разработчик',testing:'Тестировщик',verification:'Проверяющий',reviewing:'Рецензент'}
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
    const label=s=>(stageLabels[s.stage]??labels[s.role]??'Служебный этап')+(s.retry?' (повтор)':'')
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
    const taskLabel=id=>typeof id==='string'&&/^task-\d+$/.test(id)?'Задача '+id.slice(5):id?'Задача '+id:'План целиком'
    const runLabel=status=>'Harness: '+(status==='completed'?'Завершено':states[status]??'Неизвестное состояние')
    let open=false,timer,controller,epoch=0,snapshot={runs:[]},selected='',revision='',priorFocus,followLatest=true,etag=''
    const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e}
    const seconds=(start,end)=>Math.max(0,Math.floor(((end??Date.now())-start)/1000))+' с'
    const tone=s=>['running','validating'].includes(s)?'active':['completed','pass'].includes(s)?'good':['rework','rejected','blocked','cancelled'].includes(s)?'bad':'pending'
    function render(force=false){
      const runs=snapshot.runs
      if(followLatest||!runs.some(r=>r.id===selected))selected=runs[0]?.id??''
      const r=runs.find(r=>r.id===selected),key=r?r.id+':'+r.revision:'empty'
      if(force||revision!==key){
        revision=key;select.replaceChildren(...runs.map(r=>{const o=el('option','',new Date(r.startedAt).toLocaleTimeString()+' · '+r.sessionId.slice(0,12));o.value=r.id;return o}));select.value=selected
        $('.route').replaceChildren();$('#history').replaceChildren()
        if(!r){$('#status').style.color='';$('#status').textContent='Ожидаем запуск Harness';$('#workspace').textContent='';$('#phase').textContent='';$('#history').append(el('div','empty','Начни задачу через harness_run. Здесь появятся реальные передачи работы.'));return}
        $('#workspace').textContent=r.workspace+' · сессия '+r.sessionId
        const current=r.steps.find(s=>['running','validating'].includes(s.status))
        $('#status').style.color=r.status==='blocked'||r.status==='cancelled'?'#f87171':r.status==='completed'?'#4ade80':r.status==='running'?'#facc15':'#8bd4ff'
        $('#status').textContent=(r.status!=='running'?runLabel(r.status):current?'Сейчас работает: '+label(current):'Сейчас работает Harness')
        const shownPhase=r.status==='blocked'?(r.lastWorkPhase??r.phase):r.phase
        $('#phase').textContent='Этап: '+phaseLabel(shownPhase)+(r.taskId?' · '+taskLabel(r.taskId):'')+(r.detail?' · '+r.detail:'')
        const seq=[{role:'main',status:'completed',order:0},...r.steps]
        for(const [i,s] of seq.entries()){
          if(i)$('.route').append(el('span','arrow','→'))
          const n=el('div','node '+tone(s.status),(s.role==='main'?'':'#'+s.order+' · ')+label(s));n.append(el('small','',s.role==='main'?'Постановка задачи':taskLabel(s.taskId)+' · '+(labels[s.role]??s.role)+(s.attempt?' · цикл '+s.attempt:'')+(s.stageAttempt?' · попытка этапа '+s.stageAttempt:'')));if(s.role!=='main')n.append(el('small','',states[s.status]??s.status));if(s.repairAttempt||s.diagnosticCodes?.length)n.append(el('small','',[s.repairAttempt?'Исправление '+s.repairAttempt:'',...(s.diagnosticCodes??[])].filter(Boolean).join(' · ')));$('.route').append(n)
        }
        if(r.status==='running'&&!current){
          $('.route').append(el('span','arrow','→'))
          const n=el('div','node active','Harness · '+phaseLabel(shownPhase));n.append(el('small','','Выполняется проверка'));$('.route').append(n)
        }
        if(r.status==='blocked'||r.status==='cancelled'){
          $('.route').append(el('span','arrow','→'))
          const n=el('div','node bad',runLabel(r.status))
          n.append(el('small','',phaseLabel(shownPhase)));$('.route').append(n)
        }
        if(r.truncated)$('#history').append(el('p','muted','Показаны последние '+r.steps.length+' запусков из '+r.totalSteps+'.'))
        for(const [i,s] of r.steps.entries()){
          const prior=r.steps[i-1],from=prior?label(prior):(r.truncated?'Предыдущий агент':labels.main)
          const item=el('article','handoff '+tone(s.status)),body=el('div'),top=el('div','top'),time=el('span','muted');time.dataset.start=s.startedAt;if(s.endedAt!==null)time.dataset.end=s.endedAt
          top.append(el('span','title',from+' → '+label(s)),time);body.append(top)
          body.append(el('span','tag','#'+s.order),el('span','tag',states[s.status]??s.status))
          if(s.taskId)body.append(el('span','tag',taskLabel(s.taskId)));if(s.attempt)body.append(el('span','tag','Цикл задачи '+s.attempt));if(s.stageAttempt)body.append(el('span','tag','Попытка этапа '+s.stageAttempt));body.append(el('span','tag','Роль: '+(labels[s.role]??s.role)));if(s.repairAttempt)body.append(el('span','tag','Исправление '+s.repairAttempt));for(const code of s.diagnosticCodes??[])body.append(el('span','tag',code))
          if(s.objective)body.append(el('div','detail',s.objective))
          if(s.reason)body.append(el('div','detail','Передано: '+s.reason))
          if(s.detail)body.append(el('div','detail','Результат: '+s.detail))
          body.append(el('div','muted','Агент: '+s.id));item.append(el('div','bar'),body);$('#history').append(item)
        }
      }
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
    const keys=e=>{if(!open)return;if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close()}else if(e.key==='Tab'){const xs=[select,$('.close')],at=shadow.activeElement;if(!e.shiftKey&&at===xs.at(-1)){e.preventDefault();xs[0].focus()}else if(e.shiftKey&&at===xs[0]){e.preventDefault();xs.at(-1).focus()}}}
    document.addEventListener('visibilitychange',visibility);shadow.addEventListener('keydown',keys)
    window.addEventListener('pagehide',stop,{once:true})
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot,{once:true});else boot()
}
