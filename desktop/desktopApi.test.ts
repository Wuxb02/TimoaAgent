import { afterEach, expect, it, vi } from 'vitest'
import { attachDesktop } from './electron/desktopApi'

const shown=vi.hoisted(()=>vi.fn())
const on=vi.hoisted(()=>vi.fn())
const handle=vi.hoisted(()=>vi.fn())
const expose=vi.hoisted(()=>vi.fn())
const invoke=vi.hoisted(()=>vi.fn())
const pairing=vi.hoisted(()=>({host:"a".repeat(32)}))
const files=vi.hoisted(()=>new Map<string,string>())
vi.mock('electron',()=>({
  ipcMain:{handle,removeHandler:vi.fn()},contextBridge:{exposeInMainWorld:expose},ipcRenderer:{invoke,on},Notification:class {show=shown}
}))
vi.mock('node:fs/promises',()=>({
  readdir:async()=>[...files.keys()].map(path=>path.split('/').at(-1)),
  lstat:async()=>({isSymbolicLink:()=>false,uid:process.getuid?.(),mode:0o600}),
  readFile:async(path:string)=>{
    if(path.endsWith('.json'))return JSON.stringify({host:pairing.host,token:'b'.repeat(64)})
    if(!files.has(path))throw Object.assign(Error(),{code:'ENOENT'})
    return files.get(path)
  },
  writeFile:async(path:string,data:string)=>files.set(path,data),
  link:async(path:string,target:string)=>files.set(target,files.get(path)!),
  unlink:async(path:string)=>files.delete(path)
}))
afterEach(()=>{pairing.host="a".repeat(32);files.clear();vi.unstubAllGlobals()})

it('拒绝其他窗口、外站及非白名单调用，断线后只重放相同请求一次',async()=>{
  const mainFrame={url:'http://localhost:5173/#run'}
  const win={webContents:{mainFrame},once:vi.fn()}
  const event={sender:win.webContents,senderFrame:mainFrame}
  attachDesktop(win as never,'https://example.com')
  expect(handle).not.toHaveBeenCalled()
  attachDesktop(win as never,'http://localhost:5173/')
  const call=handle.mock.calls[0][1]
  expect(()=>call({},'reminder.create')).toThrow('NOT_ALLOWED')
  expect(()=>call(event,'run.get')).toThrow('NOT_ALLOWED')
  const fetch=vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue({ok:true,json:async()=>({result:'ok'})})
  vi.stubGlobal('fetch',fetch)
  await expect(call(event,'reminder.create',{message:'test'})).rejects.toThrow('offline')
  const replay=call(event,'reminder.pending')
  expect(call(event,'reminder.pending')).toBe(replay)
  await expect(replay).resolves.toBe('ok')
  expect(fetch.mock.calls[1][1].body).toEqual(fetch.mock.calls[0][1].body)
  expect(files.size).toBe(0)
  await expect(call(event,'reminder.pending')).resolves.toBeNull()
  win.once.mock.calls[0][1]()
})

it('预加载只转发命名通道',async()=>{
  await import('./electron/preload')
  const api=expose.mock.calls[0][1]
  const listener=vi.fn()
  on.mock.calls[0][1]({},'target')
  const unsubscribe=api.onReminder(listener)
  on.mock.calls[0][1]({},'next')
  unsubscribe()
  expect(listener.mock.calls).toEqual([['target'],['next']])
  api.desktop('reminder.list')
  expect(invoke).toHaveBeenCalledWith('timoa-desktop','reminder.list',{})
  for(const method of ['notify','openExternal','setTheme','showApproval','hideApproval'])api[method]()
  expect(invoke).toHaveBeenCalledTimes(6)
})

it('未决创建使用规范化正文，只允许原 Host 重放',async()=>{
  const mainFrame={url:'http://127.0.0.1:5173/'}
  const win={webContents:{mainFrame},once:vi.fn()}
  const event={sender:win.webContents,senderFrame:mainFrame}
  attachDesktop(win as never,mainFrame.url)
  const call=handle.mock.calls.at(-1)![1]
  const fetch=vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue({ok:true,json:async()=>({result:'ok'})})
  vi.stubGlobal('fetch',fetch)
  await expect(call(event,'reminder.create',{message:'一\r\n二\r三'})).rejects.toThrow('offline')
  expect(JSON.parse([...files.values()][0]).message).toBe('一\n二\n三')
  pairing.host='c'.repeat(32)
  await expect(call(event,'reminder.pending')).resolves.toBeNull()
  expect(fetch).toHaveBeenCalledTimes(1)
  pairing.host='a'.repeat(32)
  await expect(call(event,'reminder.create',{message:'一\n二\n三'})).resolves.toBe('ok')
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(fetch.mock.calls[1][1].body).toBe(fetch.mock.calls[0][1].body)
  expect(files.size).toBe(0)
  for(const name of ['delivery.claim','delivery.authorize','delivery.report','conversation.send']){
    expect(()=>call(event,name)).toThrow('NOT_ALLOWED')
  }
})

it('普通通知只接受合法事件 ID，拒绝转发任意正文和投递方法',async()=>{
  const mainFrame={url:'http://127.0.0.1:5173/'}
  const win={webContents:{mainFrame},once:vi.fn()}
  const event={sender:win.webContents,senderFrame:mainFrame}
  attachDesktop(win as never,mainFrame.url)
  const call=handle.mock.calls.at(-1)![1]
  const fetch=vi.fn().mockResolvedValue({ok:true,json:async()=>({result:'agent_completed'})})
  vi.stubGlobal('fetch',fetch)
  const id='a'.repeat(32)
  expect(()=>call(event,'event.notify',{id,body:'x'})).toThrow()
  expect(()=>call(event,'event.template',{id})).toThrow()
  expect(()=>call({...event,senderFrame:{url:mainFrame.url}},'event.notify',{id})).toThrow()
  await call(event,'event.notify',{id})
  await call(event,'event.notify',{id})
  expect(fetch).toHaveBeenCalledOnce()
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({method:'event.template',params:{id}})
  expect(shown).toHaveBeenCalledOnce()
})

it('直接对话断线后使用相同提交键，主动再发换键，拒绝自报身份',async()=>{
  const mainFrame={url:'http://127.0.0.1:5173/'}
  const win={webContents:{mainFrame},once:vi.fn()}
  attachDesktop(win as never,mainFrame.url)
  const invoke=handle.mock.calls.at(-1)![1]
  const call=(params:object)=>invoke({sender:win.webContents,senderFrame:mainFrame},'chat.submit',params)
  const fetch=vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue({ok:true,json:async()=>({result:{run_id:'r'}})})
  vi.stubGlobal('fetch',fetch)
  const form={conversation_id:'a'.repeat(32),content:'10 分钟后提醒我休息',mode:'normal',role:'model',client_request_id:'fake'}
  await expect(call(form)).rejects.toThrow('offline')
  const pending=()=>invoke({sender:win.webContents,senderFrame:mainFrame},'chat.pending')
  pairing.host='b'.repeat(32)
  expect(await pending()).toBe(0)
  pairing.host='a'.repeat(32)
  expect(await pending()).toBe(1)
  await call(form)
  await expect(call({...form,conversation_id:'invalid'})).rejects.toThrow('INVALID_INPUT')
  const params=fetch.mock.calls.map(([,init])=>JSON.parse(init.body).params)
  expect(params[0]).toEqual(params[1])
  expect(params[0].client_request_id).not.toBe('fake')
  expect(params[0].role).toBeUndefined()
  expect(params[0].client_request_id).not.toBe(params[2].client_request_id)
  expect(files.size).toBe(0)
})
