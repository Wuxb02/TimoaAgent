import { BrowserWindow, ipcMain, Notification } from 'electron'
import { randomUUID } from 'node:crypto'
import { readFile, readdir, lstat, unlink, writeFile, link } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const allowed=new Set([
  'chat.submit','chat.pending','chat.status','chat.turns','chat.decide',
  'reminder.create','reminder.list','reminder.get','reminder.cancel','reminder.pause','reminder.resume',
  'reminder.preferences.get','reminder.preferences.update','reminder.health',
  'notification.list','notification.read','notification.resolve','inbox.watch',
  'task.continue','temporary.chat','memory.enabled','memory.archive','memory.restore','memory.delete','permissions.list','permissions.revoke','reminder.pending','event.notify'
])

type Params=Record<string,unknown>

export function attachDesktop(win:BrowserWindow,entry:string,port=8765,directory=join(homedir(),'.timoa-desktop'),changed?:(method:string,params:Params)=>void){
  const channel='timoa-desktop'
  const trusted=new URL(entry)
  if(trusted.protocol!=='file:' && !['127.0.0.1','localhost'].includes(trusted.hostname))return
  const seen=new Set<string>()
  const submitting=new Set<string>()
  let replay:Promise<unknown>|undefined
  ipcMain.handle(channel,(event,method:string,params:Params={})=>{
    if(event.sender!==win.webContents||event.senderFrame!==win.webContents.mainFrame||
       event.senderFrame.url.split('#')[0]!==trusted.href.split('#')[0]||!allowed.has(method))throw Error('NOT_ALLOWED')
    if(method==='event.notify'){
      const id=params.id
      if(typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id)||Object.keys(params).length!==1)throw Error('NOT_ALLOWED')
      if(seen.has(id))return
      seen.add(id)
      if(seen.size>256)seen.delete(seen.values().next().value!)
      return invoke('event.template',{id}).then(kind=>{
        const templates:Record<string,string>={agent_completed:'任务已完成',agent_failed:'任务执行失败，请查看运行记录',artifact:'已生成交付物'}
        if(typeof kind==='string'&&Object.hasOwn(templates,kind))new Notification({title:'时伴',body:templates[kind]}).show()
      })
    }
    if(method!=='reminder.pending' &&method!=='reminder.create')return invoke(method,params)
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
    if(method==='chat.pending'){
      const names=(await readdir(directory)).filter(name=>name.startsWith(host+'.')&&/^[a-f0-9]{32}\.[a-f0-9]{32}\.chat$/.test(name))
      for(const name of names)await submitChat(name.split('.')[1])
      return names.length
    }
    if(method==='chat.submit')return submitChat(String(params.conversation_id),params)
    async function submitChat(cid:string,input?:Params){
      if(!/^[a-f0-9]{32}$/.test(cid))throw Error('INVALID_INPUT')
      if(submitting.has(cid)){
        if(!input)return
        throw Error('REQUEST_IN_PROGRESS')
      }
      submitting.add(cid)
      const file=join(directory,host+'.'+cid+'.chat')
      try{
        let saved:Params|undefined
        try{saved=JSON.parse(await readFile(file,'utf8'))}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw Error('INVALID_PENDING')}
        if(saved){
          if(saved.conversation_id!==cid)throw Error('INVALID_PENDING')
          const reply=await send('chat.submit',saved)
          await unlink(file)
          if(!input||(saved.content===input.content&&saved.mode===input.mode))return reply
        }
        if(!input)return
        const payload={conversation_id:cid,content:input.content,mode:input.mode,
          client_request_id:randomUUID(),timezone:Intl.DateTimeFormat().resolvedOptions().timeZone}
        const temp=file+'.'+randomUUID()
        await writeFile(temp,JSON.stringify(payload),{mode:0o600,flag:'wx'})
        try{await link(temp,file)}finally{await unlink(temp)}
        const reply=await send('chat.submit',payload)
        await unlink(file)
        return reply
      }catch(error){
        if(error instanceof Error&&['NOT_FOUND','INVALID_INPUT'].includes(error.message)){
          await unlink(file).catch(e=>{if(e.code!=='ENOENT')throw e})
        }
        throw error
      }finally{submitting.delete(cid)}
    }
    const pending=join(directory,host+'.pending')
    const create=method==='reminder.create'
    if(create){
      if(typeof params.message!=='string')throw Error('INVALID_MESSAGE')
      params={...params,message:params.message.replace(/\r\n?/g,'\n')}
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
      changed?.(method,params)
      return reply.result
    }
  }
  win.once('closed',()=>ipcMain.removeHandler(channel))
}
