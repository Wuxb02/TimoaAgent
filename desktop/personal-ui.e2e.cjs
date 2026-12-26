// 使用独立内存会话和固定数据验证生产包，不访问用户的 Host。
const { app, BrowserWindow, nativeTheme, ipcMain } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const assert = require('node:assert/strict')

function fixtures() {
  const today = new Date().toISOString()
  const populated = location.search === '?agenda'
  const data = {
    experiments:[],providers:[{provider:'openai',label:'OpenAI',model:'demo'}],entries:[],skills:[],active:[],archived:[],tasks:[],
    candidates:populated?[{id:'memo',revision:1,status:'candidate',title:'沟通偏好',content:'每周五用中文整理本周进展和下周待办。',access_count:0,updated_at:today}]:[],
    platform:'darwin',runtime:'macOS',permissions:{accessibility:'required',screen_recording:'granted'},
    trace:{run_id:'r',status:'interrupted',conversation_id:'999',started_at:today},events:[],usage_summary:{},
    artifacts:[{id:'f',title:'本周总结',kind:'file',size_bytes:512,created_at:today,run_id:'r'}],conversation:{title:'对话 999'},
    messages:Array.from({length:1000},(_,i)=>({role:'user',content:'第 '+i+' 条消息'})),
    conversations:Array.from({length:1000},(_,i)=>({id:String(i),title:'对话 '+i,message_count:1})),
    approvals:populated?[{id:'a',ui_scope:'desktop',status:'pending',created_at:today,tool_name:'write_file',arguments:{path:'周报'},reason:'保存文件'}]:[],
    automations:populated?[{id:'s',schedule:{kind:'once',run_at:today,timezone:'Asia/Shanghai'},title:'准备明日会议',status:'active',next_run_at:today}]:[],
    runs:populated?[{id:'r',created_at:today,user_message:'整理昨日资料',status:'interrupted'}]:[]
  }
  data.messages[999].content=['| 列 | 内容 |','|---|---|','| 数据 | '+'长'.repeat(500)+' |','','~~~js','x'.repeat(1200),'~~~'].join('\n')
  const Socket=window.WebSocket
  window.WebSocket = class {
    static OPEN=1
    readyState=1
    constructor(url,...args){if(!new URL(url).pathname.endsWith("/rpc"))return new Socket(url,...args);window.emitDelta=(delta,type="assistant_delta")=>this.onmessage({data:JSON.stringify({method:"agent.event",params:{type,run_id:"test",conversation_id:"999",delta}})});setTimeout(()=>this.onopen(),0)}
    send(payload){
      const {id,method}=JSON.parse(payload)
      if(method==='conversation.send'){
        setTimeout(()=>this.onmessage({data:JSON.stringify({id,result:{}})}),600)
        return
      }
      setTimeout(()=>this.onmessage({data:JSON.stringify({id,result:data})}),0)
    }
  }
}

async function smoke(){
  let revision=0
  const dev=process.argv.includes('--vite')
  const vite=dev&&await (await import('vite')).createServer({
    server:{host:'127.0.0.1',port:5187,strictPort:true},
    plugins:[{name:'isolated-ui-check',enforce:'pre',
      transformIndexHtml(html){return html.replace('<head>','<head><script>('+fixtures.toString()+')()</script>')},
      transform(code,id){
        if(id.endsWith('/src/Today.tsx'))return code.replace('<section className="today">','<section className="today" data-hmr="'+revision+'">')
        if(id.endsWith('/src/styles.css'))return code+'\n:root{--test-revision:'+revision+'}'}
    }]
  })
  const server=createServer((req,res)=>{
    const path=req.url.split('?')[0]
    if(path==='/'){
      res.setHeader('Content-Type','text/html; charset=utf-8')
      res.end(readFileSync(join(__dirname,'dist/index.html'),'utf8')
        .replace('<head>', '<head><script>('+fixtures.toString()+')()</script>'))
    } else if(/^\/assets\/[\w.-]+\.(css|js)$/.test(path)){
      res.setHeader('Content-Type',path.endsWith('js')?'text/javascript':'text/css')
      res.end(readFileSync(join(__dirname,'dist',path)))
    } else {res.writeHead(404);res.end()}
  })
  if(vite)await vite.listen()
  else await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  ipcMain.handle('timoa-desktop',async(_event,method)=>{
    if(method==='inbox.watch'){await new Promise(resolve=>setTimeout(resolve,5000));return 'sample'}
    if(method==='permissions.list'||method==='chat.turns')return []
    if(method==='chat.pending')return 0
    if(method==='chat.submit'){
      await new Promise(resolve=>setTimeout(resolve,600))
      return {status:'completed',active:false}
    }
    if(method==='memory.enabled')return true
    return {items:[],cursor:null,status:'ok'}
  })
  ipcMain.handle('set-theme',(_event,theme)=>{ nativeTheme.themeSource=theme })
  const win=new BrowserWindow({show:false,webPreferences:{preload:join(__dirname,'dist-electron/electron/preload.js'),partition:'ui-test',backgroundThrottling:false}})
  const evaluate=code=>win.webContents.executeJavaScript(code)
  const url=vite?'http://127.0.0.1:5187':'http://127.0.0.1:'+server.address().port
  const errors=[]
  win.webContents.on('console-message',(_event,level,message)=>{if(level>=3)errors.push(message.slice(0,300))})
  const wait=condition=>evaluate(`new Promise((resolve,reject)=>{
    const until=Date.now()+5000
    function check(){
      if(${condition})resolve(true)
      else if(Date.now()>until)reject(Error('等待失败 '+document.body.innerText.slice(-140)))
      else requestAnimationFrame(check)
    }
    check()
  })`)
  const capture=async name=>{
    if(process.env.UI_SCREENSHOTS){
      await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
      const page=await win.webContents.capturePage()
      writeFileSync(join(process.env.UI_SCREENSHOTS,name+'.png'),page.resize({width:win.getContentSize()[0]}).toPNG())
    }
  }
  for(const [theme,width,height] of [['light',1440,900],['dark',980,650],['system',1280,800]]){
    nativeTheme.themeSource=theme
    win.setContentSize(width,height)
    if(theme==='light')await win.loadURL(url)
    await evaluate("localStorage.setItem('timoa-theme','"+theme+"')")
    await win.loadURL(url+(theme==='system'?'':'/?agenda'))
    await evaluate(`new Promise((resolve,reject)=>{
      const timer=setInterval(()=>{
        if(document.querySelectorAll('.conversation-row').length===1000){
          clearInterval(timer);resolve(true)
        }
      },30)
      setTimeout(()=>reject(Error('首页加载超时')),5000)
    })`)
    if(vite&&theme==='light'){
      await evaluate("window.checkHMR=1")
      revision++
      const css=await vite.moduleGraph.getModuleByUrl('/src/styles.css')
      await vite.reloadModule(css)
      await wait("getComputedStyle(document.documentElement).getPropertyValue('--test-revision').trim()==='1' && window.checkHMR===1")
      const component=await vite.moduleGraph.getModuleByUrl('/src/Today.tsx')
      await vite.reloadModule(component)
      await wait("document.querySelector('.today')?.dataset.hmr==='1'&&window.checkHMR===1")
      console.log('Vite CSS + TSX HMR OK')
    }
    await capture(theme)
    await evaluate("document.querySelector('.palette-trigger').click()")
    await wait("document.querySelector('.command-palette input')")
    await capture(theme+'-搜索')
    await evaluate("document.querySelector('.command-palette input').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}))")
    await wait("document.querySelector('.command-palette [aria-selected=true]')?.innerText.includes('对话 999')")
    assert.ok(await evaluate(`(()=>{
      const item=document.querySelector('.command-palette [aria-selected=true]').getBoundingClientRect()
      const box=document.querySelector('.command-palette [role=listbox]').getBoundingClientRect()
      return item.top>=box.top-1&&item.bottom<=box.bottom+1
    })()`))
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
    await wait("!document.querySelector('.command-palette')")
    if(theme!=='system'){
      await evaluate("const trigger=document.querySelector('.today > button:last-child');trigger.focus();trigger.click()")
      await wait("document.querySelector('.task-drawer .run-detail-header')")
      await capture(theme+'-任务抽屉')
      await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
      await wait("document.activeElement===document.querySelector('.today > button:last-child')")
    }
    const result=await evaluate(`(async()=>{
      const box=document.querySelector('.composer').getBoundingClientRect()
      const agenda=document.querySelectorAll('.today button').length
      const input=document.querySelector('.history-search')
      const start=performance.now()
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'对话 999')
      input.dispatchEvent(new Event('input',{bubbles:true}))
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
      return {agenda,visible:box.bottom<=innerHeight && box.right<=innerWidth,
        ms:performance.now()-start,found:document.querySelector('.conversation-row span')?.textContent}
    })()`)
    console.log(theme,result)
    assert.equal(result.agenda,theme==='system'?0:3)
    assert.equal(result.visible,true)
    const layout=await evaluate(`(()=>{
      const editor=document.querySelector('.composer textarea')
      editor.focus()
      const composer=editor.closest('.composer')
      const prompts=document.querySelector('.starter-prompts').getBoundingClientRect()
      const box=composer.getBoundingClientRect()
      return {outline:getComputedStyle(editor).outlineStyle,outer:getComputedStyle(composer).outlineStyle,
        gap:box.top-prompts.bottom,offset:Math.abs(box.left-prompts.left)}
    })()`)
    assert.equal(layout.outline,'none')
    assert.equal(layout.outer,'none')
    if(theme==='system')assert.ok(layout.gap>=12&&layout.gap<=32&&layout.offset<2,JSON.stringify(layout))
    assert.equal(result.found,'对话 999')
    await evaluate("document.querySelector('.temporary-trigger').click()")
    await wait("document.querySelector('.temporary-chat textarea')")
    assert.ok(await evaluate(`(()=>{
      const dialog=document.querySelector('.temporary-chat')
      const editor=dialog.querySelector('textarea').getBoundingClientRect()
      const footer=dialog.querySelector('footer').getBoundingClientRect()
      return editor.width>dialog.clientWidth*.85 && editor.bottom<footer.top &&
        footer.bottom<=innerHeight && dialog.scrollWidth<=dialog.clientWidth
    })()`))
    await capture(theme+'-临时对话')
    await evaluate("document.querySelector('.temporary-chat footer button').click()")
    await wait("!document.querySelector('.temporary-chat')")
    const history=await evaluate(`(async()=>{
      const frame=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
      document.querySelector('.conversation-row button').click()
      for(let n=0;n<60&&!document.querySelector('.message');n++)await frame()
      const node=document.querySelector('.messages')
      const count=node.querySelectorAll('.message').length
      const gap=node.scrollHeight-node.clientHeight-node.scrollTop
      node.scrollTop=0
      await frame()
      const first=node.querySelector('.message')
      const top=first.getBoundingClientRect().top
      node.querySelector('button').click()
      await frame()
      return {count,gap,after:node.querySelectorAll('.message').length,
        drift:Math.abs(first.getBoundingClientRect().top-top)}
    })()`)
    console.log('history',history)
    assert.equal(history.count,60)
    assert.equal(history.after,120)
    assert.ok(history.gap<2 && history.drift<2)
    await capture(theme+'-对话')
    assert.ok(await evaluate("document.querySelector('.messages').scrollWidth<=document.querySelector('.messages').clientWidth+1"))
    assert.ok(await evaluate("document.querySelector('.jump-latest')!==null"))
    if(theme==='light'){
      const perf=await evaluate('('+measure.toString()+')()')
      console.log('本地交互',perf)
      assert.ok(perf.follow && perf.pinned)
    }
    else {
      await evaluate("document.querySelector('.jump-latest').click()")
      await wait("!document.querySelector('.jump-latest')")
      assert.ok(await evaluate("(()=>{const n=document.querySelector('.messages');return n.scrollHeight-n.scrollTop-n.clientHeight<2})()"))
    }
    for(const page of ['我的任务','提醒与日程','我的成果','我的记忆','审批','电脑','设置','今天']){
      await evaluate(`document.querySelector('[aria-label="${page}"]').click()`)
      await wait(page==='今天'?"document.querySelector('.today')":"document.querySelector('.page-head h1')?.textContent==="+JSON.stringify(page))
      await new Promise(resolve=>setTimeout(resolve,160))
      const clipped=await evaluate("Array.from(document.querySelectorAll('main,.page-body,.run-detail,.sidebar')).filter(n=>n.scrollWidth>n.clientWidth+2).map(n=>n.className)")
      assert.deepEqual(clipped,[],page)
      console.log(page,clipped)
      if(page==='设置')assert.equal(await evaluate("document.querySelector('.page-head select').value"),theme)
      await capture(theme+'-'+page)
      if(page==='提醒与日程'){
        await evaluate("document.querySelector('.schedule-bar button').click()")
        await wait("document.querySelector('#automation-title')")
        assert.ok(await evaluate("document.activeElement===document.querySelector('.automation-form input')"))
        await capture(theme+'-定时表单')
        await evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))")
        await wait("!document.querySelector('#automation-title')")
      }
      if(page==='设置'||page==='审批'){
        const selector=page==='设置'?'.settings-nav button':'.view-options button'
        const count=await evaluate("document.querySelectorAll('"+selector+"').length")
        assert.equal(count,page==='设置'?3:2)
        for(let i=1;i<count;i++){
          await evaluate("document.querySelectorAll('"+selector+"')["+i+"].click()")
          await wait("document.querySelectorAll('"+selector+"')["+i+"].ariaPressed==='true'")
          if(page==='设置'&&i===2){
            await evaluate("document.querySelectorAll('.settings-page .view-options button')[1].click()")
            await wait("document.querySelector('.governance .rsi-panel')")
            await capture(theme+'-知识')
            await evaluate("document.querySelector('.settings-page .view-options button').click()")
            await wait("!document.querySelector('.extension-columns').closest('[hidden]')")
          }
          await capture(theme+'-'+page+i)
          assert.ok(await evaluate("document.querySelector('.page-body').scrollWidth<=document.querySelector('.page-body').clientWidth+2"),page)
        }
      }
    }
  }
  win.setContentSize(430,390)
  await win.loadURL(url+'/?agenda#approval')
  await wait("document.querySelector('.approval-window footer button')")
  assert.ok(await evaluate("document.querySelector('.approval-window section').getBoundingClientRect().bottom<=document.querySelector('footer').getBoundingClientRect().top"))
  await capture('独立审批')
  win.setContentSize(380,300)
  await evaluate("document.querySelector('.approval-window details').open=true")
  await wait("innerWidth===380")
  assert.ok(await evaluate(`(()=>{
    const footer=document.querySelector('.approval-window footer')
    return footer.getBoundingClientRect().bottom<=innerHeight&&footer.scrollWidth<=footer.clientWidth&&
      document.querySelector('.approval-window section').getBoundingClientRect().bottom<=footer.getBoundingClientRect().top
  })()`))
  if(vite)await vite.close()
  else server.close()
  assert.deepEqual(errors,[])
}
app.whenReady().then(smoke).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})

// 双帧测量给出包含下一次绘制等待的近似上界，隔离后端延迟。
async function measure(){
  const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
  const node=document.querySelector('.messages')
  const original=node.scrollTop
  window.emitDelta('正在整理')
  await frame()
  const pinned=Math.abs(original-node.scrollTop)<1
  node.scrollTop=node.scrollHeight
  await frame()
  const samples=async action=>{
    const values=[]
    for(let i=0;i<100;i++){
      const start=performance.now()
      action(i)
      await frame()
      values.push(performance.now()-start)
    }
    return values.sort((a,b)=>a-b)[94]
  }
  const delta=await samples(()=>window.emitDelta('计算中 '))
  const follow=node.scrollHeight-node.clientHeight-node.scrollTop<2
  const complete=document.querySelector('.live-message p').textContent
  window.emitDelta('','agent_completed')
  await frame()
  if(complete!=='正在整理'+'计算中 '.repeat(100).trimEnd())throw Error('流式内容不一致')
  const editor=document.querySelector('.composer textarea')
  const write=value=>{
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(editor,value)
    editor.dispatchEvent(new Event('input',{bubbles:true}))
  }
  const height=editor.clientHeight
  write('一\n二\n三\n四\n五')
  await frame()
  if(editor.clientHeight<=height)throw Error('多行输入框未增高')
  const sent=performance.now()
  document.querySelector('.composer button.primary').click()
  await frame()
  const feedback=performance.now()-sent
  if(!document.querySelector('.composer button.primary').disabled)throw Error('提交后未锁定')
  const pages=['今天','我的任务','提醒与日程','我的成果','我的记忆']
  const navigation=await samples(i=>document.querySelector('[aria-label="'+pages[i%5]+'"]').click())
  const click=await samples(()=>{
    const button=document.querySelector('.conversation-row button:nth-child(2)')
    button.click()
  })
  return {delta,navigation,click,feedback,pinned,follow}
}
