import { contextBridge, ipcRenderer } from 'electron'
let pending:string|undefined
let listener:((id:string)=>void)|undefined
ipcRenderer.on('open-reminder',(_event,id:string)=>{
  if(listener)listener(id)
  else pending=id
})
// 只向渲染进程暴露经过限定的系统能力，避免直接启用 Node 集成。
contextBridge.exposeInMainWorld('koreNext', {
  port: Number(process.argv.find(arg=>arg.startsWith('--timoa-port='))?.split('=')[1]??8765),
  sendChat: (params:object)=>ipcRenderer.invoke('timoa-desktop','chat.submit',params),
  desktop: (method:string,params:object={})=>ipcRenderer.invoke('timoa-desktop',method,params),
  setTheme: (theme: string) => ipcRenderer.invoke('set-theme', theme),
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url),
  notify: (id:string) => ipcRenderer.invoke('timoa-desktop','event.notify',{id}),
  onReminder: (callback:(id:string)=>void)=>{
    listener=callback
    if(pending){callback(pending);pending=undefined}
    return ()=>{listener=undefined}
  },
  showApproval: () => ipcRenderer.invoke('show-approval'),
  hideApproval: () => ipcRenderer.invoke('hide-approval'),
})

