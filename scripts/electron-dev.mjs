#!/usr/bin/env node
/**
 * 开发态 Electron 启动入口：
 * 复用 configureDevInstance 剥离父终端可能继承的正式版 BERTH_* / TMUX 环境变量，
 * 强制隔离到 ~/.berth-dev 与独立 dev termd/gui socket，避免与正式版 Berth 冲突。
 */

import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { configureDevInstance } from "./dev-instance-env.mjs"

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, "..")
const electronDir = resolve(repoRoot, "electron")

const env = { ...process.env }
configureDevInstance(env)
env.BERTH_INSTANCE = "dev"

// 清理父终端（如在正式版 Berth 终端内启动 dev）可能遗留的终端/启动上下文变量
for (const name of [
  "TMUX",
  "TMUX_PROGRAM",
  "BERTH_AGENT_TTY",
  "BERTH_LAUNCH_MANIFEST",
  "BERTH_LAUNCH_RECORD",
]) {
  delete env[name]
}

const extraArgs = process.argv.slice(2)
const needsNoSandbox =
  process.platform === "linux" && !extraArgs.includes("--no-sandbox")
const npmArgs = [
  "--prefix",
  electronDir,
  "start",
  "--",
  ...(needsNoSandbox ? ["--no-sandbox"] : []),
  ...extraArgs,
]

const child = spawn("npm", npmArgs, {
  cwd: repoRoot,
  env,
  stdio: "inherit",
})

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})
