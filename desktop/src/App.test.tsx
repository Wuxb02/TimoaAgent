// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import { rpc } from './rpc'

const conversation={id:'a',title:'昨日对话',message_count:1}
const approval={id:'p',conversation_id:'b',status:'pending',tool_name:'write_file',
  arguments:{path:'draft'},reason:'需要保存',created_at:new Date().toISOString()}

function start(handler?:(method:string,params:unknown)=>unknown){
  const store=new Map<string,string>()
  vi.stubGlobal('localStorage',{getItem:(key:string)=>store.get(key),setItem:(key:string,value:string)=>store.set(key,value)})
  vi.spyOn(rpc,'connect').mockImplementation(()=>{})
  const call=vi.spyOn(rpc,'call').mockImplementation(async(method,params)=>{
    const result=handler?.(method,params)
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
      case 'run.get':return {run:{id:'r',conversation_id:'a',status:'completed',user_message:'来源任务'}}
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

it('创建期间切到我的任务，首条消息仍只发送一次且不跳回聊天',async()=>{
  let finish!:(result:object)=>void
  const pending=new Promise(resolve=>{finish=resolve})
  const call=start(method=>method==='conversation.create'?pending:undefined)
  type('准备明天的周报')
  fireEvent.click(screen.getByText('发送'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('conversation.create',{}))
  click('我的任务')
  await act(async()=>finish({conversation:{id:'new'}}))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('conversation.send',{
    conversation_id:'new',content:'准备明天的周报',mode:'normal'
  }))
  expect(screen.getByLabelText('我的任务').getAttribute('aria-current')).toBe('page')
  click('新对话')
  expect(input().value).toBe('')
  expect(call.mock.calls.filter(([name])=>name==='conversation.send')).toHaveLength(1)
})

it('切页后创建失败，提示错误并保留首页草稿',async()=>{
  let fail!:(error:Error)=>void
  const pending=new Promise((_,reject)=>{fail=reject})
  const call=start(method=>method==='conversation.create'?pending:undefined)
  type('保留原文')
  fireEvent.click(screen.getByText('发送'))
  click('我的任务')
  await act(async()=>fail(Error('offline')))
  await screen.findByText('未能创建对话')
  click('新对话')
  expect(input().value).toBe('保留原文')
  expect(screen.getByText('重新创建')).toBeTruthy()
  expect(call.mock.calls.some(([name])=>name==='conversation.send')).toBe(false)
})

it('后台首发结果未知，保留新会话原文和其他会话草稿，重新打开不重发',async()=>{
  let finish!:(result:object)=>void
  const pending=new Promise(resolve=>{finish=resolve})
  const call=start(method=>{
    if(method==='conversation.create')return pending
    if(method==='conversation.list')return {conversations:[conversation,{...conversation,id:'new',title:'周报对话'}]}
    if(method==='conversation.send')throw Error('timeout')
  })
  type('  周报  ')
  fireEvent.click(screen.getByText('发送'))
  fireEvent.click(await screen.findByText('昨日对话'))
  type('另一个草稿')
  await act(async()=>finish({conversation:{id:'new'}}))
  await screen.findByText('暂时无法确认发送结果')
  expect(input().value).toBe('另一个草稿')
  fireEvent.click(screen.getByText('周报对话'))
  expect(input().value).toBe('  周报  ')
  expect(screen.getByText('重新发送当前草稿')).toBeTruthy()
  expect(call.mock.calls.filter(([name])=>name==='conversation.send')).toHaveLength(1)
})

it('桌面创建期间离开再返回，保持提交锁和原计划模式，只调用一次直接发送',async()=>{
  let finish!:(result:object)=>void
  const pending=new Promise(resolve=>{finish=resolve})
  const sendChat=vi.fn().mockResolvedValue({active:false})
  vi.stubGlobal('koreNext',{sendChat,desktop:async(method:string)=>method==='chat.pending'?0:{items:[]}})
  const call=start(method=>method==='conversation.create'?pending:undefined)
  fireEvent.click(screen.getByText('计划模式'))
  type('做计划')
  fireEvent.click(screen.getByText('发送'))
  click('我的任务')
  click('新对话')
  fireEvent.keyDown(input(),{key:'Enter'})
  await act(async()=>finish({conversation:{id:'new'}}))
  expect(sendChat).toHaveBeenCalledWith({conversation_id:'new',content:'做计划',mode:'plan'})
  expect(sendChat).toHaveBeenCalledTimes(1)
  expect(call.mock.calls.filter(([name])=>name==='conversation.create')).toHaveLength(1)
  expect(call.mock.calls.some(([name])=>name==='conversation.send')).toBe(false)
  expect(input().value).toBe('')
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
  fireEvent.click(screen.getByText('新建定时任务'))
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
  fireEvent.click(screen.getByText('扩展与知识'))
  fireEvent.click(screen.getByText('知识审核与实验'))
  await screen.findByText(/规则 · 待审核/)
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

it('任务筛选同步详情，无匹配项时清除旧操作',async()=>{
  start(method=>method==='run.list'?{runs:[
    {id:'done',status:'completed',user_message:'完成的工作'},
    {id:'active',status:'running',user_message:'运行中的工作'}
  ]}:undefined)
  click('我的任务')
  await screen.findByRole('heading',{name:'完成的工作'})
  fireEvent.click(screen.getByText('进行中',{selector:'button'}))
  await screen.findByRole('heading',{name:'运行中的工作'})
  fireEvent.click(screen.getByText('需处理'))
  expect(screen.getByText('暂无任务详情')).toBeTruthy()
  expect(screen.queryByRole('heading',{name:'运行中的工作'})).toBeNull()
})

it('审批历史不提供授权操作',async()=>{
  start((method,params)=>{
    if(method==='approval.list'&&!(params as {status?:string}).status){
      return {approvals:[approval,{...approval,id:'old',status:'approved',reason:'已处理记录'}]}
    }
  })
  click('审批')
  await screen.findByText('需要保存')
  fireEvent.click(screen.getByText('审批历史'))
  await screen.findByText('已处理记录')
  expect(screen.queryByLabelText('允许范围')).toBeNull()
})

it('设置分类切换保留模型草稿，切换本身不保存',async()=>{
  const call=start()
  click('设置')
  fireEvent.click(screen.getByText('模型与服务'))
  const model=await screen.findByDisplayValue('test')
  fireEvent.change(model,{target:{value:'draft-model'}})
  fireEvent.click(screen.getByText('偏好与授权'))
  expect(model.closest('[hidden]')).toBeTruthy()
  fireEvent.click(screen.getByText('模型与服务'))
  expect(screen.getByDisplayValue('draft-model').closest('[hidden]')).toBeNull()
  expect(call.mock.calls.some(([method])=>method==='model_settings.update')).toBe(false)
})

it('快捷开头保留已有草稿，重复点击同一项不会重复添加',()=>{
  start()
  type('整理文件')
  const starter=screen.getByText('安排今天')
  fireEvent.click(starter)
  const draft=input().value
  expect(draft).toMatch(/^帮我.*整理文件$/)
  fireEvent.click(starter)
  expect(input().value).toBe(draft)
  expect(document.activeElement).toBe(input())
})

it('最近对话中的空白新对话复用首页，保留独立草稿和发送目标',async()=>{
  let sent=false
  const blank={id:'blank',title:'新对话',message_count:0}
  const call=start(method=>{
    if(method==='conversation.list')return {conversations:[blank]}
    if(method==='conversation.send'){sent=true;return {}}
    if(method==='conversation.get')return {conversation:blank,messages:sent?[{role:'user',content:'周报'}]:[]}
  })
  type('首页草稿')
  const recent=await screen.findByText('新对话',{selector:'.conversation-row span'})
  fireEvent.click(recent)
  await screen.findByText('安排今天')
  expect(document.querySelector('.home-messages .today')).toBeTruthy()
  expect(input().value).toBe('')
  type('周报')
  fireEvent.click(screen.getByText('准备回复'))
  const draft=input().value
  expect(draft).toMatch(/^帮我.*周报$/)
  click('新对话')
  expect(input().value).toBe('首页草稿')
  fireEvent.click(recent)
  expect(input().value).toBe(draft)
  expect(screen.queryByLabelText('重命名会话')).toBeNull()
  expect(screen.queryByLabelText('删除会话')).toBeNull()
  fireEvent.click(screen.getByText('发送'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('conversation.send',{conversation_id:'blank',content:draft,mode:'normal'}))
  expect(call.mock.calls.some(([method])=>method==='conversation.create')).toBe(false)
  await screen.findByLabelText('重命名会话')
  expect(screen.getByLabelText('删除会话')).toBeTruthy()
})

it('电脑控制关闭时，两个权限按钮仍分别打开 macOS 设置',async()=>{
  const openExternal=vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('koreNext',{openExternal})
  const call=start(method=>method==='computer.status'
    ?{platform:'darwin',enabled:false,available:false}:undefined)
  click('电脑')
  const prefix='x-apple.systempreferences:com.apple.preference.security?'
  for(const [label,pane] of [['辅助功能','Privacy_Accessibility'],['屏幕录制','Privacy_ScreenCapture']]){
    const button=await screen.findByText('打开'+label+'设置') as HTMLButtonElement
    await waitFor(()=>expect(button.disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(()=>expect(openExternal).toHaveBeenLastCalledWith(prefix+pane))
  }
  expect(call.mock.calls.some(([method])=>method==='computer.request_permission')).toBe(false)
})

it('切换快捷开头只保留最后一项，按选中的计划模式发送',async()=>{
  const call=start()
  type('整理文件')
  for(const label of ['安排今天','准备回复','拆解目标','计划模式']){
    fireEvent.click(screen.getByText(label))
  }
  const content=input().value
  expect(content).toMatch(/^请把这个目标.*：整理文件$/)
  expect(content).not.toMatch(/对方的原话|我的待办/)
  fireEvent.keyDown(input(),{key:'Enter'})
  await waitFor(()=>expect(call).toHaveBeenCalledWith('conversation.send',{
    conversation_id:'new',mode:'plan',content
  }))
})

it('设置优先展示默认服务，切换时隔离草稿和密钥，仅提交所选服务',async()=>{
  const providers=[
    {provider:'openai',label:'OpenAI',model:'model-a'},
    {provider:'qwen',label:'Qwen',model:'model-b'},
  ]
  const call=start(method=>method==='model_settings.get'?{default_provider:'qwen',providers}:undefined)
  click('设置')
  fireEvent.click(screen.getByText('模型与服务'))
  fireEvent.change(await screen.findByDisplayValue('model-b'),{target:{value:'draft-b'}})
  fireEvent.change(screen.getByLabelText('API Key'),{target:{value:'test-key-b'}})
  fireEvent.click(screen.getByText('OpenAI'))
  expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('')
  fireEvent.change(screen.getByDisplayValue('model-a'),{target:{value:'draft-a'}})
  fireEvent.click(screen.getByText('Qwen'))
  expect(screen.getByDisplayValue('draft-b')).toBeTruthy()
  expect(screen.getByDisplayValue('test-key-b')).toBeTruthy()
  fireEvent.click(screen.getByText('保存并设为默认'))
  await screen.findByText('已保存并设为默认')
  expect(call).toHaveBeenCalledWith('model_settings.update',expect.objectContaining({
    default_provider:'qwen',
    providers:[expect.objectContaining({model:'model-a'}),expect.objectContaining({model:'draft-b',api_key:'test-key-b'})],
  }))
  expect(screen.queryByDisplayValue('test-key-b')).toBeNull()
  fireEvent.click(screen.getByText('OpenAI'))
  expect(screen.getByDisplayValue('draft-a')).toBeTruthy()
})

it('扩展配置预览隐藏环境变量值，切换知识页保留表单',async()=>{
  const call=start()
  click('设置')
  fireEvent.click(screen.getByText('扩展与知识'))
  fireEvent.click(screen.getByText('新建 MCP 服务'))
  fireEvent.change(screen.getByLabelText('服务名称'),{target:{value:'test-server'}})
  fireEvent.change(screen.getByLabelText('命令'),{target:{value:'example'}})
  fireEvent.change(screen.getByLabelText('环境变量'),{target:{value:'TOKEN'}})
  expect(screen.getByText(/环境变量每行/)).toBeTruthy()
  expect((screen.getByText('添加 MCP') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('环境变量'),{target:{value:'TOKEN=sample=value'}})
  const preview=screen.getByText('配置预览').closest('details')!
  expect(preview.textContent).toContain('TOKEN')
  expect(preview.textContent).not.toContain('sample')
  fireEvent.click(screen.getByText('知识审核与实验'))
  expect(await screen.findByText('Skill 进化实验')).toBeTruthy()
  fireEvent.click(screen.getByText('新增 Wiki 候选'))
  const title=screen.getAllByPlaceholderText('标题')[0]
  fireEvent.change(title,{target:{value:'草稿标题'}})
  fireEvent.click(screen.getByText('扩展管理'))
  fireEvent.click(screen.getByText('知识审核与实验'))
  expect(screen.getByDisplayValue('草稿标题')).toBeTruthy()
  fireEvent.click(screen.getByText('扩展管理'))
  expect(screen.getByDisplayValue('test-server')).toBeTruthy()
  fireEvent.click(screen.getByText('添加 MCP'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('mcp.add',expect.objectContaining({
    env:{TOKEN:'sample=value'},permission:'human_approval',
  })))
})

it('知识实验按需加载，查看历史样本和预览不会启动评测',async()=>{
  const call=start(method=>{
    if(method==='extension.list')return {skills:[{scope:'project',name:'demo',enabled:true}]}
    if(method==='skill_rsi.monitor')return {
      samples:[{run_id:'r',status:'completed',diagnosis:[]}],trigger:{reasons:[]},
      last_trigger:{},automation:{},version:1,hash:'hash',
    }
    if(method==='skill_rsi.dataset')return {ready:false,holdout:0}
  })
  click('设置')
  fireEvent.click(screen.getByText('扩展与知识'))
  expect(call.mock.calls.some(([m])=>m==='skill_rsi.history')).toBe(false)
  fireEvent.click(screen.getByText('知识审核与实验'))
  await screen.findByText('项目 · demo')
  fireEvent.change(screen.getByLabelText('实验起点'),{target:{value:'name:demo'}})
  fireEvent.click(await screen.findByText(/使用反馈 · 最近 1/))
  fireEvent.change(screen.getByLabelText('验收规则'),{target:{value:'upper'}})
  expect(screen.getByLabelText('输入文件')).toBeTruthy()
  fireEvent.click(screen.getByText('核对原任务和输出'))
  await screen.findByLabelText('人工修正的验收条件')
  fireEvent.change(screen.getByLabelText('标记使用效果'),{target:{value:'helpful'}})
  await waitFor(()=>expect(call).toHaveBeenCalledWith('skill_rsi.monitor',expect.objectContaining({outcome:'helpful'})))
  fireEvent.click(screen.getByText('从历史 Run 构建预览'))
  await screen.findByText(/查看组题结果/)
  expect(call.mock.calls.some(([m])=>m==='skill_rsi.start')).toBe(false)
})

it('桌面发送被拒绝时隐藏 IPC 原文，关闭提示后保留草稿与焦点',async()=>{
  start(method=>{
    if(method==='conversation.send')throw Error("Error invoking remote method 'timoa-desktop': Error: NOT_ALLOWED")
  })
  fireEvent.click(await screen.findByText('昨日对话'))
  type('你好')
  fireEvent.click(screen.getByText('发送'))
  await screen.findByText('发送请求被拒绝')
  expect(document.body.textContent).not.toMatch(/timoa-desktop|NOT_ALLOWED/)
  click('关闭错误提示')
  await waitFor(()=>expect(screen.queryByText('发送请求被拒绝')).toBeNull())
  expect(input().value).toBe('你好')
  expect(document.activeElement).toBe(input())
})

it('发送结果未知时先提示核对，隐藏服务端细节',async()=>{
  start(method=>{
    if(method==='conversation.send')throw Error('network error: private-marker')
  })
  fireEvent.click(await screen.findByText('昨日对话'))
  type('你好')
  fireEvent.click(screen.getByText('发送'))
  await screen.findByText('暂时无法确认发送结果')
  expect(document.body.textContent).not.toContain('private-marker')
  expect(input().value).toBe('你好')
})

it('当前模型失败仍可下拉选择，支持手填，修改密钥后清除列表',async()=>{
  const call=start(method=>method==='model_settings.test'
    ? {model:'test',success:false,models:['alpha','beta']} : undefined)
  click('设置')
  fireEvent.click(screen.getByText('模型与服务'))
  fireEvent.click(await screen.findByText('测试连接'))
  await screen.findByRole('option',{name:'beta'})
  const select=screen.getByLabelText('模型') as HTMLSelectElement
  expect(select.value).toBe('test')
  fireEvent.change(select,{target:{value:'beta'}})
  expect(select.value).toBe('beta')
  expect(call.mock.calls.some(([method])=>method==='model_settings.update')).toBe(false)
  fireEvent.change(select,{target:{value:' '}})
  fireEvent.change(screen.getByLabelText('模型'),{target:{value:'custom'}})
  fireEvent.click(screen.getByText('从列表选择'))
  fireEvent.change(screen.getByLabelText('API Key'),{target:{value:'new-key'}})
  await waitFor(()=>expect(screen.queryByRole('option',{name:'beta'})).toBeNull())
  expect(screen.getByDisplayValue('custom')).toBeTruthy()
})

it('工具结果默认折叠，展开后保留原文',async()=>{
  start(method=>method==='conversation.get'?{conversation,messages:[
    {role:'tool',name:'get_current_time',content:'{"time":"12:00"}'},
  ]}:undefined)
  fireEvent.click(await screen.findByText('昨日对话'))
  const summary=await screen.findByText('获取当前时间')
  const result=summary.closest('details')!
  expect(result.open).toBe(false)
  fireEvent.click(summary)
  expect(result.open).toBe(true)
  expect(result.querySelector('pre')?.textContent).toBe('{"time":"12:00"}')
})

it('失败详情只展示一次错误，有检查点时提供恢复操作',async()=>{
  start(method=>{
    if(method==='run.list')return {runs:[{id:'r',status:'failed',user_message:'整理行程',error:'读取响应失败',stop_reason:'error'}]}
    if(method==='trace.get')return {trace:{run_id:'r',status:'failed',stop_reason:'error'},events:[],usage_summary:{},recovery:{available:true}}
  })
  fireEvent.click((await screen.findByText('整理行程')).closest('button')!)
  await screen.findByText('恢复运行')
  expect(screen.getAllByText('读取响应失败')).toHaveLength(1)
  expect(screen.queryByText('停止原因 · error')).toBeNull()
})

it('侧栏可取消或确认删除空会话，并保留当前会话草稿',async()=>{
  const blank={id:'blank',title:'新对话',message_count:0}
  let items=[conversation,blank]
  const call=start(method=>{
    if(method==='conversation.list')return {conversations:items}
    if(method==='conversation.delete'){items=[conversation];return {deleted:true}}
  })
  fireEvent.click(await screen.findByText('昨日对话'))
  await screen.findByText('旧消息')
  type('保留草稿')
  click('删除会话：新对话')
  fireEvent.click(screen.getByText('返回'))
  expect(call.mock.calls.some(([method])=>method==='conversation.delete')).toBe(false)
  click('删除会话：新对话')
  fireEvent.click(screen.getByText('删除会话'))
  await waitFor(()=>expect(screen.queryByLabelText('删除会话：新对话')).toBeNull())
  expect(call).toHaveBeenCalledWith('conversation.delete',{conversation_id:'blank'})
  expect(input().value).toBe('保留草稿')
})

it('删除选中的空会话后回到首页草稿',async()=>{
  const blank={id:'blank',title:'新对话',message_count:0}
  let deleted=false
  start(method=>{
    if(method==='conversation.list')return {conversations:deleted?[]:[blank]}
    if(method==='conversation.get')return {conversation:blank,messages:[]}
    if(method==='conversation.delete'){deleted=true;return {deleted:true}}
  })
  type('首页草稿')
  fireEvent.click(await screen.findByText('新对话',{selector:'.conversation-row span'}))
  type('即将删除')
  click('删除会话：新对话')
  fireEvent.click(screen.getByText('删除会话'))
  await waitFor(()=>expect(input().value).toBe('首页草稿'))
  expect(screen.queryByLabelText('删除会话：新对话')).toBeNull()
})

it('运行时折叠工具摘要，审批展示候选记忆并保留中断入口',async()=>{
  const events=vi.spyOn(rpc,'on')
  const call=start(method=>method==='approval.list'?{approvals:[{
    ...approval,conversation_id:'a',run_id:'r',tool_name:'core_memory_update',
    arguments:{key:'name',value:'称呼用户为小林'},available_scopes:['once','run'],
  }]}:undefined)
  fireEvent.click(await screen.findByText('昨日对话'))
  await screen.findByText('称呼用户为小林')
  const listener=events.mock.calls.filter(([name])=>name==='agent.event').at(-1)![1]
  const base={conversation_id:'a',run_id:'r'}
  act(()=>{
    listener({...base,type:'tool_call',tool_call:{id:'1',name:'memory_list'}})
    listener({...base,type:'tool_result',tool_result:{tool_call_id:'1',output:'原始工具摘要'}})
    listener({...base,type:'tool_call',tool_call:{id:'2',name:'core_memory_update'}})
  })
  expect(screen.getByText('已完成 1 项操作').closest('details')?.open).toBe(false)
  expect(screen.getByText('原始工具摘要').closest('details')?.open).toBe(false)
  expect(screen.getByText('等待审批 · 添加候选记忆')).toBeTruthy()
  expect(screen.getByText('中断并保存').closest('.composer-row')).toBeTruthy()
  fireEvent.click(screen.getByText('允许'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('approval.approve',{approval_id:'p',scope:'once'}))
})

it('审批卡用中文展示称呼，展开后仍能核对原始工具和参数',async()=>{
  const tool_name='core_memory_update'
  const args={key:'user_preferred_name',value:'小林',tool_name}
  start(method=>method==='approval.list'?{approvals:[{
    ...approval,tool_name,arguments:args,reason:'执行持久化操作 '+tool_name,
  }]}:undefined)
  click('审批')
  const card=(await screen.findByRole('heading',{name:'添加候选记忆'})).closest('article')!
  const details=screen.getByText('查看原始参数').closest('details')!
  expect(details.open).toBe(false)
  const visible=card.textContent!.replace(details.textContent!,'')
  expect(visible).toContain('记忆项偏好称呼')
  expect(visible).toContain('记忆内容小林')
  expect(visible).not.toMatch(/core_memory_update|user_preferred_name|tool_name|value|按键/)
  fireEvent.click(screen.getByText('查看原始参数'))
  expect(details.open).toBe(true)
  expect(JSON.parse(details.querySelector('pre')!.textContent!)).toEqual(args)
})

it('仅有候选时直接展示待审核内容，审核后刷新核心记忆',async()=>{
  const item={id:'n',title:'Core memory: preferred_name',core_key:'preferred_name',content:'小林',revision:1}
  let approved=false
  const call=start(method=>{
    if(method==='memory.list')return approved?
      {active:[{...item,status:'active'}],core_entries:[{key:'preferred_name',value:'小林',revision:1}]}:
      {candidates:[{...item,status:'candidate'}]}
    if(method==='memory.approve'){approved=true;return {}}
  })
  click('我的记忆')
  fireEvent.click(await screen.findByText('审核记忆'))
  const enable=screen.getByText('确认并启用') as HTMLButtonElement
  expect(enable.disabled).toBe(true)
  for(const check of screen.getAllByRole('checkbox'))fireEvent.click(check)
  fireEvent.click(enable)
  await waitFor(()=>expect(document.querySelector('.core-entries')?.textContent).toContain('小林'))
  expect(call).toHaveBeenCalledWith('memory.approve',expect.objectContaining({memory_id:'n',revision:1}))
})

it('仅用户明确选择立即审核并核对五项后提交本次记忆审核',async()=>{
  const call=start(method=>method==='approval.list'?{approvals:[{
    ...approval,tool_name:'core_memory_update',arguments:{key:'preferred_name',value:'小林'},
  }]}:undefined)
  click('审批')
  fireEvent.click(await screen.findByText('这是我要求记住的内容，立即审核'))
  const enable=screen.getByText('允许并启用') as HTMLButtonElement
  expect(enable.disabled).toBe(true)
  const checks=screen.getAllByRole('checkbox')
  expect(checks).toHaveLength(5)
  checks.forEach(check=>fireEvent.click(check))
  fireEvent.click(enable)
  await waitFor(()=>expect(call).toHaveBeenCalledWith('approval.approve',{
    approval_id:'p',scope:'once',memory_checks:{
      relevance:true,source:true,applicability:true,sensitive_information:true,prompt_injection:true,
    },
  }))
})

it('同一称呼存在冲突时需明确确认替换，拒绝只隔离候选',async()=>{
  const call=start(method=>method==='memory.list'?{
    active:[{id:'old',status:'active',core_key:'user_preferred_name',content:'小林',revision:1}],
    candidates:[{id:'new',status:'candidate',core_key:'preferred_name',content:'小李',revision:2}],
  }:undefined)
  click('我的记忆')
  fireEvent.click(await screen.findByRole('button',{name:/待审核 1/}))
  fireEvent.click(screen.getByText(/审核记忆 · 有同项记录/))
  expect(screen.getByText('已生效 · 小林')).toBeTruthy()
  const confirm=screen.getByLabelText('确认替换上方已生效的记忆')
  const enable=screen.getByText('确认并启用') as HTMLButtonElement
  screen.getAllByRole('checkbox').filter(check=>check!==confirm).forEach(check=>fireEvent.click(check))
  expect(enable.disabled).toBe(true)
  fireEvent.click(confirm)
  expect(enable.disabled).toBe(false)
  fireEvent.click(screen.getByText('拒绝并隔离'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('memory.quarantine',expect.objectContaining({
    memory_id:'new',candidate_revision:2,
  })))
  expect(call).not.toHaveBeenCalledWith('memory.approve',expect.anything())
})

it('操作面板优先展示页面，支持键盘循环、输入法和关闭按钮',async()=>{
  start()
  await screen.findByText('昨日对话')
  const trigger=screen.getByLabelText('打开操作面板')
  trigger.focus()
  fireEvent.click(trigger)
  const search=screen.getByRole('combobox')
  const options=screen.getAllByRole('option')
  expect(options.at(-1)?.textContent).toContain('昨日对话')
  expect(options.at(-2)?.textContent).toContain('打开设置')
  fireEvent.keyDown(search,{key:'ArrowUp'})
  expect(search.getAttribute('aria-activedescendant')).toBe(options.at(-1)?.id)
  fireEvent.keyDown(search,{key:'Escape',isComposing:true})
  expect(document.activeElement).toBe(search)
  fireEvent.keyDown(search,{key:'Tab'})
  const close=screen.getByLabelText('关闭')
  expect(document.activeElement).toBe(close)
  fireEvent.click(close)
  expect(document.activeElement).toBe(trigger)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('会话草稿分别保留计划和执行模式，重复使用面板命令仍能切换',async()=>{
  const call=start()
  type('仅规划')
  fireEvent.click(screen.getByText('计划模式'))
  fireEvent.click(await screen.findByText('昨日对话'))
  await screen.findByText('旧消息',{selector:'p'})
  expect(screen.getByLabelText('今天').hasAttribute('aria-current')).toBe(false)
  expect(screen.getByText('执行模式').getAttribute('aria-pressed')).toBe('true')
  for(let i=0;i<2;i++){
    click('打开操作面板')
    fireEvent.click(screen.getByText('切换为计划模式'))
    expect(screen.getByText('计划模式').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByText('执行模式'))
  }
  click('设置')
  click('今天')
  expect(input().value).toBe('仅规划')
  fireEvent.click(screen.getByText('发送'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('conversation.send',expect.objectContaining({mode:'plan'})))
})

it('任务搜索与详情同步，从需处理任务定位正确审批且不自动授权',async()=>{
  const call=start(method=>{
    if(method==='run.list')return {runs:[
      {id:'done',user_message:'归档',status:'completed'},
      {id:'r',user_message:'保存文档',status:'running'}
    ]}
    if(method==='approval.list')return {approvals:[approval,{...approval,id:'second',run_id:'r',reason:'写入文档'}]}
  })
  click('我的任务')
  await screen.findByRole('heading',{name:'归档'})
  const field=screen.getByLabelText('搜索任务标题或编号')
  fireEvent.change(field,{target:{value:'不存在的任务'}})
  expect(screen.queryByText('返回会话')).toBeNull()
  fireEvent.change(field,{target:{value:'文档'}})
  fireEvent.click(await screen.findByText('前往审批'))
  const approvalCard=(await screen.findByText('写入文档')).closest('article')
  expect(document.activeElement).toBe(approvalCard)
  expect(call.mock.calls.some(([method])=>method==='approval.approve')).toBe(false)
})

it('今天的定时任务打开对应卡片，弹层只关闭顶层且恢复原焦点',async()=>{
  const now=new Date().toISOString()
  start(method=>method==='automation.list'?{automations:[
    {id:'a',title:'晨会',status:'active',next_run_at:now,schedule:{kind:'once',run_at:now}},
    {id:'b',title:'周报',status:'active',next_run_at:now,schedule:{kind:'once',run_at:now}},
  ]}:undefined)
  fireEvent.click(await screen.findByText('周报'))
  const title=await screen.findByRole('heading',{name:'周报'})
  expect(document.activeElement).toBe(title.closest('article'))
  const trigger=screen.getByText('新建定时任务')
  trigger.focus()
  fireEvent.click(trigger)
  const first=screen.getByLabelText('用一句话填写')
  expect(document.activeElement).toBe(first)
  fireEvent.keyDown(first,{key:'Tab',shiftKey:true})
  expect(document.activeElement).toBe(screen.getByText('取消',{selector:'.modal-actions button'}))
  fireEvent.change(first,{target:{value:'明天下午3点整理会议材料'}})
  fireEvent.click(screen.getByText('填入下方表单'))
  fireEvent.click(screen.getByText('创建'))
  expect(screen.getByRole('alertdialog')).toBeTruthy()
  fireEvent.keyDown(window,{key:'Escape'})
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(screen.getByLabelText('标题')).toBeTruthy()
  fireEvent.keyDown(window,{key:'Escape'})
  expect(document.activeElement).toBe(trigger)
})

it('今天的单条提醒直达详情，重新点击侧栏回到收件箱',async()=>{
  const item={id:'due',status:'scheduled',due_at:Date.now(),timezone:'UTC',message:'准备水杯'}
  const desktop=vi.fn(async(method:string)=>{
    if(method==='reminder.get')return item
    if(method==='reminder.list')return {items:[item]}
    if(method==='inbox.watch')return new Promise(()=>{})
    return {items:[]}
  })
  vi.stubGlobal('koreNext',{desktop})
  start()
  fireEvent.click(await screen.findByText('准备水杯'))
  await screen.findByText('提醒详情')
  expect(desktop).toHaveBeenCalledWith('reminder.get',{id:'due'})
  expect(await screen.findByText('修改')).toBeTruthy()
  click('提醒与日程')
  expect(await screen.findByText('暂无待处理提醒')).toBeTruthy()
  expect(screen.queryByText('提醒详情')).toBeNull()
})

it('成果错误可重试，类型与文件名搜索联动，缺少网址时不提供下载',async()=>{
  let offline=true
  start(method=>{
    if(method!=='artifact.list')return
    if(offline)throw Error('offline')
    return {artifacts:[
      {id:'a',title:'月报',kind:'file',filename:'Report.PDF',size_bytes:2048},
      {id:'b',title:'资料',kind:'url',source_url:null}
    ]}
  })
  click('我的成果')
  const retry=await screen.findByText('成果加载失败，重试')
  expect(screen.queryByText('暂无交付物')).toBeNull()
  offline=false
  fireEvent.click(retry)
  await screen.findByText('月报')
  fireEvent.click(screen.getByText('链接'))
  expect(screen.getByText('链接不可用')).toBeTruthy()
  expect(screen.queryByText('下载文件')).toBeNull()
  fireEvent.change(screen.getByLabelText('搜索成果、文件名或网址'),{target:{value:'pdf'}})
  expect(screen.getByText('没有匹配的成果')).toBeTruthy()
  fireEvent.click(screen.getByText('全部'))
  expect(screen.getByText('2.0 KB')).toBeTruthy()
  fireEvent.click(screen.getByText('链接'))
  fireEvent.click(screen.getByText('清除筛选'))
  expect(screen.getByText('月报')).toBeTruthy()
})

it('记忆搜索只查看当前分类和标签，切换标签清除关键词',async()=>{
  start()
  click('我的记忆')
  const search=await screen.findByLabelText('搜索当前列表中的记忆')
  fireEvent.change(search,{target:{value:'中文'}})
  expect(screen.getByText('使用中文',{selector:'p'})).toBeTruthy()
  fireEvent.change(search,{target:{value:'日文'}})
  expect(screen.getByText('没有匹配的记忆')).toBeTruthy()
  fireEvent.click(screen.getByRole('button',{name:/归档 0/}))
  expect((search as HTMLInputElement).value).toBe('')
  expect(screen.getByText('没有归档记忆')).toBeTruthy()
})

it('设置页审核记忆绑定候选版本，错误的实验 JSON 不会发起模型调用',async()=>{
  const call=start(method=>{
    if(method==='memory.list')return {candidates:[{id:'m',title:'偏好',revision:3,status:'candidate'}]}
    if(method==='extension.list')return {skill_candidates:[{name:'示例',id:'s',status:'approved'}]}
  })
  click('设置')
  fireEvent.click(screen.getByText('扩展与知识'))
  fireEvent.click(screen.getByText('知识审核与实验'))
  const summary=await screen.findByText('偏好 · 待审核 · v3')
  fireEvent.click(summary)
  const review=summary.closest('details')!
  for(const box of review.querySelectorAll('input[type=checkbox]'))fireEvent.click(box)
  fireEvent.click(review.querySelector('button.primary')!)
  await waitFor(()=>expect(call).toHaveBeenCalledWith('memory.approve',expect.objectContaining({memory_id:'m',revision:3})))
  fireEvent.change(screen.getByLabelText('实验起点'),{target:{value:'candidate_id:s'}})
  const suite=screen.getByLabelText('评测集 JSON')
  fireEvent.change(suite,{target:{value:'{'}})
  fireEvent.click(screen.getByText('运行对照实验'))
  expect(screen.getByText(/不是有效的 JSON/)).toBeTruthy()
  fireEvent.change(suite,{target:{value:'{}'}})
  fireEvent.click(screen.getByText('运行对照实验'))
  expect(screen.getByText(/非空的 cases/)).toBeTruthy()
  expect(call.mock.calls.some(([method])=>method==='skill_rsi.start')).toBe(false)
})

it('任务技术详情区分主模型与辅助用量，展示预算、上下文和可筛选轨迹',async()=>{
  const stamp='2026-12-25T10:00:00Z'
  const usage={total_tokens:100,input_tokens:80,output_tokens:20,cached_input_tokens:null,model_calls:1}
  const context={prepared_input_tokens:80,original_estimated_tokens:120,max_input_tokens:200,
    context_window:300,breakdown:{system:20,messages:30,tool_results:20,tool_schemas:10},
    compacted:true,compaction_stage:'history',dropped_messages:1,summary_updated:true}
  start(method=>{
    if(method==='run.list')return {runs:[{id:'r',user_message:'整理周报',status:'completed'}]}
    if(method==='trace.get')return {
      trace:{run_id:'r',status:'completed',started_at:stamp,completed_at:'2026-12-25T10:01:02Z'},
      events:[
        {event_id:'c',type:'context_prepared',event_time:stamp,step:1,context},
        {event_id:'t',type:'tool_call',event_time:stamp,step:1,tool_call:{name:'write_file',id:'a'}},
      ],
      usage_summary:{main_agent:usage,memory_reflection:usage,provider_total:{total_tokens:200},
        budget:{run_budget_status:'warning',run_budget_reason:'tokens',run_budget_chargeable_tokens:100,
          run_budget_model_calls:1,run_budget_hard_tokens:120,run_budget_warning_tokens:90}}
    }
  })
  click('我的任务')
  fireEvent.click(await screen.findByText(/技术详情 · 用量/))
  expect(screen.getByText('200 tokens')).toBeTruthy()
  expect(screen.getByText(/提供商未返回缓存明细/)).toBeTruthy()
  expect((screen.getByLabelText('运行 Token 预算占用') as HTMLProgressElement).value).toBe(100)
  expect(screen.getByText('已压缩上下文')).toBeTruthy()
  expect(screen.getByText(/耗时 1 分 2 秒/)).toBeTruthy()
  fireEvent.click(screen.getByText('工具',{selector:'button'}))
  expect(document.querySelectorAll('.run-raw-event')).toHaveLength(1)
  fireEvent.click(screen.getByText('调用工具'))
  expect(document.querySelector('.run-raw-event pre')?.textContent).toContain('write_file')
  fireEvent.click(screen.getByText('审批',{selector:'.run-trace-filters button'}))
  expect(screen.getByText('该筛选下没有事件。')).toBeTruthy()
})

it('定时任务按各自时区展示，常用周期直接显示星期和时间',async()=>{
  const instant='2030-01-01T22:00:00Z'
  start(method=>method==='automation.list'?{automations:[
    {id:'1',title:'复盘',status:'active',next_run_at:instant,
      schedule:{kind:'cron',cron_expr:'5 9 * * 1',timezone:'Asia/Shanghai'}},
    {id:'2',title:'汇总',status:'active',next_run_at:instant,
      schedule:{kind:'once',run_at:instant,timezone:'UTC'}},
  ]}:undefined)
  click('提醒与日程')
  const weekly=(await screen.findByText('复盘')).closest('article')!
  const once=screen.getByText('汇总').closest('article')!
  expect(weekly.textContent).toContain('每周一 09:05')
  expect(weekly.textContent).toContain(new Date(instant).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}))
  expect(once.textContent).toContain(new Date(instant).toLocaleString('zh-CN',{timeZone:'UTC'}))
})
