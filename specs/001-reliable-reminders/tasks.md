# 时伴 · TimoaAgent · 001 开发与验证清单

v0.5.0 · 001-A、001-B、001-C 实施契约已冻结 · [规格](spec.md) · [方案](plan.md) · [总纲](../README.md)

2026-12-22 本机 macOS 冻结范围验收通过，T01–T14 和 A01–A32 完成。001-B 独立签名包两轮真实点击通过。最新结论见文末，历史记录按当时证据保留。001-A 的验收只取 [规格冻结清单](spec.md) 所列 12 个完整场景和 6 个指定部分。任务表中的编号指该阶段负责的断言。先写失败测试，再实施并记录证据。更名 M01–M04 独立排期。

## 实施顺序

| 任务 | 前置 | 工作与完成条件 | 验收 |
|---|---|---|---|
| [x] T01 存量基线 | 无 | 在隔离库记录自动化基线，先补固定时钟的 cron 对照，确定 A 阶段覆盖率采集范围 | A10 A19 |
| [x] T02 桌面访问与隐私 | T01 | 验证已认证桌面限定访问，拒绝普通网页、通用 RPC、CLI 和模型访问提醒，验证表单数据不流入模型、学习或日志 | A09 A16 A25 |
| [x] T03 所有权、存储和时钟 | T01 | 验证同目录进程互斥、独立目录、异常退出后接管，再演练升级回退、唯一约束、UTC、缺失时区数据和夏令时 | A01 A02 A04 A10 A17 A19 |
| [x] T04 提醒服务 | T03 | 绝对时间、正文规范化、同键竞争、到期重放、历史分页、取消及异常记录取消 | A01 A02 A03 A15 A16 A18 A30 |
| [x] T05 调度和恢复 | T04 | 先通过所有权检查再接入启动恢复与扫描，验证事务入箱、积压、隔离、健康、故障对账及旧自动化 | A03 A04 A10 A11 A17 A19 A20 A30 A31 |
| [x] T06 反馈与桌面接口 | T02 T05 | 验证已读、确认、稍后、父子唯一、意图抑制、提交后刷新、重连查询和时区偏好 | A03 A06 A08 A18 A25 |
| [x] T07 桌面收件箱与 A 验收 | T06 | 验证无模型表单及未决操作恢复、纯文本、实时刷新、反馈、历史、故障与仅收件箱提示。汇总 T01–T07 证据判定 A 完成 | A01 A02 A06 A08 A09 A10 A15 A16 A18 A20 A25 A30 |
| [x] T08 原生渠道验证 | T02 | 仅 B 需要。验证打包、签名、WS、IPC、主进程认证、轮换和点击。实测无人交互的对象上限与释放期限，记录限频取舍 | A06 A07 A12 A25 A32 |
| [x] T09 投递事务 | T06 T08 | 专用分发、领取、最终授权、回执、独立领取及回执期限、重试和跨重启限频，验证每条状态转换和反馈顺序 | A05 A07 A12 A13 A14 A17 A20 A28 A29 A31 |
| [x] T10 主进程集成 | T07 T09 | 实机关窗、退出、重连、时间复核、点击定位、限频、回执重传、对象与监听器清理 | A05 A06 A07 A09 A13 A14 A25 A28 A29 A32 |
| [x] T11 对话提交与授权 | T06 | 先固定普通对话追踪及技能基线，落实受限数据访问、定向传输与学习排除，再验证消息和 Run 原子关联，稳定提交键与意图映射，直接用户来源、单次审批、持久规则冲突、撤销及中断恢复 | A12 A15 A18 A22 A23 A24 A25 A26 A27 |
| [x] T12 对话工具 | T11 T07 | 传递调用上下文、可信相对时间、审批后时间复核、同意图重放、明确再建、删除来源会话、受限查询和敏感请求禁止自动重试 | A02 A12 A15 A16 A18 A21 A22 A23 A24 A25 A27 |
| [x] T13 隐私及存量回归 | T10 T12 | 核验诊断、定向回复、广播、历史导出、模型上下文、追踪恢复、自动化、记忆、技能和评测，比较 T01 和 T11 基线 | A09 A12 A16 A19 A25 A26 A27 |
| [x] T14 最终验收 | T13 | 逐项记录实机、性能、覆盖率和剩余风险，未测或失败不能标为已验证 | A01–A32 |

## 001-A 完成条件（冻结）

T01–T07 完成且冻结清单全部通过，记录版本、命令、环境、结果与缺口。每个跨阶段条目标注“A 部分通过”，不代签 B、C。T08–T10 属于 B，T11–T14 属于 C，均不得作为 T07 的前置条件。

- A03 的领取指到期触发事务。A04 用独立进程验证同目录 Host 与 CLI 竞争、原所有者异常退出和接管，不以同进程的两个数据库连接代替。只有锁持有者可执行升级、恢复和扫描。
- A06 验证提交后无需手动刷新即可看到入箱，回滚不显示，丢失事件后重连或聚焦可补齐。A15 验证重启前后沿用原键。A25 验证已认证桌面允许的操作、未授权访问被拒及尚未开放的接口不可用。
- A 阶段提前、缺失、重复入箱、越权、正文泄漏和提醒链路模型调用均为零。后者按表单操作、提醒及触发记录关联统计，隔离既有后台任务，另列环境总调用量。A11 按 P95 ≤ 3 秒验收。
- 隔离库升级与恢复、现有自动化回归、后端测试与静态检查、桌面测试与类型检查和构建均通过。新增后端和桌面模块行覆盖率各 ≥ 80%，入箱及反馈核心事务分支覆盖率 ≥ 90%。缺少证据则 A 未完成。原生实机、打包、投递分支及受限模型请求由 B、C 验证。

## 验证环境与命令

- 后端在 backend 虚拟环境执行 `python -m pytest tests/test_application.py -k automation` 记录现有基线。现有用例缺少 cron 专项，T01 先补固定时钟的 A19 对照，再改调度。实施后执行 `python -m pytest` 和 `ruff check .`。使用隔离数据库及模拟渠道，禁止触碰用户数据。
- 桌面在 desktop 执行 `npm test -- --run`、`npm run typecheck` 和 `npm run build`。B 再模拟事件覆盖投递状态表每条转换，再用 macOS 开发版和打包版验证关窗、退出、权限、断线与点击。本机 Host 和 Docker 分开记录。仅模拟不能通过实机项。
- A03、A08、A13 和 A14 用两个独立连接与可控暂停点，固定两种提交顺序。覆盖授权前崩溃、授权响应丢失、系统调用后回执丢失、旧令牌迟到及重复回执。A 检查数据库终态与子提醒数，B 再断言尝试次数及系统调用次数。
- A09 和 A16 仅用合成样本。检查新增 events.data_json、广播、诊断导出和各进程日志，区分允许保留的业务数据与禁止留存的诊断数据。样本不得出现在验收记录里。
- A11 使用真实时钟，按规格分批产生 100 条。以事务提交返回后立即采集的 UTC 时间减原到期时间，按升序取第 95 项。先按预期 ID 对账，任一缺失、重复、提前直接失败，不以成功子集计算通过结果。记录 OS、硬件、Host 版本及负载。A20 单独测量，记录每批积压、最早逾期、错误恢复、查询延迟和清空耗时。
- 当前 [桌面脚本](../../desktop/package.json) 中 build 只编译。T08 使用已锁定 Electron 与 ditto 生成独立 macOS .app，记录签名身份、应用标识、版本和通知授权状态。验证不依赖 Vite 服务的冷启动、关窗和点击，缺少真实产物时标为未测。
- 后端拟用 pytest-cov 与 coverage.py，桌面拟用与 Vitest 匹配的 V8 覆盖率工具。分别记录版本、命令、纳入文件与排除原因，包含 Electron 主进程及 preload，不能只统计 React。新增模块和存量变更分列。CI 执行隔离功能、受控时钟、故障注入、权限、回归、类型检查、构建及覆盖率。macOS 实机执行系统授权、关窗、休眠、点击、打包版和长时资源验证。

## 分阶段补充验证方法

- C 的 A21–A24 固定首次提交时钟，控制审批跨日、请求断线、重发、恢复及授权撤销顺序。按提交键对账用户消息、原始 Run、意图、审批、工具映射和提醒。另测 WebSocket 断线、无检查点、CLI 及旧调用。显式恢复的后继 Run 单列，重发不能生成后继 Run。
- A25 按已开放角色分阶段验证，C 汇总 A25–A27。逐格记录身份、允许行为和拒绝后状态，比较普通与受限 Run。合成标记覆盖旧追踪、定向与通用广播、模型实际输入、后续对话、记忆、技能数据集及基准输出。区分授权普通执行记录与诊断日志，保留原有完整请求测试。A27 模拟超时、429 和临时网络错误，按实际外发计数，受限请求一次授权最多一次发送，普通请求仍按原策略重试。
- B 先按 A14 验证领取第 29 秒授权、第 31 秒收到有效回执，再验证独立回执超时。A28–A29 注入时钟回拨、重启、休眠和消费者更替。按设备检查每个连续 60 秒窗口的授权次数，另记录系统调用次数和授权至调用间隔。验证排队不占尝试、重启不重置额度，超窗和反馈均能停止等待。
- A30–A31 用隔离副本或模拟存储注入故障，禁止填满真实系统盘。A30 的修复通过停机修正隔离副本中的异常记录、复核原值与到期时间后重启 Host 完成。核对每条原始 ID、隔离原因、业务状态、重试次数和恢复顺序。确认健康查询可提示指标不可用。
- B 按 T08 确定的上限和期限验证 A32，模拟 1,000 次通知对象创建和 100 次重连，推进至释放期限，核对对象、监听器、定时器和任务数量。另在实机按相同负载重复三轮，记录清理后常驻内存、空闲 CPU 和数据库增长，持续增长时定位保留对象，无法解释时不通过。

## 完整 001 的最终门槛（T14）

| 维度 | 通过条件和证据 |
|---|---|
| 功能与可靠性 | A01–A32 与原有功能回归全部通过。提前、缺失、重复入箱及无模型路径的模型调用为零。单列未知数、重试数和过窗数 |
| 权限与隐私 | 矩阵全部组合通过，越权成功和未授权正文泄漏均为零。升级与恢复在副本通过对账 |
| 性能与可观测性 | A11 按 P95 ≤ 3 秒。报告批处理、普通查询和积压恢复耗时，验证健康异常可见。其他耗时和资源数值先测基线再定阈值 |
| 资源 | 轮询无重复，释放后计数回归基线，无未解释的持续内存增长。记录空闲 CPU、内存和每千条记录的存储增量 |
| 测试质量 | 后端和桌面新增模块行覆盖率各 ≥ 80%，核心事务与投递状态机分支覆盖率各 ≥ 90%。列明存量变更的未覆盖分支和补测计划，不能用通过率替代覆盖率 |

产品参数见规格末尾。C 未决参数、实机缺证、未采集覆盖率或未达标均须明确记录，不能标为已验证。

## 验证记录

| 日期 | 版本 | 任务与场景 | 命令或实机步骤 | 结果及缺口 |
|---|---|---|---|---|
| 2026-12-21 | 0a888a2 工作区 | T01–T03 | test_reminders.py、test_desktop_services.py | 既有 Cron 跨夏令时基线、进程互斥与接管、v6 标记库备份、桌面认证与访问拒绝已测。完整升级回退与隐私矩阵未覆盖 |
| 2026-12-21 | 同上 | T04–T05 | RUN_REMINDER_TIMING=1 .venv/bin/python -B -m pytest -s tests/test_reminders.py -k wall_clock | macOS 27.3 arm64，Python 3.12.13，隔离 SQLite，逐条输出 ID、到期与扫描提交后时间。10 批各 10 条间隔 10 秒，最新 P95 与最大 632 ms，无提前、缺失、重复。首轮 595 ms，中间三轮墙钟跳变超时。直接调用扫描服务，未测 OS 展示 |
| 2026-12-21 | 同上 | A20、A30、A31 | test_backlog_and_rollback、test_quarantine_repair_and_schema_failure、test_commit_failure_and_reconciliation | 千条积压含重试 1.153 秒，最长联合查询 8.05 ms。49 条正常入箱，1 条修复后补偿。模拟提交忙、满、只读、提交后报错及真实改表停扫通过，真实锁竞争和长期资源仍需补测 |
| 2026-12-21 | 同上 | T06–T07 | TEST_ELECTRON=1 .venv/bin/python -B -m pytest -s tests/test_real_desktop.py | 应用内创建、纯文本、取消、已读、稍后、重启、完成与历史通过。未决重放以主进程单测验证，仍缺真实提交瞬间杀进程测试 |
| 2026-12-21 | 同上 | 覆盖率 | pytest test_reminders 与 test_desktop_services，pytest-cov --cov-branch | 18 通过，时钟单独执行。reminders、desktop_api、ownership 合计行 365/390，分支合并 92%。提醒模块行 274/283，分支合并 96%。桌面统计及入口缺口见 UI 方案第九节 |
| 2026-12-21 | 工作区复验 | A15、A31 | test_real_desktop、test_real_writer_lock_recovery | 截断提交后响应再杀测试 Host，重启后核对同一提醒一条、未决文件清空、下一次创建成功。第二连接实际持有 BEGIN IMMEDIATE，扫描报告 SQLITE_BUSY，释放后恢复且仅入箱一次。补齐上述两处缺口，完整权限矩阵、升级回退和资源验证仍待完成 |
| 2026-12-22 | v0.5.0 | 001-C · T11–T14 | 见下方 C 记录 | T11、T12 通过。当时 T13、T14 未签收 |

### 2026-12-22 · 9bcff92 工作区 · 001-A 复验

环境为 macOS 27.3 MacBook Air arm64，Python 3.12.13，系统 zoneinfo 2026f-rearguard，Node 25.8.1，Electron 33.4.11。测试使用独立目录、SQLite 副本和内存测试凭据。以下结果限定本机 Host 和桌面开发版。Docker、Windows、原生投递、打包签名、长期资源和对话工具未验收。

| 场景 | 证据与结果 |
|---|---|
| A01 通过，A02、A15、A18 的 A 部分通过 | test_reminder、test_clock_errors_history_and_races、test_scheduled_order_and_cursor_scope、test_history_replay_after_restart、test_invalid_zone_and_missing_zone_data。上海与纽约时间、缺时区数据、固定 UTC、同键竞争、跨到期重启重放、同毫秒分页和游标作用域通过。desktopApi.test.ts 验证换行规范化、原 Host 重放、不同 Host 不重放 |
| A03、A08 通过，A06 的 A 部分通过 | test_commit_order 用独立连接暂停首个提交，覆盖取消、扫描、稍后、确认分别胜出，提交前失效版本不变。检查重启后子提醒、已读、抑制和实际入箱数。Inbox.test.tsx 补测断线重连、聚焦和卸载。真实 Electron 验证自动刷新 |
| A04、A17 通过 | test_owner_process、test_host_cli_takeover、test_scan_process_crash、test_forward_jump_then_rollback。目录别名、独立目录、Host 与 CLI 互斥、进程强杀、提交两侧退出及接管通过。时钟跨过一小时边界再回拨，无提前、缺失、重复或额外会话及 Run |
| A09 通过，A16、A25 的 A 部分通过 | test_reminder_privacy_matrix、test_desktop_access、desktopApi.test.ts、test_real_desktop。桌面允许方法、非回环、空及非空 Origin、缺失及错误令牌、轮换、通用方法表与未开放方法均按预期。隔离表单用例模型调用与环境总调用均为 0，无新增会话、Run、事件、记忆输入，广播和日志无合成正文。混合桌面用例另含模拟聊天，提醒段 notify 调用 0，检查进程输出和事件。表单正文上限、纯文本和摘要截断通过 |
| A10、A19 通过 | 自动化基线 5 项通过。用 git show 0a888a2:backend/kore_next/database.py 提取 v6 SCHEMA，隔离库写入计划、执行、Run、事件，Database.initialize 升 v7，新增提醒并停写保存副本，从升级前备份另库恢复 v6。旧记录及自动化索引相等，完整性检查通过。固定 once、interval、跨夏令时 cron 及 pending/running 重启通过。test_automation_overlap_during_scan_failure 验证提醒停扫后重叠限制和下次时间 |
| A11 通过 | backend 下 RUN_REMINDER_TIMING=1 .venv/bin/python -m pytest -s tests/test_reminders.py -k wall_clock。清醒、无模型或其他业务负载，运行 Application 实际扫描循环。按 ID 对账 100/100，提前、缺失、重复、模型调用均为 0，P95 与最大均为 437 ms。计时截至事务提交后回调。每条 ID 和两次时间由测试输出，同批 10 条共享提交时刻，见下表 |
| A20 通过 | test_backlog_and_rollback 注入一次回滚，1,000 条分 20 批，每批余量从 950 递减 50 到 0，最早逾期从 4,000,000 ms 降至 0。含重试清空 1.127 秒，最长健康加列表查询 7.04 ms，清空前查询成功。连续错误恢复为 0，全部 expired，无系统通知 |
| A30、A31 通过 | test_quarantine_repair_and_schema_failure、test_corrupt_fields_are_isolated、test_real_writer_lock_recovery、test_commit_failure_and_reconciliation、test_fault_blocks_mutations_until_reconciliation。49 条先入箱，异常条修复后按原时间补偿一次。真实锁竞争、模拟满盘和只读、提交结果未知、结构损坏及对账不一致验证通过 |

| 批次（每批 10 条） | 到期 UTC 毫秒 | 提交返回 UTC 毫秒 | 延迟毫秒 |
|---|---:|---:|---:|
| 1 | 1797870871800 | 1797870871839 | 39 |
| 2 | 1797870881800 | 1797870881883 | 83 |
| 3 | 1797870891800 | 1797870891920 | 120 |
| 4 | 1797870901800 | 1797870901967 | 167 |
| 5 | 1797870911800 | 1797870912015 | 215 |
| 6 | 1797870921800 | 1797870922056 | 256 |
| 7 | 1797870931800 | 1797870932104 | 304 |
| 8 | 1797870941800 | 1797870942149 | 349 |
| 9 | 1797870951800 | 1797870952188 | 388 |
| 10 | 1797870961800 | 1797870962237 | 437 |

**回归与覆盖率**

- backend 执行 `.venv/bin/python -m pytest -q --cov=kore_next.reminders --cov=kore_next.desktop_api --cov=kore_next.ownership --cov-branch --cov-report=term-missing`，132 通过，5 跳过，1 条 Starlette 弃用警告。`.venv/bin/ruff check .` 通过。默认跳过的计时与 `TEST_ELECTRON=1 .venv/bin/python -m pytest -q tests/test_real_desktop.py::test_real_desktop` 分别独立通过。其余为外部模型记忆、原生助手和容器集成，均未运行。
- pytest-cov 7.1.0、coverage.py 7.18.0。新增模块行覆盖 422/445（94.83%），reminders 320/327、desktop_api 82/95、ownership 20/23。按 coverage.py branch_stats 和函数行范围统计，write 4/4、scan 12/12、feedback 12/12、run 6/6。存量 application、database、server、cli 由自动化、升级和进程集成测试验证，未纳入新增模块分母。Windows 文件锁、部分配置异常分支需另测。
- desktop 执行 `npm test -- --run --coverage --coverage.include='electron/*.ts' --coverage.include='src/Inbox.tsx' --coverage.include='src/reminderTime.ts' --coverage.include='src/schedule.ts' --coverage.reporter=text`，Vitest 和 V8 插件均为 2.1.9，60 通过。提醒相关范围行覆盖 96.19%，Inbox 96.27%，reminderTime、schedule、desktopApi 均 100%。存量 main 87.27%、preload 100%，均计入合计。其他业务页面、测试和编译产物不计入。开发版未覆盖的旧配置迁移和打包加载分支留待打包测试。`npm run typecheck` 和 `npm run build` 通过，Vite 提示 CJS API 弃用。

本轮仅签收 T01–T07。保留已有周期、暂停与编辑功能，未将它们计为新增冻结需求。当时 B、C 的原生通知与对话授权仍为草案。

### 2026-12-22 · 9bcff92 工作区 · 001-B 冻结与验证

**判定为部分通过。** T08 的真实系统点击未验证成功，因此不勾选 T08–T10。T09 的事务测试和 T10 的集成测试已有独立结果，不代签前置项。当时 T11–T14 尚未冻结。环境同当日 A 复验。打包改用已有 Electron 33.4.11、ditto 和 codesign，应用标识 local.timoa.timoaagent，版本 0.1.0，签名 adhoc。系统授权状态未独立确认，未调整用户通知权限。

| 场景 | 方法与结果 |
|---|---|
| T08 · A12、A25 的 B 部分 | test_delivery_socket、test_invalid_pair_and_rotation、desktopApi.test.ts 验证无凭据、管理凭据、网页来源、非白名单方法、伪造帧、撤销和普通事件模板。独立执行 TEST_SEATBELT=1 的工作区正反对照通过。Docker 独立镜像以只读目录外文件配对，匿名拒绝、合法领取空队列通过。Docker 未做带 UI 的点击验收 |
| T09 · A05、A07、A17、A20、A28 | test_terminal、test_retries、test_rollback_restart_and_timeout、test_retry_restart_and_invalid_calls 覆盖窗口两侧、拒绝、不支持、三次耗尽、等待中反馈、租约超时、回拨与重启。休眠用时间推进模拟，未让用户设备实际休眠 |
| T09 · A13、A14、A31 | test_concurrent_authorization 在两个连接暂停提交，反馈胜出零许可，授权胜出仅一条。test_deadlines 验证第 29 秒授权、第 31 秒回执、旧回执幂等和冲突。test_delivery_commit_loss 模拟授权提交后丢响应，进入 unknown 且不重弹。test_upgrade_v7_and_storage 对照 v7 快照与 v8 迁移后存量待投递记录 |
| T09 · A29 | test_rate_limit、test_sliding_window_with_restart 对 100 条记录验证每个 60 秒窗口最多 5 次，跨重启不重置，另测 5 条 shown、1 条 suppressed、94 条 expired。展示回执为合成输入，未向系统批量发出 100 条通知 |
| T10 · A06、A09、A16、A18 | 开发版关窗后真实 show，注入两次 click 后仅重建一窗并定位、已读，保持未确认。独立包无 Vite 冷启动，隔离 Host 随机端口，一次授权收到 shown，未自动已读。真实系统点击试验到期仍无 read_at，A06 未通过。预览默认隐藏、按码点截断和关闭后改用通用文案有自动化证据 |
| T10 · A32 | Vitest 覆盖 1,000 个对象、100 次断连、回执丢失重传、60 秒到期和停止后零定时器。首轮独立探针真实 show 109 ms，60 秒清理后零监听器，未收到点击。实机负载数据见下 |

实机资源复验每轮创建 1,000 个真实 Electron Notification 对象、100 次真实 WS 重连。批量 show 事件由测试注入，避免向系统发送大量通知。首次三轮常驻内存 115163136、116850688、123944960 字节。追加弱引用和显式回收，发现测试循环本身持有最后一个对象，释放局部变量后六轮存活计数均为零。以下为清理后采样，数据库页数 87 → 87。独立 SQLite 测量 1,000 条 120 字符样本，空库 356352 字节，入箱后 970752 字节，模拟全量授权和回执后 1490944 字节。历史持续保留。未验证长时间真实系统通知队列的资源增长。

| 轮次 | RSS 字节 | 空闲 CPU 百分比 | 注册对象与弱引用存活 |
|---|---:|---:|---:|
| 1 | 116113408 | 0.0016 | 0 |
| 2 | 123289600 | 0.0040 | 0 |
| 3 | 123174912 | 0.0130 | 0 |
| 4 | 123518976 | 0.0042 | 0 |
| 5 | 123633664 | 0.0064 | 0 |
| 6 | 123699200 | 0.0039 | 0 |

**命令和覆盖率**

- desktop 执行 `npm test -- --run --coverage --coverage.include='electron/*.ts' --coverage.include='src/Inbox.tsx' --coverage.reporter=text`，74 项通过。V8 行覆盖率合计 95.61%，新增 delivery.ts 行 99.4%、分支 91.01%。存量 main 82.27%、preload 和 desktopApi 100%、Inbox 95.42%。其他页面不计入投递模块。类型检查、构建、`npm run package:mac` 和 `codesign --verify --strict --deep out/TimoaAgent.app` 均通过。
- backend 独立运行 `TEST_SEATBELT=1 .venv/bin/python -m pytest tests/test_delivery.py -k isolation`。根目录先执行 `docker build -t timoa-b-host-test .`，再于 backend 执行 `TEST_DOCKER_DELIVERY=1 .venv/bin/python -m pytest tests/test_delivery.py -k docker_socket`。
- backend 执行 `TEST_PACKAGE_DELIVERY=1 .venv/bin/python -m pytest tests/test_real_desktop.py -k package_delivery`。追加 TEST_DEV_DELIVERY=1 验证开发版模拟点击。独立包真实点击复验追加 TEST_OS_CLICK=1，旧版启动后 18 秒内关闭主窗口，当前改为等待关窗事件后才投递，系统展示后 60 秒内点击，检查只定位和已读。上次没有观测到真实点击，不能判通过。
- `TEST_ELECTRON=1 TEST_DELIVERY_LOAD=1 .venv/bin/python -m pytest -s tests/test_real_desktop.py` 验证存量联调与资源负载。开发版使用隔离目录和测试端口，不依赖用户已有 Host。
- backend 执行 `RUN_REMINDER_TIMING=1 .venv/bin/python -m pytest -q --cov=kore_next.delivery --cov=kore_next.delivery_socket --cov-branch --cov-report=term-missing`，155 通过，8 跳过，1 条 Starlette 弃用警告。跳过项中原生沙箱、Docker、Electron、应用包、资源复验分开执行，其余为外部模型、原生电脑控制和技能容器。新增模块 224/236 行（94.92%），delivery 133/133 行，状态机 63/64 分支（98.44%），delivery_socket 91/103 行。独立 Docker 运行未合并到宿主覆盖率。存量 Host 入口和数据库由隔离联调及迁移覆盖，不计入新增模块分母。Ruff 和 git diff --check 通过。

## 2026-12-22 · 001-C v0.5.0 验收

**T11、T12 通过，001-C 部分通过。** T13 和 T14 依赖 T10。B 的真实系统点击尚未取得定位及已读证据，保留未勾选状态。以下为 macOS arm64、Python 3.12.13、隔离 SQLite 和 Electron 的本地结果。没有向真实模型发送提醒正文。

| 任务与场景 | 方法与观测 |
|---|---|
| T11 · A12、A15、A23 | 开发前执行 tests/test_application.py 和 tests/test_skill*.py，42 通过，1 个容器用例跳过。先验证新增提交和桌面断线测试在缺实现时失败。主进程替换调用方自报的键、忽略自报身份，跨 Host 不重放。同一 Host 断线恢复沿用原键，主动再发换键。取消等待者后事务仍派发。重开 Application 并发重发四次，对账提交、消息、Run、意图、操作和提醒各一条。异参冲突。无检查点中断不重做，未决审批显式恢复后版本递增。CLI 普通对话、旧接口和普通追踪回归通过 |
| T11 · A24、A25 | 认证 /desktop 可提交和按会话查询。无凭据、网页 Origin、通用 /rpc 审批、普通入口携带可信键、无人值守来源、伪造消息关联和计划模式写入均拒绝。TestClient 关闭和重建 /rpc 期间独立 /desktop 提交仍可审批，广播无正文。允许规则不代替审批，命中拒绝规则或审批期间新增拒绝规则均未写入。改参、撤销、旧调用及重复决定验证通过 |
| T12 · A02、A18、A21、A22 | 固定首次时间，上海次日 15:00 对应 2026-12-21 07:00Z。显式时区优先，正文中的时区不改调度。无时区、夏令时缺口和重复、多动作均追问。跨日重放保持原 ID，到期首次批准不创建。取消展示目标，状态已变不执行。删除会话后私有详情消失，独立提醒仍可触发 |
| T12 · A16、A26、A27 | 列表仅元数据。HTTPX MockTransport 统计实际到达传输边界的请求。拒绝 0 次，成功、超时、网络错误、429、503 各 1 次，三次并发审批未重复发送。模型变更要求重审，授权已消费后重启恢复为未知，模型返回工具调用被拒。普通请求超时仍重试。合成标记未进入后续普通模型输入、广播、日志、通用记录、追踪和技能数据集，旧受限追踪额外字段被过滤。T13 的全量实验、容器评测与跨阶段矩阵仍待最终核验 |

### 复验命令与覆盖率

- backend 执行 `.venv/bin/python -m pytest -q tests/test_chat_reminders.py --cov=kore_next.direct_chat --cov=kore_next.chat_time --cov-branch --cov-report=term-missing`，33 通过。独立统计 direct_chat 行 263/270，分支 110/116，chat_time 行 64/67，分支 29/30。按 Coverage.branch_stats 与函数范围核对 submit 10/10、denial 6/6、propose 23/24、decide 40/42、read_once 4/4。未覆盖项包括重复派发短路、非法模型 URL、事务内目标消失和无效内部动作，后续以故障注入补测。
- desktop 执行 `npm run typecheck`、`npm test -- --run --coverage --coverage.include='src/DirectReminder.tsx' --coverage.include='electron/desktopApi.ts' --coverage.include='electron/preload.ts' --coverage.reporter=text` 和 `npm run package:mac`。83 通过，类型检查、构建和本机临时签名通过。DirectReminder 行 100%、分支 74.19%，desktopApi 行 95.96%、分支 76.82%，preload 行 100%、分支 91.66%。后续补空列表、失败提示、并发提交和未决文件清理异常。App、Application、数据库等存量入口未计入新增模块覆盖率。
- backend 执行 `TEST_ELECTRON=1 .venv/bin/python -m pytest -q tests/test_real_desktop.py::test_real_desktop`，真实 Electron、隔离 Host 和模拟模型联调 1 通过，19.51 秒。验证一次性对话审批、周期表单及既有重启流程。对话断线由主进程单测和 Host 隔离测试分别验证。该联调不证明系统通知真实点击。
- backend 最终执行 `.venv/bin/python -m pytest -q --tb=short`，187 通过、9 跳过，1 条 Starlette TestClient 弃用警告。此前启用 RUN_REMINDER_TIMING=1 的回归 182 通过、8 跳过，含 A11 真实时钟。两轮用例有重叠。Electron 另跑如上，沙箱、Docker、外部模型、原生电脑控制、独立包投递、资源负载和技能容器未在 C 轮重新执行。Ruff 和保留原文件 CRLF 的 `git -c core.whitespace=cr-at-eol diff --check` 通过。

## 2026-12-22 · v0.5.0 最终验收复核

沿用冻结的任务依赖与时间窗口。macOS 27.3 arm64、Python 3.12.13、Electron 33.4.11、隔离数据目录。本节仅更新实测证据，保留前几轮的失败记录。

### T13 独立回归

- 旧受限事件样本在修复前触发 1 次技能自动实验。修复 observations、after_run 和候选来源校验后，自动实验 0 次、评测样本 0 条。旧记录原值相同，通用追踪无标记。普通完整请求、技能学习和运行时、容器评测仍可用。读取正文仅通过 HTTPX 模拟传输验证，未使用外部模型密钥。
- backend 运行 `TEST_SEATBELT=1 TEST_DOCKER_DELIVERY=1 KORE_TEST_RSI_DOCKER=1 .venv/bin/python -m pytest -q tests/test_delivery.py tests/test_application.py tests/test_skill*.py tests/test_chat_reminders.py`，102 通过。先用仓库根 Dockerfile 构建 timoa-b-host-test，在 backend 用 Dockerfile.rsi 构建 koreagent:rsi。首次缺可用技能镜像、首次网页无 Origin 被拒，分别重建镜像并按现有来源配置补测。同轮之后新增 v8 副本恢复，单跑 test_chat_reminders.py 共 36 通过。
- v7 测试移除后续版本新增的表，再升级至 v9 并完成旧投递。v8 副本含普通完整事件、提醒、通知及已展示投递，连续初始化两次对账一致，外键检查无异常。停写后用升级前快照恢复到独立库，版本、数据及表结构符合预期。

| 身份 | 允许与拒绝的实测边界 |
|---|---|
| 本机桌面 | 管理、查询、反馈、偏好、健康及直接提交可用。普通桌面管理凭据不得消费投递。外站、非主帧、错误凭据和跨 Host 重放被拒 |
| 网页、CLI | 未提供登录网页提醒入口。Docker 无来源 RPC 握手拒绝，配置内来源连接后调用投递三方法、chat.submit 均返回方法不可用。CLI 普通对话通过，无法取得可信写权限 |
| 直接对话、计划及无人值守 | 直接写入只允许按版本单次批准。列表限定范围，读取另行审批。计划允许列表及发起读取，拒绝写入。后台、伪造消息关联、持久允许自动放行均未取得写权限 |
| 消费者 | 本机和 Docker 分别验证专用通道。Docker 无密钥、错误密钥、携带 Origin 均被拒，合法凭据领取空队列，越权管理、列表、反馈、对话及健康请求拒绝。本机另测旧连接撤销、并发反馈及回执重放 |

### T14 分项对账

| 场景 | 复验结果与证据 |
|---|---|
| A01–A05 | 表单、时间校验、反馈、进程互斥和过窗规则通过。新增非法周期及无效替换目标验证，写入 0 条 |
| A06 | 自动刷新、开发版关窗注入点击定位通过。独立包真实点击单列如下 |
| A07–A10 | 永久失败、临时故障、未知不重弹、稍后唯一、纯文本及旧库升级回归通过 |
| A11 | 启用 RUN_REMINDER_TIMING=1 的回归 189 通过、8 跳过。100 条、10 批，提交延迟 P95 和最大均为 521 ms。提前、缺失、重复和模型调用均为 0。该轮还运行了其他验收任务，空闲基线及逐批记录见 A 轮 |
| A12–A16 | 专用身份、反馈竞争、领取与回执分离、同键重放、正文与模拟凭据隔离通过。参见本节 T13 及 B、C 专项 |
| A17–A20 | 时钟跳变、分页、历史、自动化和积压通过。注入一次回滚，1,000 条积压 20 批清空，含重试 1.173 秒，最长健康加列表查询 7.47 ms，过窗 1,000 条 |
| A21–A24 | 相对时间、跨日复核、断连重启、意图版本和授权回归通过 |
| A25–A27 | 权限矩阵、普通与受限追踪、旧事件和单次传输通过上述隔离回归。各失败场景独立计数，无未授权外发，授权失败自动重试 0 次 |
| A28–A31 | 许可复核、限频、隔离修复与存储异常通过。100 条限频样本为 5 次模拟展示、1 条抑制、94 条过窗。授权提交后丢响应单测为 1 条未知，重弹 0 次。临时故障耗尽用例为首次加两次重试 |
| A32 | 六轮各 1,000 个真实通知对象、100 次 WS 重连，批量展示事件注入。清理后注册数、弱引用存活数各为 0，数据库 98 页不变。RSS 字节依次为 116211712、116932608、121126912、121585664、121880576、121798656，空闲 CPU 百分比为 0.0058、0.0132、0.0086、0.0094、0.0037、0.0026。v9 隔离数据库 401408 字节，1,000 条 120 个汉字入箱后 1560576 字节，模拟单调时间与展示回执后 2146304 字节，无真实批量弹窗 |

### 独立包点击与签收结论

- 01:21:04 默认隐藏正文、01:26:11 隔离库开启预览。两次均为单次尝试，Electron 收到 show。macOS NotificationCenter 针对 local.timoa.timoaagent 记录 delivered、muted: true、present: false，未观察到横幅点击，60 秒内 read_at 均为空。未修改系统通知、专注模式或辅助功能权限。无法据此认定用户已点击或回调本身失效。
- 消除新窗口加载前转发 ID 的竞争，增加定位已读失败提示及手动重试。开发版曾用真实 show 和注入 click 打开唯一窗口。最终版本用 TEST_SYNTHETIC_SHOW=1、TEST_DEV_DELIVERY=1、TEST_PACKAGE_DELIVERY=1 复验，展示与点击均注入，CLOSED_SHOW_REOPEN_READ_OK synthetic，真实 Host 已读且未确认。仅作为集成证据。
- 独立包新增仅测试环境启用的 closed、click、forwarded 阶段输出，无正文、凭据或记录 ID。01:28:29 起等待 120 秒未收到用户关窗，测试结束清理时才收到 closed，未创建第三条测试提醒。此轮不能计为点击通过。
- 复验在 desktop 执行 `npm run package:mac`，backend 执行 `TEST_OS_CLICK=1 TEST_PACKAGE_DELIVERY=1 .venv/bin/python -m pytest -qs tests/test_real_desktop.py::test_package_delivery`，另加 TEST_OS_PREVIEW=1 复验预览。当时需在主窗口出现后 120 秒内按 ⌘W，不退出。下方新版验收改为自动关闭隔离首窗。关窗后约 8 秒从系统横幅或通知中心点击新通知，60 秒内应收到 click，随后 forwarded，窗口自动定位本机验证记录。必须由页面自动已读，仍未确认且无子提醒，尝试仅一次。不可通过手动标记已读或注入事件代签。

### 测试质量

- backend 最后一次默认 pytest 为 190 通过、9 跳过，1 条 Starlette 弃用警告。真实时钟、沙箱、两项 Docker、Electron 联调及资源项有单独记录。独立包实机项未通过，外部模型及原生电脑控制未执行。各轮结果有重叠，不累加。Ruff、保留原换行的 git diff --check、桌面类型检查、打包及 codesign 严格验证通过。
- pytest-cov 分模块行覆盖率为 reminders 330/336、delivery 133/133、delivery_socket 91/103、direct_chat 263/270、chat_time 64/67、desktop_api 85/102、ownership 20/23。核心分支为提醒创建 16/16、反馈 12/12、扫描 12/12、投递 63/64、对话提交 10/10、授权决定 40/42。后续补测跨平台所有权、套接字超时及存储异常。
- desktop Vitest 86 通过。V8 行覆盖率 delivery 99.40%、desktopApi 95.96%、main 92.04%、preload 100%、Inbox 96.66%、DirectReminder 100%。投递分支 91.01%。存量页面与入口仍缺部分异常、旧配置迁移和窗口销毁路径，未将局部覆盖率作为全仓覆盖率。
- **本次复核未通过，后续复验见下文。** A06 真实系统点击未闭环，T08–T10 保留未勾选。T13 独立回归通过，因前置 T10 未满足，T13、T14 与完整 001 均不签收。

## 2026-12-22 · v0.5.0 真实点击复验与最终签收

### T08–T10 · A06、A32

首次人工关窗等待超时。发现两个同名进程，经用户选择，改为测试进程自动关闭自己的主窗口。仅当验收跟踪、隔离主目录、独立 profile 与启动参数同时匹配，才在首窗加载完成后调用 close。重建窗口不走此分支。未更改系统静音、专注模式或通知权限，未退出另一同名应用。

在 desktop 执行 `npm run package:mac`，核对主进程编译产物与包内文件一致，`codesign --verify --strict --deep out/TimoaAgent.app` 通过。backend 执行 `TEST_OS_CLICK=1 TEST_PACKAGE_DELIVERY=1 .venv/bin/python -m pytest -qs tests/test_real_desktop.py::test_package_delivery`，第二次追加 `TEST_OS_PREVIEW=1`。两轮使用不同隔离 Host、数据库和用户目录，均由用户点击 macOS 系统通知。两轮都未设置开发版或合成展示选项。

| 预览 | macOS 正文响应时间（本机 UTC+8） | 目标记录 read_at（UTC 毫秒） | 实机结果 |
|---|---|---:|---|
| 默认关闭 | 01:40:01.806 | 1797874802048 | 1 通过，23.73 秒 |
| 开启 | 01:40:35.973（系统转发） | 1797874836209 | 1 通过，23.15 秒 |

系统日志对应两条不同的 contents 响应。每轮顺序为 closed → shown → click → forwarded → read_at。每轮仅一次尝试，应用重新打开并按目标 ID 读取，仍为 unresolved，未生成子提醒。两轮合计未知、重试、过窗均为 0。正文选择和只转发 ID 另有桌面单测，未采集用户屏幕。结合前述故障、限频、重连和资源证据，T08、T09、T10 依序通过。

### T13 · 点击通过后的回归

backend 执行 `TEST_SEATBELT=1 TEST_DOCKER_DELIVERY=1 KORE_TEST_RSI_DOCKER=1 .venv/bin/python -m pytest -q tests/test_delivery.py tests/test_application.py tests/test_skill*.py tests/test_chat_reminders.py tests/test_desktop_services.py tests/test_reminders.py tests/test_server.py --tb=short -rs`。146 通过，1 项真实时钟在 T14 单跑全量时启用。T01 自动化、T11 普通对话与技能用例保留，隔离沙箱、Docker 投递及技能容器均执行。前述矩阵、旧记录、追踪、定向与广播、学习、实验和授权请求计数均通过，未观察到越权或未授权正文外发。另在断网 UTC Host 容器复验 A21，首次上海日期为 12 月 20 日，次日 15:00 +08:00 经批准入库为 12 月 21 日 07:00Z。

### T14 · 001 最终结论

**通过。** 在冻结的本机 macOS 范围内，T01–T14、A01–A32 已完成。前述分项对账表的 A06 以本轮两次真实点击更新，其他项结合对应专项证据及本轮回归签收。历史失败记录保留，不将各轮重叠用例数累加。

- backend 使用 RUN_REMINDER_TIMING=1、pytest-cov 分支统计运行全套，191 通过、8 跳过、1 条 Starlette 测试客户端弃用警告。跳过项中 macOS 沙箱、Docker 权限与技能容器在 T13 执行，签名包在本轮 A06 执行，Electron 联调与资源压力见前述独立记录。真实外部模型和原生电脑控制未执行，均不属于冻结验收路径。敏感请求以模拟传输边界计数。
- A11 按日志核对 100 个唯一 ID，10 批各 10 条。提前、缺失、重复、无模型路径的模型调用均为 0。入箱 P95 和最大延迟均为 605 ms，低于 3 秒。以下时间为 UTC 毫秒，同批各条共享提交时间，不代表系统展示延迟。

| 批次 | 到期 | 提交返回 | 延迟 ms |
|---|---:|---:|---:|
| 1 | 1797874896244 | 1797874896312 | 68 |
| 2 | 1797874906244 | 1797874906367 | 123 |
| 3 | 1797874916244 | 1797874916426 | 182 |
| 4 | 1797874926244 | 1797874926481 | 237 |
| 5 | 1797874936244 | 1797874936542 | 298 |
| 6 | 1797874946244 | 1797874946598 | 354 |
| 7 | 1797874956244 | 1797874956656 | 412 |
| 8 | 1797874966244 | 1797874966723 | 479 |
| 9 | 1797874976244 | 1797874976785 | 541 |
| 10 | 1797874986244 | 1797874986849 | 605 |

- A20 千条积压含一次注入回滚，20 批清空，用时 1.204 秒，最长健康与列表联合查询 8.28 ms，过窗 1,000 条。未知、重试、限频和资源统计按上文独立场景报告。
- 后端 7 个统计模块命中 986/1034 行，各模块行数及核心事务分支与上文测试质量复核相同。desktop 通过 typecheck、打包、严格签名检查与 86 项 Vitest。V8 行覆盖率为 delivery 99.40%、desktopApi 95.96%、main 88.54%、preload 100%、Inbox 96.66%、DirectReminder 100%。投递分支 91.01%。自动关窗分支由真实签名包覆盖，未合并至 Vitest。Ruff 与保留 CRLF 的差异检查通过。
- 生效边界为已运行的本机 Host 和在线 macOS 桌面进程。系统静音可能隐藏横幅，点击定位保留 60 秒。完全退出后准点弹窗、Windows、远程 Host 和分发公证不在本次签收范围。未改变现有用户通知设置。
