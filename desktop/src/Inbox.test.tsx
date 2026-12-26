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

it('摘要按码点截断并合并换行',async()=>{
  const message='第一行\n'+'🟢'.repeat(120)
  vi.stubGlobal('koreNext',{desktop:async(method:string)=>({
    items:method==='notification.list'?[{message}]:[]
  })})
  render(<QueryClientProvider client={new QueryClient()}><ReminderSummary open={()=>{}}/></QueryClientProvider>)
  expect(await screen.findByText('第一行 '+'🟢'.repeat(115)+'…')).toBeTruthy()
})

it('重连和聚焦补查，卸载后停止刷新',async()=>{
  const {useInbox}=await import('./Inbox')
  function Listener(){useInbox();return null}
  const client=new QueryClient()
  const sync=vi.spyOn(client,'invalidateQueries')
  const desktop=vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce(null).mockResolvedValueOnce('new').mockImplementation(()=>new Promise(()=>{}))
  vi.stubGlobal('koreNext',{desktop})
  vi.useFakeTimers()
  try{
    const view=render(<QueryClientProvider client={client}><Listener/></QueryClientProvider>)
    await vi.advanceTimersByTimeAsync(3100)
    expect(sync).toHaveBeenCalledTimes(1)
    fireEvent.focus(window)
    expect(sync).toHaveBeenCalledTimes(2)
    view.unmount()
    fireEvent.focus(window)
    expect(sync).toHaveBeenCalledTimes(2)
  }finally{vi.useRealTimers()}
})

it('异常时区仍可定位和取消，显示隔离时间与错误次数',async()=>{
  vi.stubGlobal('koreNext',{desktop:async(method:string)=>{
    if(method==='reminder.health')return {status:'degraded',consecutive_errors:2,timezone_errors:['Bad/Zone'],
      metrics:{blocked:1,oldest_blocked:1000,backlog:0,overdue_ms:0,deliveries:{}}}
    return {items:[{id:'bad',status:'blocked',message:'异常事项',due_at:1000,timezone:'Bad/Zone',error_code:'INVALID_TIMEZONE'}]}
  }})
  render(<QueryClientProvider client={new QueryClient()}><ConfirmProvider><Inbox/></ConfirmProvider></QueryClientProvider>)
  expect(await screen.findByText(/时区异常，原定 UTC 时间/)).toBeTruthy()
  expect(screen.getByText('取消提醒')).toBeTruthy()
  expect(screen.getByText(/连续失败 2/)).toBeTruthy()
  expect(screen.getByText(/最早隔离/)).toBeTruthy()
})

it.each([false,true])('点击系统通知只读取目标，写入失败可手动重试 %s',async(fail)=>{
  let read=false
  let attempts=0
  const desktop=vi.fn(async(method:string,params:{id?:string})=>{
    if(method==='reminder.health')return {channel:'online'}
    if(method==='notification.list')return {items:[]}
    if(method==='reminder.get')return {id:params.id,message:'选中的提醒',status:'fired',
      notification_id:'notification',due_at:1000,fired_at:1200,timezone:'UTC',read_at:read?1300:null,resolution:'unresolved'}
    if(method==='notification.read'){
      attempts++
      if(fail&&attempts===1)throw Error('STORAGE_UNAVAILABLE')
      read=true
      return true
    }
    throw Error(method)
  })
  vi.stubGlobal('koreNext',{desktop})
  render(<QueryClientProvider client={new QueryClient()}><ConfirmProvider><Inbox target="record"/></ConfirmProvider></QueryClientProvider>)
  expect(await screen.findByText('选中的提醒')).toBeTruthy()
  expect(screen.getByText('返回收件箱')).toBeTruthy()
  expect(screen.queryByRole('group',{name:'筛选提醒'})).toBeNull()
  expect(screen.getByText('投递详情').closest('details')?.open).toBe(false)
  if(fail){
    expect(await screen.findByText(/未能标为已读/)).toBeTruthy()
    fireEvent.click(screen.getByText('标为已读'))
  }
  await waitFor(()=>expect(screen.queryByText('标为已读')).toBeNull())
  expect(read).toBe(true)
  expect(attempts).toBe(fail?2:1)
  expect(desktop).toHaveBeenCalledWith('reminder.get',{id:'record'})
  expect(desktop).toHaveBeenCalledWith('notification.read',{id:'notification'})
  expect(desktop).not.toHaveBeenCalledWith('notification.resolve',expect.anything())
})

it('空列表说明当前筛选，历史提示只在历史页显示',async()=>{
  const desktop=vi.fn(async(method:string)=>method==='reminder.health'
    ?{status:'ok',channel:'online',preview:false}
    :{items:[]})
  vi.stubGlobal('koreNext',{desktop})
  render(<QueryClientProvider client={new QueryClient()}><ConfirmProvider><Inbox/></ConfirmProvider></QueryClientProvider>)
  expect(await screen.findByText('暂无待处理提醒')).toBeTruthy()
  expect(screen.queryByText(/保留在本机历史中/)).toBeNull()
  expect(screen.getByText(/调度状态/).closest('details')?.open).toBe(false)
  fireEvent.click(screen.getByLabelText('在系统通知中预览提醒正文'))
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('reminder.preferences.update',{preview:true}))
  fireEvent.click(screen.getByText('全部历史'))
  expect(await screen.findByText('暂无提醒记录')).toBeTruthy()
  expect(screen.getByText(/保留在本机历史中/)).toBeTruthy()
})

it('筛选时区保留当前值，选定后恢复完整列表',async()=>{
  start(<ReminderForm done={vi.fn()}/>)
  const select=screen.getByLabelText('默认时区') as HTMLSelectElement
  await waitFor(()=>expect(select.value).toBe('UTC'))
  const filter=screen.getByRole('searchbox',{name:'筛选时区'})
  fireEvent.change(filter,{target:{value:'unknown-zone'}})
  expect(select.value).toBe('UTC')
  expect(select.options.length).toBe(1)
  fireEvent.change(filter,{target:{value:'new york'}})
  expect([...select.options].map(option=>option.value)).toEqual(['UTC','America/New_York'])
  fireEvent.change(select,{target:{value:'America/New_York'}})
  expect(select.value).toBe('America/New_York')
  expect(select.options.length).toBeGreaterThan(100)
})

it('过期时间在表单内提示，修正后才能进入确认步骤',async()=>{
  const desktop=start(<ReminderForm done={()=>{}}/>)
  await waitFor(()=>expect(desktop).toHaveBeenCalledWith('reminder.preferences.get',{}))
  fireEvent.change(screen.getByLabelText('提醒内容'),{target:{value:'喝水'}})
  const time=screen.getByLabelText('提醒时间')
  fireEvent.change(time,{target:{value:'2000-01-01T09:00'}})
  expect(screen.getByRole('alert').textContent).toContain('时间已过')
  const create=screen.getByText('创建提醒') as HTMLButtonElement
  expect(create.disabled).toBe(true)
  fireEvent.change(time,{target:{value:'2099-01-01T09:00'}})
  await waitFor(()=>expect(create.disabled).toBe(false))
  fireEvent.click(create)
  expect(screen.getByRole('alertdialog')).toBeTruthy()
  expect(desktop).not.toHaveBeenCalledWith('reminder.create',expect.anything())
})
