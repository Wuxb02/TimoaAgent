const pad=(n:number)=>String(n).padStart(2,'0')
export function localTime(date:Date){
  return [date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join('-')+
    'T'+pad(date.getHours())+':'+pad(date.getMinutes())
}

export function parseSchedule(text:string,now=new Date()){
  const match=/^(今天|明天|后天|每天|每周一)\s*(上午|下午|晚上)?\s*(\d{1,2})(?:点|[:：])(?:(\d{1,2})分?)?\s*(?:提醒我)?\s*(.+)$/.exec(text.trim())
  if(!match)return null
  const [,day,period,h,m,prompt]=match
  let hour=Number(h)
  const minute=Number(m||0)
  if(hour>23||minute>59||(period&&hour>12)||!prompt.trim()||/^\d/.test(prompt))return null
  if(period&&period!=='上午'&&hour<12)hour+=12
  const date=new Date(now)
  date.setDate(date.getDate()+(day==='明天'?1:day==='后天'?2:0))
  date.setHours(hour,minute,0,0)
  if(date.getHours()!==hour)return null
  const kind=day==='每天'?'daily':day==='每周一'?'weekly':'once'
  return {title:prompt.trim(),prompt:prompt.trim(),kind,run_at:localTime(date),clock:localTime(date).slice(-5)}
}

export function nextTime(form:{kind:string;clock:string;run_at:string;interval_seconds:string},now=new Date()){
  if(form.kind==='cron')return null
  if(form.kind==='once')return new Date(form.run_at)
  if(form.kind==='interval')return new Date(now.getTime()+Number(form.interval_seconds)*1000)
  const [h,m]=form.clock.split(':').map(Number)
  const date=new Date(now)
  date.setHours(h,m,0,0)
  if(date<=now)date.setDate(date.getDate()+1)
  if(form.kind==='weekly')date.setDate(date.getDate()+(8-date.getDay())%7)
  return date
}
