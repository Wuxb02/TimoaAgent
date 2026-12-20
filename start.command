#!/bin/bash
set -euo pipefail
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")"
root="$PWD"

for port in 8765 5173; do
    if lsof -nP -iTCP:"$port" -sTCP:LISTEN; then
        echo "端口 $port 已占用，请先退出已有服务。" >&2
        exit 1
    fi
done

cd "$root/backend"
if [[ ! -x .venv/bin/python ]]; then
    uv venv --python 3.12
fi
uv pip install --python .venv/bin/python -r requirements-dev.txt

cd "$root/desktop"
electron=node_modules/electron/dist/Electron.app/Contents/MacOS/Electron
if [[ ! -x "$electron" || ! -x node_modules/.bin/vite ||
      package-lock.json -nt node_modules/.package-lock.json ]]; then
    npm ci --no-audit --no-fund
fi
node_modules/.bin/tsc -p tsconfig.electron.json

children=()
cleanup() {
    for pid in "${children[@]}"; do
        kill "$pid" 2>/dev/null || true
    done
    wait
}
wait_ready() {
    for ((i=0; i<150; i++)); do
        kill -0 "$1" 2>/dev/null || break
        if curl --noproxy '*' -fs --max-time 1 "$2" >/dev/null; then
            return
        fi
        sleep 0.2
    done
    echo "服务启动失败，请检查上方日志 $2" >&2
    exit 1
}

(cd "$root/backend" && exec .venv/bin/python -m kore_next.server --host 127.0.0.1 --port 8765) &
children+=("$!")
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
wait_ready "$!" http://127.0.0.1:8765/health
node_modules/.bin/vite --strictPort &
children+=("$!")
wait_ready "$!" http://127.0.0.1:5173/
echo "按 Command+Q 退出应用并停止本次启动的服务。"
unset ELECTRON_RUN_AS_NODE
"$electron" . &
children+=("$!")
wait "$!"
