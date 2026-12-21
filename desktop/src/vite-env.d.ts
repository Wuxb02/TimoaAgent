/// <reference types="vite/client" />
declare global { interface Window { koreNext?: { desktop<T>(method:string,params?:object):Promise<T>; setTheme(theme:string):Promise<void>; openExternal(url: string): Promise<void>; notify(title: string, body: string): Promise<void>; showApproval():Promise<void>; hideApproval():Promise<void> } } }
export {}

