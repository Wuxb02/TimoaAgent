import { useState } from 'react'

import { read, key } from "./notificationPolicy"

export function LocalPreferences(){
  const [prefs,setPrefs]=useState(read)
  const update=(change:Partial<typeof prefs>)=>{
    const next={...prefs,...change}
    setPrefs(next)
    localStorage.setItem(key,JSON.stringify(next))
  }
  return <section className="settings-section span-2">
    <h2>通知与打扰</h2>
    <p>静默时段同时暂停系统通知和首页建议。审批与收件箱仍会显示。</p>
    <label>本机任务跟进建议
      <select defaultValue={localStorage.getItem('followup-hours')??'24'}
        onChange={e=>localStorage.setItem('followup-hours',e.target.value)}>
        <option value="0">关闭</option><option value="24">每天最多一次</option><option value="168">每周最多一次</option>
      </select>
    </label>
    <div className="inline-actions">
      <label><input type="checkbox" checked={prefs.enabled} onChange={e=>update({enabled:e.target.checked})}/>系统通知</label>
      <label><input type="checkbox" checked={prefs.quiet} onChange={e=>update({quiet:e.target.checked})}/>静默时段</label>
      {prefs.quiet&&<>
        <label>从 <input type="time" value={prefs.start} onChange={e=>e.target.value&&update({start:e.target.value})}/></label>
        <label>至 <input type="time" value={prefs.end} onChange={e=>e.target.value&&update({end:e.target.value})}/></label>
        {prefs.start===prefs.end&&<span>全天静默</span>}
      </>}
    </div>
  </section>
}
