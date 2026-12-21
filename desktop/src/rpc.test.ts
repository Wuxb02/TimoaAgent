// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { rpc } from './rpc'

it('S5 断线拒绝未完成操作，重新连接不重放旧请求',async()=>{
  vi.useFakeTimers()
  const sockets:Socket[]=[]
  class Socket {
    static OPEN=1
    readyState=0
    send=vi.fn()
    onopen!:()=>void
    onclose!:()=>void
    onmessage!:(event:{data:string})=>void
    constructor(){sockets.push(this)}
    receive(payload:object){this.onmessage({data:JSON.stringify(payload)})}
  }
  vi.stubGlobal('WebSocket',Socket)
  try{
    const event=vi.fn()
    const off=rpc.on('approval.required',event)
    const first=rpc.call('approval.list')
    const socket=sockets[0]
    socket.readyState=1
    socket.onopen()
    await vi.advanceTimersByTimeAsync(100)
    socket.receive({id:1,result:{approvals:[]}})
    expect(await first).toEqual({approvals:[]})
    socket.receive({method:'approval.required',params:{id:'a'}})
    off()
    expect(event).toHaveBeenCalledOnce()
    const action=rpc.call('approval.approve',{approval_id:'a'})
    const rejected=expect(action).rejects.toThrow('已断开')
    socket.readyState=3
    socket.onclose()
    await rejected
    expect(rpc.status).toBe('offline')
    await vi.advanceTimersByTimeAsync(1500)
    sockets[1].readyState=1
    sockets[1].onopen()
    expect(rpc.status).toBe('connected')
    expect(sockets[1].send).not.toHaveBeenCalled()
  }finally{
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
