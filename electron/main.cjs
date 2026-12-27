"use strict"

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  Notification,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  screen,
  session,
  shell,
} = require("electron")
const fs = require("node:fs")
const path = require("node:path")
const { pathToFileURL } = require("node:url")
const { HostManager } = require("./host-manager.cjs")
const {
  HostBinaryWatcher,
  shouldWatchHostBinary,
} = require("./host-watcher.cjs")
const { DesktopRpcClient } = require("./desktop-rpc.cjs")
const {
  loadWindowState,
  attachWindowStatePersistence,
} = require("./window-state.cjs")
const { createTrayIcon } = require("./tray-icon.cjs")
const { createRendererLog } = require("./renderer-log.cjs")
const { createLeaveGuard } = require("./leave-guard.cjs")
const { retryFailedDevPage } = require("./dev-page-retry.cjs")
const {
  createBrowserFeatures,
  initializeBrowserProcessUserAgent,
} = require("./browser-features-bundle.cjs")
const {
  TRANSPARENT_1X1_PNG_DATA_URL,
  isTrustedSender,
  validateExternalUrl,
  shouldGrantPermission,
  shouldInjectHostAuthHeader,
  createRenderCrashRecovery,
  buildAppMenuTemplate,
  trackKeyTarget,
  createElectronUpdaterProvider,
  createUpdateController,
  registerPowerMonitorEvents,
  registerNativeIpcHandlers,
  captureWindow,
} = require("./native-capabilities.cjs")

const STARTED_AT = Date.now()
const keyTarget = trackKeyTarget(app)
const REPO_ROOT = path.resolve(__dirname, "..")

// 在 app ready 前注册固定安全协议 berth-app://app/，确保打包静态模式 localStorage 来源稳定。
protocol.registerSchemesAsPrivileged([
  {
    scheme: "berth-app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

let mainWindow = null
let hostManager = null
let hostWatcher = null
let hostInfo = null
let desktopRpc = null
let browserManager = null
let browserFeatures = null
let tray = null
let trayLocale = "en"
let trayThemeListener = null
let isQuitting = false
let quitCleanupDone = false
let quitCleanupInProgress = false
let reloadCount = 0
const renderCrashRecovery = createRenderCrashRecovery({
  windowMs: 30_000,
  maxReloads: 3,
})
let lastReloadStartedAt = null
let lastReloadMs = null
let hostReadyMs = null
let domReadyMs = null
let didFinishLoadMs = null
const consoleErrors = []
// 冒烟门禁（scripts/smoke-release-linux.sh）：主窗口能否在正式 CSP 下编译 WASM（Shiki 依赖）
let wasmProbe = null
const rendererLog = createRendererLog({ getDir: () => hostInfo?.logsDir || "" })
const leaveGuard = createLeaveGuard({
  getWindow: () => mainWindow,
  showWindow: () => showMainWindow(),
  dialog,
  getLocale: () => trayLocale,
})

function resolveStaticDir() {
  if (process.env.BERTH_STATIC_DIR) {
    return path.resolve(process.env.BERTH_STATIC_DIR)
  }
  if (app.isPackaged && process.resourcesPath) {
    const packagedWeb = path.join(process.resourcesPath, "web")
    if (fs.existsSync(packagedWeb)) {
      return packagedWeb
    }
  }
  return path.join(REPO_ROOT, "out")
}

function writeStatusSnapshot(extra = {}) {
  const statusFile = process.env.BERTH_G1_STATUS_FILE
  if (!statusFile) return
  const payload = {
    mainPid: process.pid,
    hostPid: hostInfo?.pid ?? null,
    hostPort: hostInfo?.port ?? null,
    hostVersion: hostInfo?.hostVersion ?? null,
    hostReadyMs,
    domReadyMs,
    didFinishLoadMs,
    reloadCount,
    lastReloadMs,
    consoleErrorCount: consoleErrors.length,
    consoleErrors: consoleErrors.slice(-20),
    wasmProbe,
    ...extra,
  }
  try {
    fs.writeFileSync(statusFile, JSON.stringify(payload, null, 2))
  } catch {
    // ignore
  }
}

function registerStaticAppProtocol() {
  const staticDir = resolveStaticDir()
  const resolvedStaticRoot = path.resolve(staticDir)
  // 静态资源目录在运行期只读，缓存文件存在性避免每次请求重复 stat
  const fileExistsCache = new Map()
  const MAX_EXISTS_CACHE_ENTRIES = 2048
  const isExistingFile = async (filePath) => {
    const cached = fileExistsCache.get(filePath)
    if (cached !== undefined) return cached
    let ok = false
    try {
      const st = await fs.promises.stat(filePath)
      ok = st.isFile()
    } catch {
      ok = false
    }
    if (fileExistsCache.size >= MAX_EXISTS_CACHE_ENTRIES) {
      fileExistsCache.clear()
    }
    fileExistsCache.set(filePath, ok)
    return ok
  }

  protocol.handle("berth-app", async (request) => {
    const url = new URL(request.url)
    let relPath
    try {
      relPath = decodeURIComponent(url.pathname)
    } catch {
      return new Response("Bad Request", { status: 400 })
    }
    if (relPath === "/" || relPath === "") {
      relPath = "/index.html"
    }
    const candidates = [
      path.join(resolvedStaticRoot, relPath),
      path.join(resolvedStaticRoot, `${relPath}.html`),
      path.join(resolvedStaticRoot, relPath, "index.html"),
    ]
    for (const candidate of candidates) {
      const normalized = path.normalize(candidate)
      if (
        normalized !== resolvedStaticRoot &&
        !normalized.startsWith(resolvedStaticRoot + path.sep)
      ) {
        continue
      }
      if (await isExistingFile(normalized)) {
        return net.fetch(pathToFileURL(normalized).toString())
      }
    }
    const fallback = path.join(resolvedStaticRoot, "index.html")
    if (await isExistingFile(fallback)) {
      return net.fetch(pathToFileURL(fallback).toString())
    }
    return new Response("Not Found", { status: 404 })
  })
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
}

async function triggerWindowReload() {
  if (!(await leaveGuard.confirmLeave())) return
  if (!mainWindow || mainWindow.isDestroyed()) return
  lastReloadStartedAt = Date.now()
  reloadCount += 1
  // 仅重载渲染进程页面，绝不重启 berth-desktop-host。
  mainWindow.webContents.reload()
}

function getTrayLabels(locale) {
  const isZh =
    typeof locale === "string" && locale.toLowerCase().startsWith("zh")
  if (isZh) {
    return {
      show: "显示窗口",
      reload: "重载窗口",
      quit: "退出",
    }
  }
  return {
    show: "Show Window",
    reload: "Reload Window",
    quit: "Quit",
  }
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return
  const labels = getTrayLabels(trayLocale)
  const menu = Menu.buildFromTemplate([
    {
      label: labels.show,
      click: () => showMainWindow(),
    },
    {
      label: labels.reload,
      click: () => triggerWindowReload(),
    },
    { type: "separator" },
    {
      label: labels.quit,
      click: () => {
        isQuitting = true
        app.quit()
      },
    },
  ])
  tray.setContextMenu(menu)
}

function setTrayLocale(locale) {
  if (typeof locale === "string" && locale.trim()) {
    trayLocale = locale.trim()
    updateTrayMenu()
  }
}

function resolveIconPath(names) {
  const dirs = []
  if (process.resourcesPath) {
    dirs.push(path.join(process.resourcesPath, "icons"))
  }
  dirs.push(path.join(REPO_ROOT, "src-tauri", "icons"))
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (fs.existsSync(candidate)) {
        return candidate
      }
    }
  }
  return null
}

function buildCurrentTrayIcon() {
  return createTrayIcon({
    platform: process.platform,
    shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
    resolveIconPath,
    nativeImage,
    fallbackDataUrl: TRANSPARENT_1X1_PNG_DATA_URL,
  })
}

function createTray() {
  // 无头测试模式下不创建系统托盘，避免 headless 环境告警或阻塞退出。
  if (process.env.BERTH_ELECTRON_SHOW === "0") return
  try {
    const icon = buildCurrentTrayIcon()
    tray = new Tray(icon)
    tray.setToolTip("Berth")
    tray.on("click", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isVisible() && mainWindow.isFocused()) {
          mainWindow.hide()
        } else {
          showMainWindow()
        }
      }
    })
    // 非 macOS 平台没有原生 Template Image 自动反色机制，监听系统深浅色切换同步刷新单色托盘图标。
    if (process.platform !== "darwin" && !trayThemeListener) {
      trayThemeListener = () => {
        if (!tray || tray.isDestroyed()) return
        try {
          tray.setImage(buildCurrentTrayIcon())
        } catch {
          // 忽略切换主题时的瞬态绘制异常
        }
      }
      nativeTheme.on("updated", trayThemeListener)
    }
    updateTrayMenu()
  } catch (err) {
    process.stderr.write(
      `[electron] tray unavailable: ${err?.message || err}\n`
    )
    tray = null
  }
}

function buildAppMenu() {
  const template = buildAppMenuTemplate({
    platform: process.platform,
    onReload: () => triggerWindowReload(),
    onBrowserShortcut: (shortcut) =>
      Boolean(browserManager?.sendShortcut(keyTarget(), shortcut)),
    onToggleDevTools: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.toggleDevTools()
      }
    },
    onQuit: () => {
      isQuitting = true
      app.quit()
    },
  })
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * 配置主页面访问本机 Host 的会话凭证自动注入。
 * Host 重启轮换端口与 sessionToken 时重复调用即可热切换。
 */
function configureHostAuthHeaderInjection() {
  if (!mainWindow || mainWindow.isDestroyed() || !hostInfo) return
  const { port, sessionToken } = hostInfo

  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      // localhost 是 device_fetch 的独立连接池（electron-transport.ts `hostRequestBase`）
      urls: [
        `http://127.0.0.1:${port}/*`,
        `ws://127.0.0.1:${port}/*`,
        `http://localhost:${port}/*`,
      ],
    },
    (details, callback) => {
      if (shouldInjectHostAuthHeader(details, mainWindow)) {
        details.requestHeaders.Authorization = `Bearer ${sessionToken}`
      }
      callback({ requestHeaders: details.requestHeaders })
    }
  )
}

/**
 * 安全加载可选的内置浏览器管理器（由 Agent D 提供 electron/browser-manager.cjs）。
 */
function loadOptionalBrowserManager(win) {
  let mod = null
  try {
    mod = require("./browser-manager.cjs")
  } catch {
    mod = null
  }
  if (!mod || typeof mod.createBrowserManager !== "function") {
    return null
  }
  const sendBrowserEvent = (eventName, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("berth:browser-event", {
        event: eventName,
        payload,
      })
    }
  }
  try {
    browserFeatures ??= createBrowserFeatures({
      directory: app.getPath("userData"),
      session: session.fromPartition(mod.DEFAULT_PARTITION),
      host: {
        tabIdOf: (id) => browserManager?.tabIdOf(id) ?? null,
        guestIdOf: (tabId) => browserManager?.webContentsIdOf(tabId) ?? null,
        send: sendBrowserEvent,
        focusRenderer: () => mainWindow?.webContents.focus(),
        isInjectingInput: (wc) => Boolean(browserManager?.isInjectingInput(wc)),
        renderer: () =>
          mainWindow && !mainWindow.isDestroyed()
            ? mainWindow.webContents
            : null,
        isUrlAllowed: (url) => Boolean(browserManager?.isUrlAllowed(url)),
        onPopup: (wc) => browserManager?.attachPopup(wc),
        onMediaGranted: (wc) => browserManager?.markMediaCapture(wc.id),
        locale: () => trayLocale,
      },
    })
    return mod.createBrowserManager({
      mainWindow: () => mainWindow || win,
      hostBaseUrl: () => hostInfo?.hostBaseUrl,
      getLocale: () => trayLocale,
      sendBrowserEvent,
      guestPreload: path.join(__dirname, "browser-guest-preload.cjs"),
      onGuestAttached: (wc) => browserFeatures.attachGuest(wc),
      // 忘了关的网页不一直占内存；点回来按原地址重新加载
      sleepPolicy: { enabled: true },
    })
  } catch (err) {
    process.stderr.write(
      `[electron] failed to initialize browser-manager: ${err?.message || err}\n`
    )
    return null
  }
}

function initDesktopRpc() {
  desktopRpc = new DesktopRpcClient({
    port: hostInfo?.port,
    rpcToken: hostInfo?.rpcToken,
    getBrowserManager: () => browserManager,
    handlers: {
      windowIsVisible: () =>
        Boolean(
          mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
        ),
      windowShow: () => {
        showMainWindow()
      },
      windowCapture: (file) => captureWindow(mainWindow, file),
      openPath: async (targetPath) => {
        const errMsg = await shell.openPath(targetPath)
        if (errMsg) {
          throw new Error(errMsg)
        }
      },
      openUrl: async (url) => {
        const safeUrl = validateExternalUrl(url)
        await shell.openExternal(safeUrl)
      },
    },
  })
  desktopRpc.connect()
}

function registerIpcHandlers() {
  ipcMain.on("berth:get-host-base-url", (event) => {
    if (!isTrustedSender(event.sender, mainWindow)) {
      event.returnValue = ""
      return
    }
    event.returnValue = hostInfo ? hostInfo.hostBaseUrl : ""
  })

  ipcMain.on("berth:get-plugin-token", (event) => {
    if (!isTrustedSender(event.sender, mainWindow)) {
      event.returnValue = ""
      return
    }
    event.returnValue = hostInfo ? hostInfo.pluginToken || "" : ""
  })

  const stopHostGracefully = async () => {
    if (hostWatcher) {
      hostWatcher.close()
      hostWatcher = null
    }
    if (desktopRpc) {
      desktopRpc.close()
    }
    if (browserManager && typeof browserManager.dispose === "function") {
      try {
        browserManager.dispose()
      } catch {
        // ignore
      }
      browserManager = null
    }
    if (hostManager) {
      await hostManager.stop()
    }
  }

  const updateProvider = createElectronUpdaterProvider({
    app,
    log: (msg) => {
      process.stderr.write(`[electron][updater] ${msg}\n`)
    },
  })

  const updateController = createUpdateController({
    stopHostGracefully,
    app,
    provider: updateProvider,
  })

  registerNativeIpcHandlers({
    ipcMain,
    app,
    shell,
    dialog,
    clipboard,
    ClipboardItem,
    nativeImage,
    nativeTheme,
    Notification,
    getMainWindow: () => mainWindow,
    getHostInfo: () => hostInfo,
    getBrowserManager: () => browserManager,
    getBrowserFeatures: () => browserFeatures,
    triggerWindowReload,
    setTrayLocale,
    stopHostGracefully,
    updateController,
    confirmLeave: () => leaveGuard.confirmLeave(),
    onRequestQuit: () => {
      isQuitting = true
    },
  })
}

async function createMainWindow() {
  const userDataDir = app.getPath("userData")
  const initialState = loadWindowState(userDataDir, {
    getDisplays: () => screen.getAllDisplays(),
  })

  const windowIconPath = resolveIconPath(["icon.png", "32x32.png"])
  const isMac = process.platform === "darwin"
  const shouldShowWindow = process.env.BERTH_ELECTRON_SHOW !== "0"

  const win = new BrowserWindow({
    x: initialState.x,
    y: initialState.y,
    width: initialState.width,
    height: initialState.height,
    minWidth: 400,
    minHeight: 600,
    // 使用 ready-to-show 延迟亮窗（配超时兜底），避免首帧闪烁。
    show: false,
    title: "Berth",
    // 与前端 CSS --background（暖炭灰 / 暖米色）对齐，避免启动白屏闪烁。
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#251f1b" : "#faf6f0",
    ...(windowIconPath ? { icon: windowIconPath } : {}),
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset",
          // 顶栏是 h-10，按界面密度实际高 36.8px，按钮（12px 高）垂直居中：y = (36.8 - 12) / 2 ≈ 12。
          // 按钮占到 x = 64，侧栏顶部从 76 起（src/lib/window-chrome.ts 的 MAC_TRAFFIC_LIGHT_INSET）。
          trafficLightPosition: { x: 12, y: 12 },
        }
      : {
          // Linux / Windows 使用前端自定义顶栏与窗口按钮，禁用原生边框避免双标题栏。
          frame: false,
          // Electron 43 起 Linux 也默认圆角；顶栏贴边，沿用直角。
          ...(process.platform === "linux" ? { roundedCorners: false } : {}),
        }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 终端与代码工作区关闭内置拼写检查，降低字典内存占用并避免代码红波浪线。
      spellcheck: false,
      // 内置浏览器的网页；能装什么由 browser-manager.cjs 的 will-attach-webview 把关。
      webviewTag: true,
    },
  })
  mainWindow = win

  if (shouldShowWindow) {
    let revealed = false
    const revealOnce = () => {
      if (revealed || win.isDestroyed()) return
      revealed = true
      clearTimeout(revealFallbackTimer)
      if (initialState.isMaximized) {
        win.maximize()
      }
      win.show()
    }
    const revealFallbackTimer = setTimeout(revealOnce, 1500)
    win.once("ready-to-show", revealOnce)
    win.once("closed", () => clearTimeout(revealFallbackTimer))
  }

  attachWindowStatePersistence(win, userDataDir, initialState)
  configureHostAuthHeaderInjection()

  // 推送窗口状态变更事件（maximized / focused / visible）
  const pushWindowState = () => {
    if (!win || win.isDestroyed()) return
    win.webContents.send("berth:window-state-change", {
      maximized: win.isMaximized(),
      focused: win.isFocused(),
      visible: win.isVisible(),
    })
  }
  win.on("maximize", pushWindowState)
  win.on("unmaximize", pushWindowState)
  win.on("focus", pushWindowState)
  win.on("blur", pushWindowState)
  win.on("show", pushWindowState)
  win.on("hide", pushWindowState)

  // 关闭按钮隐藏至托盘（非退出意图且非无头测试模式）
  win.on("close", (event) => {
    if (
      !isQuitting &&
      tray &&
      !tray.isDestroyed() &&
      process.env.BERTH_ELECTRON_HIDE_ON_CLOSE !== "0" &&
      process.env.BERTH_ELECTRON_SHOW !== "0"
    ) {
      event.preventDefault()
      win.hide()
    }
  })

  leaveGuard.attach(win, {
    onCancel: () => {
      isQuitting = false
    },
  })

  // 拒绝 renderer 直接 window.open 弹窗
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))

  // 仅为可编辑元素弹出原生编辑右键菜单，避免干扰非编辑区域的自定义右键菜单。
  win.webContents.on("context-menu", (_event, params) => {
    if (!params?.isEditable) return
    const editMenu = Menu.buildFromTemplate([
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ])
    editMenu.popup({ window: win })
  })

  const targetUrl = process.env.BERTH_RENDERER_URL || "berth-app://app/"
  const allowedOrigin = new URL(targetUrl).origin

  // 拦截主窗口跳出可信 origin 的意外导航
  win.webContents.on("will-navigate", (event, url) => {
    try {
      if (new URL(url).origin !== allowedOrigin) {
        event.preventDefault()
      }
    } catch {
      event.preventDefault()
    }
  })

  win.webContents.on("console-message", (details) => {
    rendererLog.write(details)
    if (details.level === "error") {
      consoleErrors.push(details.message)
      writeStatusSnapshot()
    }
  })

  win.webContents.on("dom-ready", () => {
    if (domReadyMs === null) {
      domReadyMs = Date.now() - STARTED_AT
    }
    writeStatusSnapshot({ phase: "dom-ready" })
  })

  win.webContents.on("did-finish-load", () => {
    if (didFinishLoadMs === null) {
      didFinishLoadMs = Date.now() - STARTED_AT
    } else if (lastReloadStartedAt !== null) {
      lastReloadMs = Date.now() - lastReloadStartedAt
      lastReloadStartedAt = null
    }
    writeStatusSnapshot({ phase: "did-finish-load" })
    if (process.env.BERTH_G1_STATUS_FILE) {
      // 最小合法模块（魔数 + 版本）；CSP 缺 'wasm-unsafe-eval' 时 compile 会被拒
      win.webContents
        .executeJavaScript(
          "WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0])).then(() => 'ok', (e) => String(e))"
        )
        .then(
          (result) => (wasmProbe = result),
          (error) => (wasmProbe = String(error))
        )
        .finally(() => writeStatusSnapshot())
    }
  })

  win.webContents.on("render-process-gone", (_event, details) => {
    const reason = details?.reason || "unknown"
    const exitCode = details?.exitCode ?? null
    process.stderr.write(
      `[electron] main renderer gone (reason=${reason}, exitCode=${exitCode})\n`
    )
    writeStatusSnapshot({ phase: "render-process-gone", reason, exitCode })
    if (isQuitting || win.isDestroyed()) return
    const decision = renderCrashRecovery.recordAndShouldReload(reason)
    if (decision.shouldReload) {
      process.stderr.write(
        `[electron] auto-reloading renderer after crash (${decision.attempts}/3)\n`
      )
      triggerWindowReload()
    } else if (reason !== "clean-exit") {
      process.stderr.write(
        `[electron] renderer crash recovery circuit open (${decision.attempts} crashes in 30s)\n`
      )
    }
  })

  win.on("unresponsive", () => {
    process.stderr.write("[electron] main window became unresponsive\n")
  })

  win.on("responsive", () => {
    process.stderr.write("[electron] main window recovered responsiveness\n")
  })

  // 加载可选的内置浏览器模块
  browserManager = loadOptionalBrowserManager(win)
  if (!browserManager) {
    win.webContents.on("will-attach-webview", (event) => event.preventDefault())
  }

  if (process.env.BERTH_RENDERER_URL) retryFailedDevPage(win, targetUrl)
  await win.loadURL(targetUrl)
}

let shouldBoot = true

// 现场排障：显式设 BERTH_DEBUG_PORT 才开 Chrome 调试协议（CDP），只监听回环地址。
// 调试端口等于本机任意进程可完全控制窗口，所以只认环境变量，不做界面开关。
const debugPort = Number(process.env.BERTH_DEBUG_PORT)
if (Number.isInteger(debugPort) && debugPort > 0 && debugPort < 65536) {
  app.commandLine.appendSwitch("remote-debugging-port", String(debugPort))
  app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1")
}

initializeBrowserProcessUserAgent()

// 隔离 Electron userData 目录，绝不污染系统默认或 ~/.berth 目录。
if (process.env.BERTH_DATA_DIR) {
  app.setPath(
    "userData",
    path.join(process.env.BERTH_DATA_DIR, "electron-user-data")
  )
} else {
  // 默认单实例锁：再次点击应用图标时拉起已有主窗口，而非重复拉起第二份宿主进程。
  const gotSingleInstanceLock = app.requestSingleInstanceLock()
  if (!gotSingleInstanceLock) {
    shouldBoot = false
    app.quit()
  } else {
    app.on("second-instance", () => {
      showMainWindow()
    })
  }
}

/**
 * 将新版宿主信息生效到 Main 进程各链路，并通知渲染进程无缝重连。
 */
function applyUpdatedHostInfo(
  nextHostInfo,
  { phase = "host-restarted", reloadWindow = false } = {}
) {
  if (!nextHostInfo) return
  hostInfo = nextHostInfo
  configureHostAuthHeaderInjection()
  if (desktopRpc) {
    desktopRpc.updateEndpoint({
      port: nextHostInfo.port,
      rpcToken: nextHostInfo.rpcToken,
    })
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("berth:host-changed", {
      hostBaseUrl: nextHostInfo.hostBaseUrl,
      pluginToken: nextHostInfo.pluginToken || "",
    })
  }
  writeStatusSnapshot({ phase })
  if (reloadWindow) {
    triggerWindowReload()
  }
}

/**
 * 仅在开发态且运行 cargo debug 产物（`devHostBinaries`）时启用二进制热替换监听。
 */
function initDevHostWatcher() {
  if (!hostManager) return
  const binaryPath = hostManager.getBinaryPath()
  if (
    !shouldWatchHostBinary({
      isPackaged: app.isPackaged,
      binaryPath,
      repoRoot: REPO_ROOT,
    })
  ) {
    return
  }

  hostWatcher = new HostBinaryWatcher({
    binaryPath,
    onReload: async () => {
      if (isQuitting || !hostManager) return
      const startedAt = Date.now()
      try {
        const nextHostInfo = await hostManager.hotRestart()
        if (!nextHostInfo || isQuitting) return
        applyUpdatedHostInfo(nextHostInfo, {
          phase: "host-hot-swapped",
          reloadWindow: false,
        })
        const elapsedMs = Date.now() - startedAt
        process.stderr.write(
          `[electron][hot-swap] 宿主热替换完成: port=${nextHostInfo.port} pid=${nextHostInfo.pid} elapsedMs=${elapsedMs}\n`
        )
      } catch (err) {
        process.stderr.write(
          `[electron][hot-swap] 拉起新版 berth-desktop-host 失败（窗口与终端保持运行，待下次构建自动重试）: ${err?.message || err}\n`
        )
        writeStatusSnapshot({
          phase: "host-hot-swap-failed",
          hotSwapError: String(err?.message || err),
        })
      }
    },
  })
  hostWatcher.start()
}

if (shouldBoot) {
  app.whenReady().then(async () => {
    try {
      session.defaultSession.setPermissionRequestHandler(
        (webContents, permission, callback) => {
          callback(shouldGrantPermission(webContents, permission, mainWindow))
        }
      )
      app.on("child-process-gone", (_event, details) => {
        process.stderr.write(
          `[electron] child process gone (type=${details?.type}, reason=${details?.reason}, exitCode=${details?.exitCode})\n`
        )
      })
      registerStaticAppProtocol()
      hostManager = new HostManager({
        repoRoot: REPO_ROOT,
        onRestart: async (nextHostInfo) => {
          applyUpdatedHostInfo(nextHostInfo, {
            phase: "host-restarted",
            reloadWindow: false,
          })
        },
        onCircuitOpen: ({ attempts, windowMs }) => {
          process.stderr.write(
            `[electron] host circuit breaker opened after ${attempts} crashes in ${windowMs}ms\n`
          )
          writeStatusSnapshot({ phase: "host-circuit-open" })
        },
      })
      hostInfo = await hostManager.start()
      hostReadyMs = Date.now() - STARTED_AT
      process.stderr.write(
        `[electron] host ready on 127.0.0.1:${hostInfo.port} (pid=${hostInfo.pid}, ${hostReadyMs}ms)\n`
      )
      registerIpcHandlers()
      registerPowerMonitorEvents({
        powerMonitor,
        getMainWindow: () => mainWindow,
      })
      buildAppMenu()
      createTray()
      await createMainWindow()
      initDesktopRpc()
      initDevHostWatcher()
      writeStatusSnapshot({ phase: "ready" })
    } catch (err) {
      process.stderr.write(
        `[electron] fatal startup error: ${err.stack || err}\n`
      )
      if (hostWatcher) {
        hostWatcher.close()
        hostWatcher = null
      }
      if (desktopRpc) desktopRpc.close()
      if (hostManager) await hostManager.stop()
      app.exit(1)
    }
  })
}

app.on("activate", () => {
  showMainWindow()
})

app.on("before-quit", async (event) => {
  isQuitting = true
  if (quitCleanupDone) return
  event.preventDefault()
  if (quitCleanupInProgress) return
  quitCleanupInProgress = true

  // 先问未保存再清理：清理会停宿主、撤托盘，之后窗口再被页面拦下就成了没有后台的空壳。
  if (!(await leaveGuard.confirmLeave())) {
    isQuitting = false
    quitCleanupInProgress = false
    // 开发态由 scripts/electron-dev.mjs 带 IPC 拉起，据此撤销待执行的重启
    process.send?.("quit-cancelled")
    return
  }

  Promise.resolve()
    .then(async () => {
      rendererLog.close()
      if (hostWatcher) {
        hostWatcher.close()
        hostWatcher = null
      }
      if (desktopRpc) {
        desktopRpc.close()
        desktopRpc = null
      }
      if (browserManager && typeof browserManager.dispose === "function") {
        try {
          browserManager.dispose()
        } catch {
          // ignore
        }
        browserManager = null
      }
      if (trayThemeListener) {
        nativeTheme.removeListener("updated", trayThemeListener)
        trayThemeListener = null
      }
      if (tray && !tray.isDestroyed()) {
        tray.destroy()
        tray = null
      }
      if (hostManager) {
        await hostManager.stop()
      }
    })
    .catch(() => {
      // 忽略退出阶段清理异常，确保进程不会卡死在退出流程
    })
    .finally(() => {
      quitCleanupDone = true
      app.quit()
    })
})

app.on("window-all-closed", () => {
  if (isQuitting || !tray || tray.isDestroyed()) {
    app.quit()
  }
})
