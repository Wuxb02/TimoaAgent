// 本机集成测试。使用真实通知的 show 事件，主动注入 click 回调，独立于人工系统点击验收。
const {app,BrowserWindow,Notification}=require('electron')
const {setTimeout:delay}=require('node:timers/promises')
const assert=require('node:assert/strict')
const {join}=require('node:path')
const root=process.env.TEST_ROOT
assert.ok(root&&root===process.env.HOME&&Number(process.env.KORENEXT_PORT)>1024)
app.setPath('userData',join(root,'profile'))
const timeout=setTimeout(()=>app.exit(2),30000)
async function test(){
  const vite=await (await import('vite')).createServer({server:{host:'127.0.0.1',port:0}})
  await vite.listen()
  process.env.VITE_DEV_SERVER_URL=vite.resolvedUrls.local[0]
  const original=Notification.prototype.show
  let calls=0,visible=false
  Notification.prototype.show=function(){
    assert.equal(BrowserWindow.getAllWindows().length,0)
    calls++
    this.once('show',()=>{
      visible=true
      setTimeout(()=>{this.emit('click');this.emit('click')},250)
    })
    if(process.env.TEST_SYNTHETIC_SHOW==='1')this.emit('show')
    else original.call(this)
  }
  require('./dist-electron/electron/main.js')
  await delay(800)
  const [first]=BrowserWindow.getAllWindows()
  assert.ok(first)
  first.close()
  for(let i=0;i<130;i++){
    await delay(150)
    if(!visible)continue
    const windows=BrowserWindow.getAllWindows()
    if(!windows.length)continue
    assert.equal(windows.length,1)
    const [reopened]=windows
    assert.notEqual(reopened.id,first.id)
    if(reopened.webContents.isLoading())continue
    const located=await reopened.webContents.executeJavaScript(
      "document.querySelector('.inbox article p')?.textContent==='本机验证'&&!!document.querySelector('.inbox article')?.innerText.includes('已读')"
    )
    if(located){
      assert.equal(calls,1)
      await vite.close()
      console.log('CLOSED_SHOW_REOPEN_READ_OK',process.env.TEST_SYNTHETIC_SHOW==='1'?'synthetic':'native')
      return
    }
  }
  throw Error('未定位')
}
app.whenReady().then(test).then(()=>{clearTimeout(timeout);app.exit(0)},error=>{console.error(error);app.exit(1)})
