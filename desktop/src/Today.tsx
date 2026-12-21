import { read,shouldNotify } from './notificationPolicy'
import { ReminderSummary } from './Inbox'
import { overviewRuns,pendingApprovals } from './overview'
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { rpc } from './rpc'
import type { Automation } from './types'
import { approvalTitle } from './approvalPresentation'

import { greeting, todayItems } from "./todayModel"

export function Today({open, openRun}:{
  open(page:'approvals'|'automations'):void
  openRun(id:string):void
}) {
  const [now,setNow] = useState(() => new Date())
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30000)
    return () => clearInterval(timer)
  },[])
  const schedules = useQuery({queryKey:['automations'],queryFn:async () =>
    (await rpc.call<{automations:Automation[]}>('automation.list',{})).automations,refetchInterval:30000})
  const runs = useQuery(overviewRuns)
  const approvals = useQuery(pendingApprovals)
  const pending = approvals.data || []
  const recovered=new Set(runs.data?.map(run=>run.recovered_from_run_id))
  const work = runs.data?.filter(run => ['running','pending','interrupted','failed'].includes(run.status)&&!recovered.has(run.id)) || []
  const agenda = todayItems(schedules.data || [],now)
  return <section className="today">
    <small>{now.toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'})}</small>
    <h1>{greeting(now.getHours())}，今天想做些什么？</h1>
    {[approvals,schedules,runs].map((q,i) => q.isError ?
      <button key={i} onClick={()=>q.refetch()}>{['审批','日程','任务'][i]}读取失败，重试</button>
      : q.isPending ? <p key={i}>正在读取{['审批','日程','任务'][i]}…</p> : null)}
    <Followup now={now} openRun={openRun} candidate={work.find(run=>['failed','interrupted'].includes(run.status)
      && !localStorage.getItem('followup-dismissed-'+run.id)&& now.getTime()-Date.parse(run.updated_at)>=3600000)}/>
    {pending.length>0 && <h2>需要你确认</h2>}
    {pending.length>0 && <button onClick={()=>open('approvals')}><strong>待确认 · {pending.length}</strong>{approvalTitle(pending[0])}</button>}
    <div className="today-agenda">
      <h2>今日日程</h2>
      {window.koreNext?.desktop&&<ReminderSummary open={()=>open('automations')}/>}
      {agenda.map(item=><button key={item.id} onClick={()=>open('automations')}>
      <strong>{new Date(item.next_run_at!).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})}</strong>{item.title}</button>)}
    </div>
    {work.length>0&&<h2>任务动态</h2>}
    {work.slice(0,5).map(run=><button key={run.id} onClick={()=>openRun(run.id)}>
      <strong>{{running:'执行中',pending:'待执行',interrupted:'已中断',failed:'失败'}[run.status]}</strong>{run.user_message}</button>)}
  </section>
}

export function Followup({now,candidate,openRun}:{
  now:Date;candidate?:{id:string;user_message:string};openRun(id:string):void
}){
  const [shown,setShown]=useState('')
  const id=candidate?.id
  const hours=Number(localStorage.getItem('followup-hours')??24)
  const available=hours>0&&shouldNotify(now,{...read(),enabled:true})
  useEffect(()=>{
    if(!available||!id||localStorage.getItem('followup-dismissed-'+id)){
      setShown('')
      return
    }
    const last=Number(localStorage.getItem('followup-last'))
    if(now.getTime()-last<hours*3600000)return
    localStorage.setItem('followup-last',String(now.getTime()))
    setShown(id)
  },[id,now,available,hours])
  if(!available||!candidate||!id||shown!==id)return null
  return <div className="inline-actions">
    <span>任务已停滞超过一小时，建议检查进度</span>
    <button onClick={()=>openRun(id)}>查看任务 · {candidate.user_message}</button>
    <button onClick={()=>{localStorage.setItem('followup-dismissed-'+id,'1');setShown('')}}>忽略此任务</button>
    <button onClick={()=>{localStorage.setItem('followup-hours','0');setShown('')}}>关闭建议</button>
  </div>
}
