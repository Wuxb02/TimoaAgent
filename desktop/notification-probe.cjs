// 仅测试包入口。每轮只实际展示一次，批量测试只构造和释放原生对象。
const {app,Notification}=require('electron')
const {setTimeout:delay}=require('node:timers/promises')
app.whenReady().then(async()=>{
  console.log('probe',app.isPackaged,Notification.isSupported(),app.getVersion())
  for(let round=1;round<=3;round++){
    const active=new Set()
    for(let i=0;i<1000;i++){
      const n=new Notification({title:'时伴',body:'提醒测试',silent:true})
      n.once('click',()=>{}); n.once('close',()=>{})
      active.add(n)
      if(active.size===10){
        for(const item of active)item.removeAllListeners()
        active.clear()
        await delay(1)
      }
    }
    await delay(1000)
    console.log('round',round,active.size,process.memoryUsage().rss,process.getCPUUsage().percentCPUUsage)
  }
  const notice=new Notification({title:'时伴 · 本机测试',body:'点击验证提醒定位，60 秒后结束。',silent:true})
  const start=Date.now()
  for(const event of ['show','failed','close','click'])notice.once(event,()=>console.log(event,Date.now()-start))
  notice.show()
  await delay(60000)
  notice.removeAllListeners()
  console.log('released',notice.eventNames().length)
  app.exit(0)
}).catch(()=>app.exit(1))
