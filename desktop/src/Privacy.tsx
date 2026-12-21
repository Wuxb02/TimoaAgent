import { Send, ShieldCheck } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useMutation,useQuery,useQueryClient } from '@tanstack/react-query'
import { useConfirmAction } from './ConfirmDialog'
import { permissionScopeLabel, toolLabel } from './approvalPresentation'
import type { MemoryItem, PermissionScope } from './types'

type Rule={id:string;tool_name:string;scope:PermissionScope;scope_id:string;created_at:string}
const call=<T,>(method:string,args:object={})=>window.koreNext!.desktop<T>(method,args)

export function AccessSettings(){
  const confirm=useConfirmAction()
  const rules=useQuery({queryKey:['permissions'],queryFn:()=>call<Rule[]>('permissions.list')})
  const revoke=useMutation({mutationFn:(id:string)=>call('permissions.revoke',{id}),onSuccess:()=>rules.refetch()})
  return <section className="settings-section access-settings">
    <h2><ShieldCheck size={18}/>已授权的工具{rules.data&&<span className="settings-badge">{rules.data.length}</span>}</h2>
    {!!rules.data?.length&&<p>撤销后，后续操作按剩余规则判断。已执行的操作不会撤回。</p>}
    {rules.isPending&&<p>正在读取…</p>}
    {rules.error&&<button onClick={()=>rules.refetch()}>授权读取失败，重试</button>}
    {rules.data?.length===0&&<p className="access-empty">暂无持久授权。选择持续允许某项操作后，可在这里查看或撤销。</p>}
    {rules.data?.map(rule=><div className="preference-row" key={rule.id}>
      <div><strong>{toolLabel(rule.tool_name)}</strong><small>{permissionScopeLabel(rule.scope)} · {rule.scope_id} · {new Date(rule.created_at).toLocaleString()}</small></div>
      <button disabled={revoke.isPending} onClick={async()=>{
        if(await confirm({title:'撤销授权？',message:toolLabel(rule.tool_name)+' · '+permissionScopeLabel(rule.scope),confirmLabel:'撤销'}))revoke.mutate(rule.id)
      }}>撤销授权</button>
    </div>)}
    {revoke.error&&<p role="alert">撤销失败，请重新核对授权。</p>}
  </section>
}

export function MemorySwitch(){
  const setting=useQuery({queryKey:['memory-enabled'],queryFn:()=>call<boolean>('memory.enabled')})
  const toggle=useMutation({mutationFn:(enabled:boolean)=>call('memory.enabled',{enabled}),onSuccess:()=>setting.refetch()})
  return <div className="privacy-row">
    <label><input type="checkbox" checked={setting.data===true} disabled={!setting.isSuccess||toggle.isPending}
      onChange={event=>toggle.mutate(event.target.checked)}/>在新任务中使用长期记忆</label>
    <p>关闭后，新任务不注入长期记忆、不调用记忆工具、不生成反思记忆。历史消息、已启动任务及手动管理不受影响。</p>
    {(setting.error||toggle.error)&&<button onClick={()=>setting.refetch()}>设置未确认，重新读取</button>}
  </div>
}

export function MemoryActions({item}:{item:MemoryItem}){
  const confirm=useConfirmAction()
  const client=useQueryClient()
  const change=useMutation({mutationFn:(action:string)=>call('memory.'+action,{id:item.id}),
    onSuccess:()=>Promise.all(['memory','conversation'].map(key=>client.invalidateQueries({queryKey:[key]})))})
  const archived=item.status==='archived'
  return <div className="inline-actions">
    <button disabled={change.isPending} onClick={()=>change.mutate(archived?'restore':'archive')}>{archived?'恢复归档':'归档'}</button>
    <button disabled={change.isPending} className="danger" onClick={async()=>{
      if(await confirm({title:'删除这条记忆？',message:'将删除本版本及搜索索引。历史对话、其他版本和既有备份不受影响。',destructive:true,confirmLabel:'删除记忆'}))change.mutate('delete')
    }}>删除</button>
    {change.error&&<p role="alert">操作未完成，请刷新并核实记忆状态。</p>}
  </div>
}

type Turn={role:'user'|'assistant';content:string}
export function TemporaryChat({close}:{close():void}){
  const [messages,setMessages]=useState<Turn[]>([])
  const [text,setText]=useState('')
  const send=useMutation({mutationFn:(history:Turn[])=>call<string>('temporary.chat',{messages:history}),
    onSuccess:(reply,history)=>{setMessages([...history,{role:'assistant',content:reply}]);setText('')}})
  const history=useRef<HTMLDivElement>(null)
  const editor=useRef<HTMLTextAreaElement>(null)
  const submit=()=>{
    if(!send.isPending&&text.trim())send.mutate([...messages,{role:'user',content:text}])
  }
  useEffect(()=>{
    const log=history.current
    if(log)log.scrollTop=log.scrollHeight
  },[messages])
  return <div className="modal-back temporary-back">
    <section className="modal temporary-chat" role="dialog" aria-modal="true" aria-label="临时对话"
      aria-describedby="temporary-notice" onKeyDown={event=>{
        if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return
        if(event.key==='Escape')close()
        if(event.key==='Tab'){
          const controls=event.currentTarget.querySelectorAll<HTMLElement>('textarea,button:enabled')
          const last=controls[controls.length-1]
          if(event.shiftKey&&event.target===editor.current){event.preventDefault();last.focus()}
          if(!event.shiftKey&&event.target===last){event.preventDefault();editor.current?.focus()}
        }
      }}>
      <h2><ShieldCheck size={21}/>临时对话</h2>
      <div id="temporary-notice">
        <p>不使用工具，不读写长期记忆。对话不保存在本机，关闭后清空。</p>
        <p>仅将本窗口的对话发送给当前模型，服务商仍可能保留请求。</p>
      </div>
      {!!messages.length&&<div className="temporary-log" role="log" ref={history}>
        {messages.map((m,i)=><div key={i} className={m.role}>
          <strong>{m.role==='user'?'你':'时伴'}</strong>
          <p>{m.content}</p>
        </div>)}
      </div>}
      <textarea autoFocus ref={editor} value={text} readOnly={send.isPending}
        onChange={e=>setText(e.target.value)} aria-label="临时消息" placeholder="输入临时消息…"
        onKeyDown={event=>{
          if(event.key==='Enter'&&!event.shiftKey&&!event.nativeEvent.isComposing&&event.nativeEvent.keyCode!==229){
            event.preventDefault()
            submit()
          }
        }}/>
      {send.error&&<p role="alert">未取得回复，请检查模型配置后重试。</p>}
      <footer>
        <small>Enter 发送 · Shift + Enter 换行</small>
        <button onClick={close}>关闭并清空</button>
        <button className="primary" disabled={send.isPending||!text.trim()}
          onClick={()=>{editor.current?.focus();submit()}}>
          <Send size={15}/>{send.isPending?'等待回复…':'发送临时消息'}
        </button>
      </footer>
    </section>
  </div>
}
