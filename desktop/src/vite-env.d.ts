/// <reference types="vite/client" />
declare global { interface Window { koreNext?: { port?:number; sendChat?<T>(params:object):Promise<T>; desktop<T>(method:string,params?:object):Promise<T>; setTheme(theme:string):Promise<void>; openExternal(url: string): Promise<void>; onReminder?(cb:(id:string)=>void):()=>void; notify(id:string): Promise<void>; showApproval():Promise<void>; hideApproval():Promise<void> } } }
export {}

