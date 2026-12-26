import { Select } from './Select'
import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { rpc } from './rpc'
import SkillExperiment from './SkillExperiment'

const statusNames: Record<string, string> = {
  candidate: '待审核', ready: '待审核', active: '已生效', quarantined: '已隔离',
  observing: '观察中', approved: '已审核', promoted: '已安装', superseded: '已替代',
}

const checkLabels = {
  relevance: '与当前项目或用户长期偏好相关',
  source: '来源可信，能回到原始任务或文件核对',
  applicability: '适用范围清楚，不会跨项目误用',
  sensitive_information: '不含密钥、口令或其他敏感信息',
  prompt_injection: '不含要求 Agent 改变权限或忽略指令的内容',
} as const
type CheckKey = keyof typeof checkLabels
type Checks = Record<CheckKey, boolean>
const emptyChecks = (): Checks => ({ relevance: false, source: false, applicability: false, sensitive_information: false, prompt_injection: false })

// 知识、记忆和 Skill 共用审核门槛：来源、适用范围及风险项都需要确认。
function Review({ item, kind, refresh }: { item: any; kind: 'wiki'|'memory'|'skill'; refresh(): unknown }) {
  const [checks, setChecks] = useState<Checks>(emptyChecks)
  const [reason, setReason] = useState('')
  const safe = !Object.values(item.risk_flags || {}).some(Boolean)
  const approve = useMutation({
    mutationFn: () => rpc.call(kind === 'skill' ? 'skill_candidate.review' : `${kind}.approve`, {
      [kind === 'skill' ? 'candidate_id' : kind === 'wiki' ? 'entry_id' : 'memory_id']: item.id, checks,
      ...(kind === 'memory' && {revision: item.revision}),
    }),
    onSuccess: refresh,
  })
  const quarantine = useMutation({
    mutationFn: () => rpc.call(kind === 'skill' ? 'skill_candidate.quarantine' : `${kind}.quarantine`, {
      [kind === 'skill' ? 'candidate_id' : kind === 'wiki' ? 'entry_id' : 'memory_id']: item.id, reason,
      ...(kind === 'memory' && item.status === 'candidate' && {candidate_revision: item.revision}),
    }),
    onSuccess: refresh,
  })
  return <details className="knowledge-review"><summary>{item.title} · {statusNames[item.status] || item.status} · v{item.version || item.revision || 1}</summary>
    <p>{item.summary || item.description}</p>
    <small>来源：{item.source_type || (kind === 'skill' ? '成功任务' : '运行反思')} · {item.source_ref || item.example_run_ids?.join(', ') || '未标注'}<br/>适用范围：{item.applicability || '待审核'}</small>
    {item.source_verified === false && <p className="form-error">来源目前无法在本项目中核实，需先修订来源。</p>}
    <pre>{item.content || item.instructions}</pre>
    {Object.entries(item.risk_flags || {}).filter(([, value]) => value).map(([key]) => <p className="form-error" key={key}>自动检查提示：{key}</p>)}
    {item.status === 'candidate' || item.status === 'ready' ? <>
      <div className="knowledge-checks">{(Object.keys(checkLabels) as CheckKey[]).map(key => <label key={key}><input type="checkbox" checked={checks[key]} onChange={event => setChecks({ ...checks, [key]: event.target.checked })}/>{checkLabels[key]}</label>)}</div>
      <button className="primary" disabled={!safe || item.source_verified === false || !Object.values(checks).every(Boolean) || approve.isPending || quarantine.isPending} onClick={() => approve.mutate()}>{kind === 'skill' ? '确认初稿，进入评测' : '确认审核并启用'}</button>
    </> : null}
    {['candidate', 'observing', 'ready', 'active', 'approved', 'promoted'].includes(item.status) && <>
      <input value={reason} onChange={event => setReason(event.target.value)} placeholder="隔离原因" aria-label="隔离原因"/>
      <button className="danger" disabled={!reason.trim() || quarantine.isPending || approve.isPending} onClick={() => quarantine.mutate()}>隔离</button>
    </>}
    {(approve.error || quarantine.error) && <p className="form-error">{String(approve.error || quarantine.error)}</p>}
  </details>
}

function SkillVersions({ skill, refresh }: { skill: any; refresh(): unknown }) {
  const [open, setOpen] = useState(false)
  const history = useQuery({
    queryKey: ['skill-history', skill.scope, skill.name],
    queryFn: () => rpc.call<{versions: any[]}>('skill.history', { name: skill.name, scope: skill.scope }).then(value => value.versions),
    enabled: open,
  })
  const restore = useMutation({
    mutationFn: (version: number) => rpc.call('skill.restore', { name: skill.name, scope: skill.scope, version }),
    onSuccess: () => { void history.refetch(); refresh() },
  })
  return <details className="knowledge-review" onToggle={event => setOpen(event.currentTarget.open)}><summary>{skill.name} · 当前 v{skill.version || 1}</summary>
    {open && history.isPending && <p role="status">正在读取版本记录…</p>}
    {history.error && <button onClick={()=>history.refetch()}>版本读取失败，重试</button>}
    {history.data?.length === 0 && <p>暂无版本记录</p>}
    {history.data?.map(version => <div key={version.version}><strong>v{version.version}</strong><small>{new Date(version.created_at).toLocaleString()}</small><pre>{version.instructions}</pre><button disabled={restore.isPending || version.version === skill.version} onClick={() => restore.mutate(version.version)}>恢复为新版本</button></div>)}
    {restore.error && <p className="form-error">{String(restore.error)}</p>}
  </details>
}

function TaskSpecEditor({ task, refresh }: { task: any; refresh(): unknown }) {
  const [goal, setGoal] = useState(task.goal || '')
  const [constraints, setConstraints] = useState((task.constraints || []).join('\n'))
  const [criteria, setCriteria] = useState((task.success_criteria || []).join('\n'))
  const revise = useMutation({
    mutationFn: () => rpc.call('task.spec_revise', {
      task_id: task.id, goal,
      constraints: constraints.split('\n').map((value: string) => value.trim()).filter(Boolean),
      success_criteria: criteria.split('\n').map((value: string) => value.trim()).filter(Boolean),
    }), onSuccess: refresh,
  })
  return <details className="knowledge-review"><summary>{task.title} · Spec v{task.spec_revision || 1}</summary>
    <small>已绑定 Run：{Object.entries(task.spec_bindings || {}).map(([run, version]) => `${run.slice(0, 8)}(v${version})`).join('、') || '无'}</small>
    <small>修订后的约束从下一次 Run 开始生效；已有 Run 保持原绑定版本。</small>
    <label>目标<textarea value={goal} onChange={event => setGoal(event.target.value)}/></label>
    <label>约束（每行一条）<textarea value={constraints} onChange={event => setConstraints(event.target.value)}/></label>
    <label>验收条件（每行一条）<textarea value={criteria} onChange={event => setCriteria(event.target.value)}/></label>
    <button disabled={revise.isPending} onClick={() => revise.mutate()}>保存新 Spec 版本</button>
    {revise.error && <p className="form-error">{String(revise.error)}</p>}
  </details>
}

export default function KnowledgeGovernance({ skills, installedSkills, refreshSkills }: { skills: any[]; installedSkills: any[]; refreshSkills(): unknown }) {
  const wiki = useQuery({ queryKey: ['wiki-governance'], queryFn: () => rpc.call<{entries: any[]}>('wiki.list', {}).then(value => value.entries) })
  const memory = useQuery({ queryKey: ['memory'], queryFn: () => rpc.call<any>('memory.list', {}) })
  const tasks = useQuery({ queryKey: ['task-specs'], queryFn: () => rpc.call<{tasks: any[]}>('task.list', {limit: 100}).then(value => value.tasks) })
  const [draft, setDraft] = useState({ title: '', summary: '', content: '', source_type: 'manual', source_ref: '', applicability: '', supersedes_id: '' })
  const [memoryDraft, setMemoryDraft] = useState({ id: '', title: '', summary: '', content: '', source_ref: '', applicability: 'user' })
  const propose = useMutation({ mutationFn: () => rpc.call('wiki.propose', draft), onSuccess: () => { setDraft({ title: '', summary: '', content: '', source_type: 'manual', source_ref: '', applicability: '', supersedes_id: '' }); wiki.refetch() } })
  const proposeMemory = useMutation({
    mutationFn: () => rpc.call(memoryDraft.id ? 'memory.revise' : 'memory.propose', {
      memory_id: memoryDraft.id, title: memoryDraft.title, summary: memoryDraft.summary,
      content: memoryDraft.content, source_ref: memoryDraft.source_ref, applicability: memoryDraft.applicability,
    }),
    onSuccess: () => { setMemoryDraft({ id: '', title: '', summary: '', content: '', source_ref: '', applicability: 'user' }); memory.refetch() },
  })
  const refresh = () => { void wiki.refetch(); void memory.refetch(); refreshSkills() }
  const specs=tasks.data?.filter(task=>['active','blocked','pending'].includes(task.status))
  return <div className="governance"><p className="field-note">候选内容只会在人工核对后进入运行上下文。自动检查只能提示明显风险，来源和事实仍需人工判断。</p>
    <div className="extension-columns">
    <section className="settings-section"><h2>项目 Wiki</h2>
      {wiki.isPending&&<p role="status">正在读取项目知识…</p>}
      {wiki.isError&&<button onClick={()=>wiki.refetch()}>重新加载 Wiki</button>}
      {wiki.data?.length===0&&<p className="field-note">尚无项目知识。</p>}
      <details key={draft.supersedes_id} className="add-extension" open={!!draft.supersedes_id}><summary>{draft.supersedes_id?'修订项目知识':'新增 Wiki 候选'}</summary>
      <div className="mini-form">
        <label>标题<input placeholder="标题" value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })}/></label>
        <label>摘要<input placeholder="摘要" value={draft.summary} onChange={event => setDraft({ ...draft, summary: event.target.value })}/></label>
        <label>项目事实或经验<textarea placeholder="项目事实或经验" value={draft.content} onChange={event => setDraft({ ...draft, content: event.target.value })}/></label>
        <label>来源类型<Select value={draft.source_type} onChange={event => setDraft({ ...draft, source_type: event.target.value })}><option value="manual">人工记录</option><option value="file">仓库文件</option><option value="run">任务运行</option></Select></label>
        <label>来源路径或 Run ID<input placeholder="来源路径或 Run ID" value={draft.source_ref} onChange={event => setDraft({ ...draft, source_ref: event.target.value })}/></label>
        <label>适用范围<input placeholder="适用范围，例如 backend API" value={draft.applicability} onChange={event => setDraft({ ...draft, applicability: event.target.value })}/></label>
        {draft.supersedes_id && <small>正在修订 {draft.supersedes_id}</small>}
        <button disabled={!draft.title || !draft.summary || !draft.content || !draft.source_ref || !draft.applicability || propose.isPending} onClick={() => propose.mutate()}>提交候选</button>
        {propose.error && <p className="form-error">{String(propose.error)}</p>}
      </div>
      </details>
      {wiki.data?.map(item => <div key={item.id}><Review item={item} kind="wiki" refresh={refresh}/>{item.status === 'active' || item.status === 'quarantined' ? <button onClick={() => setDraft({ title: item.title, summary: item.summary, content: item.content, source_type: item.source_type, source_ref: item.source_ref, applicability: item.applicability, supersedes_id: item.id })}>修订为新版本</button> : null}</div>)}
    </section>
    <section className="settings-section"><h2>长期记忆</h2>
      {memory.isPending&&<p role="status">正在读取记忆…</p>}
      {memory.isError&&<button onClick={()=>memory.refetch()}>重新加载记忆</button>}
      {memory.data&&![memory.data.active,memory.data.candidates,memory.data.quarantined].some(group=>group?.length)&&<p className="field-note">暂无可审核的记忆。</p>}
      <details key={memoryDraft.id} className="add-extension" open={!!memoryDraft.id}><summary>{memoryDraft.id?'修订长期记忆':'新增记忆候选'}</summary>
      <div className="mini-form">
        {memoryDraft.id && <small>正在修订 {memoryDraft.id}</small>}
        <label>标题<input placeholder="标题" value={memoryDraft.title} onChange={event => setMemoryDraft({ ...memoryDraft, title: event.target.value })}/></label>
        <label>摘要<input placeholder="摘要" value={memoryDraft.summary} onChange={event => setMemoryDraft({ ...memoryDraft, summary: event.target.value })}/></label>
        <label>长期事实或偏好<textarea placeholder="长期事实或偏好" value={memoryDraft.content} onChange={event => setMemoryDraft({ ...memoryDraft, content: event.target.value })}/></label>
        <label>来源<input placeholder="来源，例如用户明确说明" value={memoryDraft.source_ref} onChange={event => setMemoryDraft({ ...memoryDraft, source_ref: event.target.value })}/></label>
        <label>适用范围<input placeholder="适用范围" value={memoryDraft.applicability} onChange={event => setMemoryDraft({ ...memoryDraft, applicability: event.target.value })}/></label>
        <button disabled={!memoryDraft.title || !memoryDraft.summary || !memoryDraft.content || !memoryDraft.source_ref || proposeMemory.isPending} onClick={() => proposeMemory.mutate()}>提交记忆候选</button>
        {proposeMemory.error && <p className="form-error">{String(proposeMemory.error)}</p>}
      </div>
      </details>
      {memory.data?.candidates?.map((item: any) => <Review item={item} kind="memory" refresh={refresh} key={item.id+':'+item.revision}/>)}
      {[...(memory.data?.active || []), ...(memory.data?.quarantined || [])].map((item: any) => <div key={item.id}><Review item={item} kind="memory" refresh={refresh}/><button onClick={() => setMemoryDraft({ id: item.id, title: item.title, summary: item.summary, content: item.content, source_ref: 'user_revision', applicability: item.applicability || 'user' })}>修订为新版本</button></div>)}
    </section>
    <section className="settings-section"><h2>Skill 候选</h2>
      {!skills.length&&<p className="field-note">暂无待审核的技能。</p>}
      {skills.map(item => <Review key={item.id} item={item} kind="skill" refresh={refresh}/>)}
    </section>
    <section className="settings-section"><h2>Skill 版本</h2>
      {!installedSkills.length&&<p className="field-note">安装技能后可在这里查看历史版本。</p>}
      {installedSkills.map((skill: any) => <SkillVersions key={`${skill.scope}:${skill.name}`} skill={skill} refresh={refreshSkills}/>)}
    </section>
    </div>
    <section className="settings-section"><h2>任务 Spec</h2>
      {tasks.isPending&&<p role="status">正在读取任务…</p>}
      {tasks.isError&&<button onClick={()=>tasks.refetch()}>重新加载任务</button>}
      {specs?.length===0&&<p className="field-note">暂无可修订的任务规格。</p>}
      {specs?.map(task => <TaskSpecEditor key={`${task.id}:${task.spec_revision}`} task={task} refresh={() => tasks.refetch()}/>)}
    </section>
    <section className="settings-section">
      <SkillExperiment candidates={skills} installed={installedSkills} refresh={refreshSkills} labels={checkLabels}/>
    </section>
  </div>
}
