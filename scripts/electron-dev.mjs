#!/usr/bin/env node
/**
 * 开发态 Electron 启动入口：
 * 1. 复用 configureDevInstance 剥离父终端可能继承的正式版 BERTH_* / TMUX 环境变量，
 *    强制隔离到 ~/.berth-dev 与独立 dev termd/gui socket，避免与正式版 Berth 冲突。
 * 2. 默认自带前端热更新：未显式指定 BERTH_RENDERER_URL 时，若 127.0.0.1:3000 尚未运行，
 *    自动拉起 `pnpm dev` 并在就绪后注入 BERTH_RENDERER_URL；Electron 退出时一并清理。
 */

import { spawn } from "node:child_process"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { configureDevInstance } from "./dev-instance-env.mjs"

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, "..")
const electronDir = resolve(repoRoot, "electron")
const DEFAULT_RENDERER_URL = "http://127.0.0.1:3000"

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

async function isUrlReady(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1000) })
    return res.status < 500
  } catch {
    return false
  }
}

let devChild = null
let cleanedUp = false

function stopOwnedDevServer() {
  if (cleanedUp || !devChild || devChild.exitCode !== null) return
  cleanedUp = true
  try {
    if (process.platform === "win32") {
      devChild.kill("SIGTERM")
    } else if (devChild.pid) {
      // 结束整个进程组，避免 Next.js 子进程残留占端口
      process.kill(-devChild.pid, "SIGTERM")
    }
  } catch {
    // 进程已退出
  }
}

async function ensureDevRendererUrl() {
  if (env.BERTH_RENDERER_URL) return env.BERTH_RENDERER_URL
  if (await isUrlReady(DEFAULT_RENDERER_URL)) {
    return DEFAULT_RENDERER_URL
  }

  devChild = spawn("pnpm", ["dev"], {
    cwd: repoRoot,
    env,
    stdio: "inherit",
    detached: process.platform !== "win32",
  })

  let devExited = false
  let devExitCode = 1
  devChild.once("exit", (code) => {
    devExited = true
    devExitCode = code ?? 1
  })

  while (!devExited) {
    if (await isUrlReady(DEFAULT_RENDERER_URL)) {
      return DEFAULT_RENDERER_URL
    }
    await new Promise((r) => setTimeout(r, 400))
  }

  throw new Error(`pnpm dev exited early with code ${devExitCode}`)
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    stopOwnedDevServer()
    process.exit(128)
  })
}

async function main() {
  env.BERTH_RENDERER_URL = await ensureDevRendererUrl()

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
    stopOwnedDevServer()
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 0)
  })
}

main().catch((error) => {
  stopOwnedDevServer()
  console.error(
    "[electron-dev]",
    error instanceof Error ? error.message : error
  )
  process.exit(1)
})
