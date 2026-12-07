import {Plugin} from '@opencode/plugin/tui'
import {createSignal,createMemo,For,Show} from 'solid-js'
import {readHandoffProgress,latestHarnessResult} from './handoff-view.mjs'

export default Plugin.define({
  id:'harness-opencode.tui',
  setup(context){
    const [live,setLive]=createSignal<Record<string,ReturnType<typeof readHandoffProgress>>>({})
    const stop=context.data.on('session.tool.progress',event=>{
      const d=event.data as Record<string,any>
      const sid=d.sessionID
      const value=readHandoffProgress(d.status??d.progress?.status)
      if(typeof sid==='string'&&value)setLive(old=>({...old,[sid]:value}))
    })
    const remove=context.data.on('session.deleted',event=>{
      const sid=(event.data as Record<string,any>).sessionID
      if(typeof sid==='string')setLive(old=>{const next={...old};delete next[sid];return next})
    })
    function Handoffs(props:{sessionID:string}){
      const root=()=>context.data.session.root(props.sessionID)??props.sessionID
      const result=createMemo(()=>latestHarnessResult(context.data.session.message.list(root())??[]))
      const progress=()=>live()[root()]
      return <Show when={progress()||result()}>
        <box flexDirection="column">
          <text fg={context.theme.text.base}>Передача работ — Harness</text>
          <Show when={progress()}>{p=><box flexDirection="column">
            <text>{p().phase}</text>
            <For each={p().steps}>{s=><text fg={s.status==='running'?'#d4a84e':['pass','completed'].includes(s.status)?'#5cab86':['blocked','rejected','cancelled'].includes(s.status)?'#d47575':context.theme.text.base}>{s.task?s.task+' · ':''}{s.stage} · {s.status}{s.attempt>1?' #'+s.attempt:''}</text>}</For>
          </box>}</Show>
          <Show when={result()}>{r=><text>Host: {r().status} {r().phase??''} {r().summary??''}</text>}</Show>
        </box>
      </Show>
    }
    const slot=context.ui.slot({append:'sidebar.content',render:({sessionID})=><Handoffs sessionID={sessionID}/>})
    return ()=>{stop();remove();slot()}
  }
})
