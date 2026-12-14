#!/usr/bin/env bash
# 用户资产（专家、提示词、Skills、MCP、记忆、插件 state…）只在 BERTH_HOME，不在应用数据目录。
# 正式版两者是不同目录（dev 里相同，测不出来），用 `data_dir.join("experts")` 之类会读写到错的地方。
# 应改用 `berth_home_dir()` / `plugin_state_dir()`。
set -euo pipefail
cd "$(dirname "$0")/.."

pattern='data_dir\)?\s*\.join\(\s*"(experts|prompts|skills|mcp|memory|tools|plugins|state|knowledge|guides|hooks|commands)"'
if hits=$(git grep -nE "$pattern" -- 'src-tauri/*.rs'); then
  echo "$hits" >&2
  echo "check-berth-home-paths: 用户资产要从 berth_home_dir() / plugin_state_dir() 取，不能拼在应用数据目录下" >&2
  exit 1
fi
