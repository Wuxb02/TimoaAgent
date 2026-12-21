import type { Automation } from './types'
export function greeting(hour:number) {
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

export function todayItems(items:Automation[], now:Date) {
  return items.filter(item => item.status === 'active' && item.next_run_at &&
    new Date(item.next_run_at).toDateString() === now.toDateString())
    .sort((a,b) => Date.parse(a.next_run_at!) - Date.parse(b.next_run_at!))
}

