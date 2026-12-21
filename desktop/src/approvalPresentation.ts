import type { Approval, PermissionScope } from './types'

const toolLabels: Record<string, string> = {
  computer_click: '点击界面元素',
  computer_type: '向应用输入文字',
  computer_key: '发送键盘按键',
  computer_open_app: '打开应用',
  computer_focus_window: '切换窗口',
  write_file: '写入工作区文件',
  shell_execute: '运行命令',
}

const scopeLabels: Record<PermissionScope, string> = {
  once: '仅本次',
  run: '本次运行',
  conversation: '当前会话',
  global: '始终允许',
}

// 将工具名和目标整理成人能直接核对的审批标题。
export function approvalTitle(approval: Pick<Approval, 'tool_name'|'arguments'>): string {
  const base = toolLabels[approval.tool_name] || approval.tool_name.replaceAll('_', ' ')
  const target = approval.arguments.path || approval.arguments.app || approval.arguments.host || approval.arguments.url_origin
  return target ? `${base}：${String(target)}` : base
}

export function approvalFacts(argumentsValue: Record<string, unknown>): Array<[string, string]> {
  const friendly: Record<string, string> = { path:'路径', app:'应用', host:'主机', method:'方式', text:'输入内容', key:'按键', url:'网址', url_origin:'来源', server_name:'服务' }
  return Object.entries(argumentsValue)
    .filter(([,value]) => ['string','number','boolean'].includes(typeof value))
    .slice(0, 8)
    .map(([key,value]) => [friendly[key] || key, key === 'text' ? redactText(String(value)) : String(value)])
}

export function permissionScopeLabel(scope: PermissionScope): string {
  return scopeLabels[scope]
}

function redactText(value: string): string {
  if (value.length <= 80) return value
  return `${value.slice(0, 77)}…`
}

export function belongsToChat(
  approval: Pick<Approval, 'conversation_id' | 'run_id'>,
  conversationId: string,
  runIds: Set<string>,
) {
  if (!conversationId) return false
  if (approval.conversation_id) return approval.conversation_id === conversationId
  return !!approval.run_id && runIds.has(approval.run_id)
}

export function approvalImpact(tool:string) {
  if (/delete|remove|trash/.test(tool)) return '将删除目标内容，可能无法恢复。'
  if (/publish|send|post/.test(tool)) return '内容可能发送给其他人或公开发布，请核对接收对象。'
  if (/write|edit|replace/.test(tool)) return '将写入或修改目标内容，已有数据可能被覆盖。'
  if (tool==='shell_execute') return '将执行命令，可能更改文件或系统状态。'
  if (tool.startsWith('computer_')) return '将直接操作当前桌面，请核对目标应用与操作内容。'
  return '请核对操作参数。无法确认影响时请选择拒绝。'
}
