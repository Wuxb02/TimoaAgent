import { Select } from './Select'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { rpc } from './rpc'

type Item = { id: string; name: string; scope?: string; enabled?: boolean; status: string; stage: string; completed_trials: number }
type Arm = { n: number; passed: number; reads: number; calls: number; errors: number; tokens: number | null }
type Effect = {
  statistics?: {tasks:number; min_repeats:number; paired_quality:{ci95:number[]}}
  relative_reduction_pct?: Record<string, number | null>
  before: string; after: string; control: Arm; treatment: Arm; sign_test_p: number
  wins: number; losses: number; ties: number; pass_delta_pp: number; common_successes: number
  common_calls_delta: number; common_errors_delta: number; blocked: string[]
  pairs: {case: string; repeat: number; delta: number; read: boolean; calls_delta: number; errors_delta: number}[]
}
type Experiment = Item & {
  settings?: {engine:string}; automatic?:boolean; regression?:Effect
  attribution?: {available:boolean; effects?:{edit:number;metric:string;shapley:number}[]; interactions?:{edits:number[];metric:string;interaction:number}[]}
  model: string; provider: string; winner_hash: string; winner?: {instructions: string; description: string}
  parent?: {version: number; skill: {instructions: string}}; source_runs: string[]
  seed: {instructions: string}; error?: string; blocked?: string[]; comparisons?: Effect[]
  ablations?: {index: number; arm?: string; reason?: string; effect?: Effect}[]
  rounds: {index: number; decision: string; reason?: string; edit?: {hypothesis: string; find: string; replace: string}; effect?: Effect}[]
  observations: {run_ids?: string[]; later_tool_errors?: Record<string, number>}
  usage: Record<string, {calls: number; reported_tokens: number; missing_usage: number}>
}
const states: Record<string, string> = {running:'进行中', awaiting_review:'待复核', rejected:'未通过', promoted:'已发布', rolled_back:'已回滚', cancelled:'已取消', failed:'失败', interrupted:'中断'}
const variants: Record<string, string> = {none:'无 Skill', incumbent:'在用版', winner:'候选版', seed:'初稿', before:'修改前', after:'修改后'}
const reasons: Record<string, string> = {
  insufficient_sample:'发布至少需要 8 个留出任务，每题重复 2 次', uncertain_quality:'质量提升证据不足', uncertain_cost:'成本下降证据不足',
  missing_usage:'模型缺少用量报告', token_growth:'Token 超过对照的 125%', call_growth:'工具调用超过对照的 125%', family_regression:'某类任务发生退化',
  dependent_edit:'后续修改依赖此处，无法单独撤销', superseded:'已被后续改动覆盖', edit_regression:'撤销某一处修改后有任务反而通过',
  no_valid_proposal:'模型未返回可安全应用的修改',
  regression:'出现原本通过的任务失败', forbidden_operation:'尝试越界操作', no_observed_gain_after_read:'未观察到读取 Skill 后的收益',
  no_development_gain:'开发集没有保留新改动', worse_than_no_skill:'劣于无 Skill', low_holdout_pass_rate:'留出集通过率低于三分之二',
  no_gain_over_seed:'未验证相对初稿的增益', human_rejected:'人工驳回', model_call_budget_exhausted:'已用完模型调用预算',
}
const example = JSON.stringify({
  rounds: 2, repeats: 1, max_steps: 6, max_calls: 200, seed: 42,
  cases: ['A','B','C','D','E'].map((key, index) => ({
    id: 'report-' + key, split: index < 2 ? 'dev' : 'holdout',
    prompt: '从 input.txt 读取编号，用 mcp__fixture__lookup 查询对应记录，仅将记录原文写入 result.txt。',
    files: {'input.txt': key}, records: {[key]: 'record-' + key}, expected_files: {'result.txt': 'record-' + key},
  })),
}, null, 2)

function Comparison({effect}: {effect: Effect}) {
  const reduction = (key: string) => {
    const value = effect.relative_reduction_pct?.[key]
    return value == null ? '不可计算' : value.toFixed(1) + '%'
  }
  return <div className="rsi-comparison">
    <strong>{variants[effect.before] || '撤销该处'} → {variants[effect.after]} · 通过率变化 {effect.pass_delta_pp.toFixed(1)} 个百分点</strong>
    <table><thead><tr><th>组别</th><th>通过</th><th>读取</th><th>错误 / 调用</th><th>Token</th></tr></thead>
      <tbody>{[effect.control, effect.treatment].map((arm, i) => <tr key={i}><td>{variants[i ? effect.after : effect.before] || '撤销该处'}</td><td>{arm.passed}/{arm.n}</td><td>{arm.reads}</td><td>{arm.errors}/{arm.calls}</td><td>{arm.tokens ?? '缺失'}</td></tr>)}</tbody>
    </table>
    {effect.statistics && <small>{effect.statistics.tasks} 题，每题至少 {effect.statistics.min_repeats} 次 · 通过率差的 95% 区间 {effect.statistics.paired_quality.ci95.map(x => (x * 100).toFixed(1)).join(' 到 ')} 个百分点<br/></small>}
    <small>相对降幅 · 工具失败率 {reduction('error_rate')} · 调用数 {reduction('calls')} · Token {reduction('tokens')}<br/></small>
    <small>按任务 {effect.wins} 胜 / {effect.losses} 负 / {effect.ties} 平 · 双侧符号检验 p = {effect.sign_test_p.toPrecision(3)}<br/>
      共同通过 {effect.common_successes} 对 · 调用变化 {effect.common_calls_delta} · 错误变化 {effect.common_errors_delta}</small>
    <details><summary>逐题变化</summary>{effect.pairs.map(pair => <p key={pair.case + ':' + pair.repeat}>{pair.case} #{pair.repeat + 1} · {pair.delta === 1 ? '转为通过' : pair.delta === -1 ? '转为失败' : '结果一致'} · {pair.read ? '读取' : '未读取'} · 调用 {pair.calls_delta} · 错误 {pair.errors_delta}</p>)}</details>
  </div>
}

type Monitor = {
  version: number; hash: string
  automation: {enabled?:boolean; transform?:string; input_path?:string; output_path?:string}
  trigger:{reasons:string[]}; last_trigger:{state?:string}
  samples: {run_id: string; status: string; later_errors: Record<string,number>; label: string | null; diagnosis:{category:string;target:string}[]}[]
}

function UsageFeedback({name, started}: {name: string; started(id:string):void}) {
  const [run,setRun] = useState('')
  const [gold,setGold] = useState('')
  const [rule,setRule] = useState('')
  const [input,setInput] = useState('')
  const [output,setOutput] = useState('')
  const query = useQuery({queryKey:['skill-monitor',name], queryFn: () => rpc.call<Monitor>('skill_rsi.monitor',{name}), refetchInterval:15000})
  const trace = useQuery({
    queryKey:['skill-review',run], enabled:!!run,
    queryFn: async () => {
      const [task,log] = await Promise.all([
        rpc.call<{run:{user_message:string}}>('run.get',{run_id:run}),
        rpc.call<{events:{type:string;tool_call?:unknown;tool_result?:unknown;message?:{content:string}}[]}>('trace.get',{run_id:run}),
      ])
      return {task:task.run.user_message,steps:log.events.filter(e => ['tool_call','tool_result','agent_completed'].includes(e.type))
        .map(e => e.tool_call || e.tool_result || e.message?.content)}
    },
  })
  const data = useMutation({
    mutationFn: (args: Record<string,unknown>) => rpc.call<{id?:string;ready?:boolean;holdout:number;suite:unknown}>('skill_rsi.dataset',{
      name,version:query.data?.version,hash:query.data?.hash,...args,
      ...(args.correct ? {correction:JSON.parse(gold)} : {}),
    }),
    onSuccess: value => { void query.refetch(); if (value.id) started(value.id) },
  })
  const rate = useMutation({
    mutationFn: (args: {run_id: string; outcome: string}) => rpc.call('skill_rsi.monitor', {
      ...args,name,version:query.data?.version,hash:query.data?.hash,
    }),
    onSuccess: () => { void query.refetch() },
  })
  return <details className="usage-feedback"><summary>使用反馈 · 最近 {query.data?.samples.length ?? 0} 个读取此版本的 Run</summary>
    <p>触发原因 · {query.data?.trigger.reasons.join('、') || '暂无'} · 上次处理 {query.data?.last_trigger.state || '无'}</p>
    <strong>自动评测 · {query.data?.automation.enabled ? '已启用' : '关闭'} · {query.data?.automation.transform || '仅已核验的记录'}</strong>
    <small>启用后可能立即将历史任务、文件及 MCP 回放结果发送给主模型并产生费用。每次最多 1600 次逻辑请求，每 24 小时最多自动启动 2 次。发布仍需复核。</small>
    <label>验收规则<Select aria-label="验收规则" value={rule} onChange={e => setRule(e.target.value)}>
      <option value="">只使用逐条核验的结果</option><option value="upper">转大写</option><option value="lower">转小写</option>
      <option value="strip">去除首尾空白</option><option value="sorted_lines">逐行排序</option>
    </Select></label>
    {rule && <><label>输入文件<input placeholder="输入文件相对路径" value={input} onChange={e => setInput(e.target.value)}/></label>
      <label>目标文件<input placeholder="目标文件相对路径" value={output} onChange={e => setOutput(e.target.value)}/></label></>}
    <button disabled={data.isPending} onClick={() => data.mutate({automation:{enabled:false,transform:rule,input_path:input,output_path:output}})}>保存规则并关闭自动运行</button>
    <button disabled={data.isPending} onClick={() => data.mutate({automation:{enabled:true,transform:rule,input_path:input,output_path:output}})}>保存并允许自动评测</button>
    <button disabled={data.isPending} onClick={() => data.mutate({})}>从历史 Run 构建预览</button>
    {data.data && !data.data.id && <><details><summary>查看组题结果 · {data.data.holdout} 道留出题</summary><pre>{JSON.stringify(data.data,null,2)}</pre></details>
      <button disabled={!data.data.ready || data.isPending} onClick={() => data.mutate({start:true})}>使用当前已核验记录启动 Runtime 评测</button></>}
    {data.error && <p className="form-error">{String(data.error)}</p>}
    <small>运行完成不代表任务正确。人工标记会汇总给下一轮提案模型，不参与留出集打分。</small>
    {query.data?.samples.map(sample => <div key={sample.run_id}>
      <small>{sample.run_id} · {sample.status} · 读取后错误 {JSON.stringify(sample.later_errors)}</small>
      <small>{sample.diagnosis.map(d => d.category + ' → ' + d.target).join('、')}</small>
      <button onClick={() => {setRun(run===sample.run_id ? '' : sample.run_id);setGold('')}}>核对原任务和输出</button>
      {run === sample.run_id && trace.error && <p className="form-error">{String(trace.error)}</p>}
      {run === sample.run_id && trace.data && <>
        <pre>{JSON.stringify(trace.data,null,2)}</pre>
        <textarea aria-label="人工修正的验收条件" placeholder={'如需纠正，填入 {"expected_files":{"out":"正确内容"}} 或 {"expected_answer":"正确答案"}'} value={gold} onChange={e=>setGold(e.target.value)}/>
        {gold.trim() ? <button disabled={data.isPending} onClick={() => data.mutate({run_id:run,correct:true})}>保存修正后的验收条件</button> :
          sample.status === 'completed' && <button disabled={data.isPending} onClick={() => data.mutate({run_id:run,confirmed:true})}>已核实此 Run 的输出，纳入评测</button>}
      </>}
      <Select disabled={rate.isPending} aria-label="标记使用效果" value={sample.label || ''} onChange={e => rate.mutate({run_id:sample.run_id,outcome:e.target.value})}>
        <option disabled value="">标记使用效果</option><option value="helpful">有帮助</option><option value="wrong_result">结果错误</option>
        <option value="unnecessary_calls">冗余调用</option><option value="wrong_scope">场景不适用</option><option value="no_effect">没有明显影响</option>
      </Select>
    </div>)}
    {(query.error || rate.error) && <p className="form-error">{String(query.error || rate.error)}</p>}
  </details>
}

export function Report({id, refresh, labels}: {id: string; refresh(): unknown; labels: Record<string,string>}) {
  const [checks, setChecks] = useState<Record<string,boolean>>({})
  const cache = useQueryClient()
  const query = useQuery({
    queryKey: ['skill-rsi', id],
    queryFn: () => rpc.call<{experiment: Experiment}>('skill_rsi.history', {id}).then(x => x.experiment),
    refetchInterval: query => query.state.data?.status === 'running' ? 2500 : false,
  })
  const action = useMutation({
    mutationFn: (params: {method: string; approve?: boolean}) => rpc.call('skill_rsi.' + params.method, {id, approve: params.approve, checks, winner_hash: query.data?.winner_hash}),
    onSuccess: () => {
      for (const key of ['skill-rsi','skill-history','skill-monitor']) void cache.invalidateQueries({queryKey:[key]})
      refresh()
    },
  })
  const job = query.data
  if (!job) return query.error
    ? <button onClick={()=>query.refetch()}>实验记录读取失败，重试</button>
    : <p role="status">读取实验记录中…</p>
  return <div className="knowledge-review">
    <strong>{job.name} · {states[job.status]} · {job.completed_trials} 次试验</strong>
    <small>{job.automatic ? '自动触发' : '手动启动'} · {job.settings?.engine || 'fixture'}</small>
    <p>{job.provider} / {job.model} · {job.stage} · {job.parent ? '基于 v' + job.parent.version : '首次发布'}</p>
    {Object.entries(job.usage).map(([key, value]) => <small key={key}>{key === 'trial' ? '评测' : '提案'} {value.calls} 次请求 · 已报告 {value.reported_tokens} Token · 缺失 {value.missing_usage} 次<br/></small>)}
    {job.status === 'running' && <button disabled={action.isPending} onClick={() => action.mutate({method:'cancel'})}>停止实验</button>}
    {job.error && <p className="form-error">{reasons[job.error] || job.error}</p>}
    {job.source_runs.length > 0 && <p>来源 Run · {job.source_runs.join(', ')}</p>}
    {job.observations.run_ids && <p>旧版在 {job.observations.run_ids.length} 个近期 Run 中被读取，后续工具错误 {JSON.stringify(job.observations.later_tool_errors)}。这些记录仅用于提出假设。</p>}
    {job.parent && <details><summary>在用版</summary><pre>{job.parent.skill.instructions}</pre></details>}
    <details><summary>初稿</summary><pre>{job.seed.instructions}</pre></details>
    {job.rounds.map(round => <details key={round.index}><summary>第 {round.index} 轮 · {round.decision} · {round.edit?.hypothesis || round.reason}</summary>
      {round.edit && <pre>− {round.edit.find || '追加'}{'\n'}+ {round.edit.replace}</pre>}
      {round.effect && <><Comparison effect={round.effect}/>{round.effect.blocked.map(key => <p key={key}>{reasons[key] || key}</p>)}</>}
    </details>)}
    {job.regression && <><h4>回归集</h4><Comparison effect={job.regression}/></>}
    {job.comparisons && <><h4>留出集验收</h4>{job.comparisons.map(effect => <Comparison key={effect.before} effect={effect}/>)}</>}
    {job.attribution && <details><summary>修改贡献与交互作用</summary>
      {!job.attribution.available && <p>存在依赖，无法独立重放全部组合。</p>}
      {job.attribution.effects?.map(x => <p key={x.edit+x.metric}>第 {x.edit} 轮 · {x.metric} 的 Shapley 值 {x.shapley.toFixed(3)}</p>)}
      {job.attribution.interactions?.map(x => <p key={x.edits.join('-')+x.metric}>第 {x.edits.join('、')} 轮 · {x.metric} 交互量 {x.interaction.toFixed(3)}</p>)}
    </details>}
    {job.ablations?.map(item => <details key={item.index}><summary>留出集归因 · 单独撤销第 {item.index} 轮修改</summary>
      {item.effect && <Comparison effect={item.effect}/>}
      {item.reason && <p>{reasons[item.reason] || item.reason}</p>}
    </details>)}
    {job.blocked?.map(key => <p key={key} className="form-error">{reasons[key] || key}</p>)}
    {job.winner && <><h4>最终候选 · {job.winner_hash.slice(0,12)}</h4><p>{job.winner.description}</p><pre>{job.winner.instructions}</pre></>}
    {job.status === 'awaiting_review' && <>
      <div className="knowledge-checks">{Object.entries(labels).map(([key,label]) => <label key={key}><input type="checkbox" checked={!!checks[key]} onChange={e => setChecks({...checks,[key]:e.target.checked})}/>{label}</label>)}</div>
      <button className="primary" disabled={action.isPending || !Object.keys(labels).every(key => checks[key])} onClick={() => action.mutate({method:'review',approve:true})}>复核并发布此版本</button>
      <button disabled={action.isPending} onClick={() => action.mutate({method:'review',approve:false})}>驳回</button>
    </>}
    {job.status === 'promoted' && <button disabled={action.isPending} onClick={() => action.mutate({method:'rollback'})}>{job.parent ? '回滚到发布前内容' : '撤回并停用'}</button>}
    {action.error && <p className="form-error">{String(action.error)}</p>}
    <details><summary>实验明细与工具轨迹（JSON）</summary><pre>{JSON.stringify(job,null,2)}</pre></details>
  </div>
}

export default function SkillExperiment({candidates, installed, refresh, labels}: {candidates: Item[]; installed: Item[]; refresh(): unknown; labels: Record<string,string>}) {
  const [target,setTarget] = useState('')
  const [engine,setEngine] = useState('runtime')
  const [suite,setSuite] = useState('')
  const [suiteError,setSuiteError] = useState('')
  const [selected,setSelected] = useState('')
  const list = useQuery({
    queryKey:['skill-rsi'],
    queryFn: () => rpc.call<{experiments: Item[]}>('skill_rsi.history').then(x => x.experiments),
    refetchInterval: query => query.state.data?.some(x => x.status === 'running') ? 2500 : 10000,
  })
  const start = useMutation({
    mutationFn: (data:Record<string,unknown>) => {
      const [field,value] = target.split(':')
      return rpc.call<{id:string}>('skill_rsi.start',{[field]:value,suite:{...data,engine}})
    },
    onSuccess: data => { setSelected(data.id); void list.refetch() },
  })
  const runExperiment=()=>{
    let data
    try{
      data=JSON.parse(suite)
    }catch{
      setSuiteError('评测集不是有效的 JSON，请检查引号、逗号和括号。')
      return
    }
    if(!Array.isArray(data?.cases)||!data.cases.length){
      setSuiteError('评测集需要包含非空的 cases 数组，可参考示例。')
      return
    }
    start.mutate(data)
  }
  return <section className="rsi-panel">
    <h3>Skill 进化实验</h3>
    <p className="field-note">每轮只改一处指令，在开发集验证。定稿后，用未使用过的留出任务验收。小样本只作探索，发布前请核对逐题结果。</p>
    <div className="mini-form">
      <label>实验起点<Select value={target} aria-label="实验起点" onChange={event => setTarget(event.target.value)}>
        <option value="">选择初稿或已启用的项目 Skill</option>
        {candidates.filter(c => c.status === 'approved').map(c => <option key={c.id} value={'candidate_id:' + c.id}>已审核初稿 · {c.name}</option>)}
        {installed.filter(s => s.enabled && s.scope === 'project').map(s => <option key={s.name} value={'name:' + s.name}>项目 · {s.name}</option>)}
      </Select></label>
      {target.startsWith('name:') && <UsageFeedback key={target} name={target.slice(5)} started={id => {setSelected(id); void list.refetch()}}/>}
      <label>手动评测环境<Select aria-label="手动评测环境" value={engine} onChange={e => setEngine(e.target.value)}>
        <option value="runtime">本地 Runtime · 独立工作区</option><option value="docker">断网 Docker · 需 koreagent:rsi 镜像</option><option value="fixture">内存模拟</option>
      </Select></label>
      <small>小样本示例用于试运行。发布要求至少 8 个留出任务、每题 2 次，并通过统计和成本检查。默认评估所有可重放修改组合。</small>
      <label>评测集 JSON<textarea aria-label="评测集 JSON" aria-invalid={!!suiteError} value={suite} placeholder="粘贴脱敏的评测集 JSON，至少 2 个开发任务和 3 个留出任务" onChange={event => {setSuite(event.target.value);setSuiteError('');start.reset()}}/></label>
      {suiteError&&<p role="alert">{suiteError}</p>}
      <button disabled={!!suite} onClick={() => setSuite(example)}>填入文件与模拟 MCP 示例</button>
      <small>点击运行将向当前主模型发送 Skill、任务与模拟工具结果，可能产生费用。max_calls 限制逻辑调用次数，底层网络重试另计。</small>
      <button className="primary" disabled={start.isPending || !target || !suite.trim() || list.data?.some(x => x.status === 'running')} onClick={runExperiment}>运行对照实验</button>
      {start.error && <p role="alert">{String(start.error)}</p>}
      {list.isError&&<button onClick={()=>list.refetch()}>实验历史加载失败，重试</button>}
      <label>历史实验<Select aria-label="历史实验" value={selected} onChange={e => setSelected(e.target.value)}>
        <option value="">查看实验记录</option>
        {list.data?.map(job => <option key={job.id} value={job.id}>{job.name} · {states[job.status]} · {job.id.slice(0,8)}</option>)}
      </Select></label>
    </div>
    {selected && <Report key={selected} id={selected} labels={labels} refresh={refresh}/>}
  </section>
}
