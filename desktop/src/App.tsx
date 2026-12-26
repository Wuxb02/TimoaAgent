import { presentRunError } from './runInsights'
import { Select } from './Select'
import { AcceptedChatError, DirectReminder, submitDirect, usePrivateTurns } from './DirectReminder'
import { MemoryActions,MemorySwitch,TemporaryChat } from './Privacy'
import { Inbox,ReminderForm,useInbox } from './Inbox'
import { overviewRuns,pendingApprovals } from './overview'
import { shouldNotify } from './notificationPolicy'
import { parseSchedule,nextTime,localTime } from './schedule'
import { RecentChats } from './RecentChats'
import { MemoryRevision, CandidateReview, ReviewOnApproval, memoryIdentity, memoryLabel } from './MemoryRevision'
import { Today } from './Today'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import {
  Archive, ArrowDown, Brain, CalendarDays, ListChecks, Monitor, Send, CheckCircle2, ChevronRight, Clock3, Cpu, ExternalLink,
  FileOutput, MessageSquare, PauseCircle, Pencil,
  Plus, RefreshCw, Search, Settings, ShieldCheck, Trash2,
  Wrench, X, XCircle, Zap,
} from 'lucide-react'
import { artifactContentUrl, computerScreenshotUrl } from './apiConfig'
import { belongsToChat, approvalImpact, approvalReason, approvalFacts, approvalTitle, toolLabel, permissionScopeLabel } from './approvalPresentation'
import { queryKeysForAgentEvent } from './eventInvalidation'
import { ConfirmProvider, useConfirmAction, useFormDialog } from './ConfirmDialog'
import { reduceAgentEvent, type LiveRunState } from './liveState'
import PreferencesView from './PreferencesView'
import RunExplorer from './RunExplorer'
import { rpc } from './rpc'
import type { Approval, Artifact, Automation, Conversation, MemoryItem, Message, PermissionScope, Run, Task } from './types'

type View='chat'|'runs'|'automations'|'approvals'|'artifacts'|'computer'|'memory'|'settings'
const nav:Array<[View,string,typeof MessageSquare]>=[
  ['chat','今天',CalendarDays],['runs','我的任务',ListChecks],['automations','提醒与日程',Clock3],
  ['artifacts','我的成果',FileOutput],['memory','我的记忆',Brain],
  ['approvals','审批',ShieldCheck],['computer','电脑',Cpu],['settings','设置',Settings],
]

type Toast={id:number;message:string;tone:'success'|'danger'|'info'}
type Command={id:string;label:string;hint:string;run():void}
// 订阅 Host 的持久事件，并按事件类型刷新受影响的页面数据。
function useHostEvents(pushToast:(message:string,tone:Toast['tone'])=>void){
  const query=useQueryClient()
  useEffect(()=>{
    rpc.connect()
    // Token 增量由实时状态归并器处理；持久事件只刷新相关查询，避免反复拉取整条轨迹。
    const invalidate=(...keys:string[])=>keys.forEach(key=>query.invalidateQueries({queryKey:[key]}))
    const agent=rpc.on('agent.event',(event:any)=>{
      const kind=String(event?.type||'')
      invalidate(...queryKeysForAgentEvent(kind))
      if((kind==='agent_completed'||kind==='agent_failed')&&event.conversation_id)void query.invalidateQueries({queryKey:['conversation',event.conversation_id]})
      if(kind==='agent_completed'){if(shouldNotify())void window.koreNext?.notify(event.event_id);pushToast('任务已完成','success')}
      if(kind==='agent_failed'){if(shouldNotify())void window.koreNext?.notify(event.event_id);pushToast('任务执行失败，请查看运行记录','danger')}
    })
    const run=rpc.on('run.status',()=>invalidate('runs'))
    const required=rpc.on('approval.required',(approval:any)=>{invalidate('approvals');if(approval?.ui_scope==='desktop'||approval?.tool_name?.startsWith('computer_'))window.koreNext?.showApproval()})
    const resolved=rpc.on('approval.resolved',()=>invalidate('approvals'))
    const artifact=rpc.on('artifact.created',(item:any)=>{invalidate('artifacts');const message=`已生成交付物：${item?.title||'未命名'}`;if(shouldNotify())void window.koreNext?.notify(item.id);pushToast(message,'success')})
    const conversationUpdated=rpc.on('conversation.updated',(item:any)=>{invalidate('conversations');if(item?.conversation_id)query.invalidateQueries({queryKey:['conversation',item.conversation_id]})})
    return()=>{agent();run();required();resolved();artifact();conversationUpdated()}
  },[pushToast,query])
}

export default function App(){return <ConfirmProvider><AppContent/></ConfirmProvider>}

// 这里组合导航、会话、运行和审批视图，子页面通过 RPC 与 Host 通信。
type ChatMode='normal'|'plan'
type Submission={mode:ChatMode;pending:boolean;error?:Error;planId?:string}

// 创建和发送共用一次提交，页面卸载只影响是否选中新会话。
function useChatSubmissions(
  visibleId:string|null,
  notify:(message:string,tone:Toast['tone'])=>void,
){
  const client=useQueryClient()
  const visible=useRef(visibleId)
  useLayoutEffect(()=>{visible.current=visibleId},[visibleId])
  const [drafts,setDrafts] = useState(new Map<string,string>())
  const updateDraft = useCallback((id:string, text:string, sent?:string) => {
    setDrafts(previous => {
      if (sent !== undefined && previous.get(id)?.trim() !== sent) return previous
      const next = new Map(previous)
      if (text) next.set(id,text)
      else next.delete(id)
      return next
    })
  }, [])
  // 仅转移草稿归属，保留原文，提交成功后再按内容清理。
  const moveDraft=(id:string,text:string)=>{
    setDrafts(previous=>{
      const draft=previous.get('')
      if(draft?.trim()!==text||previous.has(id))return previous
      const next=new Map(previous)
      next.set(id,draft)
      next.delete('')
      return next
    })
  }
  const locks=useRef(new Set<string>())
  const [states,setStates]=useState(new Map<string,Submission>())
  const change=(id:string,state?:Submission,previousId=id)=>{
    setStates(previous=>{
      const next=new Map(previous)
      next.delete(previousId)
      if(state)next.set(id,state)
      return next
    })
  }
  const submit=async(source:string,text:string,mode:ChatMode,onCreated:(id:string)=>void)=>{
    if(locks.current.has(source))return
    let id=source
    locks.current.add(id)
    change(id,{mode,pending:true})
    try{
      if(!id){
        const {conversation}=await rpc.call<{conversation:Conversation}>('conversation.create',{})
        id=conversation.id
        locks.current.delete(source)
        locks.current.add(id)
        change(id,{mode,pending:true},source)
        moveDraft(id,text)
        onCreated(id)
        void client.invalidateQueries({queryKey:['conversations']})
      }
      const params={conversation_id:id,content:text,mode}
      const result=await (window.koreNext?.sendChat
        ?submitDirect(params)
        :rpc.call<{plan_task_id?:string}>('conversation.send',params))
      updateDraft(id,'',text)
      await Promise.all(['private-turns','conversation','tasks','artifacts','conversations'].map(
        key=>client.invalidateQueries({queryKey:key==='conversations'?[key]:[key,id]})
      ))
      change(id,result.plan_task_id?{mode,pending:false,planId:result.plan_task_id}:undefined)
    }catch(cause){
      const error=cause instanceof Error?cause:new Error(String(cause))
      change(id,{mode,pending:false,error})
      if(id){
        void client.invalidateQueries({queryKey:['runs',id]})
        void client.invalidateQueries({queryKey:['conversation',id]})
      }
      if(visible.current!==id)notify(chatFailure(error,!id)[0],'danger')
    }finally{
      locks.current.delete(id)
    }
  }
  return {drafts,updateDraft,states,submit,dismiss:(id:string)=>change(id)}
}

function AppContent(){
  const confirmAction=useConfirmAction()
  const [view,setView]=useState<View>('chat')
  const [status,setStatus]=useState(rpc.status)
  const [palette,setPalette]=useState(false)
  const [hadConnection,setHadConnection]=useState(false)
  const [toasts,setToasts]=useState<Toast[]>([])
  const [focusedConversationId,setFocusedConversationId]=useState<string|null>(null)
  const [focusedRunId,setFocusedRunId]=useState<string|null>(null)
  const [modes,setModes]=useState(()=>new Map<string,ChatMode>())
  const changeMode=(mode:ChatMode,id=focusedConversationId||'')=>{
    setModes(previous=>{
      const next=new Map(previous)
      if(mode==='plan')next.set(id,mode)
      else next.delete(id)
      return next
    })
  }
  const chooseMode=(mode:ChatMode)=>{
    changeMode(mode)
    setView('chat')
    requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus())
  }
  const pushToast=useCallback((message:string,tone:Toast['tone'])=>{const id=Date.now()+Math.random();setToasts(items=>[...items.slice(-3),{id,message,tone}]);window.setTimeout(()=>setToasts(items=>items.filter(item=>item.id!==id)),5000)},[])
  useHostEvents(pushToast)
  const client=useQueryClient()
  useInbox()
  useEffect(()=>{
    if(status!=='connected'||!window.koreNext?.sendChat)return
    void window.koreNext.desktop<number>('chat.pending').then(count=>{
      if(count)void client.invalidateQueries()
    }).catch(()=>pushToast('未决对话尚未确认，请检查桌面服务。','danger'))
  },[status])
  const [target,setTarget]=useState<string>()
  const [taskTarget,setTaskTarget]=useState<string>()
  const [approvalTarget,setApprovalTarget]=useState<string>()
  const navigate=(next:View)=>{
    setTarget(undefined)
    setTaskTarget(undefined)
    setApprovalTarget(undefined)
    if(next==='runs')setFocusedRunId(null)
    if(next==='chat')home()
    else setView(next)
  }
  const openSchedule=(kind:'reminder'|'automation',id?:string)=>{
    navigate('automations')
    if(kind==='reminder')setTarget(id)
    else setTaskTarget(id)
  }
  const openApproval=(id:string)=>{
    setPreview(null)
    navigate('approvals')
    setApprovalTarget(id)
  }
  useEffect(()=>window.koreNext?.onReminder?.(id=>{
    setPreview(null)
    setPalette(false)
    setTaskTarget(undefined)
    setTarget(id)
    setView('automations')
  }),[])
  const submissions=useChatSubmissions(
    view==='chat'?focusedConversationId||'':null,pushToast
  )
  const selectRecent=useCallback((id:string)=>{setFocusedConversationId(id);setView("chat")},[])
  const history=useQuery({queryKey:['conversations'],queryFn:async()=>(await rpc.call<{conversations:Conversation[]}>('conversation.list',{limit:200})).conversations})
  const computer=useQuery({queryKey:['computer'],queryFn:()=>rpc.call<{lease?:{busy:boolean;owner_run_id:string}}>('computer.status',{}),refetchInterval:5000})
  const home=()=>{
    setFocusedConversationId(null)
    setView('chat')
    requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus())
  }
  const runSummary=useQuery(overviewRuns)
  const approvalSummary=useQuery(pendingApprovals)
  const runningCount=runSummary.data?.filter(item=>['pending','running'].includes(item.status)).length||0
  const approvalCount=approvalSummary.data?.length||0
  const remove=useMutation({
    mutationFn:(id:string)=>rpc.call('conversation.delete',{conversation_id:id}),
    onSuccess:(_result,id)=>{
      client.setQueryData<Conversation[]>(['conversations'],items=>items?.filter(item=>item.id!==id))
      submissions.dismiss(id)
      changeMode('normal',id)
      submissions.updateDraft(id,'')
      setFocusedConversationId(current=>current===id?null:current)
      client.removeQueries({queryKey:['conversation',id],exact:true})
      void client.invalidateQueries({queryKey:['conversations']})
    },
    onError:()=>pushToast('删除会话失败，请重试。','danger')
  })
  const deleteChat=async(id:string,title:string)=>{
    if(remove.isPending)return
    if(runSummary.data?.some(run=>run.conversation_id===id&&['pending','running'].includes(run.status))){
      pushToast('请先中断当前会话的运行，再删除会话。','danger')
      return
    }
    const yes=await confirmAction({
      title:'删除这个会话？',
      message:'将删除「'+title+'」及其消息和草稿，已创建的提醒仍会按时入箱。此操作无法撤销。',
      confirmLabel:'删除会话',destructive:true
    })
    if(yes)remove.mutate(id)
  }
  const activeRun=runSummary.data?.find(item=>['pending','running'].includes(item.status))
  const [preview,setPreview]=useState<string|null>(null)
  const closePreview=useRef<HTMLButtonElement>(null)
  const shell=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    if(!preview)return
    const trigger=document.activeElement as HTMLElement
    const content=shell.current!
    content.inert=true
    closePreview.current?.focus()
    return ()=>{content.inert=false;trigger?.focus({preventScroll:true})}
  },[preview])
  const stop=useMutation({
    mutationFn:(id:string)=>rpc.call<{run:Run}>('run.interrupt',{run_id:id}),
    onSuccess:({run})=>pushToast('控制任务状态 · '+statusChinese(run.status),'info'),
    onError:error=>pushToast(error.message,'danger'),
    onSettled:()=>Promise.all(['computer','runs'].map(key=>client.invalidateQueries({queryKey:[key]})))
  })
  const commands:Command[]=palette?[
    {id:'new-conversation',label:'新建会话',hint:'对话',run:home},
    {id:'mode-normal',label:'切换为执行模式',hint:'对话',run:()=>chooseMode('normal')},
    {id:'mode-plan',label:'切换为计划模式',hint:'对话',run:()=>chooseMode('plan')},
    ...(activeRun?[{id:'view-active-run',label:'查看当前运行',hint:activeRun.user_message.slice(0,40),run:()=>{setFocusedRunId(activeRun.id);setView('runs')}},{id:'stop-active-run',label:'中断当前运行',hint:'保留检查点',run:()=>{void confirmAction({title:'中断当前运行？',message:'当前执行将停止，恢复前请核对检查点和已执行的操作。',confirmLabel:'中断并保存'}).then(yes=>{if(yes)void rpc.call('run.interrupt',{run_id:activeRun.id}).catch(error=>pushToast(String(error),'danger'))})}}]:[]),
    ...nav.map(([id,label]):Command=>({id:`go-${id}`,label:`打开${label}`,hint:'页面',run:()=>navigate(id)})),
    ...(history.data||[]).map(item=>({id:'chat-'+item.id,label:item.title,hint:'会话',run:()=>{setFocusedConversationId(item.id);setView('chat')}})),
  ]:[]
  useEffect(()=>{rpc.onStatus=value=>{setStatus(value);if(value==='connected'){setHadConnection(true);void client.invalidateQueries()}};rpc.connect();return()=>{rpc.onStatus=undefined}},[])
  useEffect(()=>{const key=(event:KeyboardEvent)=>{if(event.isComposing||event.keyCode===229||event.defaultPrevented)return;if(document.querySelector('[role="alertdialog"],.modal[role=dialog]'))return;if(preview){if(event.key==='Escape')setPreview(null);return}if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();setPalette(value=>!value)}if(event.key==='Escape')setPalette(false)};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[preview])
  const hostLabel=status==='connected'?'服务已连接':status==='connecting'?'正在连接服务':'服务已断开'
  const shortcut=navigator.platform?.includes('Mac')?'⌘ K':'Ctrl K'
  const openRun=(id:string)=>{setFocusedRunId(id);setView("runs")}
  const navItems=(entries:typeof nav)=>entries.map(([id,label,Icon])=>{
    const count=id==='runs'?runningCount:id==='approvals'?approvalCount:0
    const current=view===id&&(id!=='chat'||!focusedConversationId)
    return <button key={id} aria-label={label} aria-current={current?'page':undefined}
      title={label} className={current?'active':''} onClick={()=>navigate(id)}>
      <Icon size={18}/><span>{label}</span>
      {count>0&&<b className="nav-badge" aria-label={count+' 项待处理'}>{count>99?'99+':count}</b>}
    </button>
  })
  return <><div ref={shell} className="app-shell"><aside className="sidebar" aria-label="主导航">
    <button className="new-chat" aria-label="新对话" onClick={home}><Plus size={18}/>新对话</button>
    <button className="palette-trigger" aria-label="打开操作面板" title={'搜索页面、操作和会话（'+shortcut+'）'}
      onClick={()=>setPalette(true)}><Search size={17}/><span>{shortcut}</span></button>
    <nav aria-label="常用">{navItems(nav.slice(0,5))}</nav>
    <RecentChats items={history.data} failed={history.isError} retry={history.refetch}
      selected={view==="chat"?focusedConversationId:null} setSelected={selectRecent} deleteChat={deleteChat}/>
    <nav aria-label="审批与设置">{navItems(nav.slice(5))}</nav>
    <div className="connection-state" role="status" title={hostLabel}>
      <span className={'host-dot '+status}/>{hostLabel}
    </div>
  </aside>
  <main>
    {computer.data?.lease?.busy&&<div className="host-banner">电脑控制中
      <button disabled={!computer.data.lease.owner_run_id} onClick={()=>setPreview(computer.data!.lease!.owner_run_id)}>查看任务</button>
      <button className="danger" disabled={stop.isPending||!computer.data.lease.owner_run_id}
        onClick={()=>stop.mutate(computer.data!.lease!.owner_run_id)}>立即中断</button>
    </div>}
    {status==='offline'&&<div className="host-banner" role="status">
      <span/>{hadConnection?'连接已断开，数据可能已过期':'尚未连接'}，正在重连…
    </div>}
    {view==='chat'&&<Chat deleteChat={deleteChat} submissions={submissions} open={navigate} openSchedule={openSchedule}
      key={focusedConversationId} selectConversation={setFocusedConversationId} initialConversationId={focusedConversationId}
      mode={modes.get(focusedConversationId||'')||'normal'} setMode={changeMode} onOpenRun={setPreview}/>}
    {view==='runs'&&<RunExplorer onOpenApproval={openApproval} initialRunId={focusedRunId} onOpenConversation={selectRecent}/>}
    {view==='automations'&&<Automations taskTarget={taskTarget} target={target} clear={()=>setTarget(undefined)}/>}
    {view==='approvals'&&<Approvals target={approvalTarget}/>}
    {view==='artifacts'&&<Artifacts openRun={openRun}/>}
    {view==='computer'&&<Computer/>}
    {view==='memory'&&<Memory openConversation={selectRecent} openRun={openRun}/>}
    {view==='settings'&&<PreferencesView/>}
  </main>
  </div>
  {preview&&<div className="task-mask" onMouseDown={event=>{if(event.target===event.currentTarget)setPreview(null)}}>
    <section role="dialog" aria-modal="true" aria-label="任务详情" className="task-drawer">
      <header className="drawer-heading">
        <strong>任务详情</strong>
        <button className="icon" aria-label="关闭详情" title="关闭详情 (Esc)" ref={closePreview}
          onClick={()=>setPreview(null)}><X size={17}/></button>
      </header>
      <RunExplorer onOpenApproval={openApproval} initialRunId={preview} onOpenConversation={id=>{setPreview(null);selectRecent(id)}}/>
    </section>
  </div>}
  {palette&&<CommandPalette commands={commands} close={()=>setPalette(false)}/>}
  <ToastTray items={toasts} dismiss={id=>setToasts(values=>values.filter(item=>item.id!==id))}/>
  </>
}

function CommandPalette({commands,close}:{commands:Command[];close():void}){
  const [term,setTerm]=useState('')
  const [focused,setFocused]=useState(0)
  const input=useRef<HTMLInputElement>(null)
  const list=useRef<HTMLDivElement>(null)
  const previousFocus=useRef(document.activeElement as HTMLElement|null)
  const items=commands.filter(item=>(item.label+' '+item.hint).toLowerCase().includes(term.trim().toLowerCase()))
  const active=Math.min(focused,items.length-1)
  useLayoutEffect(()=>{
    input.current?.focus()
    return()=>previousFocus.current?.focus({preventScroll:true})
  },[])
  useLayoutEffect(()=>{
    list.current?.children[active]?.scrollIntoView?.({block:'nearest'})
  },[active,term])
  const execute=(item:Command)=>{close();item.run()}
  return <div className="modal-back" onMouseDown={event=>{if(event.target===event.currentTarget)close()}}>
    <section className="command-palette" role="dialog" aria-modal="true" aria-labelledby="command-title"
      onKeyDown={event=>{
        if(event.key!=='Tab')return
        event.preventDefault()
        if(event.target===input.current)event.currentTarget.querySelector<HTMLButtonElement>('.close-palette')?.focus()
        else input.current?.focus()
      }}>
      <h2 id="command-title">操作面板</h2>
      <label className="search-field"><Search size={16}/>
        <input ref={input} value={term} onChange={e=>{setTerm(e.target.value);setFocused(0)}}
          placeholder="搜索页面或操作" aria-label="搜索页面、操作或会话" role="combobox"
          aria-expanded="true" aria-controls="command-list" aria-autocomplete="list"
          aria-activedescendant={active>=0?'command-'+active:undefined}
          onKeyDown={event=>{
            if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229||!items.length)return
            if(event.key==='ArrowDown'||event.key==='ArrowUp'){
              event.preventDefault()
              setFocused((active+(event.key==='ArrowDown'?1:-1)+items.length)%items.length)
            }else if(event.key==='Enter'){
              event.preventDefault()
              execute(items[active])
            }
          }}/>
      </label>
      <div role="listbox" ref={list} id="command-list" aria-label="操作结果">
        {items.map((item,index)=>{
          const Icon=item.hint==='会话'?MessageSquare:nav.find(([id])=>item.id==='go-'+id)?.[2]||Zap
          return <button role="option" aria-selected={active===index} key={item.id} id={'command-'+index}
            tabIndex={-1} className={active===index?'active':''} onMouseMove={()=>setFocused(index)}
            onClick={()=>execute(item)}><Icon size={17}/><span title={item.label}>{item.label}</span><small>{item.hint}</small></button>
        })}
      </div>
      {!items.length&&<p role="status" className="palette-empty">没有匹配的操作或会话</p>}
      <footer><span>↑ ↓ 选择</span><span>Enter 执行</span><span>Esc 关闭</span></footer>
      <button className="close-palette" aria-label="关闭" onClick={close}><X size={16}/></button>
    </section>
  </div>
}
function ToastTray({items,dismiss}:{items:Toast[];dismiss(id:number):void}){return <div className="toast-viewport" aria-live="polite">{items.map(item=><div className={`toast toast-${item.tone}`} role="status" key={item.id}><span>{item.message}</span><button aria-label="关闭通知" onClick={()=>dismiss(item.id)}><X size={14}/></button></div>)}</div>}
function Page({title,subtitle,actions,children}:{title:string;subtitle:string;actions?:React.ReactNode;children:React.ReactNode}){return <section className="page"><header className="page-head"><div><h1>{title}</h1><p>{subtitle}</p></div>{actions}</header><div className="page-body">{children}</div></section>}
function Empty({icon:Icon=Zap,title,hint,action}:{icon?:typeof Zap;title:string;hint:string;action?:React.ReactNode}){return <div className="empty"><Icon size={28}/><h3>{title}</h3><p>{hint}</p>{action}</div>}
function Busy(){return <div className="busy" role="status"><RefreshCw size={18}/><span>加载中</span></div>}
function ErrorBox({error}:{error:unknown}){return <div className="error-box" role="alert">{error instanceof Error?error.message:String(error)}</div>}
function statusChinese(value:string){return ({pending:'待处理',active:'进行中',running:'运行中',blocked:'受阻',completed:'已完成',failed:'失败',interrupted:'已中断',cancelled:'已取消',paused:'已暂停',approved:'已允许',denied:'已拒绝',available:'可用',unavailable:'不可用',restart_required:'需重启',archived:'已归档'} as Record<string,string>)[value]||value}
function Status({value}:{value:string}){return <span className={`status ${value}`}>{statusChinese(value)}</span>}

const starterPrompts = [
  [Clock3, '安排今天', '帮我把今天的事情按轻重缓急排好，留出休息时间。我的待办有：'],
  [MessageSquare, '准备回复', '帮我写一条简短、自然的回复。对方的原话是：'],
  [CheckCircle2, '拆解目标', '请把这个目标拆成一周内能完成的小步骤，并告诉我今天可以先做什么：'],
] as const

function Welcome({ choose, disabled }: { choose(text:string):void; disabled:boolean }) {
  return <div className="starter-state">
    <div className="starter-prompts">
      {starterPrompts.map(([Icon, label, text]) =>
        <button key={label} disabled={disabled} onClick={() => choose(text)}>
          <Icon size={19}/><strong>{label}</strong><ChevronRight size={15}/>
        </button>
      )}
    </div>
  </div>
}

function chatFailure(error:Error,creating:boolean):[string,string,boolean?]{
  if(creating)return ['未能创建对话','请检查本机服务连接后重试。']
  if(error instanceof AcceptedChatError){
    const titles={unknown:'暂时无法获取回复',failed:'任务执行失败',interrupted:'任务已中断'}
    return [titles[error.state],'消息已提交。请先查看任务记录，避免重复执行。']
  }
  // 只匹配已知错误码，不向界面透传 IPC 包装、路径或服务端原文。
  const code=error.message.trim().split(/:\s*/).pop()
  switch(code){
    case 'NOT_ALLOWED':
      return ['发送请求被拒绝','请先复制草稿，再重新打开桌面应用。如果仍无法发送，请检查本机服务。']
    case 'INVALID_PAIRING':
    case 'UNSAFE_PAIRING':
      return ['无法验证本机服务','请检查桌面应用与本机服务的配对配置。',false]
    case 'NOT_FOUND':
      return ['找不到这条对话','请检查对话是否已删除，或复制草稿后新建对话。',false]
    case 'INVALID_INPUT':
      return ['消息格式有误','请检查消息内容和运行模式后再发送。']
    case 'REQUEST_IN_PROGRESS':
      return ['上一条消息仍在提交','请等待提交结束，避免重复发送。',false]
    case 'REQUEST_CONFLICT':
    case 'INVALID_PENDING':
      return ['上次提交未能核对','请先检查对话和任务记录，避免重复发送。',false]
    case 'STORAGE_UNAVAILABLE':
      return ['本机存储暂不可用','请检查磁盘空间和写入权限，再核对对话记录。']
    default:
      return ['暂时无法确认发送结果','请检查连接，并先查看对话记录，避免重复发送。']
  }
}

function ChatFailure({error,creating,disabled,retry,dismiss,openRun}:{
  error:Error;creating:boolean;disabled:boolean;retry:()=>void;dismiss:()=>void;openRun:(id:string)=>void
}){
  const [title,hint,canRetry=true]=chatFailure(error,creating)
  return <div className="chat-failure" role="alert">
    <XCircle size={17} aria-hidden="true"/>
    <div><strong>{title}</strong><span>{hint}</span></div>
    {error instanceof AcceptedChatError
      ?<button onClick={()=>openRun(error.runId)}>查看任务</button>
      :canRetry&&<button disabled={disabled} onClick={retry}>{creating?'重新创建':'重新发送当前草稿'}</button>}
    <button aria-label="关闭错误提示" className="icon" onClick={dismiss}><X size={15}/></button>
  </div>
}

function ChatReminder({phrase,close,done}:{phrase:string;close():void;done():void}){
  const dialog=useFormDialog<HTMLDivElement>(close)
  return <div className="modal-back">
    <div ref={dialog} className="modal" role="dialog" aria-modal="true" aria-label="确认提醒">
      <header className="dialog-heading"><h2>确认提醒</h2><button onClick={close}>返回对话</button></header>
      <ReminderForm phrase={phrase} done={done}/>
    </div>
  </div>
}

function Chat({deleteChat,submissions,open,openSchedule,selectConversation,initialConversationId,mode,setMode,onOpenRun}:{
  deleteChat(id:string,title:string):void
  submissions:ReturnType<typeof useChatSubmissions>
  open(page:'approvals'|'automations'):void
  openSchedule(kind:'reminder'|'automation',id?:string):void
  selectConversation(id:string|null):void
  initialConversationId:string|null
  mode:ChatMode
  setMode(mode:ChatMode,id?:string):void
  onOpenRun(id:string):void
}){
  const confirmAction=useConfirmAction()
  const qc=useQueryClient();const selected = initialConversationId || ''
  const {drafts,updateDraft}=submissions
  const input=drafts.get(selected)||''
  const submission=submissions.states.get(selected)
  const busy=!!submission?.pending
  const sending=busy&&!!selected

  const editor = useRef<HTMLTextAreaElement>(null)
  const [live,setLive]=useState<LiveRunState|null>(null);const [renaming,setRenaming]=useState(false)

  useEffect(() => {
    editor.current?.focus()
  }, [selected])
  useLayoutEffect(()=>{
    if(sending){
      setLive({runId:'',content:'',reasoning:'',tools:[],toolActivity:[],status:'starting'})
    }else setLive(null)
  },[sending])

  const detail=useQuery({queryKey:['conversation',selected],enabled:!!selected,queryFn:()=>rpc.call<{conversation:Conversation;messages:Message[]}>('conversation.get',{conversation_id:selected})})
  const tasks=useQuery({queryKey:['tasks',selected],enabled:!!selected,queryFn:()=>rpc.call<{tasks:Task[]}>('task.list',{conversation_id:selected,limit:100}).then(x=>x.tasks)})
  const runs=useQuery({queryKey:['runs',selected],enabled:!!selected,queryFn:()=>rpc.call<{runs:Run[]}>('run.list',{conversation_id:selected,limit:20}).then(x=>x.runs)})
  const artifacts=useQuery({queryKey:['artifacts',selected],enabled:!!selected,queryFn:()=>rpc.call<{artifacts:Artifact[]}>('artifact.list',{conversation_id:selected,limit:50}).then(x=>x.artifacts)})
  const rename=useMutation({mutationFn:(title:string)=>rpc.call('conversation.rename',{conversation_id:selected,title}),onSuccess:()=>{setRenaming(false);qc.invalidateQueries({queryKey:['conversation',selected]});qc.invalidateQueries({queryKey:['conversations']})}})
  const approvals=useQuery(pendingApprovals)
  useEffect(()=>rpc.on('agent.event',(event:any)=>{if(event?.conversation_id===selected)setLive(previous=>reduceAgentEvent(previous,event))}),[selected])
  const runIds = new Set(runs.data?.map(run => run.id))
  if (live?.runId) runIds.add(live.runId)
  const pendingApproval = approvals.data?.find(item => belongsToChat(item, selected, runIds))
  const approval=useMutation({mutationFn:({id,yes,scope}:{id:string;yes:boolean;scope:PermissionScope})=>rpc.call(yes?'approval.approve':'approval.deny',{approval_id:id,scope}),onSuccess:()=>qc.invalidateQueries({queryKey:['approvals']})})
  const interrupt=useMutation({mutationFn:(id:string)=>rpc.call('run.interrupt',{run_id:id}),onSuccess:()=>setLive(previous=>previous?{...previous,status:'interrupted'}:null)})
  const pendingPlanId=submission?.planId||tasks.data?.find(task=>task.status==='pending')?.id
  const plan=useQuery({queryKey:['task',pendingPlanId],enabled:!!pendingPlanId,queryFn:()=>rpc.call<{task:Task}>('task.get',{task_id:pendingPlanId}).then(x=>x.task)})
  const decidePlan=useMutation({mutationFn:(accepted:boolean)=>rpc.call<{task:Task}>(accepted?'task.plan_accept':'task.plan_reject',{task_id:pendingPlanId}),onSuccess:result=>{qc.setQueryData(['task',pendingPlanId],result.task);qc.invalidateQueries({queryKey:['tasks',selected]})}})
  const scroll=useRef<HTMLDivElement>(null)
  const follow=useRef(true)
  const [away,setAway]=useState(false)
  const editMessage=useCallback((text:string)=>{updateDraft(selected,text);editor.current?.focus()},[selected,updateDraft])
  const [historyLimit,setHistoryLimit]=useState(60)
  const previousBottom=useRef<number|null>(null)
  const turns=usePrivateTurns(selected)
  const messages=detail.data?.messages||[]
  const start=Math.max(0,messages.length-historyLimit)
  useLayoutEffect(()=>{
    if(scroll.current&&previousBottom.current!==null){
      scroll.current.scrollTop=scroll.current.scrollHeight-previousBottom.current
      previousBottom.current=null
    }
  },[historyLimit])
  useLayoutEffect(()=>{
    const node=scroll.current
    if(node&&follow.current)node.scrollTop=node.scrollHeight
  },[live,detail.data,artifacts.data,plan.data])
  const [temporary,setTemporary]=useState(false)
  const [reminder,setReminder]=useState('')
  const submit=()=>{
    const text=input.trim()
    if(!text||busy||live?.status==='running')return
    if(window.koreNext?.desktop&&mode==='normal'&&(!window.koreNext.sendChat||/^(每天|每周)/.test(text))&&(/^(?:提醒我|提醒\s|设(?:置)?提醒)/.test(text)||/^(?:今天|明天|后天|每天|每周一).*提醒我/.test(text))){
      setReminder(text)
      return
    }
    follow.current=true
    void submissions.submit(selected,text,mode,id=>{
      setMode(mode,id)
      if(editor.current)selectConversation(id)
    })
  }

  const currentRun=runs.data?.find(item=>['running','pending'].includes(item.status))||runs.data?.[0]
  const ongoingCount=tasks.data?.filter(item=>['active','blocked'].includes(item.status)).length||0
  const activeTask=tasks.data?.find(item=>['active','blocked','pending'].includes(item.status))||tasks.data?.[0]

  // 仅复用欢迎界面，保留原会话 ID、草稿及发送目标。
  const emptyChat=detail.isSuccess&&detail.data.conversation.title==='新对话'
    &&!messages.length&&!busy&&!live&&!submission?.error&&!pendingApproval&&!pendingPlanId
    &&tasks.isSuccess&&!activeTask&&runs.isSuccess&&!currentRun
    &&artifacts.isSuccess&&!artifacts.data.length
  const showWelcome=!selected||emptyChat

  return <div className="chat-layout">


    <section className="workspace">{temporary&&<TemporaryChat close={()=>{setTemporary(false);editor.current?.focus()}}/>}{reminder&&<ChatReminder phrase={reminder} close={()=>setReminder('')}
      done={()=>{updateDraft(selected,"",reminder);setReminder("");open("automations")}}/>}{[rename,interrupt,decidePlan].map((op,i)=>op.error&&<ErrorBox key={i} error={op.error}/>)}
      {selected&&detail.isSuccess&&(messages.length>0||detail.data.conversation.title!=='新对话')&&(
        <header className="workspace-head"><div>{renaming?<RenameForm initial={detail.data?.conversation.title||''} save={value=>rename.mutate(value)} cancel={()=>setRenaming(false)}/>:<><h2>{detail.data?.conversation.title||'会话'}</h2>{(sending||ongoingCount>0)&&<small>{sending?'助手正在工作':`${ongoingCount} 个持续任务`}</small>}</>}</div><div className="row-actions"><button className="icon" aria-label="重命名会话" title="重命名" onClick={()=>setRenaming(true)}><Pencil size={15}/></button><button className="icon danger" aria-label="删除会话" title="删除会话" onClick={()=>deleteChat(selected,detail.data?.conversation.title||'会话')}><Trash2 size={16}/></button></div></header>
      )}
      {showWelcome?<div className="messages home-messages">

        <Today open={open} openSchedule={openSchedule} openRun={onOpenRun}/>
        <Welcome disabled={busy} choose={text=>{
          // 使用快捷开头时保留已输入的内容。
          const previous=starterPrompts.find(([, ,prefix])=>input.startsWith(prefix))
          updateDraft(selected,text+input.slice(previous?.[2].length??0))
          editor.current?.focus()
        }}/>
      </div>:<>
      <TaskPanel waiting={!!currentRun && pendingApproval?.run_id===currentRun.id} task={activeTask} run={currentRun} onOpenRun={onOpenRun}/>
      {tasks.error&&<div className="chat-query-error" role="alert">任务进度加载失败。<button onClick={()=>tasks.refetch()}>重试</button></div>}
      <div className="messages" ref={scroll} onScroll={({currentTarget:n})=>{follow.current=n.scrollHeight-n.clientHeight-n.scrollTop<40;setAway(!follow.current)}} aria-live="polite">{detail.isLoading?<Busy/>:detail.error?<div className="chat-query-error" role="alert">会话加载失败。<button onClick={()=>detail.refetch()}>重试</button></div>:messages.length?<>{start>0&&<button onClick={()=>{
        const node=scroll.current!
        follow.current=false
        previousBottom.current=node.scrollHeight-node.scrollTop
        setHistoryLimit(n=>n+60)
      }}>加载更早的消息（剩余 {start} 条）</button>}{messages.slice(start).map((message,index)=>{
        const turn=turns.data?.find(t=>t.message_id===message.message_id)
        return turn?<DirectReminder key={turn.run_id+'-'+turn.version} turn={turn}/>:<MessageBubble key={start+index} message={message} edit={editMessage} disabled={!!input.trim()}/>
      })}</>:sending?null:<Welcome disabled={!!input.trim()} choose={text=>{updateDraft(selected,text);editor.current?.focus()}}/>}{live&&!(live.status==='completed'&&messages.at(-1)?.role==='assistant'&&messages.at(-1)?.content===live.content)&&<LiveRun live={live} approval={pendingApproval}/>} {plan.data?.status==='pending'&&<PlanDecision task={plan.data} pending={decidePlan.isPending} decide={accepted=>decidePlan.mutate(accepted)}/>} {artifacts.data?.map(item=><ArtifactInline key={item.id} artifact={item}/>)}</div>
      {pendingApproval&&<InlineApproval key={pendingApproval.id} approval={pendingApproval} pending={approval.isPending} decide={(yes,scope)=>approval.mutate({id:pendingApproval.id,yes,scope})}/>} {approval.error&&<ErrorBox error={approval.error}/>}
      </>}<div className="composer">
        {away&&!showWelcome&&!pendingApproval&&<button className="jump-latest" onClick={()=>{
          const node=scroll.current!
          follow.current=true
          node.scrollTop=node.scrollHeight
          setAway(false)
          editor.current?.focus()
        }}><ArrowDown size={15}/>回到最新消息</button>}
        {submission?.error&&<ChatFailure
          error={submission.error} creating={!selected}
          disabled={busy||!input.trim()} retry={submit} openRun={onOpenRun}
          dismiss={()=>{submissions.dismiss(selected);editor.current?.focus()}}
        />}
        <textarea readOnly={busy&&!selected} ref={editor} value={input} onChange={e=>updateDraft(selected,e.target.value)} onKeyDown={e=>{if(!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229&&e.key==='Enter'&&!e.shiftKey){e.preventDefault();submit()}}} placeholder="说说你的需求，或粘贴需要整理的内容…" aria-label="消息内容"/><div className="composer-row">
        <div className="mode-switch" role="group" aria-label="运行模式">
          <button aria-pressed={mode==='normal'} onClick={()=>setMode('normal')}><Zap size={15}/>执行模式</button>
          <button aria-pressed={mode==='plan'} onClick={()=>setMode('plan')}><CheckCircle2 size={15}/>计划模式</button>
        </div>
        {window.koreNext?.desktop&&<button className="temporary-trigger" onClick={()=>setTemporary(true)}>
          <ShieldCheck size={15}/>临时对话
        </button>}
        {live?.runId&&live.status==='running'?
          <button className="stop-run" title="中断并保存检查点" disabled={interrupt.isPending} onClick={()=>{void confirmAction({title:'中断当前运行？',message:'当前执行将停止，恢复前请核对检查点和已执行的操作。',confirmLabel:'中断并保存'}).then(yes=>{if(yes)interrupt.mutate(live.runId)})}}><PauseCircle size={15}/>中断并保存</button> :
          <><small>Enter 发送 · Shift + Enter 换行</small><button className="primary" disabled={!input.trim()||busy} onClick={submit}>{!busy&&<Send size={15}/>}{busy?'运行中':'发送'}</button></>}
      </div></div>
    </section>
  </div>
}
function TaskPanel({task,run,onOpenRun,waiting}:{waiting:boolean;task?:Task;run?:Run;onOpenRun(id:string):void}){
  if(!task&&!run)return null
  const done=task?.steps.filter(step=>step.status==='completed').length||0
  const total=task?.steps.length||0
  const current=task?.steps.find(step=>['active','running','in_progress','blocked'].includes(step.status))||task?.steps.find(step=>step.status==='pending')
  return <section className="chat-task-panel" aria-label="当前任务进度"><div className="chat-task-heading"><div className="task-summary"><strong>{task?.title||'当前运行'}</strong><small data-status={waiting?'waiting':task?.status||run?.status}>{waiting?'等待审批':task&&total?`${done}/${total} 步已完成${current?` · 当前：${current.title}`:''}`:statusChinese(task?.status||run?.status||'未知')}</small></div><div className="row-actions">{run&&<button onClick={()=>onOpenRun(run.id)}>查看运行 <ChevronRight size={14}/></button>}</div></div>{task&&total>0&&<><progress max={total} value={done} aria-label="任务完成进度"/><ol>{task.steps.map(step=><li key={step.id}><Status value={step.status}/><span>{step.title}</span></li>)}</ol></>}</section>
}
function RenameForm({initial,save,cancel}:{initial:string;save(value:string):void;cancel():void}){const [value,setValue]=useState(initial);return <form className="rename-form" onSubmit={e=>{e.preventDefault();if(value.trim())save(value.trim())}}><input autoFocus value={value} onChange={e=>setValue(e.target.value)} aria-label="会话标题"/><button className="primary" type="submit">保存</button><button type="button" onClick={cancel}>取消</button></form>}
const MessageBubble=memo(function MessageBubble({message,edit,disabled}:{message:Message;edit(text:string):void;disabled:boolean}){const [copied,setCopied]=useState("复制")
  const actions=message.content&&(<div className="message-tools"><button onClick={()=>navigator.clipboard.writeText(message.content!).then(()=>setCopied("已复制"),()=>setCopied("复制失败"))}>{copied}</button>{message.role==='user'&&<button disabled={disabled} onClick={()=>edit(message.content!)}>重新编辑</button>}</div> )
  if(message.role==='tool'){
    const label=<><Wrench size={14}/>{message.name?toolLabel(message.name):'工具调用'}</>
    return message.content ? <details className="tool-result">
      <summary>{label}<ChevronRight size={14}/></summary>
      <pre>{message.content}</pre>
      {actions}
    </details> : <div className="tool-result">{label}</div>
  }
  return <article className={`message ${message.role}`}><div className="avatar">{message.role==='user'?'你':message.role==='assistant'?'T':'系统'}</div><div className="message-body">{message.name&&<small>{message.name}</small>}{message.reasoning&&<details className="reasoning"><summary>思考过程</summary><pre>{message.reasoning}</pre></details>}<ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content?.replace(/\[memory:([0-9a-f]{32})\]/g,(tag,id)=>message.memory_citations?.some(m=>m.id===id)?'〔记忆〕':tag)||''}</ReactMarkdown>{!!message.memory_citations?.length&&<details><summary>回答明确引用的记忆</summary>{message.memory_citations.map(m=><p key={m.id}>{m.title} · {m.id}</p>)}</details>}{!!message.memory_inputs?.length&&<details><summary>本次提供给模型的记忆</summary>{message.memory_inputs.map(m=><p key={m.id}>{m.title}</p>)}</details>}{actions}</div></article>})
function LiveRun({live,approval}:{live:LiveRunState;approval?:Approval}){
  const active=['starting','running'].includes(live.status)
  if(!active&&!live.content&&!live.reasoning&&!live.toolActivity.length)return null
  const completed=live.toolActivity.filter(tool=>tool.status==='completed')
  const remaining=live.toolActivity.filter(tool=>tool.status!=='completed')
  const waiting=active&&approval?.run_id===live.runId
  const matches=waiting?remaining.filter(item=>item.status==='running'&&item.name===approval.tool_name):[]
  return <article className="message assistant live-message">
    <div className="avatar">T</div>
    <div className="message-body">
      {live.reasoning&&<details className="reasoning"><summary>思考过程</summary><pre>{live.reasoning}</pre></details>}
      {live.content?<ReactMarkdown remarkPlugins={[remarkGfm]}>{live.content}</ReactMarkdown>:
        active&&!waiting&&!remaining.length?<div className="thinking"><span/><span/><span/> 正在组织下一步</div>:null}
      {live.budgetStatus&&<div className="budget-notice">运行预算：{live.budgetStatus}</div>}
      {completed.length>0&&<details className="completed-tools">
        <summary><CheckCircle2 size={15}/>已完成 {completed.length} 项操作<ChevronRight size={14}/></summary>
        {completed.map(tool=><div key={tool.id} title={tool.name}>
          {tool.summary?<details><summary>{toolLabel(tool.name)} · 结果摘要</summary><pre>{tool.summary}</pre></details>:toolLabel(tool.name)}
        </div>)}
      </details>}
      {remaining.map(tool=>{
        const failed=tool.status==='failed'
        const needsApproval=matches.length===1&&matches[0]===tool
        return <div key={tool.id} className="live-operation" title={tool.name}>
          {failed?<XCircle size={15}/>:needsApproval?<ShieldCheck size={15}/>:<Wrench size={15}/>}
          {failed?'失败':needsApproval?'等待审批':active?'正在执行':'未完成'} · {toolLabel(tool.name)}
          {failed&&tool.summary&&<pre>{presentRunError(tool.summary)}</pre>}
        </div>
      })}
    </div>
  </article>
}
function ArtifactInline({artifact}:{artifact:Artifact}){return <article className="artifact-inline"><FileOutput size={18}/><div><strong>{artifact.title}</strong><small>{artifact.description||artifact.filename||'Agent 交付物'}</small></div>{artifact.kind==='file'?<a className="button" href={artifactContentUrl(artifact.id)}>下载</a>:artifact.source_url?<button onClick={()=>openUrl(artifact.source_url!)}>打开</button>:<span>链接不可用</span>}</article>}
function InlineApproval({approval,pending,decide}:{approval:Approval;pending:boolean;decide(yes:boolean,scope:PermissionScope):void}){const [scope,setScope]=useState<PermissionScope>('once')
  const memory=approval.tool_name==='core_memory_update'
  return <section className="inline-approval" role="alert">
    <div>
      <strong><ShieldCheck size={17}/>{approvalTitle(approval)} · 等待确认</strong>
      {memory&&<blockquote>{String(approval.arguments.value)}</blockquote>}
      {approvalReason(approval)&&<p>{approvalReason(approval)}</p>}
      <p>{approvalImpact(approval.tool_name)}</p>
      {scope==='once'&&<ReviewOnApproval approval={approval}/>}
      <details>
        <summary>核对操作参数</summary>
        <pre>{JSON.stringify(approval.arguments,null,2)}</pre>
      </details>
      {scope!=='once'&&<small>仅对工具和完整参数相同的操作记住授权，内容变化后需重新审批。</small>}
    </div>
    <div><Select disabled={pending} value={scope} onChange={e=>setScope(e.target.value as PermissionScope)} aria-label="允许范围">{(approval.available_scopes||['once']).map(item=><option value={item} key={item}>{permissionScopeLabel(item)}</option>)}</Select><button disabled={pending} onClick={()=>decide(false,'once')}>拒绝</button><button className="primary" disabled={pending} onClick={()=>decide(true,scope)}>允许</button></div></section>}
function PlanDecision({task,pending,decide}:{task:Task;pending:boolean;decide(accepted:boolean):void}){return <section className="plan-decision"><header><div><strong>{task.title}</strong><small>计划需要确认后才会进入执行状态</small></div><Status value={task.status}/></header><ol>{task.steps.map(step=><li key={step.id}><span>{step.title}</span>{step.description&&<small>{step.description}</small>}</li>)}</ol>{task.status==='pending'&&<footer><button disabled={pending} onClick={()=>decide(false)}>退回计划</button><button className="primary" disabled={pending} onClick={()=>decide(true)}>接受计划</button></footer>}</section>}


// 跨页定位只在目标首次出现时执行，轮询刷新不抢走焦点。
function useDestination(id?:string){
  const ref=useRef<HTMLElement>(null)
  useLayoutEffect(()=>{
    if(!id||!ref.current)return
    ref.current.focus({preventScroll:true})
    ref.current.scrollIntoView?.({block:'center'})
  },[id])
  return ref
}

function Automations({target,taskTarget,clear}:{target?:string;taskTarget?:string;clear:()=>void}){
  const confirmAction=useConfirmAction()
  const query=useQuery({queryKey:['automations'],queryFn:()=>rpc.call<{automations:Automation[]}>('automation.list',{}).then(x=>x.automations),refetchInterval:30000})
  const [open,setOpen]=useState(false)
  const action=useMutation({mutationFn:({method,id}:{method:string;id:string})=>rpc.call(method,{automation_id:id}),onSuccess:()=>query.refetch()});
  const selected=useDestination(query.data?.find(item=>item.id===taskTarget)?.id)
  return <Page title="提醒与日程" subtitle="提醒只发送通知，定时任务会在指定时间调用助手。">{action.error&&<ErrorBox error={action.error}/>}{window.koreNext?.desktop?<Inbox target={target} clear={clear}/>:<p>请在本机桌面端使用提醒收件箱。</p>}<div className="schedule-bar">
    <h2 className="schedule-heading"><Clock3 size={18}/>定时任务</h2>
    <button onClick={()=>setOpen(true)}><Plus size={15}/>新建定时任务</button>
  </div>{open&&<AutomationForm close={()=>setOpen(false)} done={()=>{setOpen(false);query.refetch()}}/>}<div className="card-grid">{query.data?.map(item=><article className="card" key={item.id} tabIndex={-1} ref={taskTarget===item.id?selected:null}><div className="card-head"><Clock3/><Status value={item.status}/></div><h3>{item.title}</h3><p>{item.prompt}</p><dl><dt>计划</dt><dd>{scheduleLabel(item)}</dd><dt>时区</dt><dd>{item.schedule.timezone}</dd><dt>下次运行</dt><dd>{scheduleTime(item.next_run_at,item.schedule.timezone)}</dd><dt>上次运行</dt><dd>{item.last_run_at?scheduleTime(item.last_run_at,item.schedule.timezone):'尚未运行'}</dd></dl><div className="card-actions">{item.status==='active'?<button disabled={action.isPending} onClick={()=>action.mutate({method:'automation.pause',id:item.id})}>暂停</button>:item.status==='paused'?<button disabled={action.isPending} onClick={()=>action.mutate({method:'automation.resume',id:item.id})}>恢复</button>:null}{['active','paused'].includes(item.status)&&<button disabled={action.isPending} className="danger" onClick={()=>{void confirmAction({title:`取消“${item.title}”？`,message:'这项自动化将停止后续触发，已经创建的运行不受影响。',confirmLabel:'取消自动化',destructive:true}).then(yes=>{if(yes)action.mutate({method:'automation.cancel',id:item.id})})}}>取消</button>}</div></article>)}</div>{query.isLoading&&<Busy/>}{query.error&&<button onClick={()=>query.refetch()}>定时任务加载失败，重试</button>} {query.isSuccess&&!open&&!query.data?.length&&<Empty icon={Clock3} title="暂无定时任务" hint="试试定时整理每周待办，或在会前生成准备清单。"/>}</Page>}
function scheduleTime(value:string|null,timeZone:string){
  if(!value)return '—'
  try{
    return new Date(value).toLocaleString('zh-CN',{timeZone})
  }catch(error){
    if(!(error instanceof RangeError))throw error
    return '时区异常 · '+value
  }
}

function scheduleLabel({schedule}:Automation){
  if(schedule.kind==='once')return '一次 · '+scheduleTime(schedule.run_at,schedule.timezone)
  if(schedule.kind==='interval')return '每 '+schedule.interval_seconds+' 秒'
  const parts=schedule.cron_expr?.match(/^(\d+) (\d+) \* \* ([*1])$/)
  if(!parts)return 'Cron '+schedule.cron_expr
  const [,minute,hour,day]=parts
  return (day==='1'?'每周一 ':'每天 ')+hour.padStart(2,'0')+':'+minute.padStart(2,'0')
}

function AutomationForm({close,done}:{close():void;done():void}){const [form,setForm]=useState({title:'',prompt:'',kind:'once',clock:'09:00',run_at:'',interval_seconds:'3600',cron_expr:'0 9 * * *',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||'Asia/Shanghai'})
  const dialog=useFormDialog<HTMLFormElement>(close)
  const confirmAction=useConfirmAction()
  const [phrase,setPhrase]=useState('')
  const [problem,setProblem]=useState('')
  const [hour,minute]=form.clock.split(':').map(Number)
const rule=form.kind==='once'?form.run_at.replace('T',' '):form.kind==='interval'?'每 '+form.interval_seconds+' 秒':form.kind==='daily'?'每天 '+form.clock:form.kind==='weekly'?'每周一 '+form.clock:'Cron '+form.cron_expr
const mutation=useMutation({mutationFn:()=>rpc.call('automation.create',{title:form.title,prompt:form.prompt,timezone:form.timezone,kind:['daily','weekly'].includes(form.kind)?'cron':form.kind,cron_expr:form.kind==='daily'?minute+' '+hour+' * * *':form.kind==='weekly'?minute+' '+hour+' * * 1':form.kind==='cron'?form.cron_expr:undefined,run_at:form.kind==='once'&&form.run_at?new Date(form.run_at).toISOString():undefined,interval_seconds:form.kind==="interval"?Number(form.interval_seconds):undefined}),onSuccess:done});return <div className="modal-back" onMouseDown={event=>{if(event.target===event.currentTarget)close()}}><form ref={dialog} className="modal automation-form" role="dialog" aria-modal="true" aria-labelledby="automation-title" onChange={()=>setProblem('')} onSubmit={async event=>{event.preventDefault()
const next=nextTime(form)
if(next&&(!Number.isFinite(next.getTime())||next.getTime()<=Date.now()||(form.kind==='once'&&localTime(next)!==form.run_at))){
  setProblem('请选择有效的未来时间')
  return
}
if(await confirmAction({title:'确认安排“'+form.title+'”？',message:rule+' · '+form.timezone+(next?' · 预计首次 '+next.toLocaleString('zh-CN'):' · 高级表达式的首次执行时间由服务端计算')+'。将执行：'+form.prompt,confirmLabel:'确认创建'}))mutation.mutate()}}><h2 id="automation-title">安排定时任务</h2>
<div className="fill-schedule"><label>用一句话填写<input value={phrase} placeholder="明天下午3点整理会议材料" onChange={e=>setPhrase(e.target.value)}/></label>
<button type="button" onClick={()=>{
  const parsed=parseSchedule(phrase)
  if(!parsed){setProblem('支持今天、明天、后天、每天或每周一，例如每天 09:30 整理待办');return}
  setForm({...form,...parsed})
  setProblem('')
}} disabled={!phrase.trim()}>填入下方表单</button></div>

<label>标题<input value={form.title} onChange={e=>setForm({...form,title:e.target.value})} required/></label><label>任务<textarea value={form.prompt} onChange={e=>setForm({...form,prompt:e.target.value})} required/></label><label>类型<Select value={form.kind} onChange={e=>setForm({...form,kind:e.target.value})}><option value="once">一次</option><option value="interval">间隔</option><option value="daily">每天</option><option value="weekly">每周一</option><option value="cron">高级 · Cron</option></Select></label>{['daily','weekly'].includes(form.kind)&&<label>执行时间<input type="time" required value={form.clock} onChange={e=>setForm({...form,clock:e.target.value})}/></label>}{form.kind==='once'&&<label>运行时间<input type="datetime-local" value={form.run_at} onChange={e=>setForm({...form,run_at:e.target.value})} required/></label>}{form.kind==='interval'&&<label>间隔秒数<input type="number" min="1" value={form.interval_seconds} onChange={e=>setForm({...form,interval_seconds:e.target.value})} required/></label>}{form.kind==='cron'&&<label>Cron 表达式<input value={form.cron_expr} onChange={e=>setForm({...form,cron_expr:e.target.value})} required/></label>}<small>本地时区 · {form.timezone}</small>
{problem&&<p role="alert">{problem}</p>}<div className="modal-actions"><button type="button" onClick={close}>取消</button><button className="primary" type="submit" disabled={mutation.isPending||!form.title.trim()||!form.prompt.trim()}>{mutation.isPending?'创建中':'创建'}</button></div>{mutation.error&&<ErrorBox error={mutation.error}/>}</form></div>}

function Approvals({target}:{target?:string}){
  const [history,setHistory]=useState(false)
  const pending=useQuery(pendingApprovals);const qc=useQueryClient();const query=useQuery({queryKey:['approvals'],queryFn:()=>rpc.call<{approvals:Approval[]}>('approval.list',{limit:100}).then(x=>x.approvals),refetchInterval:15000});const [permission,setPermission]=useState<{id:string;scope:PermissionScope}|null>(null);const scopeFor=(id:string)=>permission?.id===id?permission.scope:'once';const action=useMutation({mutationFn:({id,yes,scope}:{id:string;yes:boolean;scope:PermissionScope})=>rpc.call(yes?'approval.approve':'approval.deny',{approval_id:id,scope}),onSuccess:()=>{setPermission(null);return qc.invalidateQueries({queryKey:['approvals']})}})
  const records=(query.data||[]).filter(item=>item.status!=='pending'&&!pending.data?.some(row=>row.id===item.id))
  const items=history?records:pending.data||[]
  const source=history?query:pending
  const selected=useDestination(items.find(item=>item.id===target)?.id)
  return <Page title="审批" subtitle="确认操作影响和授权范围，再决定是否允许。">
    <nav className="view-options" aria-label="审批分类">
      <button aria-pressed={!history} onClick={()=>setHistory(false)}>待审批 {pending.data?.length}</button>
      <button aria-pressed={history} onClick={()=>{setHistory(true);setPermission(null)}}>审批历史</button>
    </nav>
    {action.error&&<ErrorBox error={action.error}/>}<div className="stack">{source.error&&<button onClick={()=>source.refetch()}>审批加载失败，重试</button>}
    {items.map(item=><article className="approval" key={item.id} tabIndex={-1} ref={item.id===target?selected:null}><div><div className="approval-heading">
      <h3>{approvalTitle(item)}</h3><Status value={item.status}/>
      <small>{new Date(item.created_at).toLocaleString()}{item.resolution_scope?` · ${permissionScopeLabel(item.resolution_scope)}`:''}</small>
    </div>
    {approvalReason(item)&&<p>{approvalReason(item)}</p>}
    <p>{approvalImpact(item.tool_name)}</p>
    {!item.run_id&&!item.conversation_id&&<small>归属未知，请先核实</small>}
    <dl className="approval-facts">{approvalFacts(item.arguments,item.tool_name).map(([key,value],index)=>
      <div key={index}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
    {item.status==='pending'&&scopeFor(item.id)==='once'&&<ReviewOnApproval approval={item}/>}
    <details><summary>查看原始参数</summary>
      <small>工具标识：{item.tool_name}{item.run_id?` · 任务编号：${item.run_id}`:item.conversation_id?` · 会话编号：${item.conversation_id}`:''}</small>
      <pre>{JSON.stringify(item.arguments,null,2)}</pre></details></div>{item.status==='pending'&&<div className="approval-actions">
      {scopeFor(item.id)!=='once'&&<small role="status">仅记住工具和完整参数相同的操作，可在设置中撤销。</small>}
      <Select disabled={action.isPending} value={scopeFor(item.id)} onChange={e=>setPermission({id:item.id,scope:e.target.value as PermissionScope})} aria-label="允许范围">{(item.available_scopes||['once']).map(scope=><option value={scope} key={scope}>{permissionScopeLabel(scope)}</option>)}</Select><button className="danger" disabled={action.isPending} onClick={()=>action.mutate({id:item.id,yes:false,scope:'once'})}><XCircle size={15}/>拒绝</button><button className="primary" disabled={action.isPending} onClick={()=>action.mutate({id:item.id,yes:true,scope:scopeFor(item.id)})}><CheckCircle2 size={15}/>允许</button></div>}</article>)}</div>
    {source.isPending&&<Busy/>}
    {source.isSuccess&&!items.length&&<Empty icon={ShieldCheck} title={history?'暂无审批历史':'没有审批请求'}
      hint={history?'已处理的请求会显示在这里。':'需要确认的工具操作会出现在这里。'}/>}
  </Page>
}

function ListSearch({label,value,change}:{label:string;value:string;change(text:string):void}){
  return <label className="search-field list-search"><Search size={16}/>
    <input type="search" aria-label={label} placeholder={label} value={value} onChange={e=>change(e.target.value)}/>
  </label>
}

function Artifacts({openRun}:{openRun(id:string):void}){
  const query=useQuery({queryKey:['artifacts'],queryFn:()=>rpc.call<{artifacts:Artifact[]}>('artifact.list',{limit:100}).then(x=>x.artifacts)})
  const [kind,setKind]=useState<'all'|'file'|'url'>('all')
  const [term,setTerm]=useState('')
  const search=term.trim().toLowerCase()
  const items=query.data?.filter(item=>(kind==='all'||item.kind===kind)&&
    [item.title,item.description,item.filename,item.source_url].some(text=>text?.toLowerCase().includes(search)))
  return <Page title="我的成果" subtitle="查看最近 100 项文件和链接，或返回来源任务。">
    {!!query.data?.length&&<div className="collection-tools">
      <nav className="view-options" aria-label="成果类型">
        {(['all','file','url'] as const).map(key=><button key={key} aria-pressed={key===kind} onClick={()=>setKind(key)}>
          {{all:'全部',file:'文件',url:'链接'}[key]}
        </button>)}
      </nav>
      <ListSearch label="搜索成果、文件名或网址" value={term} change={setTerm}/>
    </div>}
    {query.isPending&&<Busy/>}
    {query.error&&<button onClick={()=>query.refetch()}>成果加载失败，重试</button>}
    {query.isSuccess&&!query.data.length&&<Empty icon={FileOutput} title="暂无交付物" hint="助手生成的文件和链接会显示在这里。"/>}
    {query.isSuccess&&!!query.data.length&&!items?.length&&<Empty icon={Search} title="没有匹配的成果"
      hint="试试其他关键词或类型。" action={<button onClick={()=>{setTerm('');setKind('all')}}>清除筛选</button>}/>}
    <div className="card-grid artifact-grid">{items?.map(item=><article className="card" key={item.id}>
      <div className="artifact-kind">{item.kind==='url'?<ExternalLink size={18}/>:<FileOutput size={18}/>}
        {item.kind==='url'?'外部链接':formatBytes(item.size_bytes)}
      </div>
      <h3>{item.title}</h3>
      {item.description&&<p>{item.description}</p>}
      <small className="artifact-path">{item.kind==='url'?item.source_url:item.filename}</small>
      <small>{new Date(item.created_at).toLocaleString()}</small>
      <footer>
        {item.run_id&&<button onClick={()=>openRun(item.run_id!)}>查看来源任务</button>}
        {item.kind==='file'?<a className="button primary" href={artifactContentUrl(item.id)}>下载文件</a>:
          item.source_url?<button className="primary" onClick={()=>openUrl(item.source_url!)}><ExternalLink size={14}/>打开链接</button>:
          <span>链接不可用</span>}
      </footer>
    </article>)}</div>
  </Page>
}
function openUrl(url:string){if(window.koreNext?.openExternal)window.koreNext.openExternal(url);else window.open(url,'_blank','noopener,noreferrer')}
function formatBytes(value:number){if(value<1024)return`${value} B`;if(value<1048576)return`${(value/1024).toFixed(1)} KB`;return`${(value/1048576).toFixed(1)} MB`}

function permissionLabel(value?:string){
  const labels:Record<string,string>={granted:'已授权',required:'需要授权',denied:'未授权',unknown:'未知',not_determined:'尚未请求'}
  return value?labels[value]||value:'未知'
}

const permissionPanes={
  accessibility:'Privacy_Accessibility',
  screen_recording:'Privacy_ScreenCapture',
} as const

function Computer(){
  const status=useQuery({queryKey:['computer'],queryFn:()=>rpc.call<any>('computer.status',{}),refetchInterval:15000,refetchOnWindowFocus:'always'});const [inspect,setInspect]=useState(false);const observation=useQuery({enabled:inspect,queryKey:['observation'],queryFn:()=>rpc.call<any>('computer.latest_observation',{}),refetchInterval:10000});
  const permission=useMutation({
    mutationFn:async(name:keyof typeof permissionPanes)=>{
      const desktop=window.koreNext
      const url='x-apple.systempreferences:com.apple.preference.security?'+permissionPanes[name]
      // 设置入口独立于电脑控制服务。服务可用时仍由实际执行操作的助手申请权限。
      await Promise.all([
        desktop?.openExternal(url),
        (!desktop||status.data?.available)&&status.data?.permissions?.[name]!=='granted'
          ?rpc.call('computer.request_permission',{permission:name}):undefined,
      ])
    },
    onSuccess:()=>status.refetch(),
  })
  return <Page title="电脑" subtitle="查看助手能否操作这台电脑、正在使用的权限和最近截图。"><div className="computer-grid"><article className="card"><h3><Cpu size={18}/>电脑控制</h3>{status.isLoading?<Busy/>:status.error?<button onClick={()=>status.refetch()}>权限读取失败，重试</button>:<><Status value={status.data?.available?'available':'unavailable'}/><dl><dt>平台</dt><dd>{{darwin:'macOS',win32:'Windows',linux:'Linux'}[String(status.data?.platform)]||status.data?.platform||'—'}</dd><dt>运行时</dt><dd>{status.data?.runtime||'—'}</dd><dt>辅助功能</dt><dd><span className="permission-state" data-permission={status.data?.permissions?.accessibility}>{permissionLabel(status.data?.permissions?.accessibility)}</span></dd><dt>屏幕录制</dt><dd><span className="permission-state" data-permission={status.data?.permissions?.screen_recording}>{permissionLabel(status.data?.permissions?.screen_recording)}</span></dd><dt>当前占用</dt><dd>{status.data?.lease?.busy?`Run ${status.data.lease.owner_run_id?.slice(0,8)}`:'空闲'}</dd></dl>{status.data?.platform==='darwin'&&<div className="permission-actions"><button disabled={permission.isPending||(!window.koreNext&&status.data?.permissions?.accessibility==='granted')} onClick={()=>permission.mutate('accessibility')}>{window.koreNext?'打开辅助功能设置':'请求辅助功能权限'}</button><button disabled={permission.isPending||(!window.koreNext&&status.data?.permissions?.screen_recording==='granted')} onClick={()=>permission.mutate('screen_recording')}>{window.koreNext?'打开屏幕录制设置':'请求屏幕录制权限'}</button></div>}<p>{status.data?.platform==='darwin'&&status.data.enabled===false
      ?'电脑控制服务未启用。可打开系统设置查看权限，启用服务后才能检测授权状态。'
      :status.data?.reason}</p>{permission.error&&<ErrorBox error={permission.error}/>}</>}</article><article className="observation"><h3><Monitor size={18}/>桌面快照</h3>
    {!inspect&&<p>截图可能包含私人信息。展开后才会读取最近的截图和界面元素。</p>}
    <button aria-expanded={inspect} onClick={()=>setInspect(!inspect)}>{inspect?'隐藏截图与详情':'查看最近截图与技术详情'}</button>{inspect&&(observation.isLoading?<Busy/>:observation.error?<button onClick={()=>observation.refetch()}>截图加载失败，重试</button>:observation.data?.observation?<><img alt="Computer Helper 最新桌面观察" src={computerScreenshotUrl(observation.data.observation.id)}/><div className="observation-summary"><span>{observation.data.observation.elements?.length||0} 个界面元素</span><span>{observation.data.observation.windows?.length||0} 个窗口</span></div><details><summary>查看元素树数据</summary><pre>{JSON.stringify(observation.data.observation,null,2)}</pre></details></>:<Empty icon={Cpu} title="没有观察数据" hint="运行电脑控制任务后会显示截图和元素树。"/>)}</article></div></Page>}

function Memory({openRun,openConversation}:{openRun(id:string):void;openConversation(id:string):void}){
  const confirm=useConfirmAction()
  const client=useQueryClient()
  const resume=useMutation({
    mutationFn:(id:string)=>window.koreNext!.desktop<string>('task.continue',{id}),
    onSuccess:id=>{void client.invalidateQueries({queryKey:['conversations']});openConversation(id)}
  })
  const query=useQuery({queryKey:['memory'],queryFn:()=>rpc.call<any>('memory.list',{})})
  const tasks=useQuery({queryKey:['tasks'],queryFn:()=>rpc.call<{tasks:Task[]}>('task.list',{limit:100}).then(x=>x.tasks)})
  const [selectedTab,setTab]=useState<'active'|'archived'|'candidates'>()
  const [groups,setGroups]=useState<Record<string,string>>(()=>JSON.parse(localStorage.getItem('timoa-memory-groups')||'{}'))
  const [category,setCategory]=useState('')
  const [term,setTerm]=useState('')
  const options=['个人信息','行为偏好','长期目标','重要事项','未分类'].map(label=><option key={label}>{label}</option>)
  const candidates:MemoryItem[]=query.data?.candidates||[]
  const active:MemoryItem[]=query.data?.active||[]
  const tab=selectedTab||(!active.length&&candidates.length?'candidates':'active')
  const search=term.trim().toLowerCase()
  const memories:MemoryItem[]=(query.data?.[tab]||[]).filter((item:MemoryItem)=>{
    if(category&&(groups[item.id]||'未分类')!==category)return false
    const fields=[item.title,item.content,item.summary,item.core_key&&memoryLabel(item.core_key)]
    return !search||fields.some(value=>value?.toLowerCase().includes(search))
  })
  if(!query.data)return <Page title="我的记忆" subtitle="查看助手记住的事实与偏好，管理长期记忆和持续任务。">
    {query.error?<button onClick={()=>query.refetch()}>记忆读取失败，重试</button>:<Busy/>}
  </Page>
  const lastRun=query.data?.maintenance?.last_run_at
  return <Page title="我的记忆" subtitle="查看助手记住的事实与偏好，管理长期记忆和持续任务。">
    {window.koreNext?.desktop&&<MemorySwitch/>}
    {query.error&&<button onClick={()=>query.refetch()}>记忆更新失败，重试</button>}
    <div className="memory-layout">
      <section className="memory-core">
        <div className="memory-title">
          <h2><Brain size={18}/>核心记忆</h2>
          <small>最近维护：{lastRun?new Date(lastRun).toLocaleString():'尚未运行'}</small>
        </div>
        {query.data?.core_entries?.length?<dl className="core-entries">
          {query.data.core_entries.map((entry:any)=><div key={entry.key}>
            <dt>{memoryLabel(entry.key)}</dt>
            <dd>{entry.value}<small>修订 {entry.revision}</small></dd>
          </div>)}
        </dl>:<p className="core-memory">{candidates.length?`有 ${candidates.length} 条记忆待审核。审核通过后，核心偏好会显示在这里。`:'尚未形成核心记忆。助手整理出的重要事实和偏好会显示在这里。'}</p>}
      </section>
      <section>
        <div className="memory-title">
          <h2><Archive size={18}/>长期记忆</h2>
          <div className="memory-tabs">
            {(['active','candidates','archived'] as const).map(key=>
              <button key={key} aria-pressed={tab===key} className={tab===key?'active':''} onClick={()=>{setTab(key);setCategory('');setTerm('')}}>
                {key==='active'?'活跃':key==='candidates'?'待审核':'归档'} <span>{query.data?.[key]?.length||0}</span>
              </button>
            )}
          </div>
        </div>
        <div className="collection-tools">
          <ListSearch label="搜索当前列表中的记忆" value={term} change={setTerm}/>
          <label>本机分类 <Select value={category} onChange={e=>setCategory(e.target.value)}>
            <option value="">全部</option>{options}
          </Select></label>
        </div>

        <div className="stack">{memories.map(item=><article className="memory-card" key={item.id+':'+item.revision}>
          <h3>{item.core_key?memoryLabel(item.core_key):item.title}</h3>
          <p className="memory-content">{item.content||item.summary}</p>
          {item.core_key&&item.title!==`Core memory: ${item.core_key}`&&<small>{item.title}</small>}
          {item.summary!==item.content&&item.summary!=='Proposed core fact or preference'&&<small>{item.summary}</small>}<label>分类 <Select value={groups[item.id]||'未分类'} onChange={e=>{
            const next={...groups,[item.id]:e.target.value}
            localStorage.setItem('timoa-memory-groups',JSON.stringify(next))
            setGroups(next)
          }}>{options}</Select></label>
          <div>来源 · {item.source_type==='run'&&item.source_ref?<button onClick={()=>openRun(item.source_ref!)}>查看来源任务与会话</button>:item.source_ref||'未记录'}</div><small>访问 {item.access_count} 次 · 修订 {item.revision} · {new Date(item.updated_at).toLocaleString()}</small>{tab==='candidates'&&<CandidateReview item={item} key={JSON.stringify(active.map(row=>row.id))}
          others={[...active,...candidates].filter(row=>row.id!==item.id&&(
            row.id===item.supersedes_id||!!item.core_key&&!!row.core_key&&memoryIdentity(item.core_key)===memoryIdentity(row.core_key)
          ))}/>}
          {tab!=='candidates'&&window.koreNext?.desktop&&<MemoryActions item={item}/>}
          {tab!=='archived'&&<MemoryRevision item={item}/>}</article>)}</div>{!memories.length&&<Empty icon={Brain} title={term.trim()?'没有匹配的记忆':category?'该分类暂无记忆':tab==='active'?'没有活跃记忆':tab==='candidates'?'暂无待审核记忆':'没有归档记忆'} hint={term.trim()?'试试其他关键词，或切换分类。':category?'试试其他分类，或选择「全部」。':tab==='active'?'任务结束后，助手可能会记下你的偏好和长期目标。':tab==='candidates'?'助手新提取的记忆会在这里等待确认。':'归档后的记忆会显示在这里。'}/>}
      </section>
      <section>
        <div className="memory-title"><h2><Clock3 size={18}/>持续任务</h2></div>
        {resume.error&&<p role="alert">无法接续，请刷新任务状态。</p>}<div className="stack">{tasks.data?.map(task=><article className="memory-card" key={task.id}><Status value={task.status}/><h3>{task.title}</h3><p>{task.description||task.goal}</p>
{window.koreNext?.desktop&&['active','blocked'].includes(task.status)&&<button disabled={resume.isPending} onClick={async()=>{
  if(await confirm({title:'在新会话中接续任务？',message:task.title+' · 允许新会话使用此任务的目标、约束、事实与步骤结果。不会复制原聊天或会话授权，发送消息后才执行。',confirmLabel:'接续任务'}))resume.mutate(task.id)
}}>在新会话中接续</button>}<ol className="task-steps">{task.steps.map(step=><li key={step.id}><Status value={step.status}/>{step.title}</li>)}</ol><small>{new Date(task.updated_at).toLocaleString()}</small></article>)}</div>{tasks.isPending&&<Busy/>}{tasks.error&&<button onClick={()=>tasks.refetch()}>任务读取失败，重试</button>}{tasks.isSuccess&&!tasks.data?.length&&<Empty title="暂无持续任务" hint="助手创建的计划和任务会显示在这里。"/>}</section></div></Page>}
