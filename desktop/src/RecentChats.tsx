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
    <input className="history-search" type="search" placeholder="搜索会话标题" aria-label="搜索会话标题"
      value={filter} onChange={event=>setFilter(event.target.value)}/>
    <div className="conversation-scroll">
      {!items&&!failed&&<p role="status">读取中…</p>}
      {failed&&<button onClick={()=>retry()}>会话读取失败，重试</button>}
      {visible.map(item=>{
        const fixed=pinned.includes(item.id)
        const pinLabel=fixed?'取消置顶':'置顶会话'
        return <div className={'conversation-row'+(selected===item.id?' selected':'')} key={item.id}>
          <button aria-current={selected===item.id?'true':undefined} title={item.title} onClick={()=>setSelected(item.id)}>
            <span>{item.title}</span>
          </button>
          <button aria-label={pinLabel} title={pinLabel} className={fixed?'pinned':''} onClick={()=>pin(item.id)}>
            {fixed?<PinOff size={14}/>:<Pin size={14}/>}
          </button>
          <button aria-label={'删除会话：'+item.title} title="删除会话" onClick={()=>deleteChat(item.id,item.title)}>
            <Trash2 size={14}/>
          </button>
        </div>
      })}
      {items&&!failed&&!visible.length&&<p role="status">{filter?'没有匹配的会话':'暂无对话'}</p>}
    </div>
  </section>
})
