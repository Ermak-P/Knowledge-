// Desktop GUI bundle entry. DOM is created only in the renderer process.
const {Plugin}=require('@opencode/plugin/gui')
const {createHandoffRpc}=rpc
const {groupRun,tone,statusLabel,phaseName,persistedResult}=view
const colors={neutral:['transparent','#64748b'],active:['#443719','#d2b16a'],good:['#153e27','#65c991'],bad:['#400d16','#e46a75']}
function el(tag,text,style){
  const node=document.createElement(tag)
  if(text!==undefined)node.textContent=String(text)
  if(style)Object.assign(node.style,style)
  return node
}
function line(parent,tag,text,style){const node=el(tag,text,style);parent.append(node);return node}
const muted={opacity:'.78',fontSize:'12px',overflowWrap:'anywhere'}
function time(v){return Number.isFinite(v)?new Date(v).toLocaleTimeString('ru-RU'):''}
function card(parent,s){
  const kind=tone(s.status)
  const color=kind==='active'?['#c49a36','#d2b16a']:kind==='good'?['seagreen','#86efac']:kind==='bad'?['maroon','#fda4af']:colors.neutral
  const node=line(parent,'div',undefined,{border:'1px solid '+color[1],background:color[0],color:kind==='active'||kind==='good'?'#111827':kind==='neutral'?'inherit':'#fff',borderRadius:'9px',padding:'9px',margin:'6px 0',overflowWrap:'anywhere'})
  line(node,'strong',(s.order?'#'+s.order+' · ':'')+s.title+(s.stageAttempt>1?' · попытка '+s.stageAttempt:s.retry?' · повтор':''),{fontSize:'13px'})
  line(node,'div',statusLabel(s.status)+(s.repairAttempt?' · исправление '+s.repairAttempt:'')+(s.startedAt?' · '+time(s.startedAt):''),muted)
  if(s.endedAt!==null&&Number.isFinite(s.endedAt)&&Number.isFinite(s.startedAt))line(node,'div','Длительность: '+Math.max(0,Math.round((s.endedAt-s.startedAt)/1000))+' с',muted)
  if(s.diagnosticCodes?.length)line(node,'div',s.diagnosticCodes.join(', '),muted)
  if(s.reason||s.detail){const detail=line(node,'details');line(detail,'summary','Подробности');line(detail,'div',[s.reason,s.detail].filter(Boolean).join('\n'),{...muted,whiteSpace:'pre-wrap'})}
}
function showRun(parent,run,expanded){
  line(parent,'div',run.status==='completed'?'Harness: Завершено':'Harness: '+statusLabel(run.status),{fontWeight:'700',color:colors[tone(run.status)][1]})
  line(parent,'div','Текущий этап: '+phaseName(['blocked','cancelled'].includes(run.status)?run.lastWorkPhase:run.phase),{margin:'6px 0'})
  const count=run.tasks.filter(t=>run.acceptedTaskIds.includes(t.id)).length
  if(run.tasks.length)line(parent,'div','Задачи: '+count+' из '+run.tasks.length+' приняты',muted)
  if(run.truncated)line(parent,'div','Показаны последние '+run.steps.length+' из '+run.totalSteps+' этапов',muted)
  if(run.failure){const f=line(parent,'section',undefined,{padding:'10px',margin:'8px 0',border:'1px solid #e46a75',background:'#400d16',color:'#fff',borderRadius:'8px',whiteSpace:'pre-wrap',overflowWrap:'anywhere'})
    line(f,'strong','Причина остановки');line(f,'div',[phaseName(run.failure.failedStage),run.failure.failureClass,run.failure.reason,run.failure.recommendedAction].filter(Boolean).join('\n'))}
  for(const g of groupRun(run)){
    const c=colors[g.tone],box=line(parent,'details',undefined,{border:'1px solid '+c[1],background:c[0],color:g.tone==='neutral'?'inherit':'#f1f5f9',borderRadius:'11px',padding:'10px',margin:'10px 0'})
    box.open=expanded.has(g.key)?expanded.get(g.key):true
    box.addEventListener('toggle',()=>expanded.set(g.key,box.open))
    line(box,'summary',g.title+(g.taskId?' · '+g.taskId:'')+' ('+g.steps.length+')',{cursor:'pointer',fontWeight:'650'})
    if(g.objective)line(box,'div',g.objective,muted)
    if(!g.steps.length)line(box,'div','Ожидает выполнения',muted)
    for(const s of g.steps)card(box,s)
  }
  const history=line(parent,'details');history.open=expanded.get('@history')??false;history.addEventListener('toggle',()=>expanded.set('@history',history.open));line(history,'summary','Полная хронология ('+run.steps.length+')')
  for(const s of run.steps)card(history,s)
  const diagnostics=line(parent,'details');diagnostics.open=expanded.get('@diagnostics')??false;diagnostics.addEventListener('toggle',()=>expanded.set('@diagnostics',diagnostics.open));line(diagnostics,'summary','Диагностика ('+run.diagnostics.length+')')
  if(run.omittedDiagnostics)line(diagnostics,'div','Пропущено старых записей: '+run.omittedDiagnostics,muted)
  for(const d of run.diagnostics){const e=d.event;line(diagnostics,'div',[time(d.at),e.taskId,e.code,e.tool||e.kind,e.detail,e.check?.summary,d.count>1?'×'+d.count:''].filter(Boolean).join(' · '),{...muted,whiteSpace:'pre-wrap',padding:'6px 0',borderBottom:'1px solid #64748b55'})}
}
function setup(ctx){
  const {Panel,MenuItem,Command}=require('@opencode/plugin/gui')
  const {Rpc}=require('@opencode/plugin/rpc')
  const {createEffect,onCleanup}=require('solid-js')
  const contract=createHandoffRpc(Rpc),tab={id:'handoffs',title:'Передача работ',closable:'compact'}
  const open=()=>{const session=ctx.sessions.current();if(session)ctx.layout.open(ctx.id+':handoffs',session)}
  ctx.add(MenuItem,()=>({menu:'session.panel',id:'handoffs',title:'Передача работ',icon:'file-tree',opened:!!ctx.sessions.current()&&ctx.layout.state(ctx.id+':handoffs',ctx.sessions.current())!=='closed',run:open}))
  ctx.add(Command,()=>({id:'handoffs',title:'Harness: Передача работ',section:'session',enabled:!!ctx.sessions.current(),run:open}))
  ctx.add(Panel,{id:'handoffs',region:'side',width:420,list:input=>input.open.includes(tab.id)?[tab]:[],render:props=>{
    const panel=el('section',undefined,{height:'100%',overflow:'auto',padding:'14px',boxSizing:'border-box',fontSize:'13px'})
    panel.setAttribute('aria-label','Передача работ — Harness')
    line(panel,'h3','Передача работ',{fontSize:'15px',margin:'0 0 8px'})
    const selector=line(panel,'select',undefined,{width:'100%',marginBottom:'8px',color:'inherit',background:'transparent'})
    selector.setAttribute('aria-label','Запуск Harness')
    const connection=line(panel,'div','Подключение…',{...muted,marginBottom:'8px'});connection.setAttribute('role','status')
    const content=line(panel,'div')
    createEffect(()=>{
      const session=props.session
      const id=session.id,directory=session.directory,client=session.server.client,serverKey=session.key
      const expanded=new Map()
      let selected='',last=null,signature='',timer,stopped=false,controller=null
      selector.replaceChildren(new Option('Последний запуск',''));selector.value=''
      content.replaceChildren();connection.textContent='Подключение…'
      const refresh=async()=>{
        if(stopped)return
        const requested=selected
        controller=new AbortController()
        const timeout=setTimeout(()=>controller?.abort(),5000)
        try{
          const response=await client.rpc(contract).snapshot({sessionID:id,...(requested?{runID:requested}:{})},{location:{directory},signal:controller.signal})
          if(stopped||requested!==selected)return
          if(typeof response?.json!=='string'||response.json.length>4_000_000)throw Error('Некорректный ответ')
          const payload=JSON.parse(response.json)
          if(payload.version!==1||!Array.isArray(payload.runs)||payload.runs.length>8)throw Error('Неподдерживаемый формат журнала')
          const run=payload.run
          if(run&&(!Array.isArray(run.steps)||run.steps.length>256||!Array.isArray(run.tasks)||!Array.isArray(run.diagnostics)))throw Error('Некорректный журнал')
          last=run
          connection.textContent='Подключено · журнал Harness'
          const options=JSON.stringify(payload.runs)
          if(selector.dataset.signature!==options){
            selector.replaceChildren(new Option('Последний запуск',''),...payload.runs.map(r=>new Option(new Date(r.startedAt).toLocaleString('ru-RU')+' · '+(r.status==='completed'?'Завершено':statusLabel(r.status)),r.id)))
            selector.dataset.signature=options;selector.value=selected
          }
          const persisted=run?null:persistedResult(session.server.data.session.message.list(id))
          const next=run?serverKey+':'+run.id+':'+run.revision:'empty:'+JSON.stringify(persisted)
          if(signature!==next){
            signature=next;content.replaceChildren()
            if(run)showRun(content,run,expanded)
            else{
              line(content,'div',requested?'Запуск больше не хранится в журнале.':persisted?'История этапов недоступна; сохранён результат Host.':'В этой сессии ещё нет запусков Harness.')
              if(persisted)line(content,'div',statusLabel(persisted.status)+'\n'+persisted.summary,{whiteSpace:'pre-wrap',overflowWrap:'anywhere'})
            }
          }
        }catch(error){
          if(stopped||requested!==selected)return
          connection.textContent=last?'Связь потеряна · показаны последние полученные данные':'Журнал недоступен · проверьте серверный RPC Harness'
          if(!last){content.replaceChildren();const persisted=persistedResult(session.server.data.session.message.list(id));if(persisted)line(content,'div','Сохранённый результат Host: '+statusLabel(persisted.status)+'\n'+persisted.summary,{whiteSpace:'pre-wrap',overflowWrap:'anywhere'})}
        }finally{
          clearTimeout(timeout)
          if(!stopped)timer=setTimeout(refresh,requested!==selected?0:1000)
        }
      }
      const change=()=>{selected=selector.value;signature='';last=null;expanded.clear();content.replaceChildren();connection.textContent='Загрузка запуска…';controller?.abort()}
      selector.addEventListener('change',change)
      void refresh()
      onCleanup(()=>{stopped=true;clearTimeout(timer);controller?.abort();selector.removeEventListener('change',change);delete selector.dataset.signature})
    })
    return panel
  }})
}
exports.default=Plugin.define({setup})
