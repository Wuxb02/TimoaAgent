import { approvalTitle, toolLabel } from './approvalPresentation'
import { overviewRuns,pendingApprovals } from './overview'
import { useConfirmAction } from './ConfirmDialog'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  Archive, ArrowLeft, ChevronRight, ExternalLink, FileOutput, Filter,
  MessageSquare, RefreshCw, RotateCcw, Square,
} from 'lucide-react'
import { artifactContentUrl } from './apiConfig'
import { activityEntries, contextSteps, eventCategory, eventTitle, formatTokens, presentRunError, traceStep } from './runInsights'
import { rpc } from './rpc'
import type { Artifact, ModelUsage, Run, RunTracePayload, TraceEvent } from './types'
import './runExplorer.css'

type RunFilter='all'|'active'|'attention'
type TraceFilter='all'|'model'|'tools'|'approval'|'context'|'memory'
const filters:Array<[TraceFilter,string]>=[
  ['all','全部'],['model','模型'],['tools','工具'],['approval','审批'],['context','上下文'],['memory','后台处理'],
]

function when(value:string|null|undefined):string {
  if(!value)return '—'
  const date=new Date(value)
  return Number.isNaN(date.getTime())?value:date.toLocaleString()
}

function elapsed(start:string|undefined,end:string|null|undefined):string {
  if(!start||!end)return '—'
  const ms=new Date(end).getTime()-new Date(start).getTime()
  if(!Number.isFinite(ms)||ms<0)return '—'
  return ms<60_000?`${(ms/1000).toFixed(1)} 秒`:`${Math.floor(ms/60_000)} 分 ${Math.round(ms%60_000/1000)} 秒`
}

function statusLabel(value:string):string {
  return ({pending:'待执行',paused:'已暂停',waiting:'等待确认',running:'进行中',completed:'已完成',failed:'失败',interrupted:'已中断',cancelled:'已取消'} as Record<string,string>)[value]||value
}

function EmptyRun({title,hint}:{title:string;hint:string}){
  return <div className="run-empty"><Archive size={23}/><strong>{title}</strong><p>{hint}</p></div>
}

function Section({id,title,hint,children}:{id:string;title:string;hint?:string;children:React.ReactNode}){
  return <section id={id} className="run-section"><div className="run-section-head"><div><h3>{title}</h3>{hint&&<p>{hint}</p>}</div></div>{children}</section>
}

function UsageCell({label,usage}:{label:string;usage:ModelUsage|undefined}){
  return <div className="run-usage-cell"><span>{label}</span><strong>{usage?formatTokens(usage.total_tokens):'未提供'}</strong><small>{usage?`${usage.model_calls} 次调用 · 输入 ${formatTokens(usage.input_tokens)} · 输出 ${formatTokens(usage.output_tokens)}`:'等待运行记录'}</small></div>
}

// 主模型与摘要、记忆、Skill 等辅助模型的用量分开呈现。
function UsagePanel({data}:{data:RunTracePayload}){
  const summary=data.usage_summary
  if(!summary?.main_agent)return <p className="run-muted">当前 Host 尚未提供分类用量。</p>
  const main=summary.main_agent
  const auxiliary=[summary.context_summary,summary.memory_reflection,summary.memory_maintenance,summary.skill_learning]
  const auxiliaryCalls=auxiliary.reduce((count,usage)=>count+(usage?.model_calls||0),0)
  return <>
    <div className="run-usage-main">
      <div><span>主 Agent</span><strong>{formatTokens(main.total_tokens)} <small>tokens</small></strong><em>{main.model_calls} 次模型调用</em></div>
      <dl>
        <div><dt>输入</dt><dd>{formatTokens(main.input_tokens)}</dd></div>
        <div><dt>缓存输入</dt><dd>{formatTokens(main.cached_input_tokens)}</dd></div>
        <div><dt>未缓存输入</dt><dd>{formatTokens(main.uncached_input_tokens)}</dd></div>
        <div><dt>输出</dt><dd>{formatTokens(main.output_tokens)}</dd></div>
        <div><dt>缓存读取</dt><dd>{formatTokens(main.cache_read_input_tokens)}</dd></div>
        <div><dt>缓存写入</dt><dd>{formatTokens(main.cache_write_input_tokens)}</dd></div>
      </dl>
    </div>
    {main.cached_input_tokens===null&&<p className="run-footnote">提供商未返回缓存明细；“未提供”不代表 0。</p>}
    <div className="run-usage-grid">
      <UsageCell label="上下文摘要" usage={summary.context_summary}/>
      <UsageCell label="记忆反思" usage={summary.memory_reflection}/>
      <UsageCell label="记忆维护" usage={summary.memory_maintenance}/>
      <UsageCell label="技能学习" usage={summary.skill_learning}/>
    </div>
    <div className="run-total"><span>提供商总用量 <small>主 Agent + 辅助模型</small></span><strong>{formatTokens(summary.provider_total?.total_tokens)} tokens</strong></div>
    {auxiliaryCalls===0&&<p className="run-footnote">本次运行没有记录辅助模型调用。旧运行在升级前产生的辅助用量无法补算。</p>}
  </>
}

function BudgetPanel({data}:{data:RunTracePayload}){
  const budget=data.usage_summary?.budget
  if(!budget)return <p className="run-muted">暂无运行预算数据。</p>
  const used=budget.run_budget_chargeable_tokens
  const hard=Math.max(1,budget.run_budget_hard_tokens)
  const reason=budget.run_budget_reason==='model_calls'?'模型调用次数':budget.run_budget_reason==='tokens'?'Token 用量':null
  return <>
    <div className="run-budget-heading"><span className={`run-budget-state ${budget.run_budget_status}`}>{({normal:'正常',warning:'接近上限',finalizing:'收尾中',exceeded:'已超限'} as Record<string,string>)[budget.run_budget_status]||budget.run_budget_status}</span><strong>{formatTokens(used)} / {formatTokens(hard)} tokens</strong></div>
    <progress className="run-budget-progress" max={hard} value={Math.min(used,hard)} aria-label="运行 Token 预算占用"/>
    <dl className="run-budget-thresholds">
      <div><dt>提醒</dt><dd>{formatTokens(budget.run_budget_warning_tokens)} tokens · {budget.run_budget_warning_model_calls} 次调用</dd></div>
      <div><dt>收尾</dt><dd>{formatTokens(budget.run_budget_finalization_tokens)} tokens · {budget.run_budget_finalization_model_calls} 次调用</dd></div>
      <div><dt>上限</dt><dd>{formatTokens(budget.run_budget_hard_tokens)} tokens · {budget.run_budget_hard_model_calls} 次调用</dd></div>
    </dl>
    <p className="run-footnote">本次已调用 {budget.run_budget_model_calls} 次模型{reason?`；阈值由${reason}触发。`:'；尚未触发阈值。'}</p>
  </>
}

function ContextPanel({events}:{events:TraceEvent[]}){
  const steps=useMemo(()=>contextSteps(events),[events])
  const [selected,setSelected]=useState<number|null>(null)
  useEffect(()=>{if(steps.length&&!steps.some(item=>item.step===selected))setSelected(steps.at(-1)!.step)},[steps,selected])
  const current=steps.find(item=>item.step===selected)||steps.at(-1)
  if(!current)return <p className="run-muted">模型开始请求后，会显示各步骤的上下文构成。</p>
  const context=current.context
  const rows:Array<[string,number]>=[
    ['系统指令',context.breakdown.system],['会话消息',context.breakdown.messages],
    ['工具结果',context.breakdown.tool_results],['工具定义',context.breakdown.tool_schemas],
  ]
  const total=Math.max(1,context.prepared_input_tokens)
  return <>
    <div className="run-step-picker" aria-label="选择模型步骤"><span>模型步骤</span><div>{steps.map(item=><button key={item.step} aria-pressed={item.step===current.step} className={item.step===current.step?'active':''} onClick={()=>setSelected(item.step)}>{item.step}</button>)}</div></div>
    <div className="run-context-stats"><div><span>压缩前</span><strong>{formatTokens(context.original_estimated_tokens)}</strong></div><div><span>模型输入</span><strong>{formatTokens(context.prepared_input_tokens)}</strong></div><div><span>输入上限</span><strong>{formatTokens(context.max_input_tokens)}</strong></div><div><span>上下文窗口</span><strong>{formatTokens(context.context_window)}</strong></div></div>
    <div className="run-context-bars">{rows.map(([label,value])=><div key={label} className="run-context-bar"><span>{label}</span><progress max={total} value={Math.min(value,total)} aria-label={`${label}占用`}/><strong>{formatTokens(value)}</strong><small>{Math.round(value/total*100)}%</small></div>)}</div>
    <div className="run-context-note"><strong>{context.compacted?'已压缩上下文':'未触发历史压缩'}</strong><span>{context.compacted?`阶段 ${context.compaction_stage} · 移除 ${context.dropped_messages} 条消息${context.summary_updated?' · 摘要已更新':''}`:'当前步骤直接使用已准备的消息。'}</span><span>工具结果：{formatTokens(context.tool_result_tokens_before)} → {formatTokens(context.tool_result_tokens_after)} tokens</span></div>
    <p className="run-footnote">上下文和工具定义的 Token 数为本地估算；实际用量以提供商返回值为准。</p>
  </>
}

function ActivityPanel({events}:{events:TraceEvent[]}){
  const entries=useMemo(()=>activityEntries(events),[events])
  if(!entries.length)return <p className="run-muted">暂无活动记录。</p>
  return <ol className="run-activity">{entries.map(entry=><li key={entry.id} className={`run-activity-${entry.tone}`}><time>{when(entry.time)}</time><div><strong>{entry.title}</strong><p>{entry.description}</p></div>{entry.step>0&&<span>步骤 {entry.step}</span>}</li>)}</ol>
}

function ArtifactPanel({runId}:{runId:string}){
  const query=useQuery({queryKey:['artifacts','run',runId],queryFn:()=>rpc.call<{artifacts:Artifact[]}>('artifact.list',{run_id:runId,limit:500}).then(result=>result.artifacts)})
  if(query.isPending)return <p className="run-muted">正在读取交付物…</p>
  if(query.isError)return <div className="run-query-error" role="alert">交付物加载失败。<button onClick={()=>query.refetch()}>重试</button></div>
  if(!query.data?.length)return <p className="run-muted">这次任务没有生成文件或链接。</p>
  return <div className="run-artifacts">{query.data.map(artifact=><article key={artifact.id}><FileOutput size={18}/><div><strong>{artifact.title}</strong><small>{artifact.description||artifact.filename||when(artifact.created_at)}</small></div>{artifact.kind==='file'?<a className="button" href={artifactContentUrl(artifact.id)}>下载</a>:artifact.source_url?<button onClick={()=>openExternal(artifact.source_url!)}><ExternalLink size={14}/>打开</button>:null}</article>)}</div>
}

function openExternal(url:string):void {
  if(window.koreNext?.openExternal)window.koreNext.openExternal(url)
  else window.open(url,'_blank','noopener,noreferrer')
}

function TracePanel({events}:{events:TraceEvent[]}){
  const [filter,setFilter]=useState<TraceFilter>('all')
  const filtered=events.filter(event=>filter==='all'||eventCategory(event)===filter)
  const groups=new Map<number,TraceEvent[]>()
  for(const event of filtered){const step=traceStep(event);groups.set(step,[...(groups.get(step)||[]),event])}
  return <>
    <div className="run-trace-filters" aria-label="Trace 筛选"><Filter size={15}/>{filters.map(([id,label])=><button key={id} className={filter===id?'active':''} aria-pressed={filter===id} onClick={()=>setFilter(id)}>{label}</button>)}</div>
    {!filtered.length?<p className="run-muted">该筛选下没有事件。</p>:<div className="run-trace-groups">{[...groups].map(([step,items])=><section key={step}><h4>{step===0?'运行准备':`模型步骤 ${step}`}</h4>{items.map(event=><details key={event.event_id} className="run-raw-event"><summary><time>{new Date(event.event_time).toLocaleTimeString()}</time><strong>{eventTitle(event)}</strong><span>{toolLabel(event.tool_call?.name||event.tool_result?.tool_name||event.role||'')}</span></summary><pre>{JSON.stringify(event,null,2)}</pre></details>)}</section>)}</div>}
  </>
}

// 从 Run 列表进入事件轨迹，支持按类别查看模型、工具、审批与上下文变化。
export default function RunExplorer({onOpenConversation,onOpenApproval,initialRunId}:{onOpenApproval(id:string):void;onOpenConversation(id:string):void;initialRunId?:string|null}){
  const confirmAction=useConfirmAction()
  const [requested,setSelected]=useState(initialRunId||'')
  const [filter,setFilter]=useState<RunFilter>('all')
  const [term,setTerm]=useState('')
  useEffect(()=>{if(initialRunId){setFilter('all');setTerm('');setSelected(initialRunId)}},[initialRunId])
  const search=term.trim().toLowerCase()
  const runs=useQuery(overviewRuns)
  const approvals=useQuery(pendingApprovals)
  const visible=useMemo(()=>runs.data?.filter(run=>{
    if(search&&![run.user_message,run.id].some(value=>value.toLowerCase().includes(search)))return false
    if(filter==='active')return ['pending','running'].includes(run.status)
    if(filter==='attention')return ['failed','interrupted','cancelled'].includes(run.status)||approvals.data?.some(item=>item.run_id===run.id)
    return true
  })||[],[runs.data,filter,approvals.data,search])
  // 来源任务可以早于列表中的记录，筛选时详情必须来自当前结果。
  const selected=requested&&((filter==='all'&&!search)||visible.some(item=>item.id===requested))
    ?requested:visible[0]?.id||''
  useEffect(()=>{
    if(!requested&&selected)setSelected(selected)
  },[selected,requested])
  const waiting=approvals.data?.find(item=>item.run_id===selected)
  const trace=useQuery({queryKey:['trace',selected],enabled:!!selected,queryFn:()=>rpc.call<RunTracePayload>('trace.get',{run_id:selected}),refetchInterval:query=>['pending','running'].includes(query.state.data?.trace.status||'')?2500:false})
  const interrupt=useMutation({mutationFn:(id:string)=>rpc.call('run.interrupt',{run_id:id}),onSuccess:()=>{runs.refetch();if(selected)trace.refetch()}})
  const recover=useMutation({mutationFn:(id:string)=>rpc.call<{run:Run}>('run.recover',{run_id:id}),onSuccess:result=>{setFilter('all');setTerm('');setSelected(result.run.id);runs.refetch()}})
  const current=trace.data
  const listed=runs.data?.find(item=>item.id===selected)
  const older=useQuery({queryKey:['run',selected],enabled:!!selected&&runs.isSuccess&&!listed,
    queryFn:async()=>(await rpc.call<{run:Run}>('run.get',{run_id:selected})).run})
  const run=listed||older.data
  const stopReason=current?.trace.stop_reason||run?.stop_reason
  const actionError=[interrupt,recover].find(op=>op.error&&op.variables===selected)?.error
  return <section className="page run-explorer"><header className="page-head"><div><h1>我的任务</h1><p>查看执行进度、处理异常或返回来源对话。</p></div><button onClick={()=>{runs.refetch();if(selected)trace.refetch()}}><RefreshCw size={15}/>刷新</button></header><div className="page-body run-explorer-body"><div className="run-controls"><div className="run-toolbar" aria-label="运行筛选">{(['all','active','attention'] as RunFilter[]).map(item=><button key={item} className={filter===item?'active':''} aria-pressed={filter===item} onClick={()=>setFilter(item)}>{item==='all'?'全部':item==='active'?'进行中':'需处理'}</button>)}</div>
    <input className="run-search" type="search" aria-label="搜索任务标题或编号" placeholder="搜索任务标题或编号"
      value={term} onChange={event=>setTerm(event.target.value)}/>
    </div>
    {approvals.isError&&<div className="run-query-error" role="alert">审批状态加载失败。<button onClick={()=>approvals.refetch()}>重试</button></div>}
    <div className="run-layout"><aside className="run-list" aria-label="运行列表">{runs.isPending?<p className="run-muted">正在读取运行记录…</p>:runs.isError?<div className="run-query-error" role="alert">运行列表加载失败。<button onClick={()=>runs.refetch()}>重试</button></div>:visible.length?visible.map(item=><button key={item.id} className={selected===item.id?'active':''} aria-current={selected===item.id?'true':undefined} onClick={()=>setSelected(item.id)}><span className={`run-state-dot ${item.status}`}/><span className="run-list-copy"><strong>{item.user_message||`Run ${item.id.slice(0,8)}`}</strong><small>{statusLabel(approvals.data?.some(a=>a.run_id===item.id)?'waiting':item.status)} · {item.created_at?new Date(item.created_at).toLocaleString('zh-CN',{dateStyle:'short',timeStyle:'short'}):'—'}</small></span><ChevronRight size={15}/></button>):<EmptyRun title="没有匹配的运行" hint={search?'请尝试其他标题或编号。':'切换筛选条件，或从对话中发起任务。'}/>}</aside><div className="run-detail" key={selected}>{!selected?(runs.isSuccess&&<EmptyRun title="暂无任务详情" hint="切换筛选条件，或在对话中发起任务。"/>):trace.isPending?<p className="run-muted">正在读取运行详情…</p>:trace.isError||!current?<div className="run-query-error" role="alert">运行详情加载失败。<button onClick={()=>trace.refetch()}>重试</button></div>:<>
    <div className="run-detail-header"><div><span className={`run-status ${current.trace.status}`}>{statusLabel(waiting?'waiting':current.trace.status)}</span><h2>{run?.user_message||`Run ${selected.slice(0,8)}`}</h2><p>开始 {when(current.trace.started_at)} · 耗时 {elapsed(current.trace.started_at,current.trace.completed_at)}</p></div><div className="run-detail-actions">{current.trace.conversation_id&&<button onClick={()=>onOpenConversation(current.trace.conversation_id!)}><ArrowLeft size={15}/><MessageSquare size={15}/>返回会话</button>}{current.trace.status==='running'&&<button className="danger" disabled={interrupt.isPending} onClick={async()=>{if(await confirmAction({title:"确认中断任务？",message:"已发生的外部操作不会撤销。恢复前请核对执行记录。",confirmLabel:"中断"}))interrupt.mutate(selected)}}><Square size={14}/>中断</button>}{current.recovery?.available&&<button disabled={recover.isPending} onClick={async()=>{if(await confirmAction({title:"继续执行任务？",message:"请先核对已完成的操作和成果，避免重复执行。",confirmLabel:"继续"}))recover.mutate(selected)}}><RotateCcw size={14}/>恢复运行</button>}</div></div>
    {(run?.error||stopReason&&stopReason!=='completed')&&<div className="run-stop-note" role="alert">
      <strong>{!stopReason||stopReason==='error'?'执行出错':`结束原因：${stopReason}`}</strong>
      {run?.error&&<p>{presentRunError(run.error)}</p>}
    </div>}
    {actionError&&<div className="run-query-error" role="alert">{actionError.message}</div>}
    <div className="next-action">
      {current.recovery&&<div role="status">
        {current.recovery.updated_at&&<>检查点保存于 {when(current.recovery.updated_at)}{current.recovery.available&&` · 从第 ${current.recovery.next_step} 步继续`}。</>}
        {current.recovery.reason}
      </div>}
      {waiting?<div className="run-waiting"><span>等待确认 · {approvalTitle(waiting)}</span>
        <button onClick={()=>onOpenApproval(waiting.id)}>前往审批<ChevronRight size={15}/></button></div>:
        current.recovery?.available?'恢复前请核对已完成的操作和成果，避免重复执行。':
        ['interrupted','failed','cancelled'].includes(current.trace.status)?'请查看下方活动记录，确认已完成的操作。':
        current.trace.status==='completed'?'任务完成，可查看成果或返回会话。':
        activityEntries(current.events).at(-1)?.title||'等待执行进度'}
    </div>
    <Section id="run-activity" title="活动时间线" hint="按发生顺序概括模型、工具、审批和运行状态。"><ActivityPanel events={current.events}/></Section>
    <Section id="run-artifacts" title="本次交付物" hint="只显示这次任务生成的文件和链接。"><ArtifactPanel runId={selected}/></Section>
    <details key={selected}><summary>技术详情 · 用量、预算与执行记录</summary><p>{current.trace.provider} / {current.trace.model}</p>
    <nav className="run-section-nav" aria-label="运行详情章节"><a href="#run-usage">用量</a><a href="#run-budget">预算</a><a href="#run-context">上下文</a><a href="#run-activity">活动</a><a href="#run-artifacts">交付物</a><a href="#run-trace">Trace</a></nav>
    <Section id="run-usage" title="模型用量" hint="提供商返回的实际用量，按主 Agent 与后台模型分开显示。"><UsagePanel data={current}/></Section>
    <Section id="run-budget" title="运行预算" hint="Token 与模型调用次数均可触发提醒、收尾或上限。"><BudgetPanel data={current}/></Section>
    <Section id="run-context" title="上下文" hint="逐步检查模型输入构成与历史压缩。"><ContextPanel events={current.events}/></Section>


    <Section id="run-trace" title="原始技术 Trace" hint="按模型步骤分组；展开事件可查看完整原始字段。"><TracePanel events={current.events}/></Section>
    </details>
    <footer className="run-technical-footer"><span>Run ID</span><code>{current.trace.run_id}</code><span>事件</span><strong>{current.trace.event_count}</strong><span>步骤</span><strong>{current.trace.steps}</strong></footer>
  </>}</div></div></div></section>
}
