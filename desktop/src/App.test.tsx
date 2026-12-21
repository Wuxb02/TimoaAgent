// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import { rpc } from './rpc'

const conversation={id:'a',title:'昨日对话',message_count:1}
const approval={id:'p',conversation_id:'b',status:'pending',tool_name:'write_file',
  arguments:{path:'draft'},reason:'需要保存',created_at:new Date().toISOString()}

function start(handler?:(method:string)=>unknown){
  const store=new Map<string,string>()
  vi.stubGlobal('localStorage',{getItem:(key:string)=>store.get(key),setItem:(key:string,value:string)=>store.set(key,value)})
  vi.spyOn(rpc,'connect').mockImplementation(()=>{})
  const call=vi.spyOn(rpc,'call').mockImplementation(async(method)=>{
    const result=handler?.(method)
    if(result!==undefined)return result
    switch(method){
      case 'model_settings.get':return {providers:[{provider:'openai',model:'test'}]}
      case 'extension.list':return {skills:[{scope:'project',name:'demo',version:1}]}
      case 'wiki.list':return {entries:[{id:'wiki',title:'规则',status:'candidate'}]}
      case 'skill_rsi.history':return {experiments:[]}
      case 'conversation.create':return {conversation:{id:'new'}}
      case 'conversation.get':return {conversation,messages:[{role:'user',content:'旧消息'}]}
      case 'conversation.list':return {conversations:[conversation]}
      case 'memory.list':return {active:[{id:'m',title:'偏好',status:'active',summary:'中文',content:'使用中文',source_type:'run',source_ref:'r'}]}
      case 'trace.get':return {trace:{run_id:'r',conversation_id:'a',status:'completed'},events:[],usage_summary:{}}
      case 'approval.list':return {approvals:[approval]}
      default:return {automations:[],runs:[],tasks:[],artifacts:[]}
    }
  })
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  render(<QueryClientProvider client={client}><App/></QueryClientProvider>)
  return call
}
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals()})
const input=()=>screen.getByLabelText('消息内容') as HTMLTextAreaElement
const type=(value:string)=>fireEvent.change(input(),{target:{value}})
const click=(label:string)=>fireEvent.click(screen.getByLabelText(label))

it('UI-001/008/010/014/015 首页输入与中文确认，只建会话并发送一次',async()=>{
  const call=start()
  await screen.findByText('昨日对话')
  expect(screen.getByLabelText('今天').getAttribute('aria-current')).toBe('page')
  type('今天')
  for(const flags of [{isComposing:true},{keyCode:229},{shiftKey:true}]){
    fireEvent.keyDown(input(),{key:'Enter',...flags})
  }
  expect(call.mock.calls.some(([name])=>name==='conversation.create')).toBe(false)
  fireEvent.keyDown(input(),{key:'Enter'})
  fireEvent.keyDown(input(),{key:'Enter'})
  await waitFor(()=>expect(call).toHaveBeenCalledWith('conversation.send',{
    content:'今天',conversation_id:'new',mode:'normal'
  }))
  for(const method of ['conversation.create','conversation.send']){
    expect(call.mock.calls.filter(([name])=>name===method)).toHaveLength(1)
  }
})

it('UI-007/009/013/043 搜索进入会话，隔离审批和草稿，重新编辑',async()=>{
  start()
  await screen.findByText('昨日对话')
  type('首页草稿')
  for(const flags of [{ctrlKey:true},{metaKey:true}]){
    fireEvent.keyDown(window,{key:'k',...flags})
    const search=screen.getByPlaceholderText('搜索页面或操作')
    fireEvent.change(search,{target:{value:'昨日'}})
    fireEvent.keyDown(search,{key:'Enter'})
    await screen.findByText('旧消息',{selector:'p'})
    expect(screen.queryByText('需要保存')).toBeNull()
    if(!input().value)fireEvent.click(screen.getByText('重新编辑'))
    expect(input().value).toBe('旧消息')
    click('审批')
    await screen.findByText('需要保存')
    expect((screen.getByLabelText('允许范围') as HTMLSelectElement).value).toBe('once')
    click('今天')
    expect(input().value).toBe('首页草稿')
  }
})

it('UI-028 常用周期确认前不提交，确认后使用本地时区',async()=>{
  const call=start()
  click('提醒与日程')
  fireEvent.click(screen.getByText('新建'))
  for(const [label,value] of [['标题','周报'],['任务','整理资料'],['类型','weekly']]){
    fireEvent.change(screen.getByLabelText(label),{target:{value}})
  }
  fireEvent.click(screen.getByText('创建'))
  expect(screen.getByRole('alertdialog').textContent).toContain('每周一 09:00')
  expect(call.mock.calls.some(([method])=>method==='automation.create')).toBe(false)
  fireEvent.click(screen.getByText('确认创建'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('automation.create',expect.objectContaining({
    kind:'cron',cron_expr:'0 9 * * 1',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone
  })))
})

it('UI-023/025/037/038 纠正提交审核，追溯来源并返回会话',async()=>{
  const call=start()
  click('我的记忆')
  fireEvent.click(await screen.findByText('纠正记忆'))
  fireEvent.change(screen.getByLabelText('内容'),{target:{value:'使用中文表格'}})
  fireEvent.click(screen.getByText('提交审核'))
  await screen.findByText('纠正已提交，审核通过后生效。')
  expect(call).toHaveBeenCalledWith('memory.revise',expect.objectContaining({
    memory_id:'m',content:'使用中文表格'
  }))
  fireEvent.click(screen.getByText('查看来源任务与会话'))
  const summary=await screen.findByText(/技术详情 ·/)
  expect(summary.closest('details')?.open).toBe(false)
  fireEvent.click(screen.getByText('返回会话'))
  await screen.findByText('旧消息',{selector:'p'})
  expect(call).toHaveBeenCalledWith('trace.get',{run_id:'r'})
  expect(call).toHaveBeenCalledWith('conversation.get',{conversation_id:'a'})
})

it('UI-009 慢请求完成不会清除后来输入的草稿',async()=>{
  let finish!:(result:object)=>void
  const pending=new Promise(resolve=>{finish=resolve})
  const call=start(method=>method==='conversation.send'?pending:undefined)
  fireEvent.click(await screen.findByText('昨日对话'))
  type('第一条')
  fireEvent.click(screen.getByText('发送'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('conversation.send',expect.anything()))
  type('第二条')
  click('我的任务')
  finish({})
  fireEvent.click(screen.getByText('昨日对话'))
  await screen.findByText('发送')
  expect(input().value).toBe('第二条')
})

it('UI-013 失败后保留文本，手动重发成功清除草稿',async()=>{
  let attempts=0
  start(method=>{
    if(method==='conversation.send'&&!attempts++)throw Error('发送失败')
  })
  fireEvent.click(await screen.findByText('昨日对话'))
  type('周报')
  fireEvent.click(screen.getByText('发送'))
  fireEvent.click(await screen.findByText('重新发送当前草稿'))
  await waitFor(()=>expect(input().value).toBe(''))
  expect(attempts).toBe(2)
})

it('UI-035/036 设置通知与本地记忆分组，页面切换后保留',async()=>{
  start(method=>method==='task.list'?{tasks:[{id:'t',title:'学习',status:'active',steps:[]}]}:undefined)
  click('设置')
  click('静默时段')
  expect(screen.getByLabelText('从')).toBeTruthy()
  fireEvent.click(screen.getByText('知识审核与实验'))
  await screen.findByText(/规则 · candidate/)
  await screen.findByText(/学习 · Spec/)
  fireEvent.click(screen.getByText('扩展管理'))
  click('我的记忆')
  fireEvent.change(await screen.findByLabelText('分类'),{target:{value:'行为偏好'}})
  click('设置')
  expect((screen.getByLabelText('静默时段') as HTMLInputElement).checked).toBe(true)
  click('我的记忆')
  expect((await screen.findByLabelText('分类') as HTMLSelectElement).value).toBe('行为偏好')
})

it('UI-005/023 详情抽屉 Escape 后恢复原焦点和草稿',async()=>{
  start(method=>method==='run.list'?{runs:[{id:'r',status:'interrupted',user_message:'未完成任务'}]}:undefined)
  type('稍后发送')
  const trigger=(await screen.findByText('未完成任务')).closest('button')!
  trigger.focus()
  fireEvent.click(trigger)
  await screen.findByText('返回会话')
  fireEvent.keyDown(window,{key:'Escape'})
  expect(document.activeElement).toBe(trigger)
  expect(input().value).toBe('稍后发送')
})

it('UI-050 仅向当前电脑租约对应任务发出中断',async()=>{
  const call=start(method=>{
    if(method==='computer.status')return {lease:{busy:true,owner_run_id:'owner'}}
    if(method==='run.interrupt')return {run:{status:'interrupted'}}
  })
  click('电脑')
  fireEvent.click(await screen.findByText('查看最近截图与技术详情'))
  click('我的成果')
  fireEvent.click(await screen.findByText('立即中断'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('run.interrupt',{run_id:'owner'}))
})

it('UI-006/018 运行记录去重，等待确认与失败状态分别展示',async()=>{
  start(method=>{
    if(method==='run.list')return {runs:[
      {id:'r',user_message:'归档',status:'running'},
      {id:'s',user_message:'暂停任务',status:'paused'},
      {id:'f',user_message:'失败任务',status:'failed'}
    ]}
    if(method==='approval.list')return {approvals:[{...approval,run_id:'r'}]}
  })
  await screen.findByText('归档')
  expect(screen.getByLabelText('我的任务').querySelector('b')?.textContent).toBe('1')
  expect(screen.getByLabelText('审批').querySelector('b')?.textContent).toBe('1')
  click('我的任务')
  expect(await screen.findByText(/^已暂停 ·/)).toBeTruthy()
  expect(screen.getByText(/^失败 ·/)).toBeTruthy()
  expect(screen.getAllByText(/^等待确认/).length).toBeGreaterThan(0)
})

it('UI-013 复制消息内容，快捷操作面板可搜索并切换页面',async()=>{
  const writeText=vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator',{clipboard:{writeText}})
  start()
  fireEvent.click(await screen.findByText('昨日对话'))
  fireEvent.click(await screen.findByText('复制'))
  await screen.findByText('已复制')
  expect(writeText).toHaveBeenCalledWith('旧消息')
  click('打开操作面板')
  const search=screen.getByPlaceholderText('搜索页面或操作')
  fireEvent.change(search,{target:{value:'打开我的成果'}})
  fireEvent.keyDown(search,{key:'Enter'})
  await screen.findByRole('heading',{name:'我的成果'})
})

it('UI-002 今天页保持打开，正午自动切换问候',async()=>{
  vi.useFakeTimers({toFake:['Date','setInterval','clearInterval']})
  vi.setSystemTime(new Date(2026,11,20,11,59,45))
  try{
    start()
    expect(screen.getByText(/早上好/)).toBeTruthy()
    await screen.findByText('昨日对话')
    const {act}=await import('@testing-library/react')
    await act(async()=>{await vi.advanceTimersByTimeAsync(30000)})
    expect(screen.getByText(/下午好/)).toBeTruthy()
  }finally{cleanup();vi.useRealTimers()}
})

it('UI-019 有步骤才显示进度，无总量时不伪造百分比',async()=>{
  start(method=>method==='task.list'?{tasks:[{id:'t',title:'备课',status:'active',
    steps:[{id:'s1',title:'收集资料',status:'completed'},{id:'s2',title:'编写教案',status:'running'}]}]}:undefined)
  fireEvent.click(await screen.findByText('昨日对话'))
  const progress=await screen.findByLabelText('任务完成进度') as HTMLProgressElement
  expect([progress.value,progress.max]).toEqual([1,2])
  expect(screen.getByText(/当前：编写教案/)).toBeTruthy()
})

it('UI-011/026 过滤其他会话增量，历史消息最终落库后只显示一个副本',async()=>{
  const {act}=await import('@testing-library/react')
  const handlers=new Map<string,Set<(data:unknown)=>void>>()
  vi.spyOn(rpc,'on').mockImplementation((name,handler)=>{
    if(!handlers.has(name))handlers.set(name,new Set())
    handlers.get(name)!.add(handler)
    return ()=>handlers.get(name)!.delete(handler)
  })
  const messages=[{role:'user',content:'开始'}]
  start(method=>method==='conversation.get'?{conversation,messages:[...messages]}:undefined)
  fireEvent.click(await screen.findByText('昨日对话'))
  await screen.findByText('开始')
  const emit=(type:string,delta='',id='a')=>act(()=>{
    handlers.get('agent.event')!.forEach(fn=>fn({type,delta,run_id:'r',conversation_id:id}))
  })
  emit('assistant_delta','第一')
  emit('assistant_delta','其他会话','b')
  emit('assistant_delta','部分')
  expect(screen.getByText('第一部分')).toBeTruthy()
  messages.push({role:'assistant',content:'第一部分'})
  emit('agent_completed')
  await waitFor(()=>expect(document.querySelector('.live-message')).toBeNull())
  expect(screen.getAllByText('第一部分')).toHaveLength(1)
})
