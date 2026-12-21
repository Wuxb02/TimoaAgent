// 对真实 Electron 对象与 Host 连接施加负载。只模拟 show 事件，避免向系统发送 3,000 条通知。
const {app,Notification}=require('electron')
const {once}=require('node:events')
const {setTimeout:pause}=require('node:timers/promises')
const {readFileSync}=require('node:fs')
const {join}=require('node:path')
const assert=require('node:assert/strict')
const WS=require('ws')
const {Notices}=require('./dist-electron/electron/delivery')
const root=process.env.TEST_ROOT
const port=Number(process.env.KORENEXT_PORT)
assert(root&&port>1024)
app.setPath('userData',join(root,'profile'))
const {token}=JSON.parse(readFileSync(join(root,'pair',port+'.delivery'),'utf8'))
async function run(){
  require('node:v8').setFlagsFromString('--expose_gc')
  const collect=require('node:vm').runInNewContext('gc')
  const notices=new Notices(()=>assert.fail())
  for(let round=1;round<=6;round++){
    const references=[]
    for(let i=0;i<100;i++){
      let socket=new WS('ws://127.0.0.1:'+port+'/delivery',{headers:{Authorization:'Bearer '+token}})
      references.push(new WeakRef(socket))
      await once(socket,'open')
      socket.send(JSON.stringify({id:i,method:'delivery.claim',params:{}}))
      const [raw]=await once(socket,'message')
      assert.equal(JSON.parse(raw).result,null)
      socket.close()
      await once(socket,'close')
      socket=null
      for(let j=0;j<10;j++){
        let n=new Notification({title:'时伴',silent:true})
        references.push(new WeakRef(n))
        n.show=function(){this.emit('show')}
        await notices.show(n,String(j))
        assert(notices.size<=10)
        n=null
      }
    }
    notices.clear()
    assert.equal(notices.size,0)
    await pause(100)
    collect()
    await pause(100)
    collect()
    await pause(1000)
    process.getCPUUsage()
    await pause(1500)
    console.log('resources',round,process.memoryUsage().rss,process.getCPUUsage().percentCPUUsage,notices.size,process.memoryUsage().heapUsed,references.filter(r=>r.deref()).length)
  }
}
app.whenReady().then(run).then(()=>app.exit(0),()=>app.exit(1))
