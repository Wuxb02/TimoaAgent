import { BrowserWindow, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, lstat, unlink, writeFile, link } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const allowed=new Set([
  'reminder.create','reminder.list','reminder.get','reminder.cancel','reminder.pause','reminder.resume',
  'reminder.preferences.get','reminder.preferences.update','reminder.health',
  'notification.list','notification.read','notification.resolve','inbox.watch',
  'task.continue','temporary.chat','memory.enabled','memory.archive','memory.restore','memory.delete','permissions.list','permissions.revoke','reminder.pending'
])

type Params=Record<string,unknown>

export function attachDesktop(win:BrowserWindow,entry:string,port=8765,directory=join(homedir(),'.timoa-desktop')){
  const channel='timoa-desktop'
  const trusted=new URL(entry)
  if(trusted.protocol!=='file:' && !['127.0.0.1','localhost'].includes(trusted.hostname))return
  let replay:Promise<unknown>|undefined
  ipcMain.handle(channel,(event,method:string,params:Params={})=>{
    if(event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame||
       event.senderFrame.url.split('#')[0]!==trusted.href.split('#')[0]||!allowed.has(method))throw Error('NOT_ALLOWED')
    if(method!=='reminder.pending'&&method!=='reminder.create')return invoke(method,params)
    if(replay&&method==='reminder.create')throw Error('REQUEST_IN_PROGRESS')
    replay??=invoke(method,params).finally(()=>{replay=undefined})
    return replay
  })
  async function invoke(method:string,params:Params){
    const file=join(directory,port+'.json')
    for(const path of [directory,file]){
      const info=await lstat(path)
      if(info.isSymbolicLink()||info.uid!==process.getuid?.()||(info.mode&0o077))throw Error('UNSAFE_PAIRING')
    }
    const {token,host}=JSON.parse(await readFile(file,'utf8'))
    if(!/^[a-f0-9]{32}$/.test(host)||!/^[a-f0-9]{64}$/.test(token))throw Error('INVALID_PAIRING')
    const pending=join(directory,host+'.pending')
    const create=method==='reminder.create'
    if(create){
      // 重启后收件箱可能先于监听器刷新，提交前先清理未知结果。
      let prior:Params|undefined
      try{prior=JSON.parse(await readFile(pending,'utf8'))}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
      if(prior){
        const recovered=await send('reminder.create',prior)
        const fields=['message','run_at','timezone','repeat','replace_id']
        if(fields.every(key=>prior![key]===params[key]))return recovered
      }
      // 先原子保存操作，未知结果只使用原始请求键重放。
      params={...params,request_key:randomUUID()}
      const temp=pending+'.'+randomUUID()
      await writeFile(temp,JSON.stringify(params),{mode:0o600,flag:'wx'})
      try{await link(temp,pending)}finally{await unlink(temp)}
    }
    if(method==='reminder.pending'){
      try{params=JSON.parse(await readFile(pending,'utf8'))}
      catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error}
      method='reminder.create'
    }
    return send(method,params)
    async function send(method:string,params:Params):Promise<unknown>{
      const response=await fetch('http://127.0.0.1:'+port+'/desktop',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(method==='temporary.chat'?180000:20000),
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({method,params})
      })
      if(!response.ok)throw Error('DESKTOP_UNAVAILABLE')
      const reply=await response.json() as {error?:string;result:unknown}
      if(method==='reminder.create'&&(!reply.error||['INVALID_MESSAGE','INVALID_TIME','PAST_TIME','NOT_SCHEDULED','INVALID_REPEAT','INVALID_TIMEZONE','INVALID_INPUT','INVALID_KEY'].includes(reply.error))){
        await unlink(pending).catch(error=>{if(error.code!=='ENOENT')throw error})
      }
      if(reply.error)throw Error(reply.error)
      return reply.result
    }
  }
  win.once('closed',()=>ipcMain.removeHandler(channel))
}
