// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ConfirmProvider } from './ConfirmDialog'
import { Inbox, ReminderForm, ReminderSummary } from './Inbox'
import { AccessSettings, MemorySwitch, TemporaryChat, MemoryActions } from './Privacy'
import { Followup } from './Today'
import { choices } from './reminderTime'

afterEach(()=>{cleanup();vi.unstubAllGlobals()})
function start(children:React.ReactNode){
  const item={id:'r',timezone:'UTC',message:'事项',due_at:Date.now(),status:'scheduled'}
  const desktop=vi.fn(async(method:string,params:object)=>{
    switch(method){
      case 'reminder.health':return {status:'ok',metrics:null}
      case 'reminder.preferences.get':return {timezone:'UTC'}
      case 'notification.list':return {items:[{...item,status:'fired',notification_id:'n',fired_at:Date.now(),resolution:'unresolved'}]}
      case 'reminder.list':return {items:[item]}
      case 'permissions.list':return [{id:'p',tool_name:'test',scope:'session'}]
      case 'temporary.chat':return '收到'
      default:return true
    }
  })
  vi.stubGlobal('koreNext',{desktop})
  render(<QueryClientProvider client={new QueryClient()}><ConfirmProvider>{children}</ConfirmProvider></QueryClientProvider>)
  return desktop
}

it('本机建议遵守静默、频率和持久忽略',()=>{
  const store=new Map<string,string>()
  vi.stubGlobal('localStorage',{getItem:(k:string)=>store.get(k),setItem:(k:string,v:string)=>store.set(k,v)})
  const view=(id:string,h:number)=><Followup candidate={{id,user_message:'来源'}} openRun={vi.fn()} now={new Date(2027,0,1,h)}/>
  store.set('timoa-notifications',JSON.stringify({quiet:true,start:'22:00',end:'08:00'}))
  const ui=render(view('a',6))
  expect(screen.queryByText(/来源/)).toBeNull()
  ui.rerender(view('a',9))
  fireEvent.click(screen.getByText('忽略此任务'))
  ui.rerender(view('b',10))
  expect(screen.queryByText(/来源/)).toBeNull()
  ui.rerender(view('a',34))
  expect(screen.queryByText(/来源/)).toBeNull()
  ui.rerender(view('b',35))
  fireEvent.click(screen.getByText('关闭建议'))
  expect(store.get('followup-hours')).toBe('0')
})

it('夏令时缺口、重叠和中文周期确认',async()=>{
  expect(choices('2027-03-14T02:30','America/New_York')).toHaveLength(0)
  expect(choices('2027-11-07T01:30','America/New_York')).toHaveLength(2)
  const done=vi.fn()
  const desktop=start(<ReminderForm phrase="每天上午九点提醒我学习" done={done}/>)
  await waitFor(()=>expect((screen.getByText('创建提醒') as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByText('创建提醒'))
  expect(desktop).not.toHaveBeenCalledWith('reminder.create',expect.anything())
  fireEvent.click(await screen.findByText('确认提醒'))
  await waitFor(()=>expect(done).toHaveBeenCalled())
  expect(desktop).toHaveBeenCalledWith('reminder.create',expect.objectContaining({repeat:'daily',message:'学习'}))
})

it('首页、已读、稍后与取消分开处理',async()=>{
  const desktop=start(<><ReminderSummary open={vi.fn()}/><Inbox/></>)
  await screen.findByText(/待处理提醒/)
  fireEvent.click(await screen.findByText('标为已读'))
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('notification.read',expect.objectContaining({id:'n'})))
  await waitFor(()=>expect((screen.getByText('稍后 10 分钟') as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByText('稍后 10 分钟'))
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('notification.resolve',{id:'n',action:'snooze'}))
  fireEvent.click(screen.getByText('待提醒'))
  fireEvent.click(await screen.findByText('取消提醒'))
  fireEvent.click(await screen.findByText('确认取消'))
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('reminder.cancel',expect.objectContaining({id:'r'})))
})

it('临时对话、授权撤销与停止记忆',async()=>{
  const desktop=start(<><AccessSettings/><MemorySwitch/><TemporaryChat close={vi.fn()}/></>)
  fireEvent.click(await screen.findByText('撤销授权'))
  fireEvent.click(await screen.findByText('撤销'))
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('permissions.revoke',{id:'p'}))
  fireEvent.click(screen.getByLabelText('在新任务中使用长期记忆'))
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('memory.enabled',{enabled:false}))
  fireEvent.change(screen.getByLabelText('临时消息'),{target:{value:'内容'}})
  fireEvent.click(screen.getByText('发送临时消息'))
  await screen.findByText(/收到/)
})

it('归档与永久删除分开确认',async()=>{
  const item={id:'m',status:'active',title:'标题',summary:'摘要',access_count:0,revision:1,created_at:'',updated_at:''}
  const desktop=start(<MemoryActions item={item}/>)
  fireEvent.click(screen.getByText('归档'))
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('memory.archive',{id:'m'}))
  await waitFor(()=>expect((screen.getByText('删除') as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByText('删除'))
  fireEvent.click(await screen.findByText('删除记忆'))
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('memory.delete',{id:'m'}))
})

it('临时对话在输入法确认及换行时不提交，回车发送后可退出',async()=>{
  const close=vi.fn()
  const desktop=start(<TemporaryChat close={close}/>)
  const editor=screen.getByLabelText('临时消息')
  fireEvent.change(editor,{target:{value:'你好'}})
  for(const flags of [{isComposing:true},{keyCode:229},{shiftKey:true}]){
    fireEvent.keyDown(editor,{key:'Enter',...flags})
  }
  expect(desktop).not.toHaveBeenCalled()
  fireEvent.keyDown(editor,{key:'Enter'})
  await screen.findByText('收到')
  expect(desktop).toHaveBeenCalledWith('temporary.chat',{messages:[{role:'user',content:'你好'}]})
  fireEvent.keyDown(editor,{key:'Escape'})
  expect(close).toHaveBeenCalledOnce()
})
