"use strict"

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  Notification,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  net,
  protocol,
  screen,
  session,
  shell,
} = require("electron")
const fs = require("node:fs")
const path = require("node:path")
const { pathToFileURL } = require("node:url")
const { HostManager } = require("./host-manager.cjs")
const { DesktopRpcClient } = require("./desktop-rpc.cjs")
const {
  loadWindowState,
  attachWindowStatePersistence,
} = require("./window-state.cjs")
const {
  TRANSPARENT_1X1_PNG_DATA_URL,
  isTrustedSender,
  validateExternalUrl,
  createElectronUpdaterProvider,
  createUpdateController,
  registerNativeIpcHandlers,
} = require("./native-capabilities.cjs")

const STARTED_AT = Date.now()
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
let hostInfo = null
let desktopRpc = null
let browserManager = null
let tray = null
let trayLocale = "en"
let isQuitting = false
let reloadCount = 0
let lastReloadStartedAt = null
let lastReloadMs = null
let hostReadyMs = null
let domReadyMs = null
let didFinishLoadMs = null
const consoleErrors = []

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
  protocol.handle("berth-app", (request) => {
    const url = new URL(request.url)
    let relPath = decodeURIComponent(url.pathname)
    if (relPath === "/" || relPath === "") {
      relPath = "/index.html"
    }
    const candidates = [
      path.join(staticDir, relPath),
      path.join(staticDir, `${relPath}.html`),
      path.join(staticDir, relPath, "index.html"),
    ]
    for (const candidate of candidates) {
      const normalized = path.normalize(candidate)
      if (!normalized.startsWith(staticDir)) continue
      if (fs.existsSync(normalized) && fs.statSync(normalized).isFile()) {
        return net.fetch(pathToFileURL(normalized).toString())
      }
    }
    const fallback = path.join(staticDir, "index.html")
    if (fs.existsSync(fallback)) {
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

function triggerWindowReload() {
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

function createTray() {
  // 无头测试模式下不创建系统托盘，避免 headless 环境告警或阻塞退出。
  if (process.env.BERTH_ELECTRON_SHOW === "0") return
  try {
    const iconCandidates = [
      path.join(REPO_ROOT, "src-tauri", "icons", "32x32.png"),
      path.join(REPO_ROOT, "src-tauri", "icons", "icon.png"),
    ]
    let icon = null
    for (const p of iconCandidates) {
      if (fs.existsSync(p)) {
        const img = nativeImage.createFromPath(p)
        if (!img.isEmpty()) {
          icon = img.resize({ width: 18, height: 18 })
          break
        }
      }
    }
    if (!icon) {
      icon = nativeImage.createFromDataURL(TRANSPARENT_1X1_PNG_DATA_URL)
    }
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
    updateTrayMenu()
  } catch (err) {
    process.stderr.write(
      `[electron] tray unavailable: ${err?.message || err}\n`
    )
    tray = null
  }
}

function buildAppMenu() {
  const template = [
    {
      label: "Berth",
      submenu: [
        {
          label: "Reload Window",
          accelerator: "CmdOrCtrl+R",
          click: () => {
            triggerWindowReload()
          },
        },
        {
          label: "Toggle DevTools",
          accelerator: "CmdOrCtrl+Shift+I",
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.toggleDevTools()
            }
          },
        },
        { type: "separator" },
        {
          label: "Quit",
          accelerator: "CmdOrCtrl+Q",
          click: () => {
            isQuitting = true
            app.quit()
          },
        },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "close" }],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * 配置主页面访问本机 Host 的会话凭证自动注入。
 * Host 重启轮换端口与 sessionToken 时重复调用即可热切换。
 */
function configureHostAuthHeaderInjection() {
  if (!mainWindow || mainWindow.isDestroyed() || !hostInfo) return
  const mainWebContentsId = mainWindow.webContents.id
  const { port, sessionToken } = hostInfo

  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      urls: [`http://127.0.0.1:${port}/*`, `ws://127.0.0.1:${port}/*`],
    },
    (details, callback) => {
      if (details.webContentsId === mainWebContentsId) {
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
  try {
    return mod.createBrowserManager({
      mainWindow: () => mainWindow || win,
      hostBaseUrl: () => hostInfo?.hostBaseUrl,
      sendBrowserEvent: (eventName, payload) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("berth:browser-event", {
            event: eventName,
            payload,
          })
        }
      },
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

  const stopHostGracefully = async () => {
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
    nativeImage,
    Notification,
    getMainWindow: () => mainWindow,
    getHostInfo: () => hostInfo,
    getBrowserManager: () => browserManager,
    triggerWindowReload,
    setTrayLocale,
    stopHostGracefully,
    updateController,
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

  const win = new BrowserWindow({
    x: initialState.x,
    y: initialState.y,
    width: initialState.width,
    height: initialState.height,
    show: process.env.BERTH_ELECTRON_SHOW !== "0",
    title: "Berth",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  mainWindow = win

  if (initialState.isMaximized && process.env.BERTH_ELECTRON_SHOW !== "0") {
    win.maximize()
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

  // 拒绝 renderer 直接 window.open 弹窗
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }))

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

  win.webContents.on("console-message", (_event, level, message) => {
    // level 3 = error
    if (level >= 3) {
      consoleErrors.push(message)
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
  })

  // 加载可选的内置浏览器模块
  browserManager = loadOptionalBrowserManager(win)

  await win.loadURL(targetUrl)
}

// 隔离 Electron userData 目录，绝不污染系统默认或 ~/.berth 目录。
if (process.env.BERTH_DATA_DIR) {
  app.setPath(
    "userData",
    path.join(process.env.BERTH_DATA_DIR, "electron-user-data")
  )
}

app.whenReady().then(async () => {
  try {
    registerStaticAppProtocol()
    hostManager = new HostManager({
      repoRoot: REPO_ROOT,
      onRestart: async (nextHostInfo) => {
        hostInfo = nextHostInfo
        configureHostAuthHeaderInjection()
        if (desktopRpc) {
          desktopRpc.updateEndpoint({
            port: nextHostInfo.port,
            rpcToken: nextHostInfo.rpcToken,
          })
        }
        writeStatusSnapshot({ phase: "host-restarted" })
        // 重新加载渲染进程，确保 preload 读取到新端口的 hostBaseUrl
        triggerWindowReload()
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
    buildAppMenu()
    createTray()
    await createMainWindow()
    initDesktopRpc()
    writeStatusSnapshot({ phase: "ready" })
  } catch (err) {
    process.stderr.write(
      `[electron] fatal startup error: ${err.stack || err}\n`
    )
    if (desktopRpc) desktopRpc.close()
    if (hostManager) await hostManager.stop()
    app.exit(1)
  }
})

app.on("activate", () => {
  showMainWindow()
})

app.on("before-quit", () => {
  isQuitting = true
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
  if (tray && !tray.isDestroyed()) {
    tray.destroy()
    tray = null
  }
  if (hostManager) {
    hostManager.stop()
  }
})

app.on("window-all-closed", () => {
  if (isQuitting || !tray || tray.isDestroyed()) {
    app.quit()
  }
})
