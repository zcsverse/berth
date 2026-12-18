#!/usr/bin/env bash
# 正式版 Linux Electron .deb 启动冒烟门禁（供 .github/workflows/release.yml 在发布草稿前执行，
# 也可在本地 Ubuntu 24.04 上直接传 .deb 路径手动验证）：
#   1. 真实安装 .deb，验证 dpkg 依赖与安装后的 Electron 主程序路径；
#   2. 验证内置 resources/bin/berth-desktop-host 与 resources/bin/berth-cli 可执行，并跑 berth-cli --version；
#   3. 在隔离目录与 xvfb 下真实启动 Electron（--no-sandbox），等待 berth-desktop-host 就绪与 DesktopRPC 建连；
#   4. 断言无致命启动异常、宿主熔断或渲染层脚本致命错误，且主窗口在正式 CSP 下能编译 WASM。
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

echo "smoke: locating installed Electron binary"
app_bin=""
for candidate in /opt/Berth/berth /usr/bin/berth "$(command -v berth 2>/dev/null || true)"; do
  if [ -n "$candidate" ] && [ -x "$candidate" ]; then
    app_bin="$candidate"
    break
  fi
done
if [ -z "$app_bin" ]; then
  pkg_name=$(dpkg-deb -f "$deb" Package)
  app_bin=$(dpkg -L "$pkg_name" | grep -E '^/usr/bin/|^/opt/Berth/[^/]+$' | while IFS= read -r p; do
    base=$(basename "$p")
    if [ -f "$p" ] && [ -x "$p" ] && [ "$base" != "chrome-sandbox" ] && [ "$base" != "chrome_crashpad_handler" ]; then
      echo "$p"
      break
    fi
  done)
fi
[ -n "$app_bin" ] && [ -x "$app_bin" ] || {
  echo "smoke: failed to locate installed Berth Electron binary" >&2
  exit 1
}

app_real=$(realpath "$app_bin")
app_dir=$(dirname "$app_real")
host_bin="$app_dir/resources/bin/berth-desktop-host"
cli_bin="$app_dir/resources/bin/berth-cli"

echo "smoke: verifying installed binaries ($app_real)"
test -x "$host_bin"
test -x "$cli_bin"
"$cli_bin" --version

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
export BERTH_G1_STATUS_FILE="$tmp/status.json"
mkdir -p "$BERTH_HOME" "$BERTH_DATA_DIR" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME"

dump_diagnostics() {
  echo "=== smoke: stdout/stderr ==="
  cat "$tmp/stdout.log" 2>/dev/null || true
  echo "=== smoke: status.json ==="
  cat "$tmp/status.json" 2>/dev/null || true
  echo "=== smoke: berth logs ==="
  cat "$BERTH_DATA_DIR"/logs/berth.*.log 2>/dev/null || true
}

echo "smoke: launching $app_bin under xvfb"
dbus-run-session -- xvfb-run -a -s "-screen 0 1280x900x24" \
  "$app_bin" --no-sandbox >"$tmp/stdout.log" 2>&1 &
app_pid=$!

host_ready=false
rpc_ready=false
for _ in $(seq 1 90); do
  if ! kill -0 "$app_pid" 2>/dev/null; then
    echo "smoke: Berth exited prematurely" >&2
    dump_diagnostics
    exit 1
  fi
  if grep -qs '\[berth-desktop-host\] ready on 127\.0\.0\.1:' "$BERTH_DATA_DIR"/logs/berth.*.log 2>/dev/null || \
     grep -qs '\[electron\] host ready on 127\.0\.0\.1:' "$tmp/stdout.log" 2>/dev/null; then
    host_ready=true
  fi
  if grep -qs '\[desktop-rpc\] Electron main connected' "$BERTH_DATA_DIR"/logs/berth.*.log 2>/dev/null; then
    rpc_ready=true
  fi
  if $host_ready && $rpc_ready; then
    break
  fi
  sleep 0.5
done

if ! $host_ready; then
  echo "smoke: timed out waiting for berth-desktop-host readiness" >&2
  dump_diagnostics
  exit 1
fi

if ! $rpc_ready; then
  echo "smoke: timed out waiting for DesktopRPC connection from Electron main" >&2
  dump_diagnostics
  exit 1
fi

# 再留 2 秒让首屏挂载后的异步控制台错误落盘，并确认进程仍存活。
sleep 2
if ! kill -0 "$app_pid" 2>/dev/null; then
  echo "smoke: Berth crashed shortly after startup" >&2
  dump_diagnostics
  exit 1
fi

if grep -Eiq '\[electron\] fatal startup error|host circuit breaker opened' "$tmp/stdout.log" 2>/dev/null; then
  echo "smoke: fatal Electron startup error detected" >&2
  dump_diagnostics
  exit 1
fi

if [ -f "$tmp/status.json" ]; then
  if grep -Eiq 'Content Security Policy|SyntaxError|ReferenceError|ChunkLoadError|Uncaught' "$tmp/status.json" 2>/dev/null; then
    echo "smoke: fatal renderer JS error detected in status.json" >&2
    dump_diagnostics
    exit 1
  fi
fi

# 首屏不一定渲染代码块，直接看主进程在主窗口里做的 WASM 编译探测（Shiki 依赖 'wasm-unsafe-eval'）
if ! grep -Eq '"wasmProbe": "ok"' "$tmp/status.json" 2>/dev/null; then
  echo "smoke: main window cannot compile WebAssembly under the app CSP" >&2
  dump_diagnostics
  exit 1
fi

echo "smoke: PASS — Electron shell, berth-desktop-host, berth-cli, and DesktopRPC verified"
