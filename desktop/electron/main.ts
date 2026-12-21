import {homedir} from 'node:os'
import {Consumer} from './delivery'
import { attachDesktop } from './desktopApi'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, Notification, nativeTheme, powerMonitor, ipcMain, shell } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'

app.setName('TimoaAgent')
// 已有安装沿用原配置目录，保留会话、置顶和本地偏好。
const previousProfile = path.join(app.getPath('appData'), 'KoreAgent Next')
if (existsSync(previousProfile) && !existsSync(app.getPath('userData'))) {
  app.setPath('userData', previousProfile)
  app.setPath('sessionData', previousProfile)
}
const port=Number(process.env.KORENEXT_PORT??8765)
if(!Number.isInteger(port)||port<1||port>65535)throw Error('INVALID_PORT')
let approvalWindow: BrowserWindow | null = null

function surfaceUrl(hash = '') {
  const developmentUrl = app.isPackaged?'':process.env.VITE_DEV_SERVER_URL||'http://127.0.0.1:5173'
  return developmentUrl ? `${developmentUrl}${hash}` : ''
}

let mainWindow:BrowserWindow|undefined
const directory=path.join(homedir(),'.timoa-desktop')
// 独立包实机验收只输出生命周期阶段，不记录标识、正文或凭据。
function deliveryStage(stage:'closed'|'click'|'forwarded'){
  if(process.env.TIMOA_DELIVERY_TRACE==='1')console.log('delivery-stage '+stage)
}
const consumer=new Consumer(directory,port,id=>{
  deliveryStage('click')
  const existing=mainWindow
  const win=existing??createWindow()
  if(win.isMinimized())win.restore()
  win.show()
  win.focus()
  const open=()=>{
    if(win.isDestroyed())return
    win.webContents.send('open-reminder',id)
    deliveryStage('forwarded')
  }
  if(!existing||win.webContents.isLoadingMainFrame())win.webContents.once('did-finish-load',open)
  else open()
},body=>Notification.isSupported()?new Notification({title:'时伴提醒',body}):null)

function createWindow() {
  const win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 980, minHeight: 650, title: 'TimoaAgent',
    backgroundColor: '#eef3f8',
    webPreferences: { additionalArguments:['--timoa-port='+port], preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  })
  const developmentUrl = surfaceUrl()
  mainWindow=win
  win.once('closed',()=>{mainWindow=undefined;deliveryStage('closed')})
  attachDesktop(win,developmentUrl||pathToFileURL(path.join(__dirname,'../../dist/index.html')).href,
    port,directory,(method,params)=>consumer.changed(method,params))
  if (developmentUrl) win.loadURL(developmentUrl)
  else win.loadFile(path.join(__dirname, '../../dist/index.html'))
  return win
}

// 高风险桌面操作使用独立置顶窗口，避免审批提示被主窗口遮住。
function showApprovalWindow() {
  if (!approvalWindow) {
    approvalWindow = new BrowserWindow({
      width: 430, height: 390, minWidth: 380, minHeight: 330,
      title: 'TimoaAgent · 操作确认', alwaysOnTop: true, resizable: true,
      backgroundColor: '#f4f7fb', show: false,
      webPreferences: { additionalArguments:['--timoa-port='+port], preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
    })
    const url = surfaceUrl('#approval')
    if (url) void approvalWindow.loadURL(url)
    else void approvalWindow.loadFile(path.join(__dirname, '../../dist/index.html'), { hash: 'approval' })
    approvalWindow.on('closed',()=>{approvalWindow=null})
  }
  approvalWindow.show()
  approvalWindow.focus()
}

app.whenReady().then(() => {
  ipcMain.handle('set-theme', (_event, theme: unknown) => {
    if (theme !== 'dark' && theme !== 'light' && theme !== 'system') throw new Error('无效的主题')
    nativeTheme.themeSource = theme
  })
  ipcMain.handle('open-external', (_e, url: string) => shell.openExternal(url))
  if(process.platform==='darwin'&&!process.env.VITE_RPC_URL&&app.requestSingleInstanceLock()){
    consumer.start()
    powerMonitor.on('suspend',()=>consumer.stop())
    powerMonitor.on('resume',()=>consumer.start())
    app.on('before-quit',()=>consumer.stop())
  }
  ipcMain.handle('show-approval', () => showApprovalWindow())
  ipcMain.handle('hide-approval', () => approvalWindow?.hide())
  const initial=createWindow()
  // 只关闭隔离验收进程的首窗，通知展示和点击仍由 macOS 处理。
  const root=process.env.TEST_ROOT
  if(process.env.TIMOA_DELIVERY_TRACE==='1'&&root&&root===homedir()&&
      app.getPath('userData')===path.join(root,'profile')&&process.argv.includes('--close-test-window')){
    initial.webContents.once('did-finish-load',()=>{
      if(!initial.isDestroyed())initial.close()
    })
  }
  app.on('activate', () => { if (!mainWindow) createWindow() })
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })

