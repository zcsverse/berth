"use strict"

const { execFile } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
const { fileURLToPath, pathToFileURL } = require("node:url")

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"])
const ALLOWED_THEME_SOURCES = new Set(["light", "dark", "system"])
const POWER_MONITOR_EVENTS = ["suspend", "resume", "unlock-screen"]
const ALLOWED_MAIN_WINDOW_PERMISSIONS = new Set([
  "notifications",
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
  "pointerLock",
])

// 1x1 透明 PNG，用于 webContents.startDrag 未指定图标时的最小合法占位图。
const TRANSPARENT_1X1_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="

/**
 * 校验 IPC 调用方是否为主窗口自身 webContents，拒绝子帧/内置浏览器/非法来源。
 */
function isTrustedSender(sender, mainWindow) {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    sender &&
    mainWindow.webContents &&
    sender.id === mainWindow.webContents.id
  )
}

function assertTrustedSender(event, getMainWindow) {
  const win = typeof getMainWindow === "function" ? getMainWindow() : null
  if (!isTrustedSender(event?.sender, win)) {
    const err = new Error("Untrusted IPC sender")
    err.code = "UNAUTHORIZED"
    throw err
  }
  return win
}

/**
 * 校验外部打开 URL 的协议白名单（仅允许 http: / https: / mailto:），防止协议注入攻击。
 */
function validateExternalUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    const err = new Error("Invalid URL: empty string")
    err.code = "INVALID_PARAMS"
    throw err
  }
  let parsed
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    const err = new Error(`Invalid URL syntax: ${rawUrl}`)
    err.code = "INVALID_PARAMS"
    throw err
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    const err = new Error(
      `Blocked external URL protocol: ${parsed.protocol} (only http:, https:, mailto: allowed)`
    )
    err.code = "INVALID_PARAMS"
    throw err
  }
  return parsed.toString()
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function unescapeXml(str) {
  return String(str)
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&")
}

/**
 * 解析 Linux/通用 `text/uri-list` 或 `x-special/gnome-copied-files` 为本地路径数组。
 */
function parseFileUriList(rawText) {
  if (typeof rawText !== "string" || !rawText) return []
  const paths = []
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#") || line === "copy" || line === "cut") {
      continue
    }
    if (line.startsWith("file://")) {
      try {
        paths.push(fileURLToPath(line))
      } catch {
        // 忽略无效 URI
      }
    }
  }
  return paths
}

/**
 * 将本地文件路径数组编码为 `text/uri-list` 格式。
 */
function formatFileUriList(paths) {
  if (!Array.isArray(paths)) return ""
  return paths
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => pathToFileURL(path.resolve(p)).toString())
    .join("\r\n")
}

/**
 * 解析 macOS `NSFilenamesPboardType` XML plist 为路径数组。
 */
function parseMacPlistPaths(xmlText) {
  if (typeof xmlText !== "string" || !xmlText) return []
  const paths = []
  const regex = /<string>([\s\S]*?)<\/string>/gi
  let match
  while ((match = regex.exec(xmlText)) !== null) {
    const value = unescapeXml(match[1]).trim()
    if (value) paths.push(value)
  }
  return paths
}

/**
 * 将本地文件路径数组编码为 macOS `NSFilenamesPboardType` XML plist。
 */
function formatMacPlistPaths(paths) {
  const items = (Array.isArray(paths) ? paths : [])
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => `  <string>${escapeXml(path.resolve(p))}</string>`)
    .join("\n")
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n` +
    `<plist version="1.0">\n<array>\n${items}\n</array>\n</plist>\n`
  )
}

/** 系统原始格式在 Electron 剪贴板里的类型名。 */
function nativeClipboardFormat(format) {
  return `electron application/osclipboard;format="${format}"`
}

/** 读一种格式；系统标准类型直接叫原名，其余走原始格式。做法取自 Orca 的 clipboard-formats。 */
async function readClipboardFormat(items, format) {
  for (const type of [format, nativeClipboardFormat(format)]) {
    const item = items.find((entry) => entry.types.includes(type))
    if (!item) continue
    return Buffer.from(await (await item.getType(type)).arrayBuffer())
  }
  return Buffer.alloc(0)
}

/**
 * 从系统剪贴板读取文件路径列表（macOS NSFilenamesPboardType / Linux text/uri-list）。
 */
async function readClipboardFiles(clipboard, platform = process.platform) {
  if (!clipboard) return []
  const items = await clipboard.read()
  const read = (format) => readClipboardFormat(items, format)
  if (platform === "darwin") {
    const plist = await read("NSFilenamesPboardType")
    const parsed = parseMacPlistPaths(plist.toString("utf8"))
    if (parsed.length > 0) return parsed
    return parseFileUriList((await read("public.file-url")).toString("utf8"))
  }
  if (platform === "win32") {
    const text = (await read("FileNameW")).toString("ucs2").replace(/\0+$/, "")
    if (text) return [text]
  }
  // Linux 及兜底：优先读 text/uri-list，其次 x-special/gnome-copied-files
  for (const format of ["text/uri-list", "x-special/gnome-copied-files"]) {
    const parsed = parseFileUriList((await read(format)).toString("utf8"))
    if (parsed.length > 0) return parsed
  }
  return []
}

/**
 * 将文件路径列表写入系统剪贴板。各格式放进同一次写入：分开写后一次会清掉前一次。
 */
async function writeClipboardFiles(
  { clipboard, ClipboardItem },
  paths,
  platform = process.platform
) {
  if (!clipboard || !Array.isArray(paths)) return
  const normalized = paths
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => path.resolve(p))
  if (normalized.length === 0) return

  const formats = {}
  if (platform === "darwin") {
    formats.NSFilenamesPboardType = formatMacPlistPaths(normalized)
  } else {
    const uriList = formatFileUriList(normalized)
    if (!uriList) return
    formats["text/uri-list"] = `${uriList}\r\n`
    if (platform === "linux") {
      formats["x-special/gnome-copied-files"] =
        `copy\n${uriList.replace(/\r\n/g, "\n")}`
    }
  }
  await clipboard.write([
    new ClipboardItem(
      Object.fromEntries(
        Object.entries(formats).map(([format, text]) => [
          nativeClipboardFormat(format),
          new Blob([text]),
        ])
      )
    ),
  ])
}

/** 经 osascript 发 macOS 通知；内容作为参数传入，不拼进脚本。 */
function sendMacNotification(title, body) {
  execFile(
    "osascript",
    [
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      title,
      typeof body === "string" ? body : "",
    ],
    (error) => {
      if (error) console.warn(`[electron] osascript 通知失败：${error.message}`)
    }
  )
}

/**
 * 使用 Electron 原生 webContents.startDrag 发起拖出（替代旧 file_drag.rs）。
 */
function startFileDrag(sender, paths, iconPath, nativeImage) {
  const validPaths = (Array.isArray(paths) ? paths : [])
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => path.resolve(p))
    .filter((p) => fs.existsSync(p))
  if (validPaths.length === 0) return

  let icon = null
  if (
    typeof iconPath === "string" &&
    iconPath.trim() &&
    fs.existsSync(iconPath)
  ) {
    icon = nativeImage.createFromPath(iconPath)
  }
  if (!icon || icon.isEmpty()) {
    icon = nativeImage.createFromDataURL(TRANSPARENT_1X1_PNG_DATA_URL)
  }
  sender.startDrag({
    file: validPaths[0],
    files: validPaths,
    icon,
  })
}

/**
 * 将 electron-updater 返回的 releaseNotes 归一化为纯字符串。
 */
function normalizeReleaseNotes(releaseNotes) {
  if (typeof releaseNotes === "string") {
    return releaseNotes.trim() || undefined
  }
  if (Array.isArray(releaseNotes)) {
    const parts = releaseNotes
      .map((entry) =>
        typeof entry?.note === "string" ? entry.note.trim() : ""
      )
      .filter(Boolean)
    return parts.length > 0 ? parts.join("\n\n") : undefined
  }
  return undefined
}

/**
 * 创建基于 electron-updater 的真实自动更新提供者（开发未打包态返回 null 保持安全空操作）。
 */
function createElectronUpdaterProvider({ app, log, loader } = {}) {
  // 开发态未打包且未注入测试 loader 时，不做任何网络检查或安装操作。
  if (!app?.isPackaged && typeof loader !== "function") {
    return null
  }

  let mod = null
  try {
    mod = typeof loader === "function" ? loader() : require("electron-updater")
  } catch (err) {
    if (typeof log === "function") {
      log(`electron-updater unavailable: ${err?.message || err}`)
    }
    return null
  }

  const autoUpdater = mod?.autoUpdater
  if (!autoUpdater) {
    return null
  }

  // 禁止后台静默下载与退出时自动安装，由前端状态机与 stopHostGracefully 显式协调。
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  if (typeof log === "function") {
    autoUpdater.logger = {
      info: (msg) => log(String(msg)),
      warn: (msg) => log(String(msg)),
      error: (msg) => log(String(msg)),
    }
  } else if (log && typeof log === "object") {
    autoUpdater.logger = log
  }

  // 已装上的更新包留在缓存 pending/ 里不会自己删（macOS 一份约 150MB），每次启动清掉（#20）；
  // 缓存根目录的 update.zip 是差分下载的基准，归 electron-updater 管，不动。
  // ponytail: 下载了但没装的包也一起清，重启后要重新下载；要保留就读 pending/update-info.json 比对版本
  const pendingCleared = Promise.resolve()
    .then(() => autoUpdater.getOrCreateDownloadHelper?.())
    .then((helper) => helper?.clear())
    .catch(() => {})

  return {
    async check() {
      const result = await autoUpdater.checkForUpdates()
      const info = result?.updateInfo
      const currentVersion =
        typeof app?.getVersion === "function" ? app.getVersion() : ""
      if (info?.version && info.version !== currentVersion) {
        const notes = normalizeReleaseNotes(info.releaseNotes)
        return notes !== undefined
          ? { status: "available", version: info.version, notes }
          : { status: "available", version: info.version }
      }
      return { status: "idle" }
    },
    async perform(onProgress) {
      const onDownloadProgress = (progressObj) => {
        if (typeof onProgress === "function") {
          const pct = Number(progressObj?.percent)
          const rounded = Number.isFinite(pct)
            ? Math.max(0, Math.min(100, Math.round(pct)))
            : 0
          onProgress(rounded)
        }
      }
      await pendingCleared
      autoUpdater.on("download-progress", onDownloadProgress)
      try {
        await autoUpdater.downloadUpdate()
      } finally {
        if (typeof autoUpdater.off === "function") {
          autoUpdater.off("download-progress", onDownloadProgress)
        } else if (typeof autoUpdater.removeListener === "function") {
          autoUpdater.removeListener("download-progress", onDownloadProgress)
        }
      }
    },
    quitAndInstall() {
      autoUpdater.quitAndInstall(false, true)
    },
  }
}

/**
 * 自动更新控制器（重启安装前强制先优雅关闭 Host）。
 */
function createUpdateController({ stopHostGracefully, app, provider } = {}) {
  /** @type {import("./contracts").DesktopUpdateState} */
  let state = { status: "idle" }

  return {
    getState() {
      return { ...state }
    },
    async check() {
      if (provider && typeof provider.check === "function") {
        state = { status: "checking" }
        try {
          const next = await provider.check()
          state =
            next && typeof next.status === "string"
              ? { ...next }
              : { status: "idle" }
        } catch (err) {
          state = { status: "error", error: err?.message || String(err) }
        }
        return { ...state }
      }
      state = { status: "idle" }
      return { ...state }
    },
    async perform() {
      if (provider && typeof provider.perform === "function") {
        state = { status: "downloading", version: state.version, progress: 0 }
        try {
          await provider.perform((progress) => {
            state = { ...state, status: "downloading", progress }
          })
          state = {
            status: "downloaded",
            version: state.version,
            progress: 100,
          }
        } catch (err) {
          state = { status: "error", error: err?.message || String(err) }
          throw err
        }
      }
    },
    async restart() {
      // 更新重启前必须先优雅关闭 berth-desktop-host，防止孤儿进程。
      if (typeof stopHostGracefully === "function") {
        await stopHostGracefully()
      }
      if (provider && typeof provider.quitAndInstall === "function") {
        provider.quitAndInstall()
        return
      }
      if (app) {
        app.relaunch()
        app.exit(0)
      }
    },
  }
}

/**
 * 日志目录只认宿主握手下发的 logsDir（权威来源：Rust `paths::berth_logs_root`）。
 */
function resolveLogsDir(hostInfo) {
  if (hostInfo && typeof hostInfo.logsDir === "string" && hostInfo.logsDir) {
    return hostInfo.logsDir
  }
  throw new Error("berth-desktop-host has not reported its logs directory")
}

/**
 * 同步应用主题模式到 Electron nativeTheme.themeSource（仅接受 light / dark / system）。
 */
function applyNativeThemeSource(nativeTheme, mode) {
  if (!nativeTheme || typeof mode !== "string") return false
  if (!ALLOWED_THEME_SOURCES.has(mode)) return false
  nativeTheme.themeSource = mode
  return true
}

/**
 * 订阅 Electron powerMonitor 电源事件，并推送给主窗口渲染进程。
 * 返回清理函数以便卸载或测试收尾。
 */
function registerPowerMonitorEvents({ powerMonitor, getMainWindow } = {}) {
  if (!powerMonitor || typeof powerMonitor.on !== "function") {
    return () => {}
  }

  const listeners = POWER_MONITOR_EVENTS.map((type) => {
    const handler = () => {
      const win = typeof getMainWindow === "function" ? getMainWindow() : null
      if (win && !win.isDestroyed() && win.webContents) {
        win.webContents.send("berth:power-event", { type })
      }
    }
    powerMonitor.on(type, handler)
    return { type, handler }
  })

  return () => {
    for (const { type, handler } of listeners) {
      if (typeof powerMonitor.off === "function") {
        powerMonitor.off(type, handler)
      } else if (typeof powerMonitor.removeListener === "function") {
        powerMonitor.removeListener(type, handler)
      }
    }
  }
}

/** 窗口画面（含内置网页）写成只有本人能读的 PNG；文件由调用方指定，必须还不存在。 */
async function captureWindow(win, file) {
  const unavailable = (message) =>
    Object.assign(new Error(message), { code: "UNAVAILABLE" })
  if (!win || win.isDestroyed()) throw unavailable("Berth has no window open")
  // 不替用户把窗口弹出来：截到的必须是眼前的样子。
  if (!win.isVisible() || win.isMinimized())
    throw unavailable("the Berth window is hidden or minimized")
  const image = await win.webContents.capturePage()
  if (image.isEmpty()) throw unavailable("the Berth window has nothing drawn")
  await fs.promises.writeFile(file, image.toPNG(), { mode: 0o600, flag: "wx" })
  return image.getSize()
}

/**
 * 统一注册全部受安全校验保护的原生桌面 IPC 处理器。
 */
function registerNativeIpcHandlers(deps) {
  const {
    ipcMain,
    app,
    shell,
    dialog,
    clipboard,
    ClipboardItem,
    nativeImage,
    nativeTheme,
    Notification,
    getMainWindow,
    getHostInfo,
    getBrowserManager,
    getBrowserFeatures,
    triggerWindowReload,
    setTrayLocale,
    stopHostGracefully,
    updateController,
    confirmLeave = async () => true,
    onRequestQuit,
    platform = process.platform,
    sendFallbackNotification = sendMacNotification,
  } = deps

  const secureHandle = (channel, handler) => {
    ipcMain.handle(channel, async (event, ...args) => {
      const win = assertTrustedSender(event, getMainWindow)
      return handler(event, win, ...args)
    })
  }

  // 应用与窗口生命周期
  secureHandle("berth:reload-window", () => triggerWindowReload())

  secureHandle("berth:get-version", () => {
    const info = typeof getHostInfo === "function" ? getHostInfo() : null
    return info?.hostVersion || app.getVersion()
  })

  secureHandle("berth:exit", async (_event, _win, code) => {
    if (typeof onRequestQuit === "function") onRequestQuit()
    if (typeof stopHostGracefully === "function") {
      await stopHostGracefully()
    }
    if (typeof code === "number" && Number.isInteger(code)) {
      app.exit(code)
    } else {
      app.quit()
    }
  })

  secureHandle("berth:relaunch", async () => {
    if (!(await confirmLeave())) return false
    if (typeof onRequestQuit === "function") onRequestQuit()
    if (typeof stopHostGracefully === "function") {
      await stopHostGracefully()
    }
    app.relaunch()
    app.exit(0)
    return true
  })

  // 窗口控制
  secureHandle("berth:window-show", (_event, win) => {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })

  secureHandle("berth:window-hide", (_event, win) => {
    win.hide()
  })

  secureHandle("berth:window-minimize", (_event, win) => {
    win.minimize()
  })

  secureHandle("berth:window-toggle-maximize", (_event, win) => {
    if (win.isMaximized()) {
      win.unmaximize()
      return false
    }
    win.maximize()
    return true
  })

  secureHandle("berth:window-is-maximized", (_event, win) => win.isMaximized())
  secureHandle("berth:window-is-visible", (_event, win) => win.isVisible())
  secureHandle("berth:window-is-focused", (_event, win) => win.isFocused())

  secureHandle("berth:window-set-title", (_event, win, title) => {
    if (typeof title === "string") {
      win.setTitle(title)
    }
  })

  secureHandle("berth:window-start-dragging", () => {
    // Electron 窗口拖拽由 CSS `-webkit-app-region: drag` 原生接管，此处保留兼容接口。
  })

  secureHandle(
    "berth:window-start-resize-dragging",
    (_event, _win, _direction) => {
      // Electron 窗口缩放由原生边框接管，此处保留兼容接口。
    }
  )

  secureHandle("berth:window-set-always-on-top", (_event, win, alwaysOnTop) => {
    win.setAlwaysOnTop(Boolean(alwaysOnTop))
  })

  secureHandle(
    "berth:window-set-traffic-light-position",
    (_event, win, x, y) => {
      if (
        process.platform === "darwin" &&
        typeof win.setWindowButtonPosition === "function" &&
        typeof x === "number" &&
        typeof y === "number"
      ) {
        win.setWindowButtonPosition({ x, y })
      }
    }
  )

  secureHandle("berth:window-set-theme-source", (_event, _win, mode) => {
    let targetTheme = nativeTheme
    if (!targetTheme) {
      try {
        targetTheme = require("electron").nativeTheme
      } catch {
        targetTheme = null
      }
    }
    applyNativeThemeSource(targetTheme, mode)
  })

  secureHandle("berth:window-set-tray-locale", (_event, _win, locale) => {
    if (typeof setTrayLocale === "function" && typeof locale === "string") {
      setTrayLocale(locale)
    }
  })

  // 系统打开
  secureHandle("berth:opener-open-url", async (_event, _win, url) => {
    const safeUrl = validateExternalUrl(url)
    await shell.openExternal(safeUrl)
  })

  secureHandle("berth:opener-open-path", async (_event, _win, targetPath) => {
    if (typeof targetPath !== "string" || !targetPath.trim()) {
      const err = new Error("Invalid path")
      err.code = "INVALID_PARAMS"
      throw err
    }
    const errMsg = await shell.openPath(targetPath)
    if (errMsg) {
      throw new Error(errMsg)
    }
  })

  secureHandle(
    "berth:opener-reveal-item-in-dir",
    (_event, _win, targetPath) => {
      if (typeof targetPath !== "string" || !targetPath.trim()) {
        const err = new Error("Invalid path")
        err.code = "INVALID_PARAMS"
        throw err
      }
      shell.showItemInFolder(targetPath)
    }
  )

  secureHandle("berth:opener-open-logs-dir", async () => {
    const logsDir = resolveLogsDir(
      typeof getHostInfo === "function" ? getHostInfo() : null
    )
    fs.mkdirSync(logsDir, { recursive: true })
    const errMsg = await shell.openPath(logsDir)
    if (errMsg) {
      throw new Error(errMsg)
    }
  })

  // 系统对话框。不给起始目录时 Electron 43 起总是打开「下载」，这里接着上次选的目录。
  let lastDialogDir
  secureHandle("berth:dialog-open", async (_event, win, options = {}) => {
    const opts = options && typeof options === "object" ? options : {}
    const properties = [opts.directory ? "openDirectory" : "openFile"]
    if (opts.multiple) {
      properties.push("multiSelections")
    }
    const result = await dialog.showOpenDialog(win, {
      title: typeof opts.title === "string" ? opts.title : undefined,
      defaultPath:
        typeof opts.defaultPath === "string" ? opts.defaultPath : lastDialogDir,
      filters: Array.isArray(opts.filters) ? opts.filters : undefined,
      properties,
    })
    if (
      result.canceled ||
      !Array.isArray(result.filePaths) ||
      result.filePaths.length === 0
    ) {
      return null
    }
    lastDialogDir = path.dirname(result.filePaths[0])
    return opts.multiple ? result.filePaths : result.filePaths[0]
  })

  secureHandle("berth:dialog-save", async (_event, win, options = {}) => {
    const opts = options && typeof options === "object" ? options : {}
    const result = await dialog.showSaveDialog(win, {
      title: typeof opts.title === "string" ? opts.title : undefined,
      defaultPath:
        typeof opts.defaultPath === "string" ? opts.defaultPath : lastDialogDir,
      filters: Array.isArray(opts.filters) ? opts.filters : undefined,
    })
    if (result.canceled || !result.filePath) {
      return null
    }
    lastDialogDir = path.dirname(result.filePath)
    return result.filePath
  })

  secureHandle("berth:dialog-confirm", async (_event, win, options = {}) => {
    const opts = options && typeof options === "object" ? options : {}
    const cancelLabel =
      typeof opts.cancelLabel === "string" && opts.cancelLabel
        ? opts.cancelLabel
        : "Cancel"
    const okLabel =
      typeof opts.okLabel === "string" && opts.okLabel ? opts.okLabel : "OK"
    const result = await dialog.showMessageBox(win, {
      type: "question",
      title: typeof opts.title === "string" ? opts.title : "Berth",
      message: typeof opts.message === "string" ? opts.message : "",
      buttons: [cancelLabel, okLabel],
      defaultId: 1,
      cancelId: 0,
    })
    return result.response === 1
  })

  // 文件拖拽与剪贴板
  secureHandle("berth:file-drag-start", (event, _win, paths, iconPath) => {
    startFileDrag(event.sender, paths, iconPath, nativeImage)
  })

  secureHandle("berth:file-clipboard-read", () => {
    return readClipboardFiles(clipboard)
  })

  secureHandle("berth:file-clipboard-write", (_event, _win, paths) => {
    return writeClipboardFiles({ clipboard, ClipboardItem }, paths)
  })

  // 系统通知
  secureHandle("berth:notification-send", (_event, _win, title, body) => {
    if (typeof title !== "string" || !title.trim()) return
    if (
      Notification &&
      typeof Notification.isSupported === "function" &&
      Notification.isSupported()
    ) {
      const notification = new Notification({
        title,
        body: typeof body === "string" ? body : undefined,
      })
      // Electron 42 起 macOS 系统通知要求正式签名，临时签名的安装包会走到这里
      notification.once?.("failed", (_failed, error) => {
        console.warn(`[electron] 系统通知发送失败：${error}`)
        if (platform === "darwin") sendFallbackNotification(title, body)
      })
      notification.show()
    }
  })

  // 自动更新
  secureHandle("berth:update-get-state", () => updateController.getState())
  secureHandle("berth:update-check", () => updateController.check())
  secureHandle("berth:update-perform", () => updateController.perform())
  secureHandle("berth:update-restart", async () => {
    if (!(await confirmLeave())) return false
    if (typeof onRequestQuit === "function") onRequestQuit()
    await updateController.restart()
    return true
  })

  // 内置浏览器插槽（委托给可选的 browser-manager.cjs）
  secureHandle("berth:browser-is-available", () => {
    const bm =
      typeof getBrowserManager === "function" ? getBrowserManager() : null
    return Boolean(
      bm && typeof bm.isAvailable === "function" && bm.isAvailable()
    )
  })

  secureHandle(
    "berth:browser-action",
    async (_event, _win, action, payload) => {
      const bm =
        typeof getBrowserManager === "function" ? getBrowserManager() : null
      if (!bm || typeof bm.isAvailable !== "function" || !bm.isAvailable()) {
        const err = new Error("Embedded browser is not available")
        err.code = "UNAVAILABLE"
        throw err
      }
      if (typeof action !== "string" || !action.trim()) {
        const err = new Error("Missing browser action")
        err.code = "INVALID_PARAMS"
        throw err
      }
      const safePayload =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? payload
          : {}
      return await bm.handleAction(action, safePayload, "main")
    }
  )

  // 单独的通道：密码只给主界面，Agent / 远程走的 browser-action 碰不到
  secureHandle("berth:browser-passwords", (_event, _win, command, args) => {
    const features = getBrowserFeatures?.()
    if (!features) {
      const err = new Error("Embedded browser is not available")
      err.code = "UNAVAILABLE"
      throw err
    }
    return features.passwords(command, args)
  })

  // 回答网页的提问（权限、登录框、证书）同样只给主界面，免得 Agent 替用户点允许
  secureHandle("berth:browser-page", (_event, _win, command, args) => {
    const features = getBrowserFeatures?.()
    if (!features) {
      const err = new Error("Embedded browser is not available")
      err.code = "UNAVAILABLE"
      throw err
    }
    return features.page(command, args)
  })
}

/**
 * 主窗口默认 session 的显式权限白名单判定：
 * 仅对主窗口自身放行通知、剪贴板、全屏与指针锁定，默认拒绝摄像头/定位等无关权限。
 */
function shouldGrantPermission(webContents, permission, mainWindow) {
  if (!isTrustedSender(webContents, mainWindow)) {
    return false
  }
  return (
    typeof permission === "string" &&
    ALLOWED_MAIN_WINDOW_PERMISSIONS.has(permission)
  )
}

/**
 * 渲染进程崩溃自愈限流器：在滑动时间窗口内最多允许自动重载指定次数，防止 OOM 死循环。
 */
function createRenderCrashRecovery(options = {}) {
  const windowMs = options.windowMs ?? 30_000
  const maxReloads = options.maxReloads ?? 3
  const nowFn = options.nowFn || (() => Date.now())
  let crashTimestamps = []

  return {
    recordAndShouldReload(reason) {
      if (reason === "clean-exit") {
        return { shouldReload: false, attempts: crashTimestamps.length }
      }
      const now = nowFn()
      crashTimestamps = crashTimestamps.filter((ts) => now - ts <= windowMs)
      if (crashTimestamps.length >= maxReloads) {
        return { shouldReload: false, attempts: crashTimestamps.length }
      }
      crashTimestamps.push(now)
      return { shouldReload: true, attempts: crashTimestamps.length }
    },
    reset() {
      crashTimestamps = []
    },
  }
}

/**
 * 记住最近一次按键落在哪个页面，返回取它的函数；要在建窗口之前调用。
 * 不用 `webContents.getFocusedWebContents()`：焦点从 <webview> 回到主界面后，它仍说是网页。
 */
function trackKeyTarget(app) {
  let target = null
  app.on("web-contents-created", (_event, wc) => {
    wc.on("before-input-event", () => {
      target = wc
    })
  })
  return () => target
}

/** 焦点在内置浏览器的网页里时也要管用的键，与 browser-workspace-view.tsx 的 `BrowserShortcut` 一致。 */
const BROWSER_SHORTCUTS = [
  ["F12", "devtools"],
  ["CmdOrCtrl+F", "find"],
  ["CmdOrCtrl+L", "address"],
  ["CmdOrCtrl+=", "zoomIn"],
  ["CmdOrCtrl+Plus", "zoomIn"],
  ["CmdOrCtrl+-", "zoomOut"],
  ["CmdOrCtrl+0", "zoomReset"],
]

/**
 * 构建跨平台应用菜单模板：macOS 补齐标准系统角色（about/hide/hideOthers/unhide/zoom/front/togglefullscreen）。
 */
function buildAppMenuTemplate({
  platform = process.platform,
  onReload,
  onToggleDevTools,
  onQuit,
  onBrowserShortcut,
} = {}) {
  const isMac = platform === "darwin"
  const appSubmenu = [
    ...(isMac ? [{ role: "about" }, { type: "separator" }] : []),
    {
      label: "Reload Window",
      accelerator: "CmdOrCtrl+R",
      click: (_item, _window, event) => {
        // 用鼠标点的就是要重载窗口；用快捷键按的，要看按在哪里
        const byKey = Boolean(event?.triggeredByAccelerator)
        if (byKey && onBrowserShortcut?.("reload")) return
        if (typeof onReload === "function") onReload()
      },
    },
    {
      label: "Toggle DevTools",
      accelerator: "CmdOrCtrl+Shift+I",
      click: () => {
        if (typeof onToggleDevTools === "function") onToggleDevTools()
      },
    },
    // 网页里的按键传不到主界面，网页自己没处理的会落到菜单；不显示，只收按键
    ...BROWSER_SHORTCUTS.map(([accelerator, shortcut]) => ({
      label: shortcut,
      accelerator,
      visible: false,
      click: () => {
        if (typeof onBrowserShortcut === "function") onBrowserShortcut(shortcut)
      },
    })),
    ...(isMac
      ? [
          { type: "separator" },
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
        ]
      : []),
    { type: "separator" },
    {
      label: "Quit",
      accelerator: "CmdOrCtrl+Q",
      click: () => {
        if (typeof onQuit === "function") onQuit()
      },
    },
  ]

  const windowSubmenu = isMac
    ? [
        { role: "minimize" },
        { role: "zoom" },
        { role: "togglefullscreen" },
        { type: "separator" },
        { role: "front" },
        { type: "separator" },
        { role: "close" },
      ]
    : [{ role: "minimize" }, { role: "togglefullscreen" }, { role: "close" }]

  return [
    {
      label: "Berth",
      submenu: appSubmenu,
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
      submenu: windowSubmenu,
    },
  ]
}

function isSameMainFrame(frame, mainFrame) {
  if (!frame || !mainFrame) return true
  if (frame === mainFrame) return true
  if (
    typeof frame.routingId === "number" &&
    typeof mainFrame.routingId === "number"
  ) {
    const sameProcess =
      typeof frame.processId !== "number" ||
      typeof mainFrame.processId !== "number" ||
      frame.processId === mainFrame.processId
    return sameProcess && frame.routingId === mainFrame.routingId
  }
  return frame.parent == null
}

/**
 * 校验是否允许为发往本地宿主（127.0.0.1:<port>）的请求自动注入主窗口会话凭证。
 * 严格限定仅主窗口 mainFrame 的非插件资源请求，防止嵌套在主窗口内的沙箱插件 iframe
 * （共享同一 webContentsId，但 frame !== mainFrame 且 Origin/initiator 为 "null"）穿透权限隔离。
 */
function shouldInjectHostAuthHeader(details, mainWindow) {
  if (!details || !mainWindow || mainWindow.isDestroyed?.()) {
    return false
  }
  const webContents = mainWindow.webContents
  if (!webContents || details.webContentsId !== webContents.id) {
    return false
  }
  if (!isSameMainFrame(details.frame, webContents.mainFrame)) {
    return false
  }
  if (details.initiator === "null") {
    return false
  }
  const headers = details.requestHeaders || {}
  const origin = headers.Origin ?? headers.origin
  if (origin === "null") {
    return false
  }
  if (typeof details.url === "string") {
    try {
      const parsed = new URL(details.url)
      if (parsed.pathname.startsWith("/__berth/plugin/")) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

module.exports = {
  captureWindow,
  TRANSPARENT_1X1_PNG_DATA_URL,
  ALLOWED_MAIN_WINDOW_PERMISSIONS,
  isTrustedSender,
  assertTrustedSender,
  validateExternalUrl,
  shouldGrantPermission,
  shouldInjectHostAuthHeader,
  createRenderCrashRecovery,
  buildAppMenuTemplate,
  trackKeyTarget,
  parseFileUriList,
  formatFileUriList,
  parseMacPlistPaths,
  formatMacPlistPaths,
  readClipboardFiles,
  writeClipboardFiles,
  startFileDrag,
  createElectronUpdaterProvider,
  createUpdateController,
  resolveLogsDir,
  applyNativeThemeSource,
  registerPowerMonitorEvents,
  registerNativeIpcHandlers,
}
