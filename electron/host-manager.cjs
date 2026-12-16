"use strict"

const { spawn } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const readline = require("node:readline")

const HANDSHAKE_TIMEOUT_MS = 10_000
const DEFAULT_RESTART_WINDOW_MS = 30_000
const DEFAULT_MAX_RESTARTS = 3
const DEFAULT_RESTART_DELAY_MS = 500
const DEFAULT_STOP_TIMEOUT_MS = 3_000

/**
 * 脱敏日志中的凭证片段，避免 bootstrapToken / sessionToken / rpcToken 泄露。
 */
function redactTokens(text, tokens = []) {
  let out = String(text ?? "")
  const sorted = tokens
    .filter((t) => typeof t === "string" && t.length >= 6)
    .sort((a, b) => b.length - a.length)
  for (const token of sorted) {
    out = out.split(token).join("[REDACTED]")
  }
  // 兜底脱敏常见 Bearer 头与 JSON 凭证字段
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
  out = out.replace(
    /("(?:bootstrapToken|sessionToken|rpcToken|pluginToken)"\s*:\s*")[^"]+(")/g,
    "$1[REDACTED]$2"
  )
  return out
}

/**
 * 解析前端静态资源目录（供远程访问页与本地回退使用）：
 * 优先级：显式 `BERTH_STATIC_DIR` > 打包态 `resources/web` > 开发态 `<repoRoot>/out`。
 */
function resolveStaticDir(repoRoot) {
  if (process.env.BERTH_STATIC_DIR) {
    return process.env.BERTH_STATIC_DIR
  }
  if (process.resourcesPath) {
    const packagedWeb = path.join(process.resourcesPath, "web")
    if (fs.existsSync(packagedWeb)) {
      return packagedWeb
    }
  }
  const devOut = path.join(repoRoot, "out")
  if (fs.existsSync(devOut)) {
    return devOut
  }
  return null
}

/**
 * 解析 `berth-desktop-host` 可执行文件路径：
 * 优先级：显式 `BERTH_HOST_BIN` > `src-tauri/target/debug/berth-desktop-host` > `src-tauri/target/release/berth-desktop-host`。
 */
function resolveHostBinary(repoRoot) {
  if (process.env.BERTH_HOST_BIN) {
    return process.env.BERTH_HOST_BIN
  }
  const ext = process.platform === "win32" ? ".exe" : ""
  const candidates = []
  // 打包态优先读取 extraResources/bin/berth-desktop-host
  if (process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, "bin", `berth-desktop-host${ext}`)
    )
  }
  candidates.push(
    path.join(
      repoRoot,
      "src-tauri",
      "target",
      "debug",
      `berth-desktop-host${ext}`
    ),
    path.join(
      repoRoot,
      "src-tauri",
      "target",
      "release",
      `berth-desktop-host${ext}`
    )
  )
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(
    `berth-desktop-host binary not found. Checked: ${candidates.join(", ")}`
  )
}

/**
 * 管理独立 `berth-desktop-host` 子进程的生命周期：
 * - 拉起时保持 stdin 管道打开（父进程崩溃/SIGKILL 时由 OS 自动关闭触发宿主 ≤1s 退出）；
 * - 解析 stdout 首行 JSON 握手信息（包含 rpcToken，严禁泄露给 Renderer）；
 * - 使用一次性 bootstrapToken 调用 `POST /__berth/local-session` 兑换会话凭证；
 * - 意外崩溃时在 30s 滑动窗口内最多自动重启 3 次，超限触发熔断；重启自动轮换端口与凭证。
 */
class HostManager {
  constructor(options = {}) {
    this.repoRoot = options.repoRoot || path.resolve(__dirname, "..")
    this.spawnFn = options.spawnFn || spawn
    this.fetchFn = options.fetchFn || globalThis.fetch
    this.resolveBinFn = options.resolveBinFn || resolveHostBinary
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS
    this.restartWindowMs = options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS
    this.maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS
    this.restartDelayMs = options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS
    this.stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
    this.autoRestart = options.autoRestart ?? true
    this.onRestart = options.onRestart || null
    this.onCrash = options.onCrash || null
    this.onCircuitOpen = options.onCircuitOpen || null
    this.logger = options.logger || ((msg) => process.stderr.write(`${msg}\n`))

    this.child = null
    this.binaryPath = null
    this.handshake = null
    this.sessionToken = null
    this.hostInfo = null
    this.exited = false
    this.stopping = false
    this.circuitOpen = false
    this.crashTimestamps = []
    this.restartTimer = null
    this._restarting = false
    this._hotRestartPromise = null
    this._generation = 0
  }

  /**
   * 收集当前持有的全部敏感凭证，用于日志脱敏。
   */
  _knownTokens() {
    return [
      this.handshake?.bootstrapToken,
      this.handshake?.rpcToken,
      this.handshake?.pluginToken,
      this.sessionToken,
    ].filter(Boolean)
  }

  _log(message) {
    this.logger(redactTokens(message, this._knownTokens()))
  }

  /**
   * 仅返回可安全暴露的公开元数据（绝不含任何 token）。
   */
  getPublicHostInfo() {
    if (!this.hostInfo) return null
    return {
      hostBaseUrl: this.hostInfo.hostBaseUrl,
      port: this.hostInfo.port,
      hostVersion: this.hostInfo.hostVersion,
      pid: this.hostInfo.pid,
    }
  }

  /**
   * 仅供 Electron Main 内部使用的完整宿主信息。
   */
  getInternalHostInfo() {
    return this.hostInfo ? { ...this.hostInfo } : null
  }

  /**
   * 返回当前实际拉起的 `berth-desktop-host` 可执行文件绝对路径。
   */
  getBinaryPath() {
    return this.binaryPath
  }

  async start() {
    this.stopping = false
    this.circuitOpen = false
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    return this._spawnAndHandshake()
  }

  async _spawnAndHandshake() {
    const generation = ++this._generation
    const bin = this.resolveBinFn(this.repoRoot)
    this.binaryPath = path.resolve(bin)
    const args = ["--local-desktop", "--protocol-version", "1"]
    if (process.env.BERTH_DATA_DIR) {
      args.push("--data-dir", process.env.BERTH_DATA_DIR)
    }
    if (process.env.BERTH_HOME) {
      args.push("--berth-home", process.env.BERTH_HOME)
    }
    const staticDir = resolveStaticDir(this.repoRoot)
    if (staticDir) {
      args.push("--static-dir", staticDir)
    }

    const child = this.spawnFn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    })
    this.child = child
    this.exited = false

    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        const line = redactTokens(
          chunk.toString("utf8").trimEnd(),
          this._knownTokens()
        )
        if (line) {
          this._log(`[host] ${line}`)
        }
      })
    }

    let handshakeCompleted = false
    child.on("exit", (code, signal) => {
      if (generation !== this._generation) return
      this.exited = true
      this._log(
        `[electron] berth-desktop-host exited (code=${code}, signal=${signal})`
      )
      if (!this.stopping && handshakeCompleted) {
        this._handleUnexpectedExit(code, signal)
      }
    })

    const handshake = await this._readHandshakeLine(child)
    if (
      handshake.protocol !== 1 ||
      !handshake.port ||
      !handshake.bootstrapToken
    ) {
      await this._stopChildProcess(child)
      throw new Error("Invalid berth-desktop-host handshake payload")
    }
    this.handshake = handshake

    const baseUrl = `http://127.0.0.1:${handshake.port}`
    const resp = await this.fetchFn(`${baseUrl}/__berth/local-session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bootstrapToken: handshake.bootstrapToken }),
    })
    if (!resp.ok) {
      await this._stopChildProcess(child)
      throw new Error(
        `Failed to exchange local session token: HTTP ${resp.status}`
      )
    }
    const data = await resp.json()
    if (!data || typeof data.sessionToken !== "string" || !data.sessionToken) {
      await this._stopChildProcess(child)
      throw new Error("Empty sessionToken returned by berth-desktop-host")
    }
    this.sessionToken = data.sessionToken
    handshakeCompleted = true

    const rpcToken =
      typeof handshake.rpcToken === "string" ? handshake.rpcToken : ""
    const pluginToken =
      typeof handshake.pluginToken === "string" ? handshake.pluginToken : ""

    this.hostInfo = {
      hostBaseUrl: baseUrl,
      port: handshake.port,
      hostVersion: handshake.hostVersion,
      pid: handshake.pid,
      logsDir: typeof handshake.logsDir === "string" ? handshake.logsDir : "",
      bootstrapToken: handshake.bootstrapToken,
      rpcToken,
      pluginToken,
      sessionToken: this.sessionToken,
    }

    return { ...this.hostInfo }
  }

  _handleUnexpectedExit(code, signal) {
    if (this.onCrash) {
      try {
        this.onCrash({ code, signal })
      } catch {
        // ignore
      }
    }
    if (!this.autoRestart || this.stopping) return

    const now = Date.now()
    this.crashTimestamps = this.crashTimestamps.filter(
      (ts) => now - ts <= this.restartWindowMs
    )

    if (this.crashTimestamps.length >= this.maxRestarts) {
      this.circuitOpen = true
      this._log(
        `[electron] berth-desktop-host circuit breaker opened (${this.crashTimestamps.length} crashes within ${this.restartWindowMs}ms)`
      )
      if (this.onCircuitOpen) {
        try {
          this.onCircuitOpen({
            attempts: this.crashTimestamps.length,
            windowMs: this.restartWindowMs,
            code,
            signal,
          })
        } catch {
          // ignore
        }
      }
      return
    }

    this.crashTimestamps.push(now)
    const attempt = this.crashTimestamps.length
    this._log(
      `[electron] scheduling berth-desktop-host restart (${attempt}/${this.maxRestarts}) in ${this.restartDelayMs}ms`
    )

    if (this._restarting) return
    this._restarting = true
    this.restartTimer = setTimeout(async () => {
      this.restartTimer = null
      if (this.stopping) {
        this._restarting = false
        return
      }
      try {
        const nextInfo = await this._spawnAndHandshake()
        this._restarting = false
        this._log(
          `[electron] berth-desktop-host restarted on 127.0.0.1:${nextInfo.port} (pid=${nextInfo.pid})`
        )
        if (this.onRestart) {
          try {
            await this.onRestart({ ...nextInfo })
          } catch (err) {
            this._log(`[electron] onRestart hook error: ${err?.message || err}`)
          }
        }
      } catch (err) {
        this._restarting = false
        this._log(
          `[electron] berth-desktop-host restart failed: ${err?.message || err}`
        )
        this._handleUnexpectedExit(1, null)
      }
    }, this.restartDelayMs)
  }

  _readHandshakeLine(child) {
    return new Promise((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        reject(
          new Error(
            `berth-desktop-host handshake timed out (${this.handshakeTimeoutMs}ms)`
          )
        )
      }, this.handshakeTimeoutMs)

      const rl = readline.createInterface({ input: child.stdout })
      rl.once("line", (line) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rl.close()
        // 握手后持续消费 stdout，防止子进程（如插件脚本）意外写满 OS 管道缓冲区导致阻塞死锁
        child.stdout?.on("data", (chunk) => {
          const text = String(chunk).trim()
          if (text) {
            this._log(`[berth-desktop-host:stdout] ${text}`)
          }
        })
        try {
          resolve(JSON.parse(line.trim()))
        } catch (err) {
          reject(new Error(`Failed to parse handshake JSON: ${err.message}`))
        }
      })

      child.once("exit", (code, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rl.close()
        reject(
          new Error(
            `berth-desktop-host exited before handshake (code=${code}, signal=${signal})`
          )
        )
      })
    })
  }

  /**
   * 仅停止指定（或当前）子进程，不修改 `this.stopping` 状态。
   * 通过关闭 stdin 触发宿主 EOF 优雅退出，绝不触碰外部 termd 进程。
   */
  _stopChildProcess(targetChild = this.child) {
    const child = targetChild
    if (!child || (child === this.child && this.exited)) {
      return Promise.resolve()
    }

    return new Promise((resolve) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        clearTimeout(killTimer)
        resolve()
      }

      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          // ignore
        }
        done()
      }, this.stopTimeoutMs)

      child.once("exit", done)
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end()
        }
      } catch {
        // ignore
      }
    })
  }

  /**
   * 开发态二进制热替换：
   * 平滑停止旧 `berth-desktop-host` 子进程 → 拉起新版二进制并完成握手，
   * 期间屏蔽旧进程退出触发崩溃重启，且绝不触碰外部 termd 进程。
   */
  hotRestart() {
    if (this._hotRestartPromise) {
      return this._hotRestartPromise
    }

    const task = (async () => {
      try {
        if (this.stopping) return null

        if (this.restartTimer) {
          clearTimeout(this.restartTimer)
          this.restartTimer = null
        }
        this._restarting = false
        this.circuitOpen = false
        this.crashTimestamps = []

        // 递增 generation，确保旧进程退出回调被忽略，不会误走崩溃重启路径
        this._generation += 1
        const prevChild = this.child
        await this._stopChildProcess(prevChild)
        if (this.stopping) return null

        const nextInfo = await this._spawnAndHandshake()
        if (this.stopping) {
          await this._stopChildProcess(this.child)
          return null
        }
        this._log(
          `[electron][hot-swap] 新版 berth-desktop-host 已就绪: 127.0.0.1:${nextInfo.port} (pid=${nextInfo.pid})`
        )
        return nextInfo
      } finally {
        if (this._hotRestartPromise === task) {
          this._hotRestartPromise = null
        }
      }
    })()

    this._hotRestartPromise = task
    return task
  }

  /**
   * 优雅停止宿主：关闭 stdin 触发 EOF 退出，绝不触碰外部 termd 进程。
   * 返回 Promise，等待子进程退出或超时后兜底 SIGKILL。
   */
  stop() {
    this.stopping = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this._restarting = false

    return this._stopChildProcess(this.child)
  }
}

module.exports = { HostManager, redactTokens, resolveHostBinary }
