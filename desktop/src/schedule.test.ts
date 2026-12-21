import { expect, it } from 'vitest'
import { localTime, nextTime, parseSchedule } from './schedule'
import { shouldNotify } from './notificationPolicy'

it('UI-028 跨年、下午与重复日期按本地日历计算',()=>{
  const now=new Date(2026,11,31,14,20)
  expect(parseSchedule('明天下午3点整理材料',now)?.run_at).toBe('2027-01-01T15:00')
  expect(parseSchedule('每周一 09:30 提醒我整理材料',now)?.kind).toBe('weekly')
  expect(parseSchedule('每天 09:30 整理材料',now)?.kind).toBe('daily')
  for(const invalid of ['下周再看','今天25点见面','每天12:90写报告']){
    expect(parseSchedule(invalid,now)).toBeNull()
  }
  const daily={clock:'09:00',interval_seconds:'60',run_at:'2027-01-01T15:00'}
  const next=(kind:string)=>localTime(nextTime({...daily,kind},now)!)
  expect(next('weekly')).toBe('2027-01-04T09:00')
  expect(next('daily')).toBe('2027-01-01T09:00')
  expect(next('interval')).toBe('2026-12-31T14:21')
  expect(next('once')).toBe('2027-01-01T15:00')
})

it('UI-035 静默时段覆盖跨午夜、边界及全天关闭',()=>{
  const prefs={enabled:true,quiet:true,start:'22:00',end:'08:00'}
  const at=(h:number)=>new Date(2026,0,1,h)
  expect([0,7,8,21,22].map(h=>shouldNotify(at(h),prefs))).toEqual([false,false,true,true,false])
  expect(shouldNotify(at(12),{...prefs,enabled:false})).toBe(false)
  expect(shouldNotify(at(12),{...prefs,start:'09:00',end:'13:00'})).toBe(false)
  expect(shouldNotify(at(0),{...prefs,quiet:false})).toBe(true)
})
