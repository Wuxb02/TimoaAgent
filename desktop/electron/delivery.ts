import {randomUUID} from 'node:crypto'
import {lstatSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import type {EventEmitter} from 'node:events'

interface Socket extends EventEmitter {
  readyState:number
  send(text:string):void
  terminate():void
}
const Client: new(url:string, options:object)=>Socket=require('ws')
type Result={outcome:string;error_code?:string}
type Notice=Pick<EventEmitter,'once'|'removeAllListeners'>&{show():void}
type Times={due_at:number;authorized_at:number;report_until:number;expires_at:number}
type Permit=Times&{reminder_id:string;preview?:string}
type Lease={delivery_id:string;lease_token:string;notification_id:string}
type Pair={host:string;token:string}

export function mayShow(p:Times,now:number,elapsed:number){
  return now>=p.due_at&&now>=p.authorized_at&&now<Math.min(p.report_until,p.expires_at)
    &&elapsed<30000&&Math.abs(now-p.authorized_at-elapsed)<2000
}

export class Notices {
  private active=new Set<()=>void>()
  constructor(private open:(id:string)=>void){}
  get size(){return this.active.size}
  clear(){for(const release of this.active)release()}
  show(item:Notice,id:string):Promise<Result>{
    if(this.size>=10)this.active.values().next().value!()
    return new Promise(resolve=>{
      const unknown={outcome:'unknown',error_code:'UNCONFIRMED'}
      const release=()=>{
        if(!this.active.delete(release))return
        clearTimeout(expire)
        clearTimeout(receipt)
        item.removeAllListeners()
        resolve(unknown)
      }
      const expire=setTimeout(release,60000)
      const receipt=setTimeout(()=>resolve(unknown),20000)
      this.active.add(release)
      item.once('show',()=>{clearTimeout(receipt);resolve({outcome:'shown'})})
      item.once('click',()=>{if(this.active.has(release)){release();this.open(id)}})
      item.once('close',release)
      item.once('failed',(_event,message)=>{
        if(message==='DENIED')resolve({outcome:'failed',error_code:'DENIED'})
        release()
      })
      // 进入 show 后抛错也不能证明系统未收到请求。
      try{item.show()}catch{release()}
    })
  }
}

function credentials(directory:string,port:number):Pair{
  const file=join(directory,port+'.delivery')
  for(const path of [directory,file]){
    const info=lstatSync(path)
    if(info.isSymbolicLink()||info.uid!==process.getuid?.()||(info.mode&0o077))throw Error('UNSAFE_PAIRING')
  }
  const pair=JSON.parse(readFileSync(file,'utf8'))
  if(!/^[a-f0-9]{32}$/.test(pair.host)||!/^[a-f0-9]{64}$/.test(pair.token))throw Error('INVALID_PAIRING')
  return pair
}

class Link {
  readonly socket:Socket
  constructor(port:number,readonly pair:Pair,SocketClient:typeof Client){
    this.socket=new SocketClient('ws://127.0.0.1:'+port+'/delivery',{
      headers:{Authorization:'Bearer '+pair.token},handshakeTimeout:4000,
      maxPayload:16384,perMessageDeflate:false,followRedirects:false
    })
    this.socket.on('error',()=>this.socket.terminate())
  }
  async request<T>(method:string,params:object):Promise<T>{
    const ws=this.socket
    const id=randomUUID()
    return new Promise<T>((resolve,reject)=>{
      const cleanup=()=>{
        clearTimeout(timer)
        ws.off('close',fail).off('message',receive).off('open',send)
      }
      const fail=()=>{cleanup();reject(Error('OFFLINE'))}
      const timer=setTimeout(fail,5000)
      const receive=(raw:Buffer)=>{
        cleanup()
        try{
          const reply=JSON.parse(raw.toString())
          if(reply.id!==id||reply.error)reject(Error(reply.error||'INVALID_RESPONSE'))
          else resolve(reply.result)
        }catch{fail()}
      }
      const send=()=>ws.send(JSON.stringify({jsonrpc:'2.0',method,params,id}))
      ws.once('close',fail).once('message',receive)
      if(ws.readyState===1)send()
      else if(ws.readyState===0)ws.once('open',send)
      else fail()
    })
  }
}

export class Consumer {
  private link?:Link
  private timer?:NodeJS.Timeout
  private running=false
  private stopped=true
  private host?:string
  private receipt?:{params:object;until:number;token:string}
  private notices:Notices
  private epoch=0
  private previewEpoch=0
  private resolved=new Set<string>()
  constructor(private directory:string,private port:number,open:(id:string)=>void,
              private create:(body:string)=>Notice|null,private SocketClient=Client){
    this.notices=new Notices(open)
  }
  start(){
    if(!this.stopped)return
    this.stopped=false
    void this.poll()
  }
  disconnect(){
    this.epoch++
    this.link?.socket.terminate()
    this.link=undefined
  }
  stop(){
    this.stopped=true
    clearTimeout(this.timer)
    this.disconnect()
    this.notices.clear()
  }
  changed(method:string,params:Record<string,unknown>){
    if(method==='reminder.preferences.update'&&params.preview===false)this.previewEpoch++
    if(method==='notification.resolve'&&typeof params.id==='string')this.resolved.add(params.id)
  }
  private async poll(){
    if(this.stopped||this.running)return
    this.running=true
    let delay=1000
    try{
      const pair=credentials(this.directory,this.port)
      this.host??=pair.host
      if(this.host!==pair.host)throw Error('HOST_CHANGED')
      if(this.link?.pair.token!==pair.token||this.link.socket.readyState!==1){
        this.disconnect()
        this.link=new Link(this.port,pair,this.SocketClient)
      }
      const link=this.link
      if(this.receipt){
        if(this.receipt.token===pair.token&&Date.now()<this.receipt.until){
          await link.request('delivery.report',this.receipt.params)
        }
        this.receipt=undefined
      }
      this.resolved.clear()
      const lease=await link.request<Lease|null>('delivery.claim',{})
      if(!lease||link!==this.link)return
      const start=performance.now(), epoch=this.epoch, preview=this.previewEpoch
      const permit=await link.request<Permit|{wait_ms:number}>('delivery.authorize',lease)
      if('wait_ms' in permit){delay=Math.min(10000,permit.wait_ms);return}
      if(epoch!==this.epoch||link.socket.readyState!==1||
         credentials(this.directory,this.port).token!==pair.token)return
      let result:Result
      if(this.resolved.has(lease.notification_id))result={outcome:'suppressed'}
      else if(Date.now()>=permit.expires_at)result={outcome:'expired'}
      else if(!mayShow(permit,Date.now(),performance.now()-start))return
      else{
        const body=preview===this.previewEpoch&&permit.preview||'你有一条提醒，请打开收件箱查看。'
        try{
          const notice=this.create(body)
          result=notice?await this.notices.show(notice,permit.reminder_id)
            :{outcome:'failed',error_code:'UNSUPPORTED'}
        }catch{result={outcome:'temporary',error_code:'NOT_SUBMITTED'}}
      }
      if(!this.stopped){
        this.receipt={params:{...lease,...result,report_id:randomUUID()},until:permit.report_until,token:pair.token}
        delay=0
      }
    }catch(error){
      if(error instanceof Error&&['STALE_LEASE','REPORT_CONFLICT'].includes(error.message))this.receipt=undefined
      this.disconnect()
    }finally{
      this.running=false
      if(!this.stopped)this.timer=setTimeout(()=>void this.poll(),delay)
    }
  }
}
