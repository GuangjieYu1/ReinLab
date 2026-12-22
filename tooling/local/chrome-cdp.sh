#!/usr/bin/env bash
# 启动 ReinLab 专用无弹窗 Chrome 远程调试窗口（默认 9223 端口 + 独立 Profile 目录）。
# 因为使用非默认 --user-data-dir，Chrome 不会弹出「要允许远程调试吗？」确认框，
# 且与个人日常 Chrome 的 Cookie（网银/邮箱等）完全隔离。
# 路径/端口统一经 deps-config CLI 解析（deps.json > 环境变量 > 历史默认）。

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NODE="${REINLAB_NODE_BIN:-}"
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  NODE="$(ls -d "$HOME"/.local/share/reinlab/toolchains/node-v22.*/bin/node 2>/dev/null | sort -r | head -n 1 || true)"
fi
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  NODE="$(command -v node || true)"
fi

dep_cli() {
  if [ -n "$NODE" ] && [ -x "$NODE" ] && [ -f "$ROOT/services/control/src/infra/deps-cli.ts" ]; then
    (cd "$ROOT" && "$NODE" --import tsx services/control/src/infra/deps-cli.ts "$@" 2>/dev/null) || true
  fi
}

PORT="${REINLAB_CHROME_CDP_PORT:-$(dep_cli port chrome_cdp)}"
PORT="${PORT:-9223}"
PROFILE_DIR="${REINLAB_CHROME_PROFILE_DIR:-$(dep_cli path chrome_cdp)}"
PROFILE_DIR="${PROFILE_DIR:-$HOME/.local/state/reinlab/chrome-profile}"
CHROME_BIN="${REINLAB_CHROME_BIN:-$(dep_cli chrome-bin)}"
if [ -z "$CHROME_BIN" ] && [ "$(uname -s)" = "Darwin" ]; then
  CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
fi

if curl -sf --max-time 1 "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
  echo "CHROME_CDP_READY http://127.0.0.1:${PORT} (already running, profile=${PROFILE_DIR})"
  exit 0
fi

if [ -L "$PROFILE_DIR" ]; then
  echo "CHROME_PROFILE_UNSAFE: $PROFILE_DIR 不能是符号链接" >&2
  exit 1
fi
mkdir -p "$PROFILE_DIR"
chmod 700 "$PROFILE_DIR"

if [ -z "$CHROME_BIN" ] || [ ! -x "$CHROME_BIN" ]; then
  echo "CHROME_NOT_FOUND: 未找到 Chrome 可执行文件：${CHROME_BIN:-（未解析）}" >&2
  exit 1
fi
nohup "$CHROME_BIN" \
  "--remote-debugging-port=${PORT}" \
  "--user-data-dir=${PROFILE_DIR}" \
  --no-first-run \
  --no-default-browser-check \
  --disable-background-timer-throttling \
  "about:blank" </dev/null >/dev/null 2>&1 &

for _ in $(seq 1 30); do
  if curl -sf --max-time 1 "http://127.0.0.1:${PORT}/json/version" >/dev/null 2>&1; then
    echo "CHROME_CDP_READY http://127.0.0.1:${PORT} (profile=${PROFILE_DIR})"
    exit 0
  fi
  sleep 0.4
done

echo "CHROME_CDP_TIMEOUT: 启动后 12s 内未检测到 127.0.0.1:${PORT}" >&2
exit 1
