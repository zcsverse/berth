#!/usr/bin/env node
/**
 * 开发态 Electron 启动入口：
 * 1. 复用 configureDevInstance 剥离父终端可能继承的正式版 BERTH_* / TMUX 环境变量，
 *    强制隔离到 ~/.berth-dev 与独立 dev termd/gui socket，避免与正式版 Berth 冲突。
 * 2. 默认自带前端热更新：未显式指定 BERTH_RENDERER_URL 时，若 127.0.0.1:3000 尚未运行，
 *    自动拉起 `pnpm dev` 并在就绪后注入 BERTH_RENDERER_URL；Electron 退出时一并清理。
 * 3. 先编译 `berth-desktop-host` 再启动；之后 `src-tauri/` 有改动就增量编译，由 Electron 侧的
 *    `host-watcher.cjs` 热替换宿主。`electron/*.cjs` 有改动就重启 Electron（未保存的文件仍会先问）。
 */

import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { configureDevInstance } from "./dev-instance-env.mjs"
import { watchSources } from "./dev-watch.mjs"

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
let electronChild = null
let buildChild = null
let restartRequested = false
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
    electronChild?.kill("SIGTERM")
    buildChild?.kill("SIGTERM")
    stopOwnedDevServer()
    process.exit(128)
  })
}

/** 装着的 Electron 与 package.json 不一致（刚升级或拉了新代码）时先装好，免得旧壳配新代码。 */
function ensureElectronInstalled() {
  const read = (file) => {
    try {
      return JSON.parse(readFileSync(resolve(electronDir, file), "utf8"))
    } catch {
      return null
    }
  }
  const wanted = read("package.json").devDependencies.electron
  if (read("node_modules/electron/package.json")?.version === wanted) return
  console.log(`[electron-dev] 安装 Electron ${wanted}`)
  const { status } = spawnSync(
    "npm",
    ["--prefix", electronDir, "install", "--no-audit", "--no-fund"],
    { cwd: repoRoot, stdio: "inherit" }
  )
  if (status !== 0) process.exit(status ?? 1)
}

/** 增量编译宿主。失败只报告：已有旧二进制就继续用它，改好后会再编译。 */
function buildHost() {
  console.log("[electron-dev] 编译 berth-desktop-host")
  return new Promise((done) => {
    buildChild = spawn("cargo", ["build", "-p", "berth-desktop-host"], {
      cwd: resolve(repoRoot, "src-tauri"),
      // 用原始环境：混入 dev 实例变量会让 build script 与手动 cargo 互相判过期
      env: { CARGO_BUILD_JOBS: "4", ...process.env },
      stdio: ["ignore", "inherit", "inherit"],
    })
    buildChild.once("error", (error) => {
      buildChild = null
      console.error(`[electron-dev] 无法运行 cargo: ${error.message}`)
      done()
    })
    buildChild.once("exit", (code) => {
      buildChild = null
      if (code !== 0) console.error("[electron-dev] 宿主编译失败，沿用旧版")
      done()
    })
  })
}

function restartElectron(files) {
  // 改到一半的文件不拿去重启
  const broken = files.some(
    (file) =>
      existsSync(file) &&
      spawnSync(process.execPath, ["--check", file], { stdio: "inherit" })
        .status !== 0
  )
  if (broken || !electronChild) return
  console.log("[electron-dev] Electron 主进程代码已改动，重启")
  restartRequested = true
  electronChild.kill("SIGTERM")
}

function startElectron() {
  const extraArgs = process.argv.slice(2)
  const needsNoSandbox =
    process.platform === "linux" && !extraArgs.includes("--no-sandbox")
  const args = [
    ".",
    ...(needsNoSandbox ? ["--no-sandbox"] : []),
    // 与安装包一致（electron-builder.yml 的 linux.executableArgs）
    ...(process.platform === "linux" ? ["--ozone-platform=x11"] : []),
    ...extraArgs,
  ]
  // 直接起 Electron 而不经 npm：重启信号要送到它本身，不能只结束中间的 shell
  const electronBin = createRequire(resolve(electronDir, "package.json"))(
    "electron"
  )
  electronChild = spawn(electronBin, args, {
    cwd: electronDir,
    env,
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  })
  // 用户在未保存确认里点了取消：这次不重启，之后正常退出也不能再拉起来
  electronChild.on("message", (message) => {
    if (message === "quit-cancelled") restartRequested = false
  })
  electronChild.on("exit", (code, signal) => {
    electronChild = null
    if (restartRequested) {
      restartRequested = false
      startElectron()
      return
    }
    buildChild?.kill("SIGTERM")
    stopOwnedDevServer()
    if (signal) {
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 0)
  })
}

async function main() {
  ensureElectronInstalled()
  // 显式指定了宿主二进制时不归这里编译
  const ownsHost = !env.BERTH_HOST_BIN
  // 先挂监听再编译，首次编译期间的改动才不会漏
  let firstBuild = null
  if (ownsHost) {
    watchSources(resolve(repoRoot, "src-tauri"), {
      match: (file) => /\.(rs|toml|json|md|js|html)$/.test(file),
      onChange: async () => {
        await firstBuild
        await buildHost()
      },
    })
    firstBuild = buildHost()
  }
  const [rendererUrl] = await Promise.all([ensureDevRendererUrl(), firstBuild])
  env.BERTH_RENDERER_URL = rendererUrl

  watchSources(electronDir, {
    recursive: false,
    match: (file) => file.endsWith(".cjs") && !file.endsWith(".test.cjs"),
    onChange: restartElectron,
  })
  startElectron()
}

main().catch((error) => {
  stopOwnedDevServer()
  console.error(
    "[electron-dev]",
    error instanceof Error ? error.message : error
  )
  process.exit(1)
})
