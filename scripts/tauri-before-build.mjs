#!/usr/bin/env node
// Tauri 正式打包前置入口：细粒度控制跳过前端 / sidecar，避免 CI 整条置空 beforeBuildCommand 漏掉后续新增步骤。
import { spawnSync } from "node:child_process"
import process from "node:process"

function run(cmd, args) {
  const res = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && cmd === "pnpm",
  })
  if (res.error) throw res.error
  if (res.status !== 0) process.exit(res.status ?? 1)
}

if (process.env.BERTH_SKIP_FRONTEND !== "1") {
  run("pnpm", ["build"])
} else {
  console.log(
    "[tauri-before-build] BERTH_SKIP_FRONTEND=1: skipping frontend build"
  )
}

if (process.env.BERTH_SKIP_SIDECAR !== "1") {
  run(process.execPath, ["src-tauri/scripts/prepare-sidecars.mjs"])
} else {
  console.log(
    "[tauri-before-build] BERTH_SKIP_SIDECAR=1: skipping sidecar staging"
  )
}
