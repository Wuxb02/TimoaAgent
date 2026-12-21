import { Bell } from 'lucide-react'
import { useState } from 'react'

import { read, key } from "./notificationPolicy"

export function LocalPreferences(){
  const [prefs,setPrefs]=useState(read)
  const update=(change:Partial<typeof prefs>)=>{
    const next={...prefs,...change}
    setPrefs(next)
    localStorage.setItem(key,JSON.stringify(next))
  }
  return <section className="settings-section notification-settings">
    <h2><Bell size={18}/>通知与免打扰</h2>
    <label className="preference-row">
      <span>系统通知</span>
      <input className="preference-switch" type="checkbox" checked={prefs.enabled}
        onChange={e=>update({enabled:e.target.checked})}/>
    </label>
    <label className="preference-row">
      <span>本机任务跟进建议</span>
      <select defaultValue={localStorage.getItem('followup-hours')??'24'}
        onChange={e=>localStorage.setItem('followup-hours',e.target.value)}>
        <option value="0">关闭</option><option value="24">每天最多一次</option><option value="168">每周最多一次</option>
      </select>
    </label>
    <label className="preference-row">
      <span>静默时段</span>
      <input className="preference-switch" type="checkbox" checked={prefs.quiet}
        aria-describedby="quiet-hint" onChange={e=>update({quiet:e.target.checked})}/>
    </label>
    <p id="quiet-hint">静默期间暂停系统通知和首页建议，审批与收件箱仍可查看。</p>
    {prefs.quiet&&<div className="quiet-times" role="group" aria-label="静默起止时间">
        <label>从 <input type="time" value={prefs.start} onChange={e=>e.target.value&&update({start:e.target.value})}/></label>
        <label>至 <input type="time" value={prefs.end} onChange={e=>e.target.value&&update({end:e.target.value})}/></label>
        {prefs.start===prefs.end&&<span>全天静默</span>}
    </div>}
  </section>
}
