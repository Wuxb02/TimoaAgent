import { Select } from './Select'
import { ArrowLeft, Bell, Check, ChevronRight, CircleCheck, Clock3, Plus } from 'lucide-react'
import { useEffect,useState } from 'react'
import { useInfiniteQuery,useMutation,useQuery,useQueryClient } from '@tanstack/react-query'
import { useConfirmAction } from './ConfirmDialog'
import { nextTime,localTime,parseSchedule } from './schedule'
import { choices } from './reminderTime'

type Item={id:string;repeat:string;message:string;due_at:number;timezone:string;status:string;notification_id?:string;read_at?:number;resolution?:string;delivery?:string;delivery_error?:string;attempts?:number;fired_at?:number;parent_id?:string;child_id?:string;error_code?:string}
type Health={status:string;channel:string;channel_reason?:string;preview?:boolean;consecutive_errors:number;timezone_errors:string[];last_success_at:number|null;last_error:string|null;metrics:null|{blocked:number;oldest_blocked:number|null;backlog:number;overdue_ms:number;deliveries:Record<string,number>}}
type Cursor=unknown[]|null
type Page={items:Item[];cursor:Cursor}
const call=<T,>(method:string,params:object={})=>window.koreNext!.desktop<T>(method,params)
const labels:Record<string,string>={scheduled:'待提醒',paused:'已暂停',cancelled:'已取消',blocked:'数据异常',fired:'已入箱',acknowledged:'已完成',snoozed:'已稍后',pending:'等待投递',claimed:'已领取',dispatching:'等待展示回执',retry_wait:'排队中',shown:'系统已报告展示',unknown:'展示结果未知，不再重试',failed:'展示失败',UNSUPPORTED:'系统不支持',DENIED:'权限被拒绝',UNCONFIRMED:'未确认结果',NO_RECEIPT:'未收到回执',RATE_LIMIT:'等待展示额度',NOT_SUBMITTED:'尚未提交',suppressed:'已处理',expired:'已超过补弹时间'}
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

function preview(message:string){
  const line=message.replace(/[\r\n]+/g,' ')
  const points=Array.from(line)
  return points.length>120?points.slice(0,119).join('')+'…':line
}

export function ReminderSummary({open}:{open(id?:string):void}){
  const day=new Date()
  const due_from=day.setHours(0,0,0,0)
  const due_until=day.setDate(day.getDate()+1)
  const query=useQuery({queryKey:['inbox','today',due_from],enabled:!!window.koreNext?.desktop,
    queryFn:async()=>Promise.all([
      call<Page>('notification.list',{status:'unresolved',limit:100}),
      call<Page>('reminder.list',{status:'scheduled',sort:'due_at',limit:100,due_from,due_until})
    ])})
  if(query.error)return <button onClick={()=>query.refetch()}>提醒读取失败，重试</button>
  if(!query.data)return null
  const [inbox,plans]=query.data
  const today=plans.items.filter(item=>new Date(item.due_at).toDateString()===new Date().toDateString()).sort((a,b)=>a.due_at-b.due_at)
  return <>
    {!!inbox.items.length&&<button onClick={()=>open()}><strong>待处理提醒 · {inbox.items.length}{inbox.cursor?'＋':''}</strong><span>{preview(inbox.items[0].message)}</span><ChevronRight size={16}/></button>}
    {plans.cursor&&<button onClick={()=>open()}>今日超过 100 项，查看全部提醒</button>}
    {today.map(item=><button key={item.id} onClick={()=>open(item.id)}><strong>{new Date(item.due_at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}</strong><span>{preview(item.message)}</span><ChevronRight size={16}/></button>)}
  </>
}

const timezones=['UTC',...Intl.supportedValuesOf('timeZone')]

function TimezoneSelect({label,value,onChange}:{label:string;value:string;onChange(zone:string):void}){
  const [search,setSearch]=useState('')
  const term=search.trim().toLowerCase().replace(/\s+/g,'_')
  const matches=timezones.filter(zone=>zone.toLowerCase().includes(term))
  return <>
    <div className="timezone-fields">
      <label>{label}
        <Select value={value} onChange={event=>{
          onChange(event.target.value)
          setSearch('')
        }}>
          {[...new Set([value,...matches])].map(zone=><option key={zone}>{zone}</option>)}
        </Select>
      </label>
      <input type="search" aria-label="筛选时区" placeholder="筛选时区，如 Shanghai"
        value={search} onChange={event=>setSearch(event.target.value)}
        onKeyDown={event=>{
          if(event.key==='Enter'&&!event.nativeEvent.isComposing)event.preventDefault()
        }}/>
    </div>
    {term&&<small role="status">{matches.length?`匹配 ${matches.length} 个时区，请在列表中选择`:'无匹配时区，已保留当前选择'}</small>}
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
  const past=!!run_at&&Date.parse(run_at)<=Date.now()
  const create=useMutation({mutationFn:async()=>{
    if(!phrase&&!item)await call('reminder.preferences.update',{timezone})
    return call('reminder.create',{message,run_at,timezone,repeat,replace_id:item?.id})
  },onSuccess:done})
  return <form className="reminder-form" onSubmit={async event=>{
    event.preventDefault()
    if(!past&&message.trim()&&times.includes(run_at)&&await confirm({title:item?'确认替换原提醒？':'确认提醒时间和内容？',message:run_at+' · '+timezone+' · '+rule+' · '+message,confirmLabel:'确认提醒'}))create.mutate()
  }}>
    {phrase&&!parsed&&<p>请补全提醒时间、内容和重复规则。不会发送给模型。</p>}
    <label>提醒内容<textarea required value={message} onChange={e=>setMessage(e.target.value)}/></label>
    <label>提醒时间<input type="datetime-local" required value={local} onChange={e=>{setChoice('');setLocal(e.target.value)}}/></label>
    <label>重复<Select value={repeat} onChange={e=>setRepeat(e.target.value)}><option value="once">不重复</option><option value="daily">每天</option><option value="weekly">每周同一天</option></Select></label>
    {repeat!=="once"&&<small>停机期间错过多次只补一次，夏令时不存在的时刻跳过。</small>}
    <TimezoneSelect label={item||phrase?"时区":"默认时区"} value={timezone}
      onChange={next=>{setChoice('');setZone(next)}}/>
    {past&&<span role="alert">时间已过，请选择未来的提醒时间。</span>}
    {local&&!times.length&&<span role="alert">该时区没有这个本地时间，请重新选择。</span>}
    {times.length>1&&<label>重复时段，请选择偏移<Select required value={choice} onChange={e=>setChoice(e.target.value)}>
      <option value="">选择偏移</option>{times.map(t=><option key={t}>{t}</option>)}
    </Select></label>}
    <small>仅保存在本机，不使用模型。已取消和已处理的记录会保留在历史中。</small>
    <button className="primary" disabled={past||create.isPending||!message.trim()||!times.includes(run_at)||!prefs.isSuccess}>{item?"保存修改":"创建提醒"}</button>
    {prefs.error&&<button type="button" onClick={()=>prefs.refetch()}>提醒设置读取失败，重试</button>}
    {create.error&&<p role="alert">{errorText(create.error)}</p>}
  </form>
}

function displayDue(item:Item){
  const date=new Date(item.due_at)
  if(!Number.isFinite(date.getTime()))return "原定时间数据异常"
  try{
    return date.toLocaleString('zh-CN',{timeZone:item.timezone,timeZoneName:'longOffset'})
  }catch(error){
    if(!(error instanceof RangeError))throw error
    return '时区异常，原定 UTC 时间 '+date.toISOString()
  }
}

export function Inbox({target,clear}:{target?:string;clear?:()=>void}={}){
  const client=useQueryClient()
  const focused=useQuery({queryKey:['inbox','target',target],enabled:!!target,
    queryFn:()=>call<Item>('reminder.get',{id:target})})
  const current=focused.data
  const {mutate:markRead,error:readError,variables:readId}=useMutation({
    mutationFn:(id:string)=>call('notification.read',{id}),
    onSuccess:()=>client.invalidateQueries({queryKey:['inbox']}),
    retry:false,
  })
  useEffect(()=>{
    if(current?.notification_id&&current.read_at==null)markRead(current.notification_id)
  },[current?.notification_id,current?.read_at,markRead])
  const [form,setForm]=useState(false)
  const [editing,setEditing]=useState<Item>()
  const [tab,setTab]=useState('unresolved')
  const confirm=useConfirmAction()
  const refresh=()=>client.invalidateQueries({queryKey:['inbox']})
  const health=useQuery({queryKey:['inbox','health'],queryFn:()=>call<Health>('reminder.health'),refetchInterval:5000})
  const list=useInfiniteQuery({queryKey:['inbox','list',tab],initialPageParam:null as Cursor,
    queryFn:({pageParam})=>call<Page>(tab==='unresolved'?'notification.list':'reminder.list',{status:tab||undefined,sort:tab==='scheduled'?'due_at':'created_at',cursor:pageParam}),
    getNextPageParam:last=>last.cursor})
  const action=useMutation({mutationFn:({method,id,action}:{method:string;id:string;action?:string})=>call(method,{id,action}),onSettled:refresh})
  const items=target?(current?[current]:[]):[...new Map(list.data?.pages.flatMap(p=>p.items.map(item=>[item.id,item] as const))).values()]
  const h=health.data
  const preference=useMutation({mutationFn:(preview:boolean)=>call('reminder.preferences.update',{preview}),onSettled:refresh})
  const empty:Record<string,string>={
    unresolved:'暂无待处理提醒',scheduled:'暂无待提醒事项',paused:'暂无已暂停的提醒',
    blocked:'没有异常提醒','':'暂无提醒记录',
  }
  const channel=h?.channel==='online'?'系统通知已连接':h?.channel==='offline'?'通知服务离线，提醒仍会入箱':'仅收件箱，未启用系统通知'
  const unhealthy=h?.status==='error'||h?.status==='degraded'
  return <section className="inbox card">
    <div className="inbox-head">
      <h2><Bell size={18}/>提醒收件箱</h2>
      {h&&<span className="channel-state" data-channel={h.channel}>{channel}</span>}
      <button className={form?'':'primary'} onClick={()=>{setEditing(undefined);setForm(!form)}}>
        {!form&&<Plus size={16}/>}{form?'关闭表单':'新建提醒'}
      </button>
    </div>
    {target&&current?.read_at==null&&current?.notification_id===readId&&readError&&<p role="alert">未能标为已读，请使用下方按钮重试。</p>}
    {preference.error&&<p role="alert">未能更新通知预览设置，请重试。</p>}
    {target&&focused.error&&<p role="alert">未能读取这条提醒。<button onClick={()=>focused.refetch()}>重试</button></p>}
    {form&&<ReminderForm key={editing?.id} item={editing} done={()=>{setForm(false);clear?.();setTab('scheduled');void refresh()}}/>}
    {target?<div className="inbox-back"><button onClick={clear}><ArrowLeft size={15}/>返回收件箱</button>提醒详情</div>:
    <div className="inbox-tabs" role="group" aria-label="筛选提醒">{Object.entries({unresolved:'待处理',scheduled:'待提醒',paused:'已暂停',blocked:'异常','':'全部历史'}).map(([value,name])=>
      <button key={value} aria-pressed={tab===value} className={tab===value?'active':''} onClick={()=>{clear?.();setTab(value)}}>{name}</button>)}</div>}
    {(list.error||health.error||action.error)&&<p role="alert">{errorText((list.error||health.error||action.error)!)}<button onClick={()=>{action.reset();void refresh()}}>重试</button></p>}
    {(target?focused.isPending:list.isPending)&&<p role="status">读取中…</p>}
    {!target&&tab===''&&<p className="history-hint">已取消、已处理和过期的提醒均保留在本机历史中。</p>}
    {!target&&!form&&list.isSuccess&&!items.length&&<div className="inbox-empty">
      {tab==='unresolved'?<CircleCheck size={24}/>:<Bell size={24}/>}
      <strong>{empty[tab]}</strong>
      {tab==='unresolved'&&<span>提醒到期后会出现在这里，你可以完成或稍后处理。</span>}
    </div>}
    {items.map(item=><article key={item.id} data-reminder={item.id}>
      <div className="reminder-body">
        <p>{item.message}</p>
        <div className="reminder-meta">
          <span className="reminder-state" data-status={item.status}>{labels[item.status]}</span>
          <Clock3 size={15}/>{displayDue(item)} · {item.timezone} · {item.repeat==='daily'?'每天':item.repeat==='weekly'?'每周':'一次'}
          {item.error_code&&<strong>{item.error_code}</strong>}
        </div>
        {item.fired_at&&<div className="reminder-meta">
          <span>{labels[item.resolution!]||(item.read_at?'已读':'未读')}</span>
          <span>{labels[item.delivery!]} {item.delivery_error&&labels[item.delivery_error]}</span>
        </div>}
        {(item.fired_at||item.parent_id||item.child_id)&&<details className="delivery-info">
          <summary>投递详情</summary>
          {item.fired_at&&<div>入箱时间 {new Date(item.fired_at).toLocaleString()}（本机时间） · 尝试 {item.attempts??0} 次
            {item.fired_at>item.due_at&&<span> · 延迟 {(item.fired_at-item.due_at)/1000} 秒</span>}</div>}
          {item.parent_id&&<div>原提醒 {item.parent_id}</div>}
          {item.child_id&&<div>稍后提醒 {item.child_id}</div>}
        </details>}
      </div>
      <div className="reminder-actions">
      {item.notification_id&&!item.read_at&&<button disabled={action.isPending} onClick={()=>action.mutate({method:'notification.read',id:item.notification_id!})}>标为已读</button>}
      {item.resolution==='unresolved'&&['acknowledge','snooze'].map(key=><button key={key} className={key==='acknowledge'?'primary':''} disabled={action.isPending} onClick={()=>action.mutate({method:'notification.resolve',id:item.notification_id!,action:key})}>{key==='snooze'?<><Clock3 size={15}/>稍后 10 分钟</>:<><Check size={15}/>完成</>}</button>)}
      {['scheduled','paused'].includes(item.status)&&<>
        <button onClick={()=>{setEditing(item);setForm(true);document.querySelector('.inbox')?.scrollIntoView()}}>修改</button>
        <button disabled={action.isPending} onClick={()=>action.mutate({method:item.status==='paused'?'reminder.resume':'reminder.pause',id:item.id})}>{item.status==='paused'?'恢复提醒':'暂停提醒'}</button>
      </>}
      {['scheduled','blocked','paused'].includes(item.status)&&<button disabled={action.isPending} onClick={async()=>{
        if(await confirm({title:'取消此提醒？',message:'将保留历史记录。',confirmLabel:'确认取消'}))action.mutate({method:'reminder.cancel',id:item.id})
      }}>取消提醒</button>}
      </div>
    </article>)}
    {!target&&list.hasNextPage&&<button disabled={list.isFetching} onClick={()=>list.fetchNextPage()}>加载更多</button>}
    {h&&<footer className="inbox-footer">
      <label>在系统通知中预览提醒正文
        <input type="checkbox" className="preference-switch" checked={!!h.preview} disabled={preference.isPending}
          onChange={e=>preference.mutate(e.target.checked)}/>
      </label>
      <details className="inbox-health" data-error={unhealthy} open={unhealthy}>
        <summary>调度状态 · {h.status==='ok'?'正常':h.status==='starting'?'启动中':'异常'}<ChevronRight size={14}/></summary>
        <div className="health-data">
          <p>最近成功 {h.last_success_at?new Date(h.last_success_at).toLocaleString():'尚无'}{h.last_error&&' · '+h.last_error}</p>
          <p>连续失败 {h.consecutive_errors} 次</p>
          {!!h.timezone_errors?.length&&<p>时区数据异常 · {h.timezone_errors.join('、')}</p>}
          {h.metrics?.oldest_blocked!=null&&<p>最早隔离 {new Date(h.metrics.oldest_blocked).toLocaleString()}</p>}
          {h.metrics?<p>积压 {h.metrics.backlog} · 最早逾期 {h.metrics.overdue_ms} ms · 隔离 {h.metrics.blocked} · 等待通知 {h.metrics.deliveries.pending||0} · 失败 {h.metrics.deliveries.failed||0} · 未知 {h.metrics.deliveries.unknown||0}</p>:'指标不可用'}
          {h.channel_reason&&<p>通知渠道 · {h.channel_reason}</p>}
        </div>
      </details>
      {h.channel==='online'&&<small>静音时可在通知中心查看。通知展示后 60 秒内点击可定位提醒，超时请在收件箱查看。</small>}
    </footer>}
  </section>
}
