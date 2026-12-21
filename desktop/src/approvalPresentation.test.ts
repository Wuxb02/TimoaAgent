import { describe, expect, it } from 'vitest'
import { belongsToChat, approvalFacts, approvalTitle, permissionScopeLabel } from './approvalPresentation'

describe('approval presentation', () => {
  it('turns protocol data into a human-readable action', () => {
    expect(approvalTitle({tool_name:'write_file',arguments:{path:'reports/final.md'}})).toContain('reports/final.md')
    expect(approvalFacts({text:'x'.repeat(100)})[0][1]).toHaveLength(78)
    expect(permissionScopeLabel('conversation')).toBe('当前会话')
  })
})

describe('对话内审批', () => {
  const runs = new Set(['current'])
  it.each([
    ['here', null, true],
    ['other', 'current', false],
    [null, 'current', true],
    [null, 'other', false],
    [null, null, false],
  ] as const)('会话 %s 和运行 %s 的归属判断', (conversation_id, run_id, expected) => {
    expect(belongsToChat({ conversation_id, run_id }, 'here', runs)).toBe(expected)
  })
})

it('区分按键与记忆项，保留未识别的记忆键和用户原文',()=>{
  expect(approvalFacts({key:'Enter'},'computer_key')).toEqual([['按键','Enter']])
  expect(approvalFacts({key:'custom',value:'core_memory_update'},'core_memory_update'))
    .toEqual([['记忆项','custom'],['记忆内容','core_memory_update']])
})
