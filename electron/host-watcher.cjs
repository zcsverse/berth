"use strict"

const fs = require("node:fs")
const path = require("node:path")

const DEFAULT_DEBOUNCE_MS = 500
const DEFAULT_STABILITY_INTERVAL_MS = 200
const DEFAULT_STABILITY_CHECKS = 2
const DEFAULT_MAX_STABILITY_WAIT_MS = 15_000

/**
 * 判断当前是否应启用开发态 `berth-desktop-host` 二进制热替换监听：
 * 仅在非打包态且当前实际运行的是 cargo debug 产物（`devHostBinaries`）时启用。
 */
/**
 * cargo 产物根目录，按优先级：`CARGO_TARGET_DIR`（相对路径按 `src-tauri/` 解析，与
 * `scripts/build-headless.mjs` 一致）> `src-tauri/target`。开发态宿主解析、热替换监听与
 * 打包（`scripts/prepare-host.cjs`）都只认这一份。
 */
function cargoTargetDirs(repoRoot, env = process.env) {
  const srcTauri = path.resolve(repoRoot, "src-tauri")
  const dirs = [env.CARGO_TARGET_DIR, "target"].filter(Boolean)
  return [...new Set(dirs.map((dir) => path.resolve(srcTauri, dir)))]
}

/** 开发态 cargo 产出的 debug 宿主二进制（按 `cargoTargetDirs` 的优先级）。 */
function devHostBinaries(
  repoRoot,
  env = process.env,
  platform = process.platform
) {
  const ext = platform === "win32" ? ".exe" : ""
  return cargoTargetDirs(repoRoot, env).map((dir) =>
    path.join(dir, "debug", `berth-desktop-host${ext}`)
  )
}

function shouldWatchHostBinary({
  isPackaged,
  binaryPath,
  repoRoot,
  platform = process.platform,
  env = process.env,
}) {
  if (isPackaged) return false
  if (typeof binaryPath !== "string" || !binaryPath.trim()) return false
  if (typeof repoRoot !== "string" || !repoRoot.trim()) return false

  const norm = (p) =>
    platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p)
  const resolvedBin = norm(binaryPath)
  return devHostBinaries(repoRoot, env, platform).some(
    (bin) => norm(bin) === resolvedBin
  )
}

/**
 * 读取二进制文件的指纹（存在、为普通文件、非空且具备可执行权限），否则返回 null。
 */
async function probeExecutableFingerprint(
  filePath,
  platform = process.platform
) {
  let stat
  try {
    stat = await fs.promises.stat(filePath)
  } catch {
    return null
  }
  if (!stat.isFile() || stat.size <= 0) {
    return null
  }
  const accessMode =
    platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK
  try {
    await fs.promises.access(filePath, accessMode)
  } catch {
    return null
  }
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ino: stat.ino,
  }
}

function isSameFingerprint(a, b) {
  if (!a || !b) return false
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 开发态 `berth-desktop-host` 二进制文件监听器：
 * - 监听二进制所在父目录而非单文件，兼容 Linux/macOS 下 cargo 原子 rename 替换导致的 inode 变更；
 * - 内置防抖 + 连续写入稳定与可执行权限校验，避免链接写入中途误触发；
 * - 内置并发重入保护（单飞执行 + 期间新变更结束后自动补跑）。
 */
class HostBinaryWatcher {
  constructor(options = {}) {
    if (!options.binaryPath || typeof options.binaryPath !== "string") {
      throw new Error("HostBinaryWatcher requires binaryPath")
    }
    if (typeof options.onReload !== "function") {
      throw new Error("HostBinaryWatcher requires onReload callback")
    }

    this.binaryPath = path.resolve(options.binaryPath)
    this.watchDir = path.dirname(this.binaryPath)
    this.targetName = path.basename(this.binaryPath)
    this.platform = options.platform || process.platform
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS
    this.stabilityIntervalMs =
      options.stabilityIntervalMs ?? DEFAULT_STABILITY_INTERVAL_MS
    this.stabilityChecks = Math.max(
      1,
      options.stabilityChecks ?? DEFAULT_STABILITY_CHECKS
    )
    this.maxStabilityWaitMs =
      options.maxStabilityWaitMs ?? DEFAULT_MAX_STABILITY_WAIT_MS
    this.onReload = options.onReload
    this.logger = options.logger || ((msg) => process.stderr.write(`${msg}\n`))
    this.watchFn = options.watchFn || fs.watch

    this._watcher = null
    this._debounceTimer = null
    this._closed = false
    this._inFlight = false
    this._pendingChange = false
    this._lastFingerprint = null
  }

  _log(message) {
    this.logger(message)
  }

  /**
   * 启动目录监听并记录初始文件指纹。
   */
  start() {
    if (this._closed || this._watcher) return
    try {
      const stat = fs.statSync(this.binaryPath)
      if (stat.isFile() && stat.size > 0) {
        this._lastFingerprint = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ino: stat.ino,
        }
      }
    } catch {
      this._lastFingerprint = null
    }

    this._watcher = this.watchFn(
      this.watchDir,
      { persistent: false },
      (_eventType, filename) => {
        if (this._closed) return
        if (filename != null) {
          const name = String(filename)
          const matched =
            this.platform === "win32"
              ? name.toLowerCase() === this.targetName.toLowerCase()
              : name === this.targetName
          if (!matched) return
        }
        this._scheduleCheck()
      }
    )

    if (this._watcher && typeof this._watcher.on === "function") {
      this._watcher.on("error", (err) => {
        this._log(
          `[electron][hot-swap] 监听宿主二进制目录异常: ${err?.message || err}`
        )
      })
    }

    this._log(
      `[electron][hot-swap] 已开启开发态宿主二进制热替换监听: ${this.binaryPath}`
    )
  }

  /**
   * 停止监听并清理定时器。
   */
  close() {
    if (this._closed) return
    this._closed = true
    this._pendingChange = false
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer)
      this._debounceTimer = null
    }
    if (this._watcher) {
      try {
        this._watcher.close()
      } catch {
        // 忽略关闭监听时的瞬态异常
      }
      this._watcher = null
    }
  }

  _scheduleCheck() {
    if (this._closed) return
    if (this._inFlight) {
      this._pendingChange = true
      return
    }
    if (this._debounceTimer) {
      clearTimeout(this._debounceTimer)
    }
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null
      void this._runCycle()
    }, this.debounceMs)
  }

  async _waitUntilStable() {
    const deadline = Date.now() + this.maxStabilityWaitMs
    let prev = null
    let stableCount = 0

    while (!this._closed && Date.now() <= deadline) {
      const current = await probeExecutableFingerprint(
        this.binaryPath,
        this.platform
      )
      if (current) {
        if (prev && isSameFingerprint(prev, current)) {
          stableCount += 1
        } else {
          prev = current
          stableCount = 1
        }
        if (stableCount >= this.stabilityChecks) {
          return current
        }
      } else {
        prev = null
        stableCount = 0
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await delay(Math.min(this.stabilityIntervalMs, remaining))
    }
    return null
  }

  async _runCycle() {
    if (this._closed) return
    if (this._inFlight) {
      this._pendingChange = true
      return
    }

    this._inFlight = true
    try {
      const fingerprint = await this._waitUntilStable()
      if (this._closed) return
      if (!fingerprint) {
        this._log(
          `[electron][hot-swap] 等待宿主二进制写入稳定超时或文件不可执行，跳过本轮热替换: ${this.binaryPath}`
        )
        return
      }
      if (isSameFingerprint(this._lastFingerprint, fingerprint)) {
        return
      }
      this._lastFingerprint = fingerprint
      this._log(
        `[electron][hot-swap] 检测到宿主二进制更新 (size=${fingerprint.size}, ino=${fingerprint.ino})，开始热替换...`
      )
      await this.onReload({
        binaryPath: this.binaryPath,
        fingerprint,
      })
    } catch (err) {
      this._log(
        `[electron][hot-swap] 宿主热替换失败（Electron 主进程保持运行）: ${err?.message || err}`
      )
    } finally {
      this._inFlight = false
      if (this._pendingChange && !this._closed) {
        this._pendingChange = false
        this._scheduleCheck()
      }
    }
  }
}

module.exports = {
  HostBinaryWatcher,
  shouldWatchHostBinary,
  cargoTargetDirs,
  devHostBinaries,
  probeExecutableFingerprint,
}
