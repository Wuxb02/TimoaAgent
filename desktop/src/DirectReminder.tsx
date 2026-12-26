import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

type Target={model:string;provider:string;base_url:string}
type Args={message?:string;timezone?:string;run_at?:string;id?:string;model?:Target;status?:string}
type Turn={
  run_id:string;message_id:number;private_text:string;action:string;args:Args;intent_id:string
  version:number;state:string;answer?:string;result_id?:string;stop_reason?:string
  source:string;status:string;active:boolean;error?:string;plan_task_id?:string
}
const call=<T,>(method:string,params:object)=>window.koreNext!.desktop<T>(method,params)

// 已取得运行 ID 后，查询失败不能再引导用户重复提交。
export class AcceptedChatError extends Error {
  constructor(readonly runId:string,readonly state:'unknown'|'failed'|'interrupted'){
    super(state)
  }
}

export async function submitDirect(params:object){
  let turn=await window.koreNext!.sendChat!<Turn>(params)
  while(turn.active&&(turn.source!=='reminder'||!turn.state)){
    await new Promise(resolve=>setTimeout(resolve,250))
    const runId=turn.run_id
    try{
      turn=await call<Turn>('chat.status',{run_id:runId})
    }catch{
      throw new AcceptedChatError(runId,'unknown')
    }
  }
  if(turn.status==='failed')throw new AcceptedChatError(turn.run_id,'failed')
  if(turn.status==='interrupted'&&turn.source!=='reminder')throw new AcceptedChatError(turn.run_id,'interrupted')
  return turn
}

export function usePrivateTurns(id:string){
  return useQuery({
    queryKey:['private-turns',id],
    enabled:!!id&&!!window.koreNext?.sendChat,
    queryFn:()=>call<Turn[]>('chat.turns',{conversation_id:id}),
    refetchInterval:query=>query.state.data?.some(t=>t.state==='sending'||(!t.state&&t.active))?300:false,
    gcTime:0,
  })
}

const titles:Record<string,string>={
  reminder_create:'创建提醒',reminder_cancel:'取消提醒',reminder_list:'提醒列表',reminder_get:'读取提醒正文',
}
type Entry={id:string;due_at:number;timezone:string;status:string}
function Results({answer}:{answer:string}){
  const rows=JSON.parse(answer) as Entry[]
  return rows.length?<ul>{rows.map(row=><li key={row.id}>
    <code>{row.id}</code> · {new Date(row.due_at).toISOString()} · {row.timezone} · {row.status}
  </li>)}</ul>:<p>指定范围内没有提醒。</p>
}

export function DirectReminder({turn}:{turn:Turn}){
  const client=useQueryClient()
  const [edit,setEdit]=useState(false)
  const [args,setArgs]=useState(turn.args)
  const decide=useMutation({
    mutationFn:(decision:string)=>call<Turn>('chat.decide',{
      intent_id:turn.intent_id,version:turn.version,decision,...(decision==='edit'?{args}:{}),
    }),
    onSuccess:()=>setEdit(false),
    onSettled:async()=>{await Promise.all(['private-turns','inbox','runs'].map(key=>client.invalidateQueries({queryKey:[key]})))},
    retry:false,
  })
  const target=turn.args?.model
  const pending=turn.state==='pending'
  const interrupted=turn.state==='interrupted'
  return <article className="direct-reminder card" aria-label="受限提醒">
    <p>{turn.private_text}</p>
    <strong>{titles[turn.action]||'提醒对话'}</strong>
    {turn.args?.id&&<p>记录 <code>{turn.args.id}</code></p>}
    {turn.args?.message&&<p>{turn.args.message}</p>}
    {turn.args?.run_at&&<p>{turn.args.run_at} · {turn.args.timezone}</p>}
    {target&&pending&&<p>仅向 {target.provider} / {target.model}（{target.base_url}）发送此记录的正文一次，不附带会话历史。失败后不会自动重试。</p>}
    {turn.action==='reminder_list'&&turn.state==='done'&&turn.answer
      ?<Results answer={turn.answer}/>:turn.answer&&<p>{turn.answer}</p>}
    {turn.result_id&&<p>提醒 ID <code>{turn.result_id}</code></p>}
    {turn.state==='sending'&&<p>正在等待模型回复…</p>}
    {turn.state==='unknown'&&<p>请求已中断，无法确认模型结果。请重新发起并授权。</p>}
    {turn.status==='interrupted'&&!interrupted&&!turn.state&&<p>执行已中断，没有可用检查点。请重新发起。</p>}
    {interrupted&&<p>上次执行已中断，请核对后重新审批。</p>}
    {decide.error&&<p role="alert">操作未确认，请核对最新状态和时间。</p>}
    <fieldset disabled={decide.isPending}>
      {interrupted&&<button onClick={()=>decide.mutate('resume')}>重新发起审批</button>}
      {pending&&edit&&<>
        <label>提醒内容<textarea value={args.message} onChange={e=>setArgs({...args,message:e.target.value})}/></label>
        <label>时间（含偏移）<input value={args.run_at} onChange={e=>setArgs({...args,run_at:e.target.value})}/></label>
        <button disabled={!args.message?.trim()||!args.run_at?.trim()} onClick={()=>decide.mutate('edit')}>更新并重新审批</button>
        <button onClick={()=>{setArgs(turn.args);setEdit(false)}}>放弃修改</button>
      </>}
      {pending&&!edit&&<>
        <button className="primary" onClick={()=>decide.mutate('once')}>{target?'允许发送一次':'仅本次允许'}</button>
        {turn.action==='reminder_create'&&<button onClick={()=>setEdit(true)}>修改参数</button>}
        <button onClick={()=>decide.mutate('deny')}>拒绝</button>
        <button onClick={()=>decide.mutate('revoke')}>撤销请求</button>
      </>}
    </fieldset>
  </article>
}
