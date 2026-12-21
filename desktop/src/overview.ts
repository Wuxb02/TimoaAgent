import { rpc } from './rpc'
import type { Approval,Run } from './types'

// 最近执行用于接续，按状态查询保证更早启动的后台工作仍然可见。
export const overviewRuns={
  queryKey:['runs','rail'],
  queryFn:async()=>{
    const [recent,pending,running]=await Promise.all([undefined,'pending','running'].map(status=>
      rpc.call<{runs:Run[]}>('run.list',{status,limit:status?500:200})))
    const records=new Map<string,Run>()
    for(const {runs} of [running,pending,recent]){
      for(const run of runs)if(!records.has(run.id))records.set(run.id,run)
    }
    return Array.from(records.values())
  },
  refetchInterval:15000,
  retry:false
}

export const pendingApprovals={
  queryKey:['approvals','rail'],
  queryFn:async()=>(await rpc.call<{approvals:Approval[]}>('approval.list',{status:'pending',limit:500})).approvals,
  refetchInterval:15000,
  retry:false
}
