"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { EventEmitter } = require("node:events")
const { PassThrough } = require("node:stream")

const {
  HostBinaryWatcher,
  shouldWatchHostBinary,
  devHostBinaries,
} = require("./host-watcher.cjs")
const { HostManager } = require("./host-manager.cjs")

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "berth-host-watcher-"))
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content)
  fs.chmodSync(filePath, 0o755)
}

function atomicReplaceExecutable(targetPath, content) {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}`
  writeExecutable(tmpPath, content)
  fs.renameSync(tmpPath, targetPath)
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

function createMockChild(handshakePayload, { exitOnStdinEnd = true } = {}) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdinEnded = false
  child.killedWith = null
  child.kill = (sig) => {
    child.killedWith = sig || "SIGTERM"
    process.nextTick(() => child.emit("exit", null, child.killedWith))
  }
  child.stdin.on("finish", () => {
    child.stdinEnded = true
    if (exitOnStdinEnd) {
      process.nextTick(() => child.emit("exit", 0, null))
    }
  })
  if (handshakePayload) {
    process.nextTick(() => {
      child.stdout.write(`${JSON.stringify(handshakePayload)}\n`)
    })
  }
  return child
}

test("shouldWatchHostBinary 仅在非打包态且运行 target/debug/berth-desktop-host 时返回 true", () => {
  const repoRoot = "/workspace/berth-dev"
  const debugBin = path.join(
    repoRoot,
    "src-tauri",
    "target",
    "debug",
    "berth-desktop-host"
  )
  const releaseBin = path.join(
    repoRoot,
    "src-tauri",
    "target",
    "release",
    "berth-desktop-host"
  )

  assert.equal(
    shouldWatchHostBinary({
      isPackaged: false,
      binaryPath: debugBin,
      repoRoot,
      platform: "linux",
    }),
    true
  )
  // 打包态严禁启用
  assert.equal(
    shouldWatchHostBinary({
      isPackaged: true,
      binaryPath: debugBin,
      repoRoot,
      platform: "linux",
    }),
    false
  )
  // release 二进制不启用
  assert.equal(
    shouldWatchHostBinary({
      isPackaged: false,
      binaryPath: releaseBin,
      repoRoot,
      platform: "linux",
    }),
    false
  )
  // 自定义外部二进制路径不启用
  assert.equal(
    shouldWatchHostBinary({
      isPackaged: false,
      binaryPath: "/usr/local/bin/berth-desktop-host",
      repoRoot,
      platform: "linux",
    }),
    false
  )
})

test("HostBinaryWatcher 感知 Linux/macOS 下 cargo 原子 rename 替换（inode 变更）且连续替换均有效", async () => {
  const dir = makeTempDir()
  const binPath = path.join(dir, "berth-desktop-host")
  writeExecutable(binPath, "binary-v1")

  const reloads = []
  const watcher = new HostBinaryWatcher({
    binaryPath: binPath,
    debounceMs: 60,
    stabilityIntervalMs: 30,
    stabilityChecks: 2,
    logger: () => {},
    onReload: async (evt) => {
      reloads.push(evt)
    },
  })

  try {
    watcher.start()
    const ino1 = fs.statSync(binPath).ino

    // 第 1 次原子 rename 替换（新文件覆盖，inode 变化）
    atomicReplaceExecutable(binPath, "binary-v2-longer-content")
    await waitFor(() => reloads.length === 1)
    assert.notEqual(reloads[0].fingerprint.ino, ino1)
    assert.equal(
      reloads[0].fingerprint.size,
      Buffer.byteLength("binary-v2-longer-content")
    )

    // 第 2 次原子 rename 替换（验证父目录监听不会丢失新 inode）
    const ino2 = reloads[0].fingerprint.ino
    atomicReplaceExecutable(binPath, "binary-v3-even-longer-content")
    await waitFor(() => reloads.length === 2)
    assert.notEqual(reloads[1].fingerprint.ino, ino2)
    assert.equal(
      reloads[1].fingerprint.size,
      Buffer.byteLength("binary-v3-even-longer-content")
    )
  } finally {
    watcher.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("HostBinaryWatcher 对短时间连续多次写入防抖合并为一次触发", async () => {
  const dir = makeTempDir()
  const binPath = path.join(dir, "berth-desktop-host")
  writeExecutable(binPath, "v0")

  const reloads = []
  const watcher = new HostBinaryWatcher({
    binaryPath: binPath,
    debounceMs: 120,
    stabilityIntervalMs: 30,
    stabilityChecks: 2,
    logger: () => {},
    onReload: async (evt) => {
      reloads.push(evt)
    },
  })

  try {
    watcher.start()
    // 短时间内连续写入 4 次
    for (let i = 1; i <= 4; i += 1) {
      atomicReplaceExecutable(binPath, `version-${i}-payload`)
      await new Promise((r) => setTimeout(r, 20))
    }

    await waitFor(() => reloads.length === 1)
    // 再多等一会儿确认没有多余触发
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(reloads.length, 1)
    assert.equal(
      reloads[0].fingerprint.size,
      Buffer.byteLength("version-4-payload")
    )
  } finally {
    watcher.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("HostBinaryWatcher 在文件尚未具备可执行权限时不触发，赋予权限并稳定后才触发", async () => {
  const dir = makeTempDir()
  const binPath = path.join(dir, "berth-desktop-host")
  writeExecutable(binPath, "initial-bin")

  const reloads = []
  const watcher = new HostBinaryWatcher({
    binaryPath: binPath,
    debounceMs: 50,
    stabilityIntervalMs: 30,
    stabilityChecks: 2,
    maxStabilityWaitMs: 150,
    logger: () => {},
    onReload: async (evt) => {
      reloads.push(evt)
    },
  })

  try {
    watcher.start()
    // 写入不可执行文件（模拟链接器尚未 chmod）
    const tmpPath = `${binPath}.nonexec`
    fs.writeFileSync(tmpPath, "not-executable-yet")
    fs.chmodSync(tmpPath, 0o644)
    fs.renameSync(tmpPath, binPath)

    await new Promise((r) => setTimeout(r, 260))
    assert.equal(reloads.length, 0)

    // 赋予可执行权限后应触发热替换
    fs.chmodSync(binPath, 0o755)
    await waitFor(() => reloads.length === 1)
    assert.equal(
      reloads[0].fingerprint.size,
      Buffer.byteLength("not-executable-yet")
    )
  } finally {
    watcher.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("HostBinaryWatcher 具备并发重入保护，期间发生的新变更在当前轮结束后自动补跑", async () => {
  const dir = makeTempDir()
  const binPath = path.join(dir, "berth-desktop-host")
  writeExecutable(binPath, "v0")

  let activeCount = 0
  let maxConcurrent = 0
  let releaseFirst = null
  const sizes = []

  const watcher = new HostBinaryWatcher({
    binaryPath: binPath,
    debounceMs: 40,
    stabilityIntervalMs: 20,
    stabilityChecks: 2,
    logger: () => {},
    onReload: async ({ fingerprint }) => {
      activeCount += 1
      maxConcurrent = Math.max(maxConcurrent, activeCount)
      sizes.push(fingerprint.size)
      if (sizes.length === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve
        })
      }
      activeCount -= 1
    },
  })

  try {
    watcher.start()
    atomicReplaceExecutable(binPath, "first-build-payload")
    await waitFor(() => typeof releaseFirst === "function")

    // 在第 1 次热替换尚未结束时，再次覆盖二进制
    atomicReplaceExecutable(binPath, "second-build-payload-while-busy")
    await new Promise((r) => setTimeout(r, 150))

    // 并发保护生效：此时绝不能进入第 2 次 onReload
    assert.equal(sizes.length, 1)
    assert.equal(maxConcurrent, 1)

    // 释放第 1 次热替换，应自动补跑第 2 次
    releaseFirst()
    await waitFor(() => sizes.length === 2)
    assert.equal(maxConcurrent, 1)
    assert.equal(sizes[1], Buffer.byteLength("second-build-payload-while-busy"))
  } finally {
    watcher.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("HostBinaryWatcher 在 onReload 失败时记录错误不崩溃，后续构建仍可恢复", async () => {
  const dir = makeTempDir()
  const binPath = path.join(dir, "berth-desktop-host")
  writeExecutable(binPath, "v0")

  const logs = []
  let attempts = 0
  const watcher = new HostBinaryWatcher({
    binaryPath: binPath,
    debounceMs: 40,
    stabilityIntervalMs: 20,
    stabilityChecks: 2,
    logger: (msg) => logs.push(msg),
    onReload: async () => {
      attempts += 1
      if (attempts === 1) {
        throw new Error("mock new binary crashed on startup")
      }
    },
  })

  try {
    watcher.start()
    atomicReplaceExecutable(binPath, "broken-build")
    await waitFor(() => attempts === 1)
    await waitFor(() => logs.some((line) => line.includes("宿主热替换失败")))

    // 修复后再次构建应能正常恢复触发
    atomicReplaceExecutable(binPath, "fixed-build-v2")
    await waitFor(() => attempts === 2)
  } finally {
    watcher.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("HostManager.hotRestart 平滑停止旧进程、不误触发崩溃重启、并轮换新端口与凭证", async () => {
  let spawnCount = 0
  const children = []
  let crashCount = 0
  let autoRestartCount = 0
  let failNextSpawn = false

  const manager = new HostManager({
    resolveBinFn: () =>
      "/workspace/berth-dev/src-tauri/target/debug/berth-desktop-host",
    logger: () => {},
    spawnFn: () => {
      spawnCount += 1
      if (failNextSpawn) {
        failNextSpawn = false
        const broken = createMockChild(null)
        process.nextTick(() => broken.emit("exit", 1, null))
        children.push(broken)
        return broken
      }
      const child = createMockChild({
        protocol: 1,
        hostVersion: "0.42.4",
        port: 41000 + spawnCount,
        bootstrapToken: `boot-token-${spawnCount}`,
        rpcToken: `rpc-token-${spawnCount}`,
        pluginToken: `plugin-token-${spawnCount}`,
        pid: 2000 + spawnCount,
        logsDir: "/fake/logs",
      })
      children.push(child)
      return child
    },
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessionToken: `sess-for-${body.bootstrapToken}`,
        }),
      }
    },
    onCrash: () => {
      crashCount += 1
    },
    onRestart: () => {
      autoRestartCount += 1
    },
  })

  const first = await manager.start()
  assert.equal(first.port, 41001)
  assert.equal(
    manager.getBinaryPath(),
    path.resolve(
      "/workspace/berth-dev/src-tauri/target/debug/berth-desktop-host"
    )
  )

  // 并发调用两次 hotRestart 应复用同一次任务（不重复 spawn）
  const [swappedA, swappedB] = await Promise.all([
    manager.hotRestart(),
    manager.hotRestart(),
  ])
  assert.equal(swappedA.port, 41002)
  assert.equal(swappedB.port, 41002)
  assert.equal(children[0].stdinEnded, true)
  assert.equal(children[0].killedWith, null)
  assert.equal(crashCount, 0)
  assert.equal(autoRestartCount, 0)
  assert.equal(spawnCount, 2)

  // 新版拉起失败时抛出清晰错误，不崩溃且后续仍可再次热替换恢复
  failNextSpawn = true
  await assert.rejects(() => manager.hotRestart(), /exited before handshake/)
  assert.equal(crashCount, 0)

  const recovered = await manager.hotRestart()
  assert.equal(recovered.port, 41004)
  assert.equal(recovered.rpcToken, "rpc-token-4")
  assert.equal(recovered.pluginToken, "plugin-token-4")

  await manager.stop()
})

test("devHostBinaries 优先 CARGO_TARGET_DIR，热替换监听同样认它", () => {
  const repoRoot = "/workspace/berth-dev"
  const shared = "/home/u/.cargo/target-shared/debug/berth-desktop-host"
  const local = "/workspace/berth-dev/src-tauri/target/debug/berth-desktop-host"
  const env = { CARGO_TARGET_DIR: "/home/u/.cargo/target-shared" }
  assert.deepEqual(devHostBinaries(repoRoot, env, "linux"), [shared, local])
  assert.deepEqual(devHostBinaries(repoRoot, {}, "linux"), [local])
  // 相对路径按 src-tauri/ 解析
  assert.deepEqual(
    devHostBinaries(repoRoot, { CARGO_TARGET_DIR: "../out-target" }, "linux"),
    ["/workspace/berth-dev/out-target/debug/berth-desktop-host", local]
  )
  for (const binaryPath of [shared, local]) {
    assert.equal(
      shouldWatchHostBinary({
        isPackaged: false,
        binaryPath,
        repoRoot,
        platform: "linux",
        env,
      }),
      true
    )
  }
})
