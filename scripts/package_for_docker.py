"""Create a source bundle with Docker files, tests and the native macOS helper."""

from __future__ import annotations

import argparse
import re
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
TOP_FILES = ("Dockerfile", "compose.yaml", ".dockerignore", "README.md", "docs/SKILL_RSI.md")
BACKEND_FILES = ("backend/requirements.txt", "backend/requirements-dev.txt", "backend/pyproject.toml",
                 "backend/Dockerfile.rsi", "backend/Dockerfile.rsi.dockerignore")
NATIVE_FILES = ("native/macos-computer-helper/Package.swift",)
SCRIPT_FILES = ("scripts/package_for_docker.py", "scripts/start.ps1")
DESKTOP_FILES = (
    "desktop/package.json", "desktop/package-lock.json", "desktop/index.html",
    "desktop/vite.config.ts", "desktop/vitest.config.ts", "desktop/tsconfig.json", "desktop/tsconfig.electron.json",
)
GUIDE = """# TimoaAgent Docker 与评测

解压后进入本目录，在有 Docker 的机器上运行：

```sh
docker compose build
docker compose up -d
```

服务默认只监听本机 127.0.0.1:8765。首次启动前，通过环境变量设置
`KORENEXT_PROVIDER`、`KORENEXT_MODEL`、`KORENEXT_API_KEY` 和
`KORENEXT_BASE_URL`。不要把真实密钥写回本压缩包。

长期记忆默认用本地 FTS5 召回；如需向量召回，可另行设置
`KORENEXT_MEMORY_EMBEDDING_MODEL`、`KORENEXT_MEMORY_EMBEDDING_BASE_URL`、
`KORENEXT_MEMORY_EMBEDDING_API_KEY`。启用时，记忆正文会发送至该服务；
有个人信息请使用你信任的本地嵌入服务。记忆 Markdown 存于 Docker 数据卷。

评测需要主机上的 Python 3.12、Docker、`datasets`，以及两个基准各自的官方评分器。
从本目录执行：

```sh
python -m pip install datasets
docker build -t koreagent:benchmark .
PYTHONPATH=backend python -m kore_next.benchmark swebench --limit 1 --output runs/swe-smoke.jsonl
PYTHONPATH=backend python -m kore_next.benchmark featurebench --limit 1 --output runs/feature-smoke.jsonl
```

Windows PowerShell 中先运行 `$env:PYTHONPATH='backend'`，然后用
`py -3.12 -m kore_next.benchmark ...`。去掉 `--limit 1` 可运行全量任务。
预测文件交给官方 `swebench eval verified` 或 `fb eval --split fast` 评分。
评测仅开放本地仓库工具，禁用 web_search、HTTP、MCP 与电脑工具；任务提示要求检查源码、修改、测试及检查 diff。
更新后请重新构建 koreagent:benchmark 镜像，并用新的输出文件重跑；--resume 会跳过已经有预测行的题目。

压缩包包含 backend/tests 和 native/macOS Helper 源码。运行后端测试：

```sh
cd backend
python -m pip install -r requirements-dev.txt
python -m pytest
```

macOS 上进入 native/macos-computer-helper，执行 swift build -c release 和 swift test。
原生电脑控制需要 macOS 及系统辅助功能/屏幕录制权限，不在 Linux Docker 容器中运行。
"""


def selected_files() -> list[Path]:
    names = [*TOP_FILES, *BACKEND_FILES, *SCRIPT_FILES, *DESKTOP_FILES, *NATIVE_FILES]
    for folder in ("backend/kore_next", "backend/tests"):
        names += [p.relative_to(ROOT).as_posix() for p in (ROOT / folder).rglob("*.py") if "__pycache__" not in p.parts]
    for folder in ("native/macos-computer-helper/Sources", "native/macos-computer-helper/Tests"):
        names += [p.relative_to(ROOT).as_posix() for p in (ROOT / folder).rglob("*.swift")]
    for folder in ("desktop/src", "desktop/electron"):
        names += [p.relative_to(ROOT).as_posix() for p in (ROOT / folder).rglob("*") if p.is_file()]
    files = [ROOT / name for name in sorted(set(names))]
    for path in files:
        if not path.is_file() or path.is_symlink():
            raise ValueError(f"Expected regular source file: {path}")
    return files


def scan(files: list[Path]) -> None:
    patterns = {
        "private key": re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"),
        "credential": re.compile(rb"(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16})"),
        "local user path": re.compile(rb"(?:[A-Za-z]:\\Users\\|/home/|/Users/)[A-Za-z0-9_.-]+"),
    }
    findings = []
    for path in files:
        data = path.read_bytes()
        for label, pattern in patterns.items():
            if pattern.search(data):
                findings.append(f"{path.relative_to(ROOT).as_posix()}: {label}")
    if findings:
        raise ValueError("Potential private data found; package not created:\n" + "\n".join(findings))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    files = selected_files()
    scan(files)
    output = args.output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in files:
            archive.write(path, f"TimoaAgent/{path.relative_to(ROOT).as_posix()}")
        archive.writestr("TimoaAgent/RUN_ON_DOCKER.md", GUIDE)
    with zipfile.ZipFile(output) as archive:
        bad = archive.testzip()
        if bad:
            raise ValueError(f"Corrupted zip entry: {bad}")
    print(f"Created {output} ({len(files) + 1} files, {output.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
