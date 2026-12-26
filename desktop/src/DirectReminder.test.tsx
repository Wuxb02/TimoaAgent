// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest'
import {cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {DirectReminder,submitDirect,usePrivateTurns} from './DirectReminder'

const turn={run_id:'r',message_id:1,private_text:'<b>原文</b>',action:'reminder_create',
  intent_id:'i',args:{message:'<script>示例</script>',run_at:'2030-01-01T13:00:00+08:00',timezone:'Asia/Shanghai'},
  version:2,state:'pending',source:'reminder',status:'running',active:false}

function start(item:Parameters<typeof DirectReminder>[0]['turn']){
  const desktop=vi.fn(async()=>item)
  vi.stubGlobal('koreNext',{desktop,sendChat:vi.fn(async()=>item)})
  render(<QueryClientProvider client={new QueryClient()}><DirectReminder turn={item}/></QueryClientProvider>)
  return desktop
}
afterEach(()=>{cleanup();vi.unstubAllGlobals()})
it('审批绑定当前版本且纯文本展示，审批前不创建',async()=>{
  const call=start(turn)
  expect(screen.getByText('<b>原文</b>')).toBeTruthy()
  expect(document.querySelector('.direct-reminder script')).toBeNull()
  expect(screen.getByText(/13:00:00\+08:00/)).toBeTruthy()
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('仅本次允许'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('chat.decide',{intent_id:'i',version:2,decision:'once'}))
})
it('修改后先重审，放弃编辑不写入',async()=>{
  const call=start(turn)
  fireEvent.click(screen.getByText('修改参数'))
  fireEvent.change(screen.getByLabelText('提醒内容'),{target:{value:'应丢弃'}})
  fireEvent.click(screen.getByText('放弃修改'))
  expect(call).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('修改参数'))
  expect((screen.getByLabelText('提醒内容') as HTMLTextAreaElement).value).toBe(turn.args.message)
  fireEvent.change(screen.getByLabelText('提醒内容'),{target:{value:'已更新'}})
  fireEvent.change(screen.getByLabelText('时间（含偏移）'),{target:{value:'2030-02-01T13:00:00+08:00'}})
  fireEvent.click(screen.getByText('更新并重新审批'))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('chat.decide',expect.objectContaining({
    decision:'edit',args:expect.objectContaining({message:'已更新'}),
  })))
})
it.each([['拒绝','deny'],['撤销请求','revoke'],['允许发送一次','once'],['重新发起审批','resume']])('读取授权 %s',async(label,decision)=>{
  const call=start({...turn,action:'reminder_get',args:{id:'record',model:{provider:'a',model:'b',base_url:'https://example.invalid'}},
    state:decision==='resume'?'interrupted':'pending'})
  fireEvent.click(screen.getByText(label))
  await waitFor(()=>expect(call).toHaveBeenCalledWith('chat.decide',{decision,intent_id:'i',version:2}))
})
it('仅列出时间、状态和记录 ID',()=>{
  start({...turn,action:'reminder_list',state:'done',args:{},answer:JSON.stringify([{id:'record',status:'scheduled',timezone:'UTC',due_at:1000}])})
  expect(screen.getByText('record')).toBeTruthy()
})
it('私有通道获取对应会话，不重新执行普通 Run',async()=>{
  const desktop=vi.fn(async(method:string)=>method==='chat.turns'?[turn]:{...turn,active:false})
  const sendChat=vi.fn(async()=>({...turn,source:'desktop',active:true}))
  vi.stubGlobal('koreNext',{desktop,sendChat})
  function Page(){
    const list=usePrivateTurns('cid')
    return <p>{list.data?.[0].private_text}</p>
  }
  render(<QueryClientProvider client={new QueryClient()}><Page/></QueryClientProvider>)
  expect(await screen.findByText('<b>原文</b>')).toBeTruthy()
  await submitDirect({})
  expect(sendChat).toHaveBeenCalledOnce()
  expect(desktop).toHaveBeenCalledWith('chat.status',{run_id:'r'})
})

it('提交后状态查询断线保留任务编号，不重发消息',async()=>{
  const sendChat=vi.fn(async()=>({...turn,source:'desktop',active:true}))
  const desktop=vi.fn().mockRejectedValue(Error('NOT_ALLOWED'))
  vi.stubGlobal('koreNext',{sendChat,desktop})
  await expect(submitDirect({})).rejects.toMatchObject({runId:'r',state:'unknown'})
  expect(sendChat).toHaveBeenCalledOnce()
  expect(desktop).toHaveBeenCalledOnce()
})
