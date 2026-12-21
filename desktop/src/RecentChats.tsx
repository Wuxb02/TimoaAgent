import { memo, useMemo, useState } from 'react'
import { Pin, PinOff, Trash2 } from 'lucide-react'

import type { Conversation } from './types'

export const RecentChats=memo(function RecentChats({items,failed,retry,selected,setSelected,deleteChat}:{
  items?:Conversation[]
  failed:boolean
  retry():void
  selected:string|null
  setSelected(id:string):void
  deleteChat(id:string,title:string):void
}){
  const [filter,setFilter] = useState('')
  const [pinned,setPinned]=useState<string[]>(()=>JSON.parse(localStorage.getItem('koreagent:pinned-conversations')||'[]'))
  const ordered=useMemo(()=>[...(items||[])].sort((a,b)=>Number(pinned.includes(b.id))-Number(pinned.includes(a.id))),[items,pinned])
  const pin=(id:string)=>{const next=pinned.includes(id)?pinned.filter(item=>item!==id):[...pinned,id];setPinned(next);localStorage.setItem('koreagent:pinned-conversations',JSON.stringify(next))}
  const visible = ordered.filter(item => item.title.toLowerCase().includes(filter.trim().toLowerCase()))
  return <section className="recent" aria-label="会话列表">
    <strong>最近对话</strong>
      <input className="history-search" type="search" placeholder="搜索会话标题" aria-label="搜索会话标题" value={filter} onChange={event=>setFilter(event.target.value)}/>
      <div className="conversation-scroll">{!items&&!failed&&<p>读取中…</p>}{failed&&<button onClick={()=>retry()}>会话读取失败，重试</button>}{visible.map(item=><div className={`conversation-row ${selected===item.id?'selected':''}`} key={item.id}><button aria-current={selected===item.id?'true':undefined} onClick={()=>{setSelected(item.id)}}><span>{item.title}</span></button><button aria-label={pinned.includes(item.id)?'取消置顶':'置顶会话'} title={pinned.includes(item.id)?'取消置顶':'置顶会话'} onClick={()=>pin(item.id)}>{pinned.includes(item.id)?<PinOff size={13}/>:<Pin size={13}/>}</button>
        <button aria-label={`删除会话：${item.title}`} title="删除会话" onClick={()=>deleteChat(item.id,item.title)}><Trash2 size={14}/></button>
      </div>)}{items&&!failed&&filter&&!visible.length&&<p>没有匹配的会话</p>}</div>

  </section>
})
