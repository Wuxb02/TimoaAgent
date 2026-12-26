import { Select } from './Select'
import { useEffect, useMemo, useState } from 'react'
import { CheckCircle2, ShieldAlert, XCircle } from 'lucide-react'
import { approvalFacts, approvalReason, approvalImpact, approvalTitle, permissionScopeLabel } from './approvalPresentation'
import { rpc } from './rpc'
import type { Approval, PermissionScope } from './types'
import { queueDesktopApproval, resolveApproval } from './liveState'

// 独立窗口只处理桌面范围审批，队列按到达顺序逐项展示。
export default function ApprovalWindow() {
  const [queue, setQueue] = useState<Approval[]>([])
  const [busy, setBusy] = useState(false)
  const [choice,setChoice]=useState<{id:string;scope:PermissionScope}|null>(null)
  const [error,setError]=useState('')
  const [loading,setLoading]=useState(true)
  const [retry,setRetry]=useState(0)
  const current = queue[0]
  const scope=choice&&choice.id===current?.id?choice.scope:'once'

  useEffect(() => {
    let disposed=false
    setLoading(true)
    setError('')
    rpc.connect()
    const load = () => rpc.call<{approvals:Approval[]}>('approval.list',{status:'pending',limit:50})
      .then(result=>!disposed&&setQueue(result.approvals.filter(item=>item.ui_scope==='desktop'||item.tool_name.startsWith('computer_'))))
      .catch(e=>{if(!disposed)setError(String(e))})
      .finally(()=>{if(!disposed)setLoading(false)})
    void load()
    const required = rpc.on('approval.required',(approval:Approval)=>setQueue(items=>queueDesktopApproval(items,approval)))
    const resolved = rpc.on('approval.resolved',(approval:Approval)=>setQueue(items=>resolveApproval(items,approval.id)))
    return()=>{disposed=true;required();resolved()}
  },[retry])

  const summary=useMemo(()=>current?JSON.stringify(current.arguments,null,2):'', [current])
  const decide=async(yes:boolean)=>{
    if(!current||busy)return
    setBusy(true);setError('')
    try{await rpc.call(yes?'approval.approve':'approval.deny',{approval_id:current.id,scope:yes?scope:'once'});setQueue(items=>resolveApproval(items,current.id));setChoice(null)}
    catch(e){setError(String(e))}
    finally{setBusy(false)}
  }
  if(!current&&loading)return <main role="status">正在核对审批…</main>
  if(!current&&error)return <main role="alert">{error}<button onClick={()=>setRetry(n=>n+1)}>重试</button></main>
  if(!current)return <main className="approval-window empty-window"><CheckCircle2/><strong>没有待处理的电脑操作</strong><p>窗口可以安全关闭。</p></main>
  return <main className="approval-window">
    <header><span><ShieldAlert size={19}/></span><div><strong>允许 TimoaAgent 操作这台电脑？</strong><small>{queue.length>1?`另有 ${queue.length-1} 项等待处理`:'请检查本次操作'}</small></div></header>
    <section key={current.id}><h1>{approvalTitle(current)}</h1>{approvalReason(current)&&<p>{approvalReason(current)}</p>}<p>{approvalImpact(current.tool_name)}</p><dl className="approval-facts">{approvalFacts(current.arguments,current.tool_name).map(([key,value],index)=><div key={index}><dt>{key}</dt><dd>{value}</dd></div>)}</dl><details><summary>查看原始参数</summary><code>{current.tool_name}</code><pre>{summary}</pre></details></section>
    {error&&<p role="alert">{error}</p>}
    {scope!=='once'&&<small role="status">仅记住工具和完整参数相同的操作，可在设置中撤销。</small>}
    <footer><Select disabled={busy} value={scope} onChange={event=>setChoice({id:current.id,scope:event.target.value as PermissionScope})} aria-label="允许范围">{(current.available_scopes||['once']).map(item=><option key={item} value={item}>{permissionScopeLabel(item)}</option>)}</Select><button disabled={busy} onClick={()=>decide(false)}><XCircle size={15}/>拒绝</button><button className="primary" disabled={busy} onClick={()=>decide(true)}><CheckCircle2 size={15}/>允许</button></footer>
  </main>
}
