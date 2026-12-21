import { useState } from 'react'
import { useMutation,useQuery,useQueryClient } from '@tanstack/react-query'
import { useConfirmAction } from './ConfirmDialog'
import { permissionScopeLabel } from './approvalPresentation'
import type { MemoryItem, PermissionScope } from './types'

type Rule={id:string;tool_name:string;scope:PermissionScope;scope_id:string;created_at:string}
const call=<T,>(method:string,args:object={})=>window.koreNext!.desktop<T>(method,args)

export function AccessSettings(){
  const confirm=useConfirmAction()
  const rules=useQuery({queryKey:['permissions'],queryFn:()=>call<Rule[]>('permissions.list')})
  const revoke=useMutation({mutationFn:(id:string)=>call('permissions.revoke',{id}),onSuccess:()=>rules.refetch()})
  return <section className="settings-section span-2">
    <h2>已授权的工具</h2>
    <p>撤销后，后续操作重新按剩余规则判断。已执行的操作不会撤回。</p>
    {rules.isPending&&<p>正在读取…</p>}
    {rules.error&&<button onClick={()=>rules.refetch()}>授权读取失败，重试</button>}
    {rules.data?.length===0&&<p>没有持久授权</p>}
    {rules.data?.map(rule=><div className="inline-actions" key={rule.id}>
      <strong>{rule.tool_name}</strong>{permissionScopeLabel(rule.scope)} · {rule.scope_id} · {new Date(rule.created_at).toLocaleString()}
      <button disabled={revoke.isPending} onClick={async()=>{
        if(await confirm({title:'撤销授权？',message:rule.tool_name+' · '+permissionScopeLabel(rule.scope),confirmLabel:'撤销'}))revoke.mutate(rule.id)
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
    onSuccess:()=>Promise.all(['memory','memory-governance','conversation'].map(key=>client.invalidateQueries({queryKey:[key]})))})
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
  return <div className="modal-back"><section className="modal" role="dialog" aria-modal="true" aria-label="临时对话"
    onKeyDown={event=>{if(event.key==='Escape')close()}}>
    <h2>临时对话</h2>
    <p>仅向当前配置的模型发送本窗口内容。不开启工具，不读写长期记忆，不在本机保存会话。关闭后清空，模型服务商仍可能留存请求。</p>
    {messages.map((m,i)=><p key={i}>{m.role==='user'?'你':'时伴'} · {m.content}</p>)}
    <textarea autoFocus value={text} disabled={send.isPending} onChange={e=>setText(e.target.value)} aria-label="临时消息"/>
    {send.error&&<p role="alert">未取得回复，请检查模型配置。</p>}
    <button disabled={send.isPending||!text.trim()} onClick={()=>send.mutate([...messages,{role:'user',content:text}])}>{send.isPending?'等待回复':'发送临时消息'}</button>
    <button onClick={close}>关闭并清空</button>
  </section></div>
}
