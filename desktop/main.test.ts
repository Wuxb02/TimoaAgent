import { expect, it, vi } from 'vitest'

const mock=vi.hoisted(()=>({
  click:undefined as undefined|((id:string)=>void),send:vi.fn(),loaded:vi.fn(),
  attach:vi.fn(), notify:vi.fn(), handle:vi.fn(), loadURL:vi.fn(),
  on:vi.fn(),focus:vi.fn(),hide:vi.fn()
}))
vi.mock('./electron/delivery',()=>({Consumer:class {
  constructor(_dir:string,_port:number,click:(id:string)=>void){mock.click=click}
  start(){}
}}))
vi.mock('./electron/desktopApi',()=>({attachDesktop:mock.attach}))
vi.mock('electron',()=>({
  powerMonitor:{on:vi.fn()},app:{requestSingleInstanceLock:()=>true,getPath:()=>'/mock',setName:vi.fn(),on:mock.on,whenReady:()=>Promise.resolve()},
  BrowserWindow:class {
    static getAllWindows(){return []}
    webContents={once:mock.loaded,send:mock.send,isLoadingMainFrame:()=>false}
    isDestroyed=()=>false
    isMinimized=()=>false
    once=mock.on
    loadURL=mock.loadURL
    on=mock.on
    show=vi.fn()
    focus=mock.focus
    hide=mock.hide
  },
  ipcMain:{handle:mock.handle}, Notification:mock.notify, nativeTheme:{}
}))

it('主窗口独占提醒通道，审批窗口不绑定，启动不弹通知',async()=>{
  vi.stubEnv('VITE_DEV_SERVER_URL','http://127.0.0.1:5173')
  try{
    await import('./electron/main')
    expect(mock.attach).toHaveBeenCalledWith(expect.anything(),'http://127.0.0.1:5173',8765,expect.any(String),expect.any(Function))
    const handlers=Object.fromEntries(mock.handle.mock.calls)
    handlers['show-approval']()
    handlers['show-approval']()
    handlers['hide-approval']()
    expect(mock.attach).toHaveBeenCalledTimes(1)
    expect(mock.focus).toHaveBeenCalledTimes(2)
    expect(mock.hide).toHaveBeenCalledOnce()
    expect(mock.notify).not.toHaveBeenCalled()
  }finally{vi.unstubAllEnvs()}
})


it('关窗后点击等待页面就绪，只转发提醒 ID，已加载窗口直接定位',async()=>{
  await import('./electron/main')
  const closed=mock.on.mock.calls.find(([event])=>event==='closed')![1]
  closed()
  const id='c'.repeat(32)
  mock.click!(id)
  expect(mock.send).not.toHaveBeenCalled()
  expect(mock.loaded).toHaveBeenCalledWith('did-finish-load',expect.any(Function))
  mock.loaded.mock.calls[0][1]()
  expect(mock.send).toHaveBeenCalledWith('open-reminder',id)
  mock.click!('d'.repeat(32))
  expect(mock.send).toHaveBeenCalledTimes(2)
  expect(mock.loaded).toHaveBeenCalledOnce()
})
