#!/usr/bin/env bash
# 本地 OpenMAIC：课程库与原生课程播放器（D5 用）。跑在 http://127.0.0.1:3000。
# 路径统一走 deps-config（deps.json > 环境变量 > vendor/OpenMAIC > 历史路径），
# 通过固定的 Node/tsx CLI 读取同一份解析结果。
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

APP="${REINLAB_OPENMAIC_DIR:-${OPENMAIC_APP:-$(dep_cli path openmaic)}}"
if [ -z "$APP" ]; then
  APP="$HOME/Documents/Codex/2026-09-26/new-chat/outputs/OpenMAIC"
fi
if [ ! -d "$APP" ]; then
  echo "OPENMAIC_APP_NOT_FOUND: $APP" >&2
  exit 1
fi

SUP="${REINLAB_OPENMAIC_SUP:-$(dep_cli openmaic-sup)}"
if [ -z "$SUP" ]; then
  if [ "$(uname -s)" = "Darwin" ]; then
    SUP="$HOME/Library/Application Support/ReinLab/OpenMAIC"
  else
    SUP="$HOME/.local/state/reinlab/OpenMAIC"
  fi
fi
PGBIN="${REINLAB_PG16_BIN:-$(dep_cli openmaic-pg-bin)}"
if [ -z "$PGBIN" ]; then
  if [ -d /opt/homebrew/opt/postgresql@16/bin ]; then
    PGBIN=/opt/homebrew/opt/postgresql@16/bin
  elif [ -d /opt/homebrew/opt/postgresql@17/bin ]; then
    PGBIN=/opt/homebrew/opt/postgresql@17/bin
  else
    PGBIN=/usr/lib/postgresql/16/bin
  fi
fi
PGDATA="${REINLAB_OPENMAIC_PG_DATA:-$SUP/pg16-data}"
PGPORT="${REINLAB_OPENMAIC_PG_PORT:-55433}"
PORT="${REINLAB_OPENMAIC_PORT:-$(dep_cli port openmaic)}"
PORT="${PORT:-3000}"
mkdir -p "$SUP"

# 1) 课程库的 postgres（pg16-data）；Linux 可通过 REINLAB_PG16_BIN / REINLAB_OPENMAIC_PG_DATA 显式指定。
if ! lsof -nP -iTCP:"$PGPORT" -sTCP:LISTEN >/dev/null 2>&1; then
  if [ -x "$PGBIN/pg_ctl" ] && [ -d "$PGDATA" ]; then
    "$PGBIN/pg_ctl" -D "$PGDATA" -l "$SUP/postgres.log" -o "-p $PGPORT" start >/dev/null
  elif [ ! -x "$PGBIN/pg_ctl" ]; then
    echo "PG16_BIN_NOT_FOUND: $PGBIN/pg_ctl" >&2
    exit 1
  fi
fi
# 2) OpenMAIC 本体：dev 模式才会带上 /api/reinlab/* 导出端点
# 使用 detached: true 真正脱离当前进程组，避免调用方退出后带走 next dev。
if ! curl -sf -m 2 "http://127.0.0.1:${PORT}/api/reinlab/health" >/dev/null 2>&1; then
  if [ -n "$NODE" ] && [ -x "$NODE" ]; then
    APP="$APP" SUP="$SUP" PORT="$PORT" "$NODE" -e '
      const fs = require("node:fs");
      const { spawn } = require("node:child_process");
      const out = fs.openSync(process.env.SUP + "/openmaic-dev.log", "a");
      const child = spawn("npx", ["next", "dev", "-p", process.env.PORT, "-H", "127.0.0.1"], {
        cwd: process.env.APP,
        detached: true,
        stdio: ["ignore", out, out],
        env: { ...process.env, PORT: process.env.PORT, HOSTNAME: "127.0.0.1" },
      });
      child.unref();
      fs.closeSync(out);
    '
  else
    ( cd "$APP" && PORT="$PORT" HOSTNAME=127.0.0.1 nohup npx next dev -p "$PORT" -H 127.0.0.1 \
        </dev/null > "$SUP/openmaic-dev.log" 2>&1 & )
  fi
  for _ in $(seq 1 60); do
    curl -sf -m 2 "http://127.0.0.1:${PORT}/api/reinlab/health" >/dev/null 2>&1 && break
    sleep 2
  done
fi
curl -sf -m 4 "http://127.0.0.1:${PORT}/api/reinlab/health" >/dev/null \
  && echo "{\"code\":\"OPENMAIC_READY\",\"origin\":\"http://127.0.0.1:${PORT}\"}" \
  || { echo '{"code":"OPENMAIC_UNAVAILABLE"}' >&2; exit 1; }
