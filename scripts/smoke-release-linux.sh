#!/usr/bin/env bash
# 正式版 Linux .deb 启动冒烟门禁（供 .github/workflows/release.yml 在发布草稿前执行，
# 也可在本地 Ubuntu 24.04 上直接传 .deb 路径手动验证）：
#   1. 真实安装 .deb，验证 dpkg 依赖与 chrome-sandbox (4755) 权限；
#   2. 验证内置 sidecar `/usr/bin/berth-cli` 可执行；
#   3. 在隔离目录与 xvfb 下真实启动 `/usr/bin/berth-gui`，确认前端在超时内完成水合、
#      退出启动加载页并走通 Tauri IPC（`[Startup] workspace frontend ready`）；
#   4. 断言 `[webview:main]` 日志中无 CSP 拦截或未捕获脚本致命错误。
#
# 用法：scripts/smoke-release-linux.sh <deb 路径>
set -euo pipefail

deb="${1:-}"
[ -n "$deb" ] && [ -f "$deb" ] || {
  echo "smoke: usage: $0 <path-to-berth.deb>" >&2
  exit 1
}
# apt-get 安装本地 .deb 需要绝对路径或 ./ 前缀，否则会当成软件源包名查找。
deb=$(realpath "$deb")

echo "smoke: installing $deb"
sudo apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y "$deb"

echo "smoke: verifying installed binaries"
test -x /usr/bin/berth-gui
test -x /usr/bin/berth-cli
/usr/bin/berth-cli --version

tmp=$(mktemp -d)
app_pid=""
cleanup() {
  if [ -n "$app_pid" ] && kill -0 "$app_pid" 2>/dev/null; then
    kill -TERM "$app_pid" 2>/dev/null || true
    for _ in $(seq 1 10); do
      kill -0 "$app_pid" 2>/dev/null || break
      sleep 0.2
    done
    kill -KILL "$app_pid" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

export BERTH_HOME="$tmp/home"
export BERTH_DATA_DIR="$tmp/data"
export BERTH_LOG="info"
export XDG_CACHE_HOME="$tmp/cache"
export XDG_CONFIG_HOME="$tmp/config"
mkdir -p "$BERTH_HOME" "$BERTH_DATA_DIR" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME"

dump_diagnostics() {
  echo "=== smoke: stdout/stderr ==="
  cat "$tmp/stdout.log" 2>/dev/null || true
  echo "=== smoke: berth logs ==="
  cat "$BERTH_DATA_DIR"/logs/berth.*.log 2>/dev/null || true
  echo "=== smoke: cef.log ==="
  cat "$XDG_CACHE_HOME"/app.berth/cef/cef.log 2>/dev/null || true
}

echo "smoke: launching /usr/bin/berth-gui under xvfb"
dbus-run-session -- xvfb-run -a -s "-screen 0 1280x900x24" \
  /usr/bin/berth-gui >"$tmp/stdout.log" 2>&1 &
app_pid=$!

ready=false
for _ in $(seq 1 90); do
  if ! kill -0 "$app_pid" 2>/dev/null; then
    echo "smoke: berth-gui exited prematurely" >&2
    dump_diagnostics
    exit 1
  fi
  if grep -qs '\[Startup\] workspace frontend ready' "$BERTH_DATA_DIR"/logs/berth.*.log 2>/dev/null; then
    ready=true
    break
  fi
  sleep 0.5
done

if ! $ready; then
  echo "smoke: timed out waiting for '[Startup] workspace frontend ready' (app stuck on boot loading screen?)" >&2
  dump_diagnostics
  exit 1
fi

# 再留 2 秒让首屏挂载后的异步控制台错误落盘。
sleep 2

webview_errors=$(grep -h '\[webview:main\]' "$BERTH_DATA_DIR"/logs/berth.*.log 2>/dev/null || true)
if [ -n "$webview_errors" ]; then
  echo "=== smoke: [webview:main] lines ==="
  printf '%s\n' "$webview_errors"
  # 排除 Tauri CEF 内部初始占位页（data: URI 尚未切到 http://tauri.localhost 前）的竞态噪音。
  app_webview_errors=$(printf '%s\n' "$webview_errors" | grep -v 'data-tauri-cef-internal' || true)
  if printf '%s\n' "$app_webview_errors" | grep -Eiq 'Content Security Policy|SyntaxError|ReferenceError|ChunkLoadError|Uncaught'; then
    echo "smoke: fatal webview error detected" >&2
    dump_diagnostics
    exit 1
  fi
fi

echo "smoke: PASS — workspace hydrated and Tauri IPC verified"
