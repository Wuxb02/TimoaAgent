# TimoaAgent

一套从零实现的长任务本地 AI Agent Harness。它提供 Electron 桌面工作区、Python Host、JSON-RPC 通信、长期运行管理、审批、自动化、交付物、记忆、扩展能力。

## 功能

- 对话与多步工具执行，支持流式回答、推理片段、工具状态、普通模式和无副作用计划模式
- 每个模型步骤的上下文预算检查、长工具结果压缩、滚动摘要，以及核心记忆/任务/Skill 上下文注入
- Run 生命周期、检查点、中断、恢复、用量统计、证据存档与完整 Trace；可按需查看持久化的模型输入和工具声明
- 敏感工具操作审批，电脑操作提供独立置顶审批窗口
- 一次性、间隔与 Cron 自动化
- 文件与 URL 交付物发布、预览和下载
- 长期记忆、核心记忆、运行后反思、容量维护、跨会话消息搜索，以及带步骤的持续任务
- Skill 安装、启停、删除、扩展预览导入和“重复成功任务 → 待审核 Skill 候选”学习闭环
- MCP Server 配置、启停、环境变量白名单、工作区约束和 macOS Seatbelt 策略；不支持隔离的平台默认拒绝启动需沙箱的进程
- OpenAI、DeepSeek、Qwen 和 Anthropic 模型配置
- macOS 应用观察、截图、可访问性元素树、元素引用点击、输入、按键、滚动、应用/窗口聚焦
- Computer Run 独占租约、Session 校验与过期 Observation 拒绝机制

## 知识与任务约束

- Agent 写入的长期记忆、运行后反思和重复成功任务提取的 Skill 均先生成候选。设置页提供来源、适用范围、敏感信息和提示词注入检查清单；人工确认前，候选不会进入模型上下文。升级前已有的未审核记忆会转为候选，原内容保留。
- 长期记忆保存在数据目录的 `memory/*.md`，启动时可从 Markdown 重建 SQLite 检索索引。每个 Run 根据当前请求、近期用户消息和活动任务召回最多 5 条已审核摘要，完整内容由 `memory_read` 按需读取。默认使用本地 FTS5；配置 `KORENEXT_MEMORY_EMBEDDING_MODEL`、`KORENEXT_MEMORY_EMBEDDING_BASE_URL` 和 `KORENEXT_MEMORY_EMBEDDING_API_KEY` 后，增加向量召回并用 RRF 合并排序。启用后，已审核记忆的标题、摘要和正文会发送给所配置的嵌入服务；含个人信息时应配置本地服务。向量服务失败时降级为 FTS5，不阻断 Run。旧版 SQLite 记忆首次启动会导出 Markdown。
- 核心记忆保存在数据目录的 `memory/CORE.md`，与普通记忆一同持久化；升级时会从旧数据库迁移。
- 项目 Wiki 记录带来源的项目事实和历史经验。文件来源必须位于 Agent 工作区且文件存在，Run 来源必须能找到对应记录。Wiki 只向模型展示已审核条目的索引，正文通过 `wiki_read` 按需读取。
- Wiki、记忆和 Skill 可以隔离；隔离后不再进入后续 Run 的上下文。Wiki 与记忆的修订会保留旧版并建立替代关系；Skill 安装会保存版本，可在设置页恢复为一个新版本。自动敏感信息与提示词注入检查只覆盖明显模式，仍需人工核查事实和上下文。
- Task Spec 记录目标、约束和验收条件。Run 开始时绑定一个 Spec 版本；Agent 的 `task_update` 不能改动这些字段，用户可在设置页创建新版本。已有 Run 保持原版本，后续 Run 绑定最新版本。

Host 暴露 `GET /health`、`WS /rpc`、截图读取和 artifact 下载接口。业务操作均通过 JSON-RPC 完成。

## Docker 本机部署

需要 Docker Engine 和 Compose。在项目根目录执行：

```bash
docker compose up --build -d
```

启动后打开 <http://127.0.0.1:8765>，在设置页配置模型密钥。也可以在项目根目录创建 `.env`，写入 `KORENEXT_PROVIDER`、`KORENEXT_MODEL`、`KORENEXT_API_KEY` 和 `KORENEXT_BASE_URL`，再启动 Compose。查看状态和日志：

```bash
docker compose ps
docker compose logs -f koreagent
```

容器使用命名卷保存数据库、工作区和用户 Skill。`docker compose down` 不会删除这些卷。端口只映射到宿主机的 `127.0.0.1:8765`

## macOS 一键启动

安装 `uv` 和 Node.js 20+（含 npm），确保端口 `8765` 和 `5173` 空闲。

在访达中双击项目根目录下的 [start.command](./start.command) 即可启动桌面应用。也可以在项目根目录的终端中运行：

```bash
./start.command
```

首次启动时，脚本会在缺少虚拟环境时创建 Python 3.12 环境，安装后端依赖并按需安装前端依赖。请保持终端窗口打开，等待后端和 Vite 就绪后，Electron 桌面窗口会自动打开。

在桌面应用中按 `Command + Q` 退出，脚本会一并停止本次启动的服务。

## Windows 开发启动

需要 Python 3.11+、Node.js 20+ 和 npm。在 PowerShell 中执行：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\start.ps1
```

也可以分别启动：

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements-dev.txt
.\.venv\Scripts\python -m kore_next.server

cd ..\desktop
npm install
npm run electron:dev
```

首次运行在 `backend/.koreagent-next` 创建数据库、设置、记忆、技能和交付物目录。

如果 `backend/.env` 不存在，启动脚本会从 `.env.example` 创建一个空白文件，不会覆盖已有配置。Qwen 可在应用“设置”页面直接配置，也可以填写：

```dotenv
KORENEXT_PROVIDER=OpenAI
KORENEXT_MODEL=GPT6.3Astra
KORENEXT_API_KEY=sk-你的密钥
KORENEXT_BASE_URL=
```

## 验证

```powershell
cd backend
python -m pytest
ruff check .
python -m compileall -q kore_next

cd ..\desktop
npm test
npm run typecheck
npm run build
```

## 基准评测

评测入口为 `backend/kore_next/benchmark.py`。它从 Hugging Face 读取 SWE-bench Verified 的 `test` 或 FeatureBench v1.1 的 `fast` 分片，每题启动一次性 Docker 容器，调用 TimoaAgent，收集补丁并写出预测 JSONL。评分仍交给两个基准的官方评测器。不要将 `KORENEXT_BENCHMARK_CONTAINER=true` 用于日常服务容器；该模式只为一次性题目容器开启 Shell 和文件写入。

主机需要 Docker、Python 3.12 和 `datasets`。先构建现有 Dockerfile，并设置模型配置：

```powershell
docker build -t koreagent:benchmark .
py -3.12 -m pip install datasets
$env:KORENEXT_PROVIDER = "openai"
$env:KORENEXT_MODEL = "你的模型名"
$env:KORENEXT_API_KEY = "你的密钥"
$env:KORENEXT_BASE_URL = "https://api.openai.com/v1"
```

从仓库根目录先各跑一题，确认推理和评分环境：

```powershell
$env:PYTHONPATH = "backend"
py -3.12 -m kore_next.benchmark swebench --instance-id sympy__sympy-20590 --output runs/swe-smoke.jsonl
py -3.12 -m kore_next.benchmark featurebench --limit 1 --output runs/feature-smoke.jsonl
```

全部题目去掉 `--instance-id` 或 `--limit`。SWE-bench 的预测文件可交给 `swebench eval verified -p runs/swe-smoke.jsonl --run-id koreagent-smoke -j 1`；FeatureBench 的预测文件可交给 `fb eval -p runs/feature-smoke.jsonl --split fast --data-version v1.1`。
