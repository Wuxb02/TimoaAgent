import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { rpc } from './rpc'
import type { Approval, MemoryItem } from './types'

export function MemoryRevision({item}:{item:MemoryItem}) {
  const client=useQueryClient()
  const revision=useMutation({
    mutationFn:(fields:FormData)=>rpc.call('memory.revise',{
      candidate_revision:item.status==='candidate'?item.revision:undefined,
      memory_id:item.id, source_ref:'用户在我的记忆中纠正',
      title:fields.get('title'),summary:fields.get('summary'),content:fields.get('content')
    }),
    onSuccess:()=>client.invalidateQueries({queryKey:['memory']})
  })
  if(revision.isSuccess)return <p role="status">纠正已提交，审核通过后生效。</p>
  return <details>
    <summary>纠正记忆</summary>
    <form className="revision" onSubmit={event=>{
      event.preventDefault()
      revision.mutate(new FormData(event.currentTarget))
    }}>
      <label>标题<input name="title" defaultValue={item.title} required maxLength={120}/></label>
      <label>摘要<input name="summary" defaultValue={item.summary} required/></label>
      <label>内容<textarea name="content" defaultValue={item.content} required/></label>
      <button disabled={revision.isPending}>提交审核</button>
      {revision.error&&<p role="alert">{revision.error.message}</p>}
    </form>
  </details>
}

export function memoryIdentity(key:string){
  const normalized=key.trim().toLowerCase().replaceAll(' ','_').slice(0,80)
  return normalized==='user_preferred_name'?'preferred_name':normalized
}

export function memoryLabel(key:string){
  if(memoryIdentity(key)==='preferred_name')return '偏好称呼'
  return key==='timezone'?'时区':key
}

const reviewLabels={
  relevance:'值得长期记住',
  source:'来源可信，内容准确',
  applicability:'适用范围正确',
  sensitive_information:'不含密钥或敏感信息',
  prompt_injection:'不含改变权限或忽略指令的要求',
}

function ReviewChecks({submit,disabled,label}:{submit(checks:Record<string,boolean>):void;disabled:boolean;label:string}){
  const [checks,setChecks]=useState<Record<string,boolean>>({})
  return <div className="memory-checks">
    {Object.entries(reviewLabels).map(([key,text])=><label key={key}>
      <input type="checkbox" checked={!!checks[key]} onChange={e=>setChecks({...checks,[key]:e.target.checked})}/>{text}
    </label>)}
    <button className="primary" disabled={disabled||!Object.keys(reviewLabels).every(key=>checks[key])}
      onClick={()=>submit(checks)}>{label}</button>
  </div>
}

export function ReviewOnApproval({approval}:{approval:Approval}){
  const client=useQueryClient()
  const review=useMutation({
    mutationFn:(checks:Record<string,boolean>)=>rpc.call('approval.approve',{
      approval_id:approval.id,scope:'once',memory_checks:checks,
    }),
    onSuccess:()=>client.invalidateQueries({queryKey:['approvals']}),
  })
  if(!['core_memory_update','memory_create'].includes(approval.tool_name))return null
  const args=approval.arguments
  return <details className="memory-review">
    <summary>这是我要求记住的内容，立即审核</summary>
    <p>仅授权本次写入，启用后可用于以后的任务。如与已有记忆冲突，请在「我的记忆」中核对。</p>
    {approval.tool_name==='memory_create'?<blockquote>{[args.title,args.summary,args.content].join('\n')}</blockquote>:
      <p>记忆项 · {memoryLabel(String(args.key))}</p>}
    <ReviewChecks submit={review.mutate} disabled={review.isPending||review.isSuccess} label="允许并启用"/>
    {review.error&&<p role="alert">{review.error.message}</p>}
  </details>
}

export function CandidateReview({item,others}:{item:MemoryItem;others:MemoryItem[]}){
  const client=useQueryClient()
  const conflict=others.find(other=>other.status==='active')
  const [replace,setReplace]=useState(false)
  const risky=Object.values(item.risk_flags||{}).some(Boolean)
  const decision=useMutation({
    mutationFn:(checks:Record<string,boolean>|null)=>checks?
      rpc.call('memory.approve',{memory_id:item.id,revision:item.revision,checks,replace_id:conflict?.id}):
      rpc.call('memory.quarantine',{memory_id:item.id,candidate_revision:item.revision,reason:'用户在我的记忆中拒绝候选'}),
    onSuccess:()=>client.invalidateQueries({queryKey:['memory']}),
  })
  return <details className="memory-review">
    <summary>审核记忆{others.length?' · 有同项记录，请核对':''}</summary>
    <p>适用范围 · {item.applicability==='user'?'个人':item.applicability||'未标注'}</p>
    {others.map(other=><blockquote key={other.id}>{other.status==='active'?'已生效':'待审核'} · {other.content}</blockquote>)}
    {conflict&&<label><input type="checkbox" checked={replace} onChange={e=>setReplace(e.target.checked)}/>确认替换上方已生效的记忆</label>}
    {risky?<p role="alert">检测到敏感内容或指令，请先纠正记忆。</p>:
      <ReviewChecks submit={decision.mutate} disabled={decision.isPending||!!conflict&&!replace} label="确认并启用"/>}
    <button className="danger" disabled={decision.isPending} onClick={()=>decision.mutate(null)}>拒绝并隔离</button>
    {decision.error&&<p role="alert">{decision.error.message}</p>}
  </details>
}
