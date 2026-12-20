# Repository Guidelines

## 项目结构

- `backend/kore_next/` 提供 FastAPI 服务、代理运行时和 CLI。后端测试位于 `backend/tests/`，MCP 测试夹具位于其 `fixtures/` 子目录。
- `desktop/src/` 包含 React 界面、样式和前端测试。`desktop/electron/` 包含 Electron 主进程和预加载脚本。
- `native/macos-computer-helper/` 是 Swift Package，源码和测试分别位于 `Sources/` 和 `Tests/`。`scripts/` 提供启动和 Docker 打包脚本。

## 开发与构建

需要 Python 3.11+ 和 Node.js 20+。Windows 可从根目录运行 `.\scripts\start.ps1`。

- 在 `backend/` 的虚拟环境中运行 `python -m pip install -r requirements-dev.txt` 安装依赖，再用 `python -m kore_next.server` 启动服务。
- 在 `desktop/` 运行 `npm ci` 安装依赖，`npm run electron:dev` 启动桌面开发环境，`npm run typecheck` 检查类型，`npm run build` 构建界面和 Electron 代码。
- 在仓库根目录运行 `docker compose up --build -d` 构建并启动容器服务。

## 编码规范

Python 遵循 PEP 8，使用四空格缩进。模块、函数和变量使用 `snake_case`，类使用 `PascalCase`。在 `backend/` 运行 `ruff check .`。TypeScript 沿用相邻代码的格式，React 组件及其文件使用 `PascalCase`，函数和变量使用 `camelCase`。必要注释默认用中文，避免引入无必要的兜底或兼容逻辑。

## 测试

- 后端在 `backend/` 运行 `python -m pytest`，使用 pytest 和 pytest-asyncio，文件命名为 `test_*.py`。
- 桌面端在 `desktop/` 运行 `npm test`，使用 Vitest，测试与源码同目录，命名为 `*.test.ts` 或 `*.test.tsx`。
- 原生助手在 macOS 上进入 Swift Package 目录运行 `swift test`。单元测试覆盖率建议达到 80%，审查时指出覆盖缺口并建议补充用例。

## 提交与拉取请求

提交消息遵循 Angular 格式 `<type>(<scope>): <subject>`，例如 `fix(desktop): handle approval window closure`。代理仅提供提交消息，由贡献者自行提交。拉取请求应说明变更目的、影响范围和验证结果，有关联议题时附链接，界面变更附截图。

## 本地配置

将模型密钥保存在应用设置或本地 `backend/.env` 中。提交前检查差异，避免纳入凭据和 `backend/.koreagent-next/` 下的运行数据。
