import type { Approval, PermissionScope } from './types'

const toolLabels: Record<string, string> = {
  core_memory_update: '添加候选记忆',
  core_memory_remove: '移除核心记忆',
  memory_read: '读取记忆', memory_create: '新建记忆',
  memory_update: '修改记忆', memory_archive: '归档记忆',
  automation_create: '创建自动化任务', automation_list: '查看自动化任务列表',
  automation_get: '查看自动化任务', automation_pause: '暂停自动化任务',
  automation_resume: '恢复自动化任务', automation_cancel: '取消自动化任务',
  task_create: '创建任务', task_update: '更新任务', task_get: '查看任务', task_list: '查看任务列表',
  session_search: '搜索会话', get_current_time: '获取当前时间',
  wiki_search: '搜索知识库', wiki_read: '读取知识条目', wiki_propose: '提交知识建议',
  skill_read: '读取技能', skill_resource_read: '读取技能资源',
  evidence_search: '搜索依据', evidence_read: '读取依据',
  read_file: '读取文件', web_search: '搜索网页', web_fetch: '读取网页',
  computer_observe: '查看桌面', computer_scroll: '滚动页面', computer_drag: '拖动界面元素',
  memory_list: '查看记忆',
  list_files: '查看文件列表',
  tool_catalog: '查找可用工具',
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

export function toolLabel(name:string) {
  return Object.hasOwn(toolLabels,name) ? toolLabels[name] : name
}

// 将工具名和目标整理成人能直接核对的审批标题。
export function approvalTitle(approval: Pick<Approval, 'tool_name'|'arguments'>): string {
  const base = toolLabel(approval.tool_name)
  const target = approval.arguments.path || approval.arguments.app || approval.arguments.host || approval.arguments.url_origin
  return target ? `${base}：${String(target)}` : base
}

// 仅处理系统生成的原因，避免改写用户文本、命令和文件名。
export function approvalReason({tool_name,reason}:Pick<Approval,'tool_name'|'reason'>) {
  if (reason===`执行持久化操作 ${tool_name}` || reason===`执行电脑操作 ${tool_name}`) return ''
  return reason
}

const fields:Record<string,string> = {
  path:'路径', app:'应用', host:'主机', method:'方式', text:'输入内容', key:'按键', value:'内容',
  url:'网址', url_origin:'来源', server_name:'服务', command:'命令', content:'内容',
  title:'标题', summary:'摘要', reason:'原因', mode:'模式', timezone:'时区', schedule:'执行时间',
  memory_id:'记忆编号', automation_id:'任务编号', button:'鼠标按键', x:'横坐标', y:'纵坐标',
}

export function approvalFacts(args:Record<string,unknown>, toolName=String(args.tool_name||'')): Array<[string,string]> {
  const memory=toolName==='core_memory_update'||toolName==='core_memory_remove'
  const facts:Array<[string,string]>=[]
  for(const [key,value] of Object.entries(args)){
    if(key==='tool_name'&&value===toolName)continue
    if(!['string','number','boolean'].includes(typeof value))continue
    if(memory&&key==='key'){
      facts.push(['记忆项',['preferred_name','user_preferred_name'].includes(String(value))?'偏好称呼':String(value)])
    }else if(memory&&key==='value'){
      facts.push(['记忆内容',String(value)])
    }else{
      facts.push([Object.hasOwn(fields,key)?fields[key]:key,key==='text'?redactText(String(value)):String(value)])
    }
  }
  return facts.slice(0,8)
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
  if (tool==='core_memory_update'||tool==='memory_create') return '选择「允许」只保存候选，审核通过后才会用于后续任务。'
  if (tool==='core_memory_remove') return '将从核心记忆中移除此项，请核对记忆项。'
  if (tool.startsWith('automation_')) return '此操作会改变自动化任务的执行安排。'
  if (tool.startsWith('memory_')) return '此操作会更改保存的记忆，可能影响以后的对话。'
  if (/delete|remove|trash/.test(tool)) return '将删除目标内容，可能无法恢复。'
  if (/publish|send|post/.test(tool)) return '内容可能发送给其他人或公开发布，请核对接收对象。'
  if (/write|edit|replace/.test(tool)) return '将写入或修改目标内容，已有数据可能被覆盖。'
  if (tool==='shell_execute') return '将执行命令，可能更改文件或系统状态。'
  if (tool.startsWith('computer_')) return '将直接操作当前桌面，请核对目标应用与操作内容。'
  return '请核对操作参数。无法确认影响时请选择拒绝。'
}
