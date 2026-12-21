import { afterEach, expect, it, vi } from 'vitest'
import { attachDesktop } from './electron/desktopApi'

const handle=vi.hoisted(()=>vi.fn())
const expose=vi.hoisted(()=>vi.fn())
const invoke=vi.hoisted(()=>vi.fn())
const files=vi.hoisted(()=>new Map<string,string>())
vi.mock('electron',()=>({
  ipcMain:{handle,removeHandler:vi.fn()},contextBridge:{exposeInMainWorld:expose},ipcRenderer:{invoke}
}))
vi.mock('node:fs/promises',()=>({
  lstat:async()=>({isSymbolicLink:()=>false,uid:process.getuid?.(),mode:0o600}),
  readFile:async(path:string)=>{
    if(path.endsWith('.json'))return JSON.stringify({host:'a'.repeat(32),token:'b'.repeat(64)})
    if(!files.has(path))throw Object.assign(Error(),{code:'ENOENT'})
    return files.get(path)
  },
  writeFile:async(path:string,data:string)=>files.set(path,data),
  link:async(path:string,target:string)=>files.set(target,files.get(path)!),
  unlink:async(path:string)=>files.delete(path)
}))
afterEach(()=>{files.clear();vi.unstubAllGlobals()})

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
  api.desktop('reminder.list')
  expect(invoke).toHaveBeenCalledWith('timoa-desktop','reminder.list',{})
  for(const method of ['notify','openExternal','setTheme','showApproval','hideApproval'])api[method]()
  expect(invoke).toHaveBeenCalledTimes(6)
})
