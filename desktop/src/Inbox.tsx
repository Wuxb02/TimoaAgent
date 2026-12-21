import { useEffect,useState } from 'react'
import { useInfiniteQuery,useMutation,useQuery,useQueryClient } from '@tanstack/react-query'
import { useConfirmAction } from './ConfirmDialog'
import { nextTime,localTime,parseSchedule } from './schedule'
import { choices } from './reminderTime'

type Item={id:string;repeat:string;message:string;due_at:number;timezone:string;status:string;notification_id?:string;read_at?:number;resolution?:string;delivery?:string;fired_at?:number;parent_id?:string;child_id?:string;error_code?:string}
type Health={status:string;last_success_at:number|null;last_error:string|null;metrics:null|{blocked:number;backlog:number;overdue_ms:number;deliveries:Record<string,number>}}
type Cursor=[string,string|null,number,string]|null
type Page={items:Item[];cursor:Cursor}
const call=<T,>(method:string,params:object={})=>window.koreNext!.desktop<T>(method,params)
const labels:Record<string,string>={scheduled:'待提醒',paused:'已暂停',cancelled:'已取消',blocked:'数据异常',fired:'已入箱',acknowledged:'已完成',snoozed:'已稍后',pending:'仅收件箱',suppressed:'已处理',expired:'已超过补弹时间'}
const errors:Record<string,string>={NOT_SCHEDULED:'原提醒状态已变化，请刷新后核实。',PAST_TIME:'时间已过，请重新选择。',INVALID_TIME:'时间与时区不一致。',ALREADY_FIRED:'已入箱，无法取消。',ALREADY_RESOLVED:'已处理，请刷新核实。',INVALID_MESSAGE:'请输入 1 至 2000 个字符。'}
function errorText(error:Error){
  return Object.entries(errors).find(([key])=>error.message.includes(key))?.[1]||'桌面服务不可用或结果未确认，请检查本机 Host 并重试。'
}

export function useInbox(){
  const client=useQueryClient()
  useEffect(()=>{
    if(!window.koreNext?.desktop)return
    let stopped=false
    let timer:number
    const sync=()=>client.invalidateQueries({queryKey:['inbox']})
    const watch=async(version?:string)=>{
      try{
        if(!version)await call('reminder.pending')
        const next=await call<string>('inbox.watch',{version})
        if(stopped)return
        if(next!==version)void sync()
        timer=window.setTimeout(()=>watch(next),100)
      }catch{
        if(!stopped)timer=window.setTimeout(()=>watch(),3000)
      }
    }
    void watch()
    window.addEventListener('focus',sync)
    return ()=>{stopped=true;clearTimeout(timer);window.removeEventListener('focus',sync)}
  },[client])
}

export function ReminderSummary({open}:{open():void}){
  const day=new Date()
  const due_from=day.setHours(0,0,0,0)
  const due_until=day.setDate(day.getDate()+1)
  const query=useQuery({queryKey:['inbox','today',due_from],enabled:!!window.koreNext?.desktop,
    queryFn:async()=>Promise.all([
      call<Page>('notification.list',{status:'unresolved',limit:100}),
      call<Page>('reminder.list',{status:'scheduled',limit:100,due_from,due_until})
    ])})
  if(query.error)return <button onClick={()=>query.refetch()}>提醒读取失败，重试</button>
  if(!query.data)return null
  const [inbox,plans]=query.data
  const today=plans.items.filter(item=>new Date(item.due_at).toDateString()===new Date().toDateString()).sort((a,b)=>a.due_at-b.due_at)
  return <>
    {!!inbox.items.length&&<button onClick={open}><strong>待处理提醒 · {inbox.items.length}{inbox.cursor?'＋':''}</strong>{inbox.items[0].message}</button>}
    {plans.cursor&&<button onClick={open}>今日超过 100 项，查看全部提醒</button>}
    {today.map(item=><button key={item.id} onClick={open}><strong>{new Date(item.due_at).toLocaleTimeString()}</strong>{item.message}</button>)}
  </>
}

export function ReminderForm({done,item,phrase}:{done():void;item?:Item;phrase?:string}){
  const [parsed]=useState(()=>{
    if(!phrase)return null
    const text=phrase.replace(/^(?:设置提醒|设提醒|提醒我?)\s*/,'').replace(/([一二三四五六七八九十]+)(?=点)/,part=>{
      const digit=(s:string)=>'零一二三四五六七八九'.indexOf(s)
      if(!part.includes('十'))return String(digit(part))
      const [a,b]=part.split('十')
      return String((a?digit(a):1)*10+(b?digit(b):0))
    })
    const result=parseSchedule(text)
    if(result&&result.kind!=='once')result.run_at=localTime(nextTime({...result,interval_seconds:''})!)
    return result
  })
  const [repeat,setRepeat]=useState(item?.repeat||parsed?.kind||'once')
  const rule=repeat==='daily'?'每天':repeat==='weekly'?'每周同一天':'不重复'
  const confirm=useConfirmAction()
  const [message,setMessage]=useState(item?.message||parsed?.prompt||phrase||'')
  const [local,setLocal]=useState(item?new Intl.DateTimeFormat('sv-SE',{timeZone:item.timezone,dateStyle:'short',timeStyle:'short'}).format(item.due_at).replace(' ','T'):parsed?.run_at||'')
  const [zone,setZone]=useState(item?.timezone||(phrase?Intl.DateTimeFormat().resolvedOptions().timeZone:''))
  const [choice,setChoice]=useState('')
  const prefs=useQuery({queryKey:['inbox','preferences'],queryFn:()=>call<{timezone:string}>('reminder.preferences.get')})
  const timezone=zone||prefs.data?.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone
  const times=choices(local,timezone)
  const run_at=times.length===1?times[0]:choice
  const create=useMutation({mutationFn:async()=>{
    if(!phrase&&!item)await call('reminder.preferences.update',{timezone})
    return call('reminder.create',{message,run_at,timezone,repeat,replace_id:item?.id})
  },onSuccess:done})
  return <form className="reminder-form" onSubmit={async event=>{
    event.preventDefault()
    if(times.includes(run_at)&&await confirm({title:item?'确认替换原提醒？':'确认提醒时间和内容？',message:run_at+' · '+timezone+' · '+rule+' · '+message,confirmLabel:'确认提醒'}))create.mutate()
  }}>
    {phrase&&!parsed&&<p>请补全提醒时间、内容和重复规则。不会发送给模型。</p>}
    <label>提醒内容<textarea required value={message} onChange={e=>setMessage(e.target.value)}/></label>
    <label>提醒时间<input type="datetime-local" required value={local} onChange={e=>{setChoice('');setLocal(e.target.value)}}/></label>
    <label>重复<select value={repeat} onChange={e=>setRepeat(e.target.value)}><option value="once">不重复</option><option value="daily">每天</option><option value="weekly">每周同一天</option></select></label>
    {repeat!=="once"&&<small>停机期间错过多次只补一次，夏令时不存在的时刻跳过。</small>}
    <label>{item||phrase?"时区":"默认时区"}<select value={timezone} onChange={e=>{setChoice('');setZone(e.target.value)}}>
      {[...new Set([timezone,'UTC',...Intl.supportedValuesOf('timeZone')])].map(t=><option key={t}>{t}</option>)}
    </select></label>
    {local&&!times.length&&<span role="alert">该时区没有这个本地时间，请重新选择。</span>}
    {times.length>1&&<label>重复时段，请选择偏移<select required value={choice} onChange={e=>setChoice(e.target.value)}>
      <option value="">选择偏移</option>{times.map(t=><option key={t}>{t}</option>)}
    </select></label>}
    <small>仅保存在本机，不使用模型。已取消和已处理的记录会保留在历史中。</small>
    <button className="primary" disabled={create.isPending||!message.trim()||!times.includes(run_at)||!prefs.isSuccess}>{item?"保存修改":"创建提醒"}</button>
    {(create.error||prefs.error)&&<p role="alert">{errorText((create.error||prefs.error)!)}</p>}
  </form>
}

export function Inbox(){
  const [form,setForm]=useState(false)
  const [editing,setEditing]=useState<Item>()
  const [tab,setTab]=useState('unresolved')
  const confirm=useConfirmAction()
  const client=useQueryClient()
  const refresh=()=>client.invalidateQueries({queryKey:['inbox']})
  const health=useQuery({queryKey:['inbox','health'],queryFn:()=>call<Health>('reminder.health'),refetchInterval:5000})
  const list=useInfiniteQuery({queryKey:['inbox','list',tab],initialPageParam:null as Cursor,
    queryFn:({pageParam})=>call<Page>(tab==='unresolved'?'notification.list':'reminder.list',{status:tab||undefined,cursor:pageParam}),
    getNextPageParam:last=>last.cursor})
  const action=useMutation({mutationFn:({method,id,action}:{method:string;id:string;action?:string})=>call(method,{id,action}),onSettled:refresh})
  const items=[...new Map(list.data?.pages.flatMap(p=>p.items.map(item=>[item.id,item] as const))).values()]
  const h=health.data
  return <section className="inbox card">
    <div className="card-head"><h2>提醒收件箱</h2><button onClick={()=>{setEditing(undefined);setForm(!form)}}>{form?'关闭表单':'新建提醒'}</button></div>
    <p>当前仅在应用内提醒，未启用系统弹窗。</p>
    {form&&<ReminderForm key={editing?.id} item={editing} done={()=>{setForm(false);setTab('scheduled');void refresh()}}/>}
    <div className="memory-tabs">{Object.entries({unresolved:'待处理',scheduled:'待提醒',paused:'已暂停',blocked:'异常','':'全部历史'}).map(([value,name])=>
      <button key={value} aria-pressed={tab===value} className={tab===value?'active':''} onClick={()=>setTab(value)}>{name}</button>)}</div>
    {(list.error||health.error||action.error)&&<p role="alert">{errorText((list.error||health.error||action.error)!)}<button onClick={()=>{action.reset();void refresh()}}>重试</button></p>}
    {list.isPending&&<p>读取中…</p>}
    {list.isSuccess&&!items.length&&<p>暂无记录</p>}
    {items.map(item=><article key={item.id} data-reminder={item.id}>
      <small>{labels[item.status]} · {item.repeat==="daily"?"每天":item.repeat==="weekly"?"每周":"一次"} · {new Date(item.due_at).toLocaleString('zh-CN',{timeZone:item.timezone})} · {item.timezone} {item.error_code}</small>
      <p>{item.message}</p>
      {item.fired_at&&<div>入箱 {item.fired_at-item.due_at>=3000?"（迟到 "+Math.floor((item.fired_at-item.due_at)/1000)+" 秒）":""}{new Date(item.fired_at).toLocaleString()} · {labels[item.delivery!]} · {labels[item.resolution!]||(item.read_at?'已读':'未读')}</div>}
      {(item.parent_id||item.child_id)&&<small>{item.parent_id&&'原提醒 '+item.parent_id} {item.child_id&&'稍后提醒 '+item.child_id}</small>}
      {item.notification_id&&!item.read_at&&<button disabled={action.isPending} onClick={()=>action.mutate({method:'notification.read',id:item.notification_id!})}>标为已读</button>}
      {item.resolution==='unresolved'&&['acknowledge','snooze'].map(key=><button key={key} disabled={action.isPending} onClick={()=>action.mutate({method:'notification.resolve',id:item.notification_id!,action:key})}>{key==='snooze'?'稍后 10 分钟':'完成'}</button>)}
      {['scheduled','paused'].includes(item.status)&&<>
        <button onClick={()=>{setEditing(item);setForm(true);document.querySelector('.inbox')?.scrollIntoView()}}>修改</button>
        <button disabled={action.isPending} onClick={()=>action.mutate({method:item.status==='paused'?'reminder.resume':'reminder.pause',id:item.id})}>{item.status==='paused'?'恢复提醒':'暂停提醒'}</button>
      </>}
      {['scheduled','blocked','paused'].includes(item.status)&&<button disabled={action.isPending} onClick={async()=>{
        if(await confirm({title:'取消此提醒？',message:'将保留历史记录。',confirmLabel:'确认取消'}))action.mutate({method:'reminder.cancel',id:item.id})
      }}>取消提醒</button>}
    </article>)}
    {list.hasNextPage&&<button disabled={list.isFetching} onClick={()=>list.fetchNextPage()}>加载更多</button>}
    {h&&<details open={['error','degraded'].includes(h.status)}><summary>调度状态 · {h.status==='ok'?'正常':h.status==='starting'?'启动中':'异常'}</summary>
      最近成功 {h.last_success_at?new Date(h.last_success_at).toLocaleString():'尚无'} · {h.last_error}
      {h.metrics?<p>积压 {h.metrics.backlog} · 最早逾期 {h.metrics.overdue_ms} ms · 隔离 {h.metrics.blocked} · 等待通知 {h.metrics.deliveries.pending||0} · 失败 {h.metrics.deliveries.failed||0} · 未知 {h.metrics.deliveries.unknown||0}</p>:'指标不可用'}
    </details>}
  </section>
}
