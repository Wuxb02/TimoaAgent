# 时伴 · TimoaAgent 长程个人助手开发档案

2026-12-19 · 代码基线 `d96c6d8` · SDD v0.3.1 · 001-A 已就绪，范围冻结 · 尚未实施

**用户把未来的事交给时伴后，随时能查到执行时间、进展、结果和需要谁处理的阻碍。** 先保证没有模型服务时提醒仍然可靠，再让助手在明确授权下跨天推进工作。

v0.3.1 冻结本地提醒的需求与验收。001-A 已就绪，尚未开发或验证。001-B 和 001-C 仍为草案。为避免多实例重复恢复，数据目录的调度所有权提前到 A。原生投递、对话恢复、模型授权和全面更名不进入 A 的完成条件。

## 从这里开始

首个开发单元为 001 可靠提醒。按顺序阅读 [行为规格与验收](001-reliable-reminders/spec.md) → [技术方案](001-reliable-reminders/plan.md) → [任务与验证记录](001-reliable-reminders/tasks.md)。本档案采用轻量规格驱动开发（SDD），不依赖特定 CLI。001-A 的交付范围以规格中的冻结清单为准，验收参数用于后续测试，尚无实测结果。其他阶段的阈值仍待验证。

### 现状与要保留的能力

| 基线证据 | 当前事实 | 设计影响 |
|---|---|---|
| [调度与恢复](../backend/kore_next/application.py#L1901) | 每秒扫描。领取时在事务中创建 Run，避免同计划重叠。重启继续 pending，running 标记中断 | 复用时间计算与事务思路。保留已有自动化的恢复语义 |
| [数据表](../backend/kore_next/database.py#L57) | 每次自动化触发必须绑定唯一 Run。一次性计划领取后即结束 | 新增无模型提醒。计划结束、执行结果、通知展示分别记录 |
| [工具](../backend/kore_next/agent.py#L247) 和 [桌面界面](../desktop/src/App.tsx#L40) | 对话可以创建自动化。通用完成通知依赖渲染进程事件 | 关窗后仍需独立消费者，断线靠持久记录追赶 |
| [任务](../backend/kore_next/tasks.py) 和 [检查点](../backend/kore_next/checkpoint.py) | 已有目标、版本、步骤、运行恢复 | 长期目标沿用 Task。下一次唤醒与单次 Run 恢复分开 |
| [部署](../compose.yaml) 和 [主进程](../desktop/electron/main.ts#L48) | 容器可自动重启，macOS 关窗可保留进程 | 关窗、退出、Host 停止和机器休眠是四种不同状态 |

## 演进顺序

三个里程碑共用一份规格，按阶段分别判定就绪和完成。001-A 只执行 T01–T07。跨阶段场景仅验收冻结清单指定的部分，完整 A01–A32 留给 T14。

| 里程碑 | 交付边界 | 退出条件 |
|---|---|---|
| 001-A 本地提醒 | 本机桌面表单、单一调度所有者、事务入箱、查询与反馈 | 冻结清单与 A 阶段质量门槛全部通过，界面明确仅收件箱可用 |
| 001-B 原生通知 | 主进程身份、关窗投递、回执和限频 | 实机验证授权、断线与点击，未知结果不重弹 |
| 001-C 对话集成 | 请求去重、单次审批、受限查询及回归 | 覆盖重试与跨日审批，现有会话、技能和自动化回归通过 |

### 长期路线

| 单元 | 用户能完成的事 | 关键交付和退出条件 |
|---|---|---|
| 001 可靠提醒 | 明天下午三点提醒我开会 | 一次性提醒无需模型即可触发。关窗能展示，重启可追溯，重复请求不重复入箱 |
| 002 常驻与周期工作 | 登录后自动运行，每个工作日九点生成简报 | macOS 登录启动可开关，登录时复用已有 Host、进程守护与健康检查。周期提醒与现有 Agent 自动化共享投递。明确时区、错过、重叠、预算和失败策略。七天连续运行对账无无故丢失 |
| 003 条件监控 | Vesta 发布新版本才告诉我 | 先接一个只读来源。保存基线和游标，变化才通知，连续错误可见，支持暂停、到期、终止及限频。重放同一事件不重复通知 |
| 004 持续目标 | 连续一周调研，每天推进一步，周五交付 | Task 绑定多次有限 Run，记录下一步、等待条件、证据、预算和验收。重启可继续，预算耗尽或需审批时停下，目标达成后停止唤醒 |
| 005 跨设备交付 | 电脑离线时仍能收到重要提醒 | 先确定常在线 Host 和一个授权渠道。设备配对、撤销、渠道回执、设备离线等待、跨端去重通过验证后再开放远程能力 |

002 依赖 001，003 与 004 共享 002 的可靠唤醒能力，004 的事件等待依赖 003。005 可在 002 后单独评估。后续行是候选范围，各自立项时再写完整规格。

002 复用渠道的领取、提交授权和回执接口，再设计多来源关联。按日记录调度可用率（健康采样占比）、补偿成功率（逾期恢复后入箱数占应补数）、未知回执率（未知数占已授权投递数）和积压清空耗时。分母为零时显示无样本。004 分别限制每日模型调用次数、目标累计 Token、连续失败次数和等待用户回复时长。触限后暂停并记录原因，恢复前重新校验授权与预算。

## 内部标识与数据迁移计划（独立于 001）

中文名「时伴」、英文名「TimoaAgent」已确认。以下内部标识为拟定值，发布前核查商标、包名、签名和分发标识可用性。迁移与提醒表升级分开演练和发布。

| 范围 | 当前标识 | 目标与核验 |
|---|---|---|
| 仓库与展示 | TimoaAgent（时伴） | 本地目录、产品名与原生模块采用新名称。远程仓库、发布标识与数据迁移另行处理 |
| [后端](../backend/pyproject.toml) | koreagent-next、kore_next、koreagent-next-host | 发行包、模块、CLI 均用 timoa，服务入口 timoa-host。核对导入、测试及容器命令 |
| [桌面](../desktop/package.json) | koreagent-next-desktop、window.koreNext、koreagent:* | timoa-desktop、window.timoa、timoa:*。同步锁文件、预加载桥与类型。迁移 userData、置顶会话和偏好，核对系统通知授权 |
| [原生助手](../native/macos-computer-helper/Package.swift) | TimoaAgentComputer*、koreagent-next-computer-helper | TimoaAgentComputer*、timoa-computer-helper。同步目标、产物和调用路径，复核签名及系统权限，需重新授权时明示 |
| [配置和数据](../backend/kore_next/config.py) | KORENEXT_*、backend/.koreagent-next/koreagent-next.db、~/.koreagent-next/skills | TIMOA_*、backend/.timoa/timoa.db、~/.timoa/skills。同步环境模板、忽略规则和备份路径。保留用户自定义目录和密钥值 |
| [容器](../compose.yaml) | koreagent、/var/lib/koreagent、koreagent_{data,workspace,skills} | timoa、/var/lib/timoa、timoa_{data,workspace,skills}。按实际 Compose 项目名前缀定位三个旧卷，逐卷复制核验 |
| [系统凭据](../backend/kore_next/secrets.py#L14) | com.koreagent-next.desktop.model-api-key、__permission_rules_signing_key_v2、Windows DPAPI | 在原用户上下文中迁移到经确认的新服务标识。区分模型凭据、权限规则签名密钥和通知凭据，分别验证，不记录明文 |
| [技能容器](../backend/kore_next/skill_runtime.py#L190)与[基准测试](../backend/kore_next/benchmark.py#L91) | koreagent:rsi、KOREAGENT_BENCH_RESULT、镜像内旧模块路径 | timoa:rsi、TIMOA_BENCH_RESULT。同步构建脚本、生产端与解析端，检查[原生助手路径](../backend/kore_next/computer.py#L41) |

1. **盘点**。只读列出版本、路径、卷和配置键，禁止输出密钥。新旧值冲突、目标非空或旧库来源不明时停止并列出差异，禁止静默启动空库。
2. **迁移**。关闭写入方后制作可恢复快照，包含 SQLite 一致性备份、附件、工作区、技能、桌面配置和卷。先在隔离副本迁移配置与数据，记录来源、目标和完成版本。重复执行不得重复导入或覆盖新数据。
3. **切换**。核对会话、任务、自动化、提醒（如已上线）的数量与关联，抽查附件、技能、置顶、配置、权限及专用凭据。验证全新安装、旧版升级、中断重试、路径冲突、容器重建和单 Host 启动，确认旧进程不会重复调度。
4. **回退**。停止新进程并保存增量，核对切换后的写入和外部动作，在副本验证旧程序、原配置和旧卷可恢复。未经确认不覆盖或删除旧数据。完成标准为迁移和回退均通过对账，旧标识仅保留在迁移映射和历史记录中。

### 更名专项验收

| 编号 | 场景 | 通过条件 |
|---|---|---|
| M01 | 升级和凭据回退 | 原用户可用原模型配置，回退仍可读取原凭据。签名密钥缺失或不可读时停止迁移，禁止生成新密钥替代旧规则验证 |
| M02 | 权限和安装身份切换 | 逐条核对历史规则的签名、作用域和决定。仅在用户确认迁移且权限范围不变时继承，其他规则停用待审。新旧版本不共用投递凭据，切换时撤销旧消费者 |
| M03 | 运行组件联调 | 从新路径调用原生助手，技能实验容器运行成功，基准结果可解析。无旧产物依赖，日志不含密钥 |
| M04 | 本机和 Docker 数据迁移 | 覆盖新装、升级、中断重入、冲突停止、三卷重建和回退，验证数据对账、单写入和无重复外部动作 |

## 架构约束

调度决定执行时刻，执行器负责业务动作，渠道交付结果。Reminder 到点直接入箱，不启动 Run。Automation 继续按原规则创建 Run，002 再接入共享渠道。001 不引入通用工作流引擎。

1. Host 持有业务状态，界面随时可以断开。单用户、同一数据目录仅一个 Host 负责启动恢复和后台调度，SQLite 优先。睡眠或断电期间无本地准时执行保证。
2. 触发来自时间、状态变化和用户操作。首先用规则判断，仅在需要理解或生成时调用模型。周期检查只扫描到期待办，空闲时模型调用为零。
3. 一个长期目标可关联多个短 Run。每轮先读目标版本、上轮证据与剩余预算，结束时保存下一步或终止原因。等待不占运行中的模型会话。
4. 所有外部副作用都要能定位到授权、执行实例和结果。结果不明时先核对，禁止盲目重放。来自网页、邮件的内容只作为数据，不能授予权限。保留现有记忆候选审核和工具审批。
5. 主动性可撤销。用户指定的提醒与助手建议分开管理。建议默认关闭，启用后受免打扰、限频、反馈和预算约束。不得从记忆自行推断出发送消息或长期监控的授权。
6. 业务提交与通知意图同事务，渠道投递短事务领取、事务外执行。分开衡量到期延迟、入箱缺失、重复展示、渠道失败和用户确认。禁止把 Run 成功当成送达。

## 调研依据与取舍

查阅日期为 2026-12-19。链接指向持续更新的公开资料，具体 API 在对应单元实施前复核。以下是设计参考，不要求引入对应框架。

| 来源 | 本项目采用的思路 |
|---|---|
| [GitHub Spec Kit](https://github.com/github/spec-kit) | 先描述用户结果，再写方案，拆任务，最后实施和核验 |
| [Vesta 调度源码](https://github.com/Kong-lh-rgb/vesta/blob/HEAD/backend/app/automation/scheduler.py) · [通知控制器](https://github.com/Kong-lh-rgb/vesta/blob/HEAD/desktop/src/notifications/desktop.ts) | 独立调度与通知职责，保留现有数据库去重约束 |
| [OpenClaw Automations](https://docs.openclaw.ai/automation/cron-jobs) · [Hermes Agent Cron](https://hermes-agent.nousresearch.com/docs/user-guide/features/cron/) | 分开定义计划、执行内容和投递目标。昂贵任务启动前校验渠道和配置，配置错误只告警一次 |
| [ChatGPT Tasks](https://help.openai.com/en/articles/10291617-tasks-in-chatgpt) · [Pulse](https://openai.com/index/introducing-chatgpt-pulse/) | 条件监控保存历史和停止条件。主动摘要支持反馈与退出 |
| [Anthropic 长程执行实践](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents) | 借鉴跨上下文分段推进、外部进度和验证证据。个人助手需另外处理授权与等待 |
| [Temporal Schedule](https://docs.temporal.io/schedule) · [AWS Transactional Outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) | 错过窗口与重叠策略独立建模。业务与投递意图原子提交，消费者幂等 |
| [Electron Notification](https://www.electronjs.org/docs/latest/api/notification) | 调用 show、收到展示事件、用户确认是不同证据 |

## 冻结后的变更

001-A 的范围、参数和通过条件以 [行为规格](001-reliable-reminders/spec.md) 和[验证清单](001-reliable-reminders/tasks.md)为准。新增需求进入后续评审。确需变更冻结项时，先记录原因、受影响编号及验收差异，经确认后升版同步三份文档。补充实现细节或修正文案不得改变通过条件。B、C 的设计变更不自动扩大 A。

## 后续 SDD 约定

- 一个可交付场景一个编号目录。状态依次为草案、就绪、开发中、已验证。需求变动先修订 spec 的行为与验收，再更新 plan 和 tasks，保留变更原因。
- 就绪条件为范围、失败行为、权限边界和验收明确，每条需求有验收编号，每个验收有任务。影响用户承诺的争议先列出决策和影响。
- 实施时先写失败测试，再做最小改动。每项任务记录命令、结果、未验证项。不得以代码写完替代验收，不自动提交 Git。
- 完成条件为验收与回归通过，数据库升级和恢复可演练，核心路径有日志与指标，新增模块单测覆盖率目标至少 80%。未达标需列出缺口和补测计划。
