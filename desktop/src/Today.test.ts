import { expect, it } from 'vitest'
import { greeting, todayItems } from './todayModel'
import type { Automation } from './types'

it('UI-002 按本地小时切换问候',()=>{
  expect([0,5,6,11,12,17,18,23].map(greeting)).toEqual([
    '夜深了','夜深了','早上好','早上好','下午好','下午好','晚上好','晚上好'
  ])
})

it('UI-003 按本地日期筛选并排序，排除暂停、缺失时间和跨日计划',()=>{
  const now=new Date(2026,11,20,10)
  const item=(hour:number,status='active')=>({
    status,next_run_at:new Date(2026,11,20,hour).toISOString()
  } as Automation)
  expect(todayItems([],now)).toEqual([])
  expect(todayItems([item(23),item(-1),item(24),item(0),item(8,'paused'),
    {...item(1),next_run_at:null}],now)).toEqual([item(0),item(23)])
})
