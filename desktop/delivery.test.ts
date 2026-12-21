import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { Notices, mayShow } from './electron/delivery'

class Fake extends EventEmitter {
  show(){this.emit('show')}
}
afterEach(()=>vi.useRealTimers())
it('保留最多十个对象，迟到点击无效，清理定时器和监听器',async()=>{
  vi.useFakeTimers()
  const open=vi.fn()
  const registry=new Notices(open)
  const items=Array.from({length:1000},()=>new Fake())
  for(const item of items)expect(await registry.show(item,'id')).toEqual({outcome:'shown'})
  expect(registry.size).toBe(10)
  items[0].emit('click')
  items[999].emit('click')
  items[999].emit('click')
  expect(open).toHaveBeenCalledTimes(1)
  items[998].emit('close')
  vi.advanceTimersByTime(60000)
  expect(registry.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  expect(items.every(n=>!n.eventNames().length)).toBe(true)
})
it('展示前复核回拨、休眠及时间窗口',()=>{
  const permit={due_at:100,authorized_at:500,report_until:30500,expires_at:2000}
  expect(mayShow(permit,510,10)).toBe(true)
  expect(mayShow(permit,2000,1500)).toBe(false)
  expect(mayShow(permit,499,100)).toBe(false)
  expect(mayShow(permit,550,31000)).toBe(false)
})

import {Consumer} from './electron/delivery'
const pairing=vi.hoisted(()=>({host:'a'.repeat(32),token:'b'.repeat(64)}))
vi.mock('node:fs',()=>({
  lstatSync:()=>({uid:process.getuid?.(),mode:0o600,isSymbolicLink:()=>false}),
  readFileSync:()=>JSON.stringify(pairing),
}))

it('100 次断线重连仍只展示一次，丢失回执只重传同一结果',async()=>{
  vi.useFakeTimers()
  const reports:object[]=[]
  let connections=0,claims=0
  class Server extends EventEmitter {
    readyState=1
    constructor(){super();connections++;this.readyState=0;queueMicrotask(()=>{this.readyState=1;this.emit('open')})}
    send(raw:string){
      const {method,id,params}=JSON.parse(raw)
      const now=Date.now()
      let result:unknown
      if(method==='delivery.claim'){
        claims++
        if(claims<=100){this.terminate();return}
        result=claims===101?{delivery_id:'d',notification_id:'n',lease_token:'l'}:null
      }else if(method==='delivery.authorize'){
        result={due_at:now-100,authorized_at:now,report_until:now+30000,expires_at:now+60000,reminder_id:'r'}
      }else{
        reports.push(params)
        if(reports.length===1){this.terminate();return}
        result='shown'
      }
      this.emit('message',Buffer.from(JSON.stringify({id,result})))
    }
    terminate(){this.readyState=3;this.emit('close')}
  }
  const create=vi.fn(()=>new Fake())
  const consumer=new Consumer('/mock',8765,vi.fn(),create,Server)
  consumer.start()
  consumer.start()
  await vi.advanceTimersByTimeAsync(102100)
  expect(connections).toBe(102)
  expect(create).toHaveBeenCalledTimes(1)
  expect(reports).toHaveLength(2)
  expect(reports[1]).toEqual(reports[0])
  consumer.stop()
  expect(vi.getTimerCount()).toBe(0)
})

it('明确拒绝、结果不明及关闭均释放对象',async()=>{
  vi.useFakeTimers()
  const registry=new Notices(vi.fn())
  const item=new Fake()
  item.show=()=>{item.emit('failed',{},'DENIED')}
  expect(await registry.show(item,'r')).toEqual({outcome:'failed',error_code:'DENIED'})
  item.show=()=>{throw Error()}
  expect((await registry.show(item,'r')).outcome).toBe('unknown')
  item.show=()=>{}
  const result=registry.show(item,'r')
  vi.advanceTimersByTime(20000)
  expect((await result).outcome).toBe('unknown')
  registry.clear()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['unsupported','temporary','suppressed','expired','private','rate','rollback','offline'])('授权后复核 %s',async kind=>{
  vi.useFakeTimers()
  const reports:string[]=[]
  let count=0
  class Socket extends EventEmitter{
    readyState=1
    send(raw:string){
      const {id,method,params}=JSON.parse(raw)
      const now=Date.now()
      let result:unknown
      if(method==='delivery.claim'){
        result=count++===0?{notification_id:'one'}:null
      }else if(method==='delivery.authorize'){
        if(kind==='suppressed')consumer.changed('notification.resolve',{id:'one'})
        if(kind==='private')consumer.changed('reminder.preferences.update',{preview:false})
        if(kind==='offline')consumer.disconnect()
        result=kind==='rate'?{wait_ms:5000}:{
          authorized_at:now,due_at:kind==='rollback'?now+100:now-500,
          report_until:now+30000,expires_at:kind==='expired'?now:now+3600000,preview:'secret'
        }
      }else{
        reports.push(params.outcome)
        result='ok'
      }
      this.emit('message',Buffer.from(JSON.stringify({id,result})))
    }
    terminate(){this.readyState=3;this.emit('close')}
  }
  const create=vi.fn(()=>{
    if(kind==='unsupported')return null
    if(kind==='temporary')throw Error()
    return new Fake()
  })
  const consumer=new Consumer('/mock',8765,vi.fn(),create,Socket)
  consumer.start()
  await vi.advanceTimersByTimeAsync(100)
  if(kind==='private')expect(create).toHaveBeenCalledWith('你有一条提醒，请打开收件箱查看。')
  if(['rate','rollback','offline'].includes(kind)){
    expect(create).not.toHaveBeenCalled()
    expect(reports).toEqual([])
  }else expect(reports).toEqual([kind==='unsupported'?'failed':kind==='private'?'shown':kind])
  consumer.stop()
})

it('撤销和 Host 身份变更都停止消费',async()=>{
  vi.useFakeTimers()
  const sent=vi.fn()
  class Socket extends EventEmitter{
    readyState=1
    send(raw:string){
      sent()
      this.emit('message',Buffer.from(JSON.stringify({id:JSON.parse(raw).id,error:'REVOKED'})))
    }
    terminate(){this.readyState=3;this.emit('close')}
  }
  const consumer=new Consumer('/mock',8765,vi.fn(),vi.fn(),Socket)
  consumer.start()
  await vi.advanceTimersByTimeAsync(1)
  pairing.host='c'.repeat(32)
  await vi.advanceTimersByTimeAsync(1100)
  pairing.host='invalid'
  await vi.advanceTimersByTimeAsync(1100)
  expect(sent).toHaveBeenCalledOnce()
  pairing.host='a'.repeat(32)
  consumer.stop()
})
