"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { PassThrough } = require("node:stream")

const { HostManager, redactTokens } = require("./host-manager.cjs")
const { DesktopRpcClient } = require("./desktop-rpc.cjs")
const {
  assertTrustedSender,
  validateExternalUrl,
  captureWindow,
  shouldGrantPermission,
  shouldInjectHostAuthHeader,
  createRenderCrashRecovery,
  buildAppMenuTemplate,
  parseFileUriList,
  formatFileUriList,
  parseMacPlistPaths,
  formatMacPlistPaths,
  readClipboardFiles,
  writeClipboardFiles,
  createElectronUpdaterProvider,
  createUpdateController,
  applyNativeThemeSource,
  registerPowerMonitorEvents,
  registerNativeIpcHandlers,
  resolveLogsDir,
} = require("./native-capabilities.cjs")
const {
  loadWindowState,
  saveWindowState,
  isBoundsVisibleOnDisplays,
} = require("./window-state.cjs")

/**
 * 构造可控的 Mock WebSocket，用于精确测试 DesktopRpcClient 协议与重连。
 */
function createMockWebSocketClass() {
  const instances = []

  class MockWebSocket extends EventTarget {
    constructor(url, options) {
      super()
      this.url = url
      this.options = options
      this.readyState = 0 // CONNECTING
      this.sent = []
      instances.push(this)
    }

    simulateOpen() {
      this.readyState = 1 // OPEN
      this.dispatchEvent(new Event("open"))
    }

    simulateMessage(obj) {
      const data = typeof obj === "string" ? obj : JSON.stringify(obj)
      this.dispatchEvent(new MessageEvent("message", { data }))
    }

    simulateClose(code = 1006) {
      this.readyState = 3 // CLOSED
      const evt = new Event("close")
      evt.code = code
      this.dispatchEvent(evt)
    }

    send(data) {
      this.sent.push(JSON.parse(data))
    }

    close() {
      if (this.readyState === 3) return
      this.readyState = 3
    }
  }

  return { MockWebSocket, instances }
}

/**
 * 构造可控的 Mock 子进程，用于测试 HostManager 握手、轮换与熔断。
 */
function createMockChild(handshakeObj) {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.emit("exit", null, "SIGKILL")
  }
  child.stdin.on("finish", () => {
    setImmediate(() => {
      if (!child.killed) {
        child.emit("exit", 0, null)
      }
    })
  })
  setImmediate(() => {
    child.stdout.write(`${JSON.stringify(handshakeObj)}\n`)
  })
  return child
}

test("redactTokens 脱敏所有显式凭证与 Bearer / JSON 字段", () => {
  const raw =
    'Authorization: Bearer secret-bearer-12345 {"rpcToken":"rpc-tok-99999","bootstrapToken":"boot-tok-88888","pluginToken":"plugin-tok-66666"} session=sess-tok-77777'
  const out = redactTokens(raw, [
    "boot-tok-88888",
    "sess-tok-77777",
    "rpc-tok-99999",
    "plugin-tok-66666",
  ])
  assert.equal(out.includes("secret-bearer-12345"), false)
  assert.equal(out.includes("rpc-tok-99999"), false)
  assert.equal(out.includes("boot-tok-88888"), false)
  assert.equal(out.includes("plugin-tok-66666"), false)
  assert.equal(out.includes("sess-tok-77777"), false)
  assert.equal(out.includes("[REDACTED]"), true)
})

test("HostManager 解析 rpcToken、不对外暴露凭证、支持 3 次重启轮换与第 4 次熔断", async () => {
  let spawnCount = 0
  const children = []
  const restarts = []
  let circuitEvent = null
  const logs = []

  const manager = new HostManager({
    resolveBinFn: () => "/fake/berth-desktop-host",
    restartWindowMs: 30_000,
    maxRestarts: 3,
    restartDelayMs: 15,
    logger: (msg) => logs.push(msg),
    spawnFn: () => {
      spawnCount += 1
      const child = createMockChild({
        protocol: 1,
        hostVersion: "0.42.4",
        port: 40000 + spawnCount,
        bootstrapToken: `boot-secret-token-${spawnCount}`,
        rpcToken: `rpc-secret-token-${spawnCount}`,
        pluginToken: `plugin-secret-token-${spawnCount}`,
        pid: 1000 + spawnCount,
        logsDir: "/fake/data/logs",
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
          sessionToken: `sess-secret-for-${body.bootstrapToken}`,
        }),
      }
    },
    onRestart: (info) => {
      restarts.push(info)
    },
    onCircuitOpen: (evt) => {
      circuitEvent = evt
    },
  })

  const info = await manager.start()
  assert.equal(info.port, 40001)
  assert.equal(info.rpcToken, "rpc-secret-token-1")
  assert.equal(info.pluginToken, "plugin-secret-token-1")
  assert.equal(info.logsDir, "/fake/data/logs")
  assert.equal(info.sessionToken, "sess-secret-for-boot-secret-token-1")

  // 公开信息绝不含任何 token
  const pub = manager.getPublicHostInfo()
  assert.deepEqual(Object.keys(pub).sort(), [
    "hostBaseUrl",
    "hostVersion",
    "pid",
    "port",
  ])
  assert.equal("rpcToken" in pub, false)
  assert.equal("pluginToken" in pub, false)
  assert.equal("sessionToken" in pub, false)
  assert.equal("bootstrapToken" in pub, false)

  // stderr 输出的 token 必须自动脱敏
  children[0].stderr.write(
    "debug rpc-secret-token-1 sess-secret-for-boot-secret-token-1\n"
  )
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(
    logs.some(
      (l) => l.includes("rpc-secret-token-1") || l.includes("sess-secret")
    ),
    false
  )

  // 触发 3 次崩溃并等待每次自动重启轮换端口与凭证
  for (let i = 0; i < 3; i += 1) {
    const prevRestarts = restarts.length
    children[i].emit("exit", 1, null)
    while (restarts.length === prevRestarts) {
      await new Promise((r) => setTimeout(r, 10))
    }
  }
  assert.equal(restarts.length, 3)
  assert.equal(restarts[0].port, 40002)
  assert.equal(restarts[0].rpcToken, "rpc-secret-token-2")
  assert.equal(restarts[2].port, 40004)
  assert.equal(restarts[2].rpcToken, "rpc-secret-token-4")
  assert.equal(manager.circuitOpen, false)

  // 第 4 次崩溃触发熔断，不再拉起新进程
  children[3].emit("exit", 1, null)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(manager.circuitOpen, true)
  assert.ok(circuitEvent)
  assert.equal(circuitEvent.attempts, 3)
  assert.equal(spawnCount, 4)

  await manager.stop()
})

test("window.capture 截下眼前的窗口，只有本人能读；看不见的窗口说明原因、不弹出来", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "berth-capture-"))
  const file = path.join(dir, "a.png")
  let win = null
  const makeWindow = (over = {}) => ({
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    webContents: {
      capturePage: async () => ({
        isEmpty: () => false,
        toPNG: () => Buffer.from("png"),
        getSize: () => ({ width: 3, height: 2 }),
      }),
    },
    ...over,
  })
  const client = new DesktopRpcClient({
    logger: () => {},
    handlers: { windowCapture: (target) => captureWindow(win, target) },
  })
  const capture = (target) =>
    client._dispatchRequest("window.capture", { path: target }, "cli", "1")
  try {
    await assert.rejects(capture(file), { code: "UNAVAILABLE" })
    win = makeWindow({ isMinimized: () => true })
    await assert.rejects(capture(file), /hidden or minimized/)
    assert.equal(fs.existsSync(file), false)

    win = makeWindow()
    assert.deepEqual(await capture(file), { width: 3, height: 2 })
    assert.equal(fs.readFileSync(file, "utf8"), "png")
    if (process.platform !== "win32")
      assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    // 不覆盖已有文件，也不接受相对路径。
    await assert.rejects(capture(file), { code: "EEXIST" })
    await assert.rejects(capture("a.png"), { code: "INVALID_PARAMS" })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("DesktopRpcClient 鉴权建连、处理 window/desktop 请求与 browser 不可用返回 UNAVAILABLE", async () => {
  const { MockWebSocket, instances } = createMockWebSocketClass()
  let shown = false
  const openedPaths = []
  const openedUrls = []

  const client = new DesktopRpcClient({
    port: 41234,
    rpcToken: "rpc-test-token-abcdef",
    WebSocketImpl: MockWebSocket,
    logger: () => {},
    getBrowserManager: () => null,
    handlers: {
      windowIsVisible: () => true,
      windowShow: () => {
        shown = true
      },
      openPath: (p) => {
        openedPaths.push(p)
      },
      openUrl: (u) => {
        const safe = validateExternalUrl(u)
        openedUrls.push(safe)
      },
    },
  })

  client.connect()
  assert.equal(instances.length, 1)
  const ws = instances[0]
  assert.equal(ws.url, "ws://127.0.0.1:41234/__berth/desktop-rpc")
  assert.equal(ws.options.headers.Authorization, "Bearer rpc-test-token-abcdef")
  ws.simulateOpen()

  // window.isVisible
  ws.simulateMessage({
    type: "request",
    id: "req-1",
    caller: "cli",
    method: "window.isVisible",
    params: {},
  })
  // window.show
  ws.simulateMessage({
    type: "request",
    id: "req-2",
    caller: "cli",
    method: "window.show",
    params: {},
  })
  // desktop.openPath
  ws.simulateMessage({
    type: "request",
    id: "req-3",
    caller: "plugin",
    method: "desktop.openPath",
    params: { path: "/tmp/demo.txt" },
  })
  // desktop.openUrl（合法）
  ws.simulateMessage({
    type: "request",
    id: "req-4",
    caller: "remote",
    method: "desktop.openUrl",
    params: { url: "https://example.com/berth" },
  })
  // desktop.openUrl（非法协议注入）
  ws.simulateMessage({
    type: "request",
    id: "req-5",
    caller: "remote",
    method: "desktop.openUrl",
    params: { url: "javascript:alert(1)" },
  })
  // browser.action（未加载 browser-manager）
  ws.simulateMessage({
    type: "request",
    id: "req-6",
    caller: "cli",
    method: "browser.action",
    params: { action: "navigate", payload: { url: "https://example.com" } },
  })
  // browser.streamStart（未加载 browser-manager）
  ws.simulateMessage({
    type: "request",
    id: "req-7",
    caller: "remote",
    method: "browser.streamStart",
    params: { streamId: "s-1" },
  })

  await new Promise((r) => setTimeout(r, 20))

  const byId = new Map(ws.sent.map((m) => [m.id, m]))
  assert.deepEqual(byId.get("req-1"), {
    type: "response",
    id: "req-1",
    ok: true,
    result: { visible: true },
  })
  assert.equal(shown, true)
  assert.equal(byId.get("req-2").ok, true)
  assert.deepEqual(openedPaths, ["/tmp/demo.txt"])
  assert.equal(byId.get("req-3").ok, true)
  assert.deepEqual(openedUrls, ["https://example.com/berth"])
  assert.equal(byId.get("req-4").ok, true)
  assert.equal(byId.get("req-5").ok, false)
  assert.equal(byId.get("req-5").error.code, "INVALID_PARAMS")
  assert.equal(byId.get("req-6").ok, false)
  assert.equal(byId.get("req-6").error.code, "UNAVAILABLE")
  assert.equal(byId.get("req-7").ok, false)
  assert.equal(byId.get("req-7").error.code, "UNAVAILABLE")

  client.close()
})

test("DesktopRpcClient 委托 browser-manager 流推送、取消与断线退避重连", async () => {
  const { MockWebSocket, instances } = createMockWebSocketClass()
  const stoppedStreams = []
  const fakeBrowserManager = {
    isAvailable: () => true,
    handleAction: async (action, payload, caller) => ({
      action,
      payload,
      caller,
    }),
    startStream: async (streamId, _params, sendFrame) => {
      sendFrame({ frame: "base64-chunk-1" }, false)
      sendFrame({ frame: "base64-chunk-2" }, false)
    },
    stopStream: async (streamId) => {
      stoppedStreams.push(streamId)
    },
    dispose: () => {},
  }

  const client = new DesktopRpcClient({
    port: 42000,
    rpcToken: "rpc-token-stream",
    WebSocketImpl: MockWebSocket,
    initialRetryMs: 15,
    maxRetryMs: 60,
    logger: () => {},
    getBrowserManager: () => fakeBrowserManager,
  })

  client.connect()
  const ws1 = instances[0]
  ws1.simulateOpen()

  ws1.simulateMessage({
    type: "request",
    id: "b-1",
    caller: "cli",
    method: "browser.action",
    params: { action: "snapshot", payload: { full: true } },
  })
  ws1.simulateMessage({
    type: "request",
    id: "s-req-1",
    caller: "remote",
    method: "browser.streamStart",
    params: { streamId: "stream-abc" },
  })

  await new Promise((r) => setTimeout(r, 20))

  const actionResp = ws1.sent.find(
    (m) => m.type === "response" && m.id === "b-1"
  )
  assert.equal(actionResp.ok, true)
  assert.deepEqual(actionResp.result, {
    action: "snapshot",
    payload: { full: true },
    caller: "cli",
  })

  const frames = ws1.sent.filter(
    (m) => m.type === "stream" && m.id === "s-req-1"
  )
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[0].payload, { frame: "base64-chunk-1" })

  // 取消流
  ws1.simulateMessage({ type: "cancel", id: "s-req-1" })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(stoppedStreams, ["stream-abc"])

  // 断线自动重连
  ws1.simulateClose(1006)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(instances.length, 2)
  assert.equal(instances[1].url, "ws://127.0.0.1:42000/__berth/desktop-rpc")

  // 切换端点（模拟 Host 重启）
  client.updateEndpoint({ port: 43000, rpcToken: "rpc-token-rotated" })
  assert.equal(instances.length, 3)
  assert.equal(instances[2].url, "ws://127.0.0.1:43000/__berth/desktop-rpc")
  assert.equal(
    instances[2].options.headers.Authorization,
    "Bearer rpc-token-rotated"
  )

  client.close()
})

test("安全校验：非主页面 IPC 发送方被拒绝，非法外部 URL 协议被拦截", async () => {
  const handlers = new Map()
  const mockIpcMain = {
    handle: (channel, fn) => handlers.set(channel, fn),
  }
  const fakeWin = {
    isDestroyed: () => false,
    webContents: { id: 101 },
    isVisible: () => true,
  }

  registerNativeIpcHandlers({
    ipcMain: mockIpcMain,
    app: {
      getVersion: () => "0.42.4",
      quit: () => {},
      exit: () => {},
      relaunch: () => {},
    },
    shell: {
      openExternal: async () => {},
      openPath: async () => "",
      showItemInFolder: () => {},
    },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    clipboard: { read: async () => [], write: async () => {} },
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) },
    Notification: { isSupported: () => false },
    getMainWindow: () => fakeWin,
    getHostInfo: () => ({ hostVersion: "0.42.4" }),
    getBrowserManager: () => null,
    triggerWindowReload: () => {},
    setTrayLocale: () => {},
    stopHostGracefully: async () => {},
    updateController: createUpdateController(),
  })

  // 非法 sender 被拒绝
  const isVisibleHandler = handlers.get("berth:window-is-visible")
  await assert.rejects(
    () => isVisibleHandler({ sender: { id: 999 } }),
    (err) =>
      err.message === "Untrusted IPC sender" && err.code === "UNAUTHORIZED"
  )

  // 可信主页面 sender 通过
  const vis = await isVisibleHandler({ sender: { id: 101 } })
  assert.equal(vis, true)

  // 协议白名单校验
  assert.equal(
    validateExternalUrl("https://berth.dev/docs"),
    "https://berth.dev/docs"
  )
  assert.equal(
    validateExternalUrl("http://127.0.0.1:3000"),
    "http://127.0.0.1:3000/"
  )
  assert.equal(
    validateExternalUrl("mailto:hi@berth.dev"),
    "mailto:hi@berth.dev"
  )
  assert.throws(
    () => validateExternalUrl("file:///etc/passwd"),
    /Blocked external URL protocol/
  )
  assert.throws(
    () => validateExternalUrl("javascript:alert(1)"),
    /Blocked external URL protocol/
  )
  assert.throws(
    () => validateExternalUrl("data:text/html,<h1>x</h1>"),
    /Blocked external URL protocol/
  )

  // assertTrustedSender 直接校验
  assert.throws(
    () => assertTrustedSender({ sender: { id: 202 } }, () => fakeWin),
    /Untrusted IPC sender/
  )
})

test("剪贴板文件路径编解码（Linux text/uri-list 与 macOS NSFilenamesPboardType）", async () => {
  // Linux
  const uriList = formatFileUriList(["/tmp/a b.txt", "/tmp/c.md"])
  assert.deepEqual(parseFileUriList(`# comment\n${uriList}\n`), [
    "/tmp/a b.txt",
    "/tmp/c.md",
  ])

  // 模拟系统剪贴板：每次写入整份替换，与真实行为一致
  class ClipboardItem {
    constructor(data) {
      this.data = data
      this.types = Object.keys(data)
    }
    getType(type) {
      return Promise.resolve(this.data[type])
    }
  }
  const makeClipboard = () => {
    let items = []
    return {
      write: async (next) => void (items = next),
      read: async () => items,
    }
  }

  const linux = makeClipboard()
  assert.deepEqual(await readClipboardFiles(linux, "linux"), [])
  await writeClipboardFiles(
    { clipboard: linux, ClipboardItem },
    ["/tmp/hello world.txt"],
    "linux"
  )
  // KDE 认 uri-list、GNOME 认 copied-files，两种都要在
  assert.deepEqual(
    (await linux.read()).flatMap((item) => item.types),
    ["text/uri-list", "x-special/gnome-copied-files"].map(
      (format) => `electron application/osclipboard;format="${format}"`
    )
  )
  assert.deepEqual(await readClipboardFiles(linux, "linux"), [
    "/tmp/hello world.txt",
  ])

  // macOS plist（含 XML 特殊字符）
  const plist = formatMacPlistPaths(["/Users/test/a&b's.txt"])
  assert.deepEqual(parseMacPlistPaths(plist), ["/Users/test/a&b's.txt"])

  const mac = makeClipboard()
  await writeClipboardFiles(
    { clipboard: mac, ClipboardItem },
    ["/Users/test/a&b's.txt"],
    "darwin"
  )
  assert.deepEqual(await readClipboardFiles(mac, "darwin"), [
    "/Users/test/a&b's.txt",
  ])
})

test("macOS 拒发系统通知（未正式签名）时改用备用方式，正常时不重复发", async () => {
  const handlers = new Map()
  const fallback = []
  let fail = true
  registerNativeIpcHandlers({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    getMainWindow: () => ({
      isDestroyed: () => false,
      webContents: { id: 7, isDestroyed: () => false },
    }),
    platform: "darwin",
    sendFallbackNotification: (...args) => fallback.push(args),
    Notification: class extends EventEmitter {
      static isSupported() {
        return true
      }
      show() {
        if (fail) this.emit("failed", {}, "not signed")
      }
    },
  })
  const send = () =>
    handlers.get("berth:notification-send")({ sender: { id: 7 } }, "t", "b")
  await send()
  assert.deepEqual(fallback, [["t", "b"]])
  fail = false
  await send()
  assert.equal(fallback.length, 1)
})

test("重启前先问未保存：取消则不停宿主、不标记退出，返回 false", async () => {
  const handlers = new Map()
  const order = []
  let allow = false
  const fakeWin = {
    isDestroyed: () => false,
    webContents: { id: 303, isDestroyed: () => false },
  }
  registerNativeIpcHandlers({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    app: {
      relaunch: () => order.push("relaunch"),
      exit: () => order.push("exit"),
    },
    getMainWindow: () => fakeWin,
    confirmLeave: async () => allow,
    onRequestQuit: () => order.push("quitting"),
    stopHostGracefully: async () => order.push("stop-host"),
    updateController: { restart: async () => order.push("update-restart") },
  })
  const invoke = (channel) => handlers.get(channel)({ sender: { id: 303 } })
  assert.equal(await invoke("berth:relaunch"), false)
  assert.equal(await invoke("berth:update-restart"), false)
  assert.deepEqual(order, [])
  allow = true
  assert.equal(await invoke("berth:update-restart"), true)
  assert.equal(await invoke("berth:relaunch"), true)
  assert.deepEqual(order, [
    "quitting",
    "update-restart",
    "quitting",
    "stop-host",
    "relaunch",
    "exit",
  ])
})

test("更新重启前先优雅关闭 Host，再 relaunch + exit", async () => {
  const order = []
  const controller = createUpdateController({
    stopHostGracefully: async () => {
      await new Promise((r) => setTimeout(r, 15))
      order.push("stop-host")
    },
    app: {
      relaunch: () => order.push("relaunch"),
      exit: (code) => order.push(`exit:${code}`),
    },
  })

  assert.deepEqual(controller.getState(), { status: "idle" })
  assert.deepEqual(await controller.check(), { status: "idle" })
  await controller.restart()
  assert.deepEqual(order, ["stop-host", "relaunch", "exit:0"])
})

test("createElectronUpdaterProvider 未打包开发态返回 null，打包/注入 loader 时走完整检查-下载-重启安装链", async () => {
  // 1. 未打包且无自定义 loader 时返回 null，保持开发态安全空操作
  assert.equal(
    createElectronUpdaterProvider({
      app: { isPackaged: false, getVersion: () => "0.42.4" },
    }),
    null
  )

  // 2. 注入 mock autoUpdater 测试完整状态流转与顺序约束
  const order = []
  const fakeAutoUpdater = new EventEmitter()
  fakeAutoUpdater.autoDownload = true
  fakeAutoUpdater.autoInstallOnAppQuit = true
  let nextCheckResult = {
    updateInfo: { version: "0.43.0", releaseNotes: "Bug fixes & Electron G4" },
  }
  fakeAutoUpdater.checkForUpdates = async () => nextCheckResult
  fakeAutoUpdater.getOrCreateDownloadHelper = async () => ({
    clear: async () => order.push("clear-pending"),
  })
  fakeAutoUpdater.downloadUpdate = async () => {
    order.push("download")
    fakeAutoUpdater.emit("download-progress", { percent: 12.4 })
    fakeAutoUpdater.emit("download-progress", { percent: 67.8 })
    fakeAutoUpdater.emit("download-progress", { percent: 100 })
  }
  fakeAutoUpdater.quitAndInstall = (isSilent, isForceRunAfter) => {
    order.push(`quitAndInstall:${isSilent}:${isForceRunAfter}`)
  }

  const provider = createElectronUpdaterProvider({
    app: { isPackaged: true, getVersion: () => "0.42.4" },
    loader: () => ({ autoUpdater: fakeAutoUpdater }),
  })
  assert.ok(provider)
  assert.equal(fakeAutoUpdater.autoDownload, false)
  assert.equal(fakeAutoUpdater.autoInstallOnAppQuit, false)

  // 有可用新版本
  const controller = createUpdateController({
    stopHostGracefully: async () => {
      await new Promise((r) => setTimeout(r, 15))
      order.push("stop-host")
    },
    app: {
      relaunch: () => order.push("relaunch"),
      exit: (code) => order.push(`exit:${code}`),
    },
    provider,
  })

  const available = await controller.check()
  assert.deepEqual(available, {
    status: "available",
    version: "0.43.0",
    notes: "Bug fixes & Electron G4",
  })

  // 下载进度透传且结束后清理 download-progress 监听器
  const progressList = []
  await provider.perform((pct) => progressList.push(pct))
  assert.deepEqual(progressList, [12, 68, 100])
  assert.equal(fakeAutoUpdater.listenerCount("download-progress"), 0)

  // 通过 controller.perform() 驱动状态机到 downloaded
  await controller.perform()
  assert.deepEqual(controller.getState(), {
    status: "downloaded",
    version: "0.43.0",
    progress: 100,
  })
  assert.equal(fakeAutoUpdater.listenerCount("download-progress"), 0)

  // 重启安装必须先 stopHostGracefully 再 quitAndInstall(false, true)
  await controller.restart()
  // 启动时先清 pending/ 里的旧更新包，下载排在它之后
  assert.deepEqual(order, [
    "clear-pending",
    "download",
    "download",
    "stop-host",
    "quitAndInstall:false:true",
  ])

  // 同版本时返回 idle
  nextCheckResult = { updateInfo: { version: "0.42.4" } }
  assert.deepEqual(await controller.check(), { status: "idle" })
})

test("window-state 持久化与越界坐标安全回退", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "berth-win-state-"))
  try {
    const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }]
    saveWindowState(tmpDir, {
      x: 120,
      y: 80,
      width: 1400,
      height: 900,
      isMaximized: true,
    })

    const loaded = loadWindowState(tmpDir, { getDisplays: () => displays })
    assert.deepEqual(loaded, {
      x: 120,
      y: 80,
      width: 1400,
      height: 900,
      isMaximized: true,
    })

    // 越界坐标（模拟外接屏拔掉）回退去掉 x/y
    saveWindowState(tmpDir, {
      x: 5000,
      y: 3000,
      width: 1200,
      height: 800,
      isMaximized: false,
    })
    const fallback = loadWindowState(tmpDir, { getDisplays: () => displays })
    assert.equal("x" in fallback, false)
    assert.equal("y" in fallback, false)
    assert.equal(fallback.width, 1200)
    assert.equal(fallback.height, 800)

    assert.equal(
      isBoundsVisibleOnDisplays(
        { x: 1850, y: 100, width: 500, height: 400 },
        displays
      ),
      false
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("nativeTheme.themeSource 仅接受 light / dark / system 合法值并受 IPC sender 校验保护", async () => {
  const mockTheme = { themeSource: "system" }

  assert.equal(applyNativeThemeSource(mockTheme, "dark"), true)
  assert.equal(mockTheme.themeSource, "dark")
  assert.equal(applyNativeThemeSource(mockTheme, "light"), true)
  assert.equal(mockTheme.themeSource, "light")
  assert.equal(applyNativeThemeSource(mockTheme, "system"), true)
  assert.equal(mockTheme.themeSource, "system")

  // 非法值被忽略，不覆盖已有 themeSource
  assert.equal(applyNativeThemeSource(mockTheme, "auto"), false)
  assert.equal(applyNativeThemeSource(mockTheme, ""), false)
  assert.equal(applyNativeThemeSource(mockTheme, null), false)
  assert.equal(applyNativeThemeSource(mockTheme, 123), false)
  assert.equal(mockTheme.themeSource, "system")

  // 通过 registerNativeIpcHandlers 校验 IPC 通道与 sender 隔离
  const handlers = new Map()
  const mockIpcMain = {
    handle: (channel, fn) => handlers.set(channel, fn),
  }
  const fakeWin = {
    isDestroyed: () => false,
    webContents: { id: 303 },
  }

  registerNativeIpcHandlers({
    ipcMain: mockIpcMain,
    app: {
      getVersion: () => "0.42.4",
      quit: () => {},
      exit: () => {},
      relaunch: () => {},
    },
    shell: {
      openExternal: async () => {},
      openPath: async () => "",
      showItemInFolder: () => {},
    },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    clipboard: { read: async () => [], write: async () => {} },
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => false }) },
    nativeTheme: mockTheme,
    Notification: { isSupported: () => false },
    getMainWindow: () => fakeWin,
    getHostInfo: () => ({ hostVersion: "0.42.4" }),
    getBrowserManager: () => null,
    triggerWindowReload: () => {},
    setTrayLocale: () => {},
    stopHostGracefully: async () => {},
    updateController: createUpdateController(),
  })

  const setThemeHandler = handlers.get("berth:window-set-theme-source")
  assert.ok(setThemeHandler)

  await setThemeHandler({ sender: { id: 303 } }, "dark")
  assert.equal(mockTheme.themeSource, "dark")

  await setThemeHandler({ sender: { id: 303 } }, "invalid-mode")
  assert.equal(mockTheme.themeSource, "dark")

  await setThemeHandler({ sender: { id: 303 } }, "light")
  assert.equal(mockTheme.themeSource, "light")

  await assert.rejects(
    () => setThemeHandler({ sender: { id: 999 } }, "system"),
    (err) => err.code === "UNAUTHORIZED"
  )
  assert.equal(mockTheme.themeSource, "light")
})

test("powerMonitor 事件转发 suspend / resume / unlock-screen 到主窗口并支持销毁跳过与卸载清理", () => {
  const mockPowerMonitor = new EventEmitter()
  const sent = []
  let destroyed = false
  let activeWin = {
    isDestroyed: () => destroyed,
    webContents: {
      send: (channel, payload) => {
        sent.push({ channel, payload })
      },
    },
  }

  const cleanup = registerPowerMonitorEvents({
    powerMonitor: mockPowerMonitor,
    getMainWindow: () => activeWin,
  })

  mockPowerMonitor.emit("suspend")
  mockPowerMonitor.emit("resume")
  mockPowerMonitor.emit("unlock-screen")

  assert.deepEqual(sent, [
    { channel: "berth:power-event", payload: { type: "suspend" } },
    { channel: "berth:power-event", payload: { type: "resume" } },
    { channel: "berth:power-event", payload: { type: "unlock-screen" } },
  ])

  // 窗口已销毁或为空时安全跳过
  destroyed = true
  mockPowerMonitor.emit("resume")
  activeWin = null
  mockPowerMonitor.emit("unlock-screen")
  assert.equal(sent.length, 3)

  // 清理后移除全部监听器
  cleanup()
  assert.equal(mockPowerMonitor.listenerCount("suspend"), 0)
  assert.equal(mockPowerMonitor.listenerCount("resume"), 0)
  assert.equal(mockPowerMonitor.listenerCount("unlock-screen"), 0)
})

test("shouldGrantPermission 仅对主窗口放行白名单权限，拒绝无关权限与非主窗口", () => {
  const mainWin = {
    isDestroyed: () => false,
    webContents: { id: 10 },
  }

  assert.equal(
    shouldGrantPermission({ id: 10 }, "notifications", mainWin),
    true
  )
  assert.equal(
    shouldGrantPermission({ id: 10 }, "clipboard-read", mainWin),
    true
  )
  assert.equal(
    shouldGrantPermission({ id: 10 }, "clipboard-sanitized-write", mainWin),
    true
  )
  assert.equal(shouldGrantPermission({ id: 10 }, "fullscreen", mainWin), true)
  assert.equal(shouldGrantPermission({ id: 10 }, "pointerLock", mainWin), true)

  // 默认拒绝非白名单权限
  assert.equal(shouldGrantPermission({ id: 10 }, "geolocation", mainWin), false)
  assert.equal(shouldGrantPermission({ id: 10 }, "media", mainWin), false)
  assert.equal(shouldGrantPermission({ id: 10 }, "usb", mainWin), false)

  // 非主窗口 webContents 一律拒绝
  assert.equal(
    shouldGrantPermission({ id: 99 }, "notifications", mainWin),
    false
  )
  assert.equal(shouldGrantPermission({ id: 10 }, "notifications", null), false)
})

test("createRenderCrashRecovery 忽略 clean-exit 并在窗口内熔断防止死循环", () => {
  let now = 1_000
  const recovery = createRenderCrashRecovery({
    windowMs: 30_000,
    maxReloads: 3,
    nowFn: () => now,
  })

  assert.deepEqual(recovery.recordAndShouldReload("clean-exit"), {
    shouldReload: false,
    attempts: 0,
  })

  assert.deepEqual(recovery.recordAndShouldReload("crashed"), {
    shouldReload: true,
    attempts: 1,
  })
  now += 5_000
  assert.deepEqual(recovery.recordAndShouldReload("oom"), {
    shouldReload: true,
    attempts: 2,
  })
  now += 5_000
  assert.deepEqual(recovery.recordAndShouldReload("killed"), {
    shouldReload: true,
    attempts: 3,
  })
  // 第 4 次在 30s 窗口内触发熔断
  now += 5_000
  assert.deepEqual(recovery.recordAndShouldReload("crashed"), {
    shouldReload: false,
    attempts: 3,
  })

  // 滑出 30s 窗口后恢复允许自动重载
  now += 31_000
  assert.deepEqual(recovery.recordAndShouldReload("crashed"), {
    shouldReload: true,
    attempts: 1,
  })
})

test("buildAppMenuTemplate 在 macOS 补齐标准系统角色并保留 Quit/Reload 回调", () => {
  let reloadCount = 0
  let devToolsCount = 0
  let quitCount = 0

  const macMenu = buildAppMenuTemplate({
    platform: "darwin",
    onReload: () => {
      reloadCount += 1
    },
    onToggleDevTools: () => {
      devToolsCount += 1
    },
    onQuit: () => {
      quitCount += 1
    },
  })

  const appRoles = macMenu[0].submenu.map((item) => item.role).filter(Boolean)
  assert.ok(appRoles.includes("about"))
  assert.ok(appRoles.includes("services"))
  assert.ok(appRoles.includes("hide"))
  assert.ok(appRoles.includes("hideOthers"))
  assert.ok(appRoles.includes("unhide"))

  const windowRoles = macMenu[2].submenu
    .map((item) => item.role)
    .filter(Boolean)
  assert.ok(windowRoles.includes("minimize"))
  assert.ok(windowRoles.includes("zoom"))
  assert.ok(windowRoles.includes("togglefullscreen"))
  assert.ok(windowRoles.includes("front"))
  assert.ok(windowRoles.includes("close"))

  macMenu[0].submenu.find((i) => i.label === "Reload Window").click()
  macMenu[0].submenu.find((i) => i.label === "Toggle DevTools").click()
  macMenu[0].submenu.find((i) => i.label === "Quit").click()
  assert.equal(reloadCount, 1)
  assert.equal(devToolsCount, 1)
  assert.equal(quitCount, 1)

  const linuxMenu = buildAppMenuTemplate({ platform: "linux" })
  const linuxAppRoles = linuxMenu[0].submenu
    .map((item) => item.role)
    .filter(Boolean)
  assert.equal(linuxAppRoles.includes("hide"), false)
})

test("shouldInjectHostAuthHeader 仅放行主窗口 mainFrame，拒绝沙箱 iframe、Origin: null 与插件路径", () => {
  const mainFrame = { processId: 10, routingId: 1, parent: null }
  const mainFrameWrapper = { processId: 10, routingId: 1, parent: null }
  const childFrame = { processId: 10, routingId: 2, parent: mainFrame }
  const mainWindow = {
    isDestroyed: () => false,
    webContents: { id: 42, mainFrame },
  }

  // 主窗口 mainFrame 访问宿主 API 放行（即使 Electron 返回新的 WebFrameMain 包装对象）
  assert.equal(
    shouldInjectHostAuthHeader(
      {
        webContentsId: 42,
        frame: mainFrameWrapper,
        url: "http://127.0.0.1:41234/__berth/invoke/get_home_directory",
        requestHeaders: { Origin: "berth-app://app" },
      },
      mainWindow
    ),
    true
  )

  // 同 webContentsId 的沙箱插件子 iframe 必须拒绝
  assert.equal(
    shouldInjectHostAuthHeader(
      {
        webContentsId: 42,
        frame: childFrame,
        url: "http://127.0.0.1:41234/__berth/invoke/get_home_directory",
        requestHeaders: {},
      },
      mainWindow
    ),
    false
  )

  // Origin: null 或 initiator: "null" 必须拒绝
  assert.equal(
    shouldInjectHostAuthHeader(
      {
        webContentsId: 42,
        frame: mainFrame,
        url: "http://127.0.0.1:41234/__berth/invoke/get_home_directory",
        requestHeaders: { Origin: "null" },
      },
      mainWindow
    ),
    false
  )
  assert.equal(
    shouldInjectHostAuthHeader(
      {
        webContentsId: 42,
        frame: mainFrame,
        initiator: "null",
        url: "http://127.0.0.1:41234/__berth/invoke/get_home_directory",
        requestHeaders: {},
      },
      mainWindow
    ),
    false
  )

  // 插件静态资源路径不注入主窗口会话凭证
  assert.equal(
    shouldInjectHostAuthHeader(
      {
        webContentsId: 42,
        frame: mainFrame,
        url: "http://127.0.0.1:41234/__berth/plugin/tok/demo/page/index.html",
        requestHeaders: {},
      },
      mainWindow
    ),
    false
  )

  // 其他 webContents（如内置浏览器 WebContentsView）必须拒绝
  assert.equal(
    shouldInjectHostAuthHeader(
      {
        webContentsId: 99,
        frame: mainFrame,
        url: "http://127.0.0.1:41234/__berth/invoke/get_home_directory",
        requestHeaders: {},
      },
      mainWindow
    ),
    false
  )
})

test("resolveLogsDir 只认宿主握手下发的 logsDir", () => {
  assert.equal(resolveLogsDir({ logsDir: "/data/logs" }), "/data/logs")
  assert.throws(() => resolveLogsDir(null))
  assert.throws(() => resolveLogsDir({ logsDir: "" }))
})

test("DesktopRpcClient.isBackpressured 准确反映 ws.bufferedAmount 并透传给 browser.streamStart", async () => {
  const { MockWebSocket, instances } = createMockWebSocketClass()
  let receivedOptions = null

  const mockBrowserManager = {
    isAvailable: () => true,
    startStream: async (_streamId, _params, _sendFrame, options) => {
      receivedOptions = options
    },
    stopStream: async () => {},
  }

  const client = new DesktopRpcClient({
    port: 41234,
    rpcToken: "rpc-backpressure-token",
    WebSocketImpl: MockWebSocket,
    logger: () => {},
    getBrowserManager: () => mockBrowserManager,
  })

  // 未连接时不误报背压
  assert.equal(client.isBackpressured(), false)

  client.connect()
  const ws = instances[0]
  ws.bufferedAmount = 0
  ws.simulateOpen()

  assert.equal(client.isBackpressured(1024), false)
  ws.bufferedAmount = 1024
  assert.equal(client.isBackpressured(1024), false)
  ws.bufferedAmount = 1025
  assert.equal(client.isBackpressured(1024), true)

  // browser.streamStart 应将 isBackpressured 回调传给 browserManager.startStream
  ws.simulateMessage({
    type: "request",
    id: "req-stream-bp",
    caller: "remote",
    method: "browser.streamStart",
    params: { tabId: "browser:main", fps: 6 },
  })
  await new Promise((r) => setTimeout(r, 15))

  assert.ok(receivedOptions)
  assert.equal(typeof receivedOptions.isBackpressured, "function")
  assert.equal(receivedOptions.isBackpressured(1024), true)
  ws.bufferedAmount = 100
  assert.equal(receivedOptions.isBackpressured(1024), false)

  client.close()
})
