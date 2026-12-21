// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ApprovalWindow from './ApprovalWindow'
import { rpc } from './rpc'

const approvals=['first','second'].map(id=>({id,tool_name:'computer_click',reason:id,
  available_scopes:['once','global'],arguments:{app:'工作台'}}))
afterEach(()=>{cleanup();vi.restoreAllMocks()})

it('UI-045/047/048 切换审批重置范围，重复点击只提交一次',async()=>{
  vi.spyOn(rpc,'connect').mockImplementation(()=>{})
  const call=vi.spyOn(rpc,'call').mockResolvedValue({approvals})
  render(<ApprovalWindow/>)
  const scope=await screen.findByLabelText('允许范围') as HTMLSelectElement
  fireEvent.change(scope,{target:{value:'global'}})
  const allow=screen.getByText('允许')
  fireEvent.click(allow)
  fireEvent.click(allow)
  await screen.findByText('second')
  expect(scope.value).toBe('once')
  expect(call.mock.calls.filter(([m])=>m==='approval.approve')).toHaveLength(1)
  fireEvent.click(screen.getByText('拒绝'))
  await screen.findByText('没有待处理的电脑操作')
  expect(call).toHaveBeenCalledWith('approval.deny',{approval_id:'second',scope:'once'})
})

it('UI-043 审批查询失败可重试，提交失败保留待确认操作',async()=>{
  vi.spyOn(rpc,'connect').mockImplementation(()=>{})
  vi.spyOn(rpc,'call').mockRejectedValueOnce(Error('离线')).mockResolvedValueOnce({approvals})
    .mockRejectedValueOnce(Error('未确认'))
  render(<ApprovalWindow/>)
  fireEvent.click(await screen.findByText('重试'))
  fireEvent.click(await screen.findByText('允许'))
  await waitFor(()=>expect(screen.getByRole('alert').textContent).toContain('未确认'))
  expect(screen.getByText('first')).toBeTruthy()
})
