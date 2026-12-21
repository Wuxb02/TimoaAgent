
export const key='timoa-notifications'
const defaults={enabled:true,quiet:false,start:'22:00',end:'08:00'}
export function read():typeof defaults {
  return JSON.parse(localStorage.getItem(key)||'null')||defaults
}

export function shouldNotify(now=new Date(),prefs=read()){
  const {enabled,quiet,start,end}=prefs
  if(!enabled)return false
  if(!quiet)return true
  const time=now.toTimeString().slice(0,5)
  return start<end ? time<start||time>=end : time<start&&time>=end
}

