import { Select } from './Select'
import { AccessSettings } from './Privacy'
import { LocalPreferences } from './LocalPreferences'
import { lazy, Suspense, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { AlertTriangle, Brain, Cpu, Settings, ShieldCheck, Plus, RefreshCw, RotateCcw, Trash2 } from 'lucide-react'
import { rpc } from './rpc'
import { useConfirmAction } from './ConfirmDialog'

const KnowledgeGovernance=lazy(()=>import('./KnowledgeGovernance'))

function Status({ value }: { value: string }) {
  const labels: Record<string, string> = {
    active: '进行中', available: '可用', disabled: '已停用', enabled: '已启用',
    failed: '失败', pending: '待处理', ready: '待审核', restart_required: '需重启',
    running: '运行中', unavailable: '不可用', observing: '观察中',
    candidate: '待审核', approved: '已审核', promoted: '已安装',
    quarantined: '已隔离', superseded: '已替代',
  }
  return <span className={`status ${value}`}>{labels[value] || value}</span>
}

// 设置页读取模型配置与扩展状态；API Key 输入框始终使用空白草稿。
function PreferencesView() {
  const sections=['偏好与授权','模型与服务','扩展与知识'] as const
  const [section,setSection]=useState<typeof sections[number]>('偏好与授权')
  const [library,setLibrary]=useState<'extensions'|'knowledge'>('extensions')
  const [visitedKnowledge,setVisitedKnowledge]=useState(false)
  const [theme,setTheme]=useState(()=>localStorage.getItem('timoa-theme')||'system')
  const appearance=useMutation({
    mutationFn:async (value:string)=>{
      await window.koreNext!.setTheme(value)
      localStorage.setItem('timoa-theme',value)
      setTheme(value)
    },
  })
  const info = useQuery({ queryKey: ['system'], queryFn: () => rpc.call<any>('system.info') })
  const settings = useQuery({ queryKey: ['model-settings'], queryFn: () => rpc.call<any>('model_settings.get') })
  const extensions = useQuery({ queryKey: ['extensions'], queryFn: () => rpc.call<any>('extension.list') })
  const [selected,setSelected]=useState('')
  const provider=selected||settings.data?.default_provider||settings.data?.providers?.[0]?.provider
  const current=settings.data?.providers?.find((item:any)=>item.provider===provider)
  // 分服务商保留内存草稿，后台刷新不覆盖输入，密钥不写入本地存储。
  const [drafts,setDrafts]=useState<Record<string,Record<string,string>>>({})
  const draft={...current,api_key:'',...drafts[provider]}
  const [overrides,setOverrides]=useState<Record<string,any>>({})
  const roles={...settings.data,...overrides}
  const changeDraft=(field:string,value:string)=>{
    if(field!=='model') test.reset()
    save.reset()
    setDrafts(previous=>({...previous,[provider]:{...previous[provider],[field]:value}}))
  }

  const input = () => ({ provider, model: draft.model, base_url: draft.base_url || null, api_style: draft.api_style, api_key: draft.api_key || undefined })
  const save = useMutation({
    mutationFn: () => rpc.call('model_settings.update', {
      default_provider: provider,
      providers: settings.data.providers.map((p: any) => p.provider === provider ? input() : ({ provider: p.provider, model: p.model, base_url: p.base_url, api_style: p.api_style })),
      reflection: roles.reflection, maintenance: roles.maintenance, summary: roles.summary, skill_learning: roles.skill_learning,
    }),
    onSuccess: async () => {
      await settings.refetch()
      setDrafts(previous=>{
        const next={...previous}
        delete next[provider]
        return next
      })
      setOverrides({})
    },
  })
  const test = useMutation({ mutationFn: () => rpc.call<{
    success:boolean; model?:string; models?:string[]; error?:string
  }>('model_settings.test', input()) })
  const models=test.data?.models ?? []
  const tested=!!test.data?.model && test.data.model===draft.model
  const [manual,setManual]=useState(false)
  const restart = useMutation({ mutationFn: () => rpc.call('system.restart', {}), onSuccess: () => { settings.refetch(); extensions.refetch() } })

  const body=useRef<HTMLDivElement>(null)
  const icons=[ShieldCheck,Cpu,Brain]
  return <section className="page settings-page">
    <header className="page-head">
      <div><h1>设置</h1><p>管理本机偏好、模型服务与扩展能力。</p></div>
      {window.koreNext&&<label className="theme-choice">外观
        <Select value={theme} disabled={appearance.isPending} onChange={event=>appearance.mutate(event.target.value)}>
          <option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option>
        </Select>
      </label>}
    </header>
    <nav className="settings-nav" aria-label="设置分类">
      {sections.map((name,index)=>{
        const Icon=icons[index]
        return <button key={name} aria-pressed={section===name} onClick={()=>{setSection(name);if(body.current)body.current.scrollTop=0}}>
          <Icon size={16}/>{name}
        </button>
      })}
    </nav>
    <div className="page-body preferences" ref={body}>
      {appearance.isError&&<p role="alert">切换外观失败，请重试。</p>}
      <div hidden={section!=='偏好与授权'}>
        <LocalPreferences/>
        {window.koreNext?.desktop&&<AccessSettings/>}
      </div>
      <div hidden={section!=='模型与服务'}>
      {settings.isPending&&<p role="status">正在读取模型配置…</p>}
      {settings.isError&&<button onClick={()=>settings.refetch()}>模型加载失败，重试</button>}
      {settings.isSuccess&&!current&&<p role="status">没有可配置的模型服务，请检查服务配置。<button onClick={()=>settings.refetch()}>重新读取</button></p>}
      {current&&<section className="settings-section model-panel">
        <div className="section-heading"><h2><Cpu size={18}/>主模型</h2>
          <span className="settings-badge">当前使用 · {settings.data.active_model||'未配置'}</span>
        </div>
        <fieldset disabled={save.isPending}>
        <div className="provider-tabs">{settings.data?.providers.map((p: any) => <button className={provider === p.provider ? 'active' : ''} key={p.provider} aria-pressed={provider===p.provider} onClick={() => {
          if(provider!==p.provider){setSelected(p.provider);test.reset();save.reset()}
        }}>{p.label||p.provider}{drafts[p.provider]&&<span aria-label="未保存"> •</span>}</button>)}</div>
        {current && <div className="form-grid">
          <div style={{minWidth:0}}>
            {models.length>0 && !manual ? <label>模型
              <Select value={draft.model || ''} onChange={e=>{
                if(e.target.selectedOptions[0].dataset.manual) setManual(true)
                else changeDraft('model',e.target.value)
              }}>
                {!models.includes(draft.model) && <option disabled value={draft.model || ''}>{draft.model || '请选择模型'}</option>}
                {models.map(id=><option key={id} value={id}>{id}</option>)}
                <option data-manual="true" value=" ">手动输入…</option>
              </Select>
            </label> : <>
              <label>模型<input placeholder="输入模型名称，或测试连接后选择" value={draft.model || ''} onChange={e=>changeDraft('model',e.target.value)}/></label>
              {models.length>0 && <button onClick={()=>setManual(false)}>从列表选择</button>}
            </>}
          </div>
          <label>Base URL<input value={draft.base_url || ''} onChange={e => changeDraft('base_url',e.target.value)}/></label>
          <label>API 风格<Select value={draft.api_style || 'chat_completions'} onChange={e => changeDraft('api_style',e.target.value)}><option value="chat_completions">Chat Completions</option><option value="responses">Responses</option><option value="anthropic_messages">Anthropic Messages</option></Select></label>
          <label>API Key<input type="password" autoComplete="new-password" value={draft.api_key || ''} placeholder={current.configured ? '已配置（留空保持）' : '请输入 API Key'} onChange={e => changeDraft('api_key',e.target.value)}/></label>
          <p className="field-note">密钥来源 · {current.key_source==='dpapi'?'Windows DPAPI':current.key_source==='keychain'?'macOS Keychain':current.key_source==='environment'?'环境变量':'未配置'}</p>
        </div>}
        <details className="role-settings">
          <summary>后台模型角色</summary>
          {Object.entries({
            reflection:'运行后反思',maintenance:'记忆维护',summary:'上下文摘要',skill_learning:'技能学习',
          }).map(([role,title])=>{
            const value=roles[role]||{}
            const active=settings.data.active_roles?.[role]
            const update=(change:Record<string,string|boolean>)=>{
              save.reset()
              setOverrides({...overrides,[role]:{...value,...change}})
            }
            return <div className="role-row" key={role} role="group" aria-label={title}>
              <span><strong>{title}</strong><small>实际使用 · {active?.provider||'—'} / {active?.model||'—'}</small></span>
              <label><input type="checkbox" checked={value.enabled??true} onChange={e=>update({enabled:e.target.checked})}/>启用</label>
              <label><input type="checkbox" checked={value.inherit_main??true} onChange={e=>update({inherit_main:e.target.checked})}/>继承主模型</label>
              {value.inherit_main===false&&<div className="role-override">
                <Select aria-label={title+'服务商'} value={value.provider||provider} onChange={e=>update({provider:e.target.value})}>
                  {settings.data.providers.map((item:any)=><option key={item.provider} value={item.provider}>{item.label}</option>)}
                </Select>
                <input aria-label={title+'模型'} placeholder="模型名" value={value.model||''} onChange={e=>update({model:e.target.value})}/>
              </div>}
            </div>
          })}
        </details>
        {(drafts[provider]||Object.keys(overrides).length>0)&&<p className="draft-note">有未保存的修改。保存将更新当前服务商和后台角色，离开设置会丢弃草稿。</p>}
        <div className="settings-save">
          <div role="status">
            {test.data && !test.data.error && <>
              {tested && <Status value={test.data.success?'available':'failed'}/>}
              {models.length>0
                ? <span>已获取 {models.length} 个模型{!tested?(draft.model?'，当前模型尚未测试':'，请选择模型后测试连接'):!test.data.success?'，当前模型调用失败，请换一个重试':''}</span>
                : <span className={test.data.success?'muted':'form-error'}>{test.data.success?'未获取到模型列表，可手动输入':'请检查 Base URL、API Key 和模型名称'}</span>}
            </>}
            {save.isSuccess&&<span>已保存并设为默认</span>}
            {test.data?.error&&<p className="form-error">{test.data.error}</p>}
            {(test.error||save.error)&&<p className="form-error">{String(test.error||save.error)}</p>}
          </div>
          <button disabled={test.isPending} onClick={()=>{setManual(false);test.mutate()}}><RefreshCw size={14}/>{test.isPending?'测试中…':'测试连接'}</button>
          <button className="primary" disabled={test.isPending||!draft.model?.trim()} onClick={()=>save.mutate()}>{save.isPending?'保存中…':'保存并设为默认'}</button>
        </div>
        </fieldset>
      </section>}
      <section className="settings-section"><div className="section-heading"><h2><Settings size={18}/>服务诊断</h2>{settings.data?.restart_required&&<Status value="restart_required"/>}</div>
      {info.isError?<button onClick={()=>info.refetch()}>诊断加载失败，重试</button>:info.isPending?<p>正在读取服务信息…</p>:<dl>
        <dt>版本</dt><dd>{info.data?.version}</dd><dt>数据库</dt><dd className="mono">{info.data?.database}</dd>
        <dt>工作区</dt><dd className="mono">{info.data?.workspace}</dd><dt>RPC 方法</dt><dd>{info.data?.rpc_methods?.length || 0}</dd>
        <dt>工作区沙箱</dt><dd>{info.data?.execution_capabilities?.workspace_sandbox==='unavailable'?'不可用：Shell 与默认 MCP 将拒绝启动':info.data?.execution_capabilities?.workspace_sandbox||'未知'}</dd>
      </dl>}{info.data?.legacy_permission_rules_needing_review>0&&<p className="field-note">有 {info.data.legacy_permission_rules_needing_review} 条旧授权规则已停用。再次执行相应操作时需要重新审批。</p>}{settings.data?.restart_required&&<div className="restart-panel"><p>扩展配置已改变，需要重启 Host 内部服务才能生效。</p><button disabled={!settings.data?.can_restart||restart.isPending} onClick={()=>restart.mutate()}><RotateCcw size={14}/>{restart.isPending?'重启中':'安全重启服务'}</button>{!settings.data?.can_restart&&<small>有运行中的任务，完成或中断后才能重启。</small>}</div>}{restart.error&&<p className="form-error">{String(restart.error)}</p>}</section>
      </div>
      <div hidden={section!=='扩展与知识'}>
        <nav className="view-options" aria-label="扩展与知识分类">
          <button aria-pressed={library==='extensions'} onClick={()=>setLibrary('extensions')}>扩展管理</button>
          <button aria-pressed={library==='knowledge'} onClick={()=>{setVisitedKnowledge(true);setLibrary('knowledge')}}>知识审核与实验</button>
        </nav>
        {extensions.isError&&<button onClick={()=>extensions.refetch()}>扩展加载失败，重试</button>}
        {extensions.isPending&&<p role="status">正在读取扩展…</p>}
        <div hidden={library!=='extensions'}><ExtensionManager data={extensions.data} refresh={()=>{extensions.refetch();settings.refetch()}}/></div>
        {visitedKnowledge&&<div hidden={library!=='knowledge'}>
          <Suspense fallback={<p role="status">正在加载知识审核…</p>}>
            <KnowledgeGovernance skills={extensions.data?.skill_candidates || []}
              installedSkills={extensions.data?.skills || []} refreshSkills={()=>extensions.refetch()}/>
          </Suspense>
        </div>}
    </div></div>
  </section>
}

function ExtensionManager({ data, refresh }: { data: any; refresh(): unknown }) {
  const confirmAction = useConfirmAction()
  const [skill, setSkill] = useState({ name: '', description: '', instructions: '', scope: 'project' })
  const [mcp, setMcp] = useState({ name: '', command: '', args: '', cwd: '', env: '', permission: 'human_approval', filesystem: 'workspace', network: 'denied', readable_roots: '', writable_roots: '', allowed_domains: '' })
  const [source, setSource] = useState('')
  const [importPlan, setImportPlan] = useState<any>(null)
  const install = useMutation({ mutationFn: () => rpc.call('skill.install', skill), onSuccess: () => { setSkill({ ...skill, name: '', description: '', instructions: '' }); refresh() } })
  const toggle = useMutation({ mutationFn: ({ item, enabled }: any) => rpc.call('skill.set_enabled', { name: item.name, scope: item.scope, enabled }), onSuccess: refresh })
  const deleteSkill = useMutation({ mutationFn: (item: any) => rpc.call('skill.delete', { name: item.name, scope: item.scope, enabled: item.enabled }), onSuccess: refresh })
  const invalidEnv=mcp.env.split(/\r?\n/).some(line=>line.trim()&&!/^[^=\s][^=]*=/.test(line.trim()))
  const env=Object.fromEntries(mcp.env.split(/\r?\n/).flatMap(line=>{
    const separator=line.indexOf('=')
    const key=line.slice(0,separator).trim()
    return separator>0&&key?[[key,line.slice(separator+1).trim()]]:[]
  }))
  const roots=(value:string)=>value.split(/\r?\n|,/).map(item=>item.trim()).filter(Boolean)
  const mcpPayload={ name:mcp.name,command:mcp.command,args:mcp.args.split(/\s+/).filter(Boolean),cwd:mcp.cwd||null,env,enabled:true,permission:mcp.permission,sandbox:{filesystem:mcp.filesystem,network:mcp.network,readable_roots:roots(mcp.readable_roots),writable_roots:roots(mcp.writable_roots),allowed_domains:roots(mcp.allowed_domains)} }
  const addMcp = useMutation({ mutationFn: () => rpc.call('mcp.add', mcpPayload), onSuccess: () => { setMcp({ ...mcp, name: '', command: '', args: '', cwd: '', env: '' }); refresh() } })
  const toggleMcp = useMutation({ mutationFn: ({name,enabled}:{name:string;enabled:boolean}) => rpc.call('mcp.set_enabled', { name, enabled }), onSuccess: refresh })
  const deleteMcp = useMutation({ mutationFn: (name: string) => rpc.call('mcp.delete', { name }), onSuccess: refresh })
  const previewExtension = useMutation({ mutationFn: () => rpc.call<any>('extension.import.preview', { input: source, skill_scope: 'project', mcp_permission: 'human_approval' }), onSuccess: result=>setImportPlan(result.plan) })
  const importExtension = useMutation({ mutationFn: () => rpc.call('extension.import.apply', { input: source, skill_scope: 'project', mcp_permission: 'human_approval', fingerprint: importPlan.fingerprint, confirmed: true }), onSuccess: () => { setSource(''); setImportPlan(null); refresh() } })
  return <>
    <section className="settings-section">
    <h2><Plus size={17}/>导入扩展</h2>
    <p className="field-note">先预览变更，确认后才会安装到当前项目。</p>
    <div className="import-row"><input aria-label="扩展来源" disabled={previewExtension.isPending||importExtension.isPending} value={source} onChange={e => {setSource(e.target.value);setImportPlan(null)}} placeholder="扩展路径、GitHub URL 或 mcpServers JSON"/><button disabled={!source||previewExtension.isPending||importExtension.isPending} onClick={() => previewExtension.mutate()}><Plus size={14}/>预览导入</button></div>
    {importPlan&&<div className="import-plan"><strong>将执行 {importPlan.actions?.length||0} 项变更</strong><ul>{importPlan.actions?.map((action:string)=><li key={action}>{action}</li>)}</ul>{importPlan.warnings?.map((warning:string)=><p key={warning}>{warning}</p>)}<div className="row-actions"><button disabled={importExtension.isPending} onClick={()=>setImportPlan(null)}>取消</button><button className="primary" disabled={importExtension.isPending} onClick={()=>importExtension.mutate()}>确认并导入</button></div></div>}
    {(previewExtension.error||importExtension.error)&&<p className="form-error">{String(previewExtension.error||importExtension.error)}</p>}
    {data?.skill_diagnostics?.length>0&&<div className="diagnostic-list"><AlertTriangle size={17}/><div><strong>Skill 诊断</strong>{data.skill_diagnostics.map((item:any)=><p key={`${item.scope}:${item.name}`}>{item.name}：{item.error}</p>)}</div></div>}
    </section>
    <div className="extension-columns">
    <section className="settings-section"><h2>Skills <span className="settings-badge">{data?.skills?.length??'—'}</span></h2>
      {data?.skills?.length===0&&<p className="field-note">尚未安装 Skill，可在下方添加项目技能。</p>}
      {data?.skills?.map((s: any) => <div className="extension-row" key={`${s.scope}:${s.name}`}><div><strong>{s.name}</strong><small>{s.description}</small></div><div className="row-actions"><button disabled={toggle.isPending||deleteSkill.isPending} onClick={() => toggle.mutate({ item: s, enabled: !s.enabled })}>{s.enabled ? '停用' : '启用'}</button><button className="danger" disabled={toggle.isPending||deleteSkill.isPending} aria-label={`删除 Skill ${s.name}`} onClick={() => {void confirmAction({title:`删除 Skill “${s.name}”？`,message:'这项 Skill 将从当前作用域移除，后续运行无法使用。',confirmLabel:'删除 Skill',destructive:true}).then(yes=>{if(yes)deleteSkill.mutate(s)})}}><Trash2 size={13}/></button></div></div>)}
      <details className="add-extension"><summary>新建项目 Skill</summary>
      <div className="mini-form">
        <label>Skill 名称<input placeholder="Skill 名称" value={skill.name} onChange={e => setSkill({ ...skill, name: e.target.value })}/></label>
        <label>说明<input placeholder="说明" value={skill.description} onChange={e => setSkill({ ...skill, description: e.target.value })}/></label>
        <label>Skill 指令<textarea placeholder="Skill 指令" value={skill.instructions} onChange={e => setSkill({ ...skill, instructions: e.target.value })}/></label><button className="primary" disabled={install.isPending||!skill.name||!skill.instructions} onClick={() => install.mutate()}>安装 Skill</button></div>
      </details>
      {(install.error||toggle.error||deleteSkill.error)&&<p role="alert">{String(install.error||toggle.error||deleteSkill.error)}</p>}
    </section>
    <section className="settings-section"><h2>MCP 服务 <span className="settings-badge">{data?.mcp?.servers?.length??0}</span></h2>
      {data&&!data.mcp?.servers?.length&&<p className="field-note">暂无 MCP 服务。添加后可为工具设置访问权限。</p>}
      {data?.mcp?.servers?.map((s: any) => <div className="extension-row" key={s.name}><div><strong>{s.name}</strong><small>{s.command} {s.args?.join(' ')} · {s.sandbox_backend}</small>{s.error&&<small className="form-error">{s.error}</small>}<small>{s.tool_names?.length||0} 个工具 · 重启 {s.restart_count||0} 次</small></div><div className="row-actions"><Status value={s.state}/><button disabled={toggleMcp.isPending||deleteMcp.isPending} onClick={()=>toggleMcp.mutate({name:s.name,enabled:!s.enabled})}>{s.enabled?'停用':'启用'}</button><button className="danger" disabled={toggleMcp.isPending||deleteMcp.isPending} aria-label={`删除 MCP ${s.name}`} onClick={() => {void confirmAction({title:`删除 MCP Server “${s.name}”？`,message:'服务器配置将被删除，之后的运行无法调用它提供的工具。',confirmLabel:'删除 Server',destructive:true}).then(yes=>{if(yes)deleteMcp.mutate(s.name)})}}><Trash2 size={13}/></button></div></div>)}
      <details className="add-extension"><summary>新建 MCP 服务</summary>
      <div className="mini-form">
        <label>服务名称<input placeholder="Server 名称" value={mcp.name} onChange={e => setMcp({ ...mcp, name: e.target.value })}/></label>
        <label>命令<input placeholder="命令" value={mcp.command} onChange={e => setMcp({ ...mcp, command: e.target.value })}/></label>
        <label>参数<input placeholder="参数（空格分隔）" value={mcp.args} onChange={e => setMcp({ ...mcp, args: e.target.value })}/></label>
        <label>工作目录<input placeholder="工作目录（可选）" value={mcp.cwd} onChange={e=>setMcp({...mcp,cwd:e.target.value})}/></label>
        <label>环境变量<textarea placeholder="环境变量，每行 NAME=value" value={mcp.env} onChange={e=>setMcp({...mcp,env:e.target.value})}/></label>
        {invalidEnv&&<p role="alert">环境变量每行填写一组 NAME=value，请检查缺少名称或等号的行。</p>}
        <div className="mcp-options"><label>权限<Select value={mcp.permission} onChange={e => setMcp({ ...mcp, permission: e.target.value })}><option value="human_approval">每次审批</option><option value="allowed">允许</option><option value="forbidden">禁止</option></Select></label><label>文件系统<Select value={mcp.filesystem} onChange={e=>setMcp({...mcp,filesystem:e.target.value})}><option value="workspace">仅工作区</option><option value="readonly">只读</option><option value="host">主机</option></Select></label><label>网络<Select value={mcp.network} onChange={e=>setMcp({...mcp,network:e.target.value})}><option value="denied">禁止</option><option value="allowed_domains">仅允许域名</option><option value="allowed">允许</option></Select></label></div>
        <label>可读目录<textarea placeholder="可读目录（逗号或换行分隔）" value={mcp.readable_roots} onChange={e=>setMcp({...mcp,readable_roots:e.target.value})}/></label>
        <label>可写目录<textarea placeholder="可写目录（逗号或换行分隔）" value={mcp.writable_roots} onChange={e=>setMcp({...mcp,writable_roots:e.target.value})}/></label>
        <label>允许域名<textarea placeholder="允许域名（逗号或换行分隔）" value={mcp.allowed_domains} onChange={e=>setMcp({...mcp,allowed_domains:e.target.value})}/></label><details className="json-preview"><summary>配置预览</summary><pre>{JSON.stringify({...mcpPayload,env:Object.fromEntries(Object.keys(env).map(key=>[key,'••••']))},null,2)}</pre></details><button className="primary" disabled={addMcp.isPending||invalidEnv||!mcp.name.trim()||!mcp.command.trim()} onClick={() => addMcp.mutate()}>添加 MCP</button></div>
      </details>
      {(addMcp.error||toggleMcp.error||deleteMcp.error)&&<p role="alert">{String(addMcp.error||toggleMcp.error||deleteMcp.error)}</p>}
    </section>
    </div>
  </>
}

export default PreferencesView
