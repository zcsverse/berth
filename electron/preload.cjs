"use strict"

const { contextBridge, ipcRenderer, webUtils } = require("electron")

// 同步读取本地宿主地址与插件只读资源令牌，确保页面初始化首帧即可构造 ElectronTransport；
// 明文会话凭证与 rpcToken 均不经过 preload，由 Main 进程自动管理。
let currentHostBaseUrl = ipcRenderer.sendSync("berth:get-host-base-url")
let currentPluginToken = ipcRenderer.sendSync("berth:get-plugin-token")
const hostChangedListeners = new Set()

// 接收 Main 进程在宿主热替换/重启后推送的新连接信息（绝不含敏感会话凭证）
ipcRenderer.on("berth:host-changed", (_event, payload) => {
  if (
    !payload ||
    typeof payload.hostBaseUrl !== "string" ||
    !payload.hostBaseUrl
  ) {
    return
  }
  currentHostBaseUrl = payload.hostBaseUrl
  if (typeof payload.pluginToken === "string") {
    currentPluginToken = payload.pluginToken
  }
  const normalized = {
    hostBaseUrl: currentHostBaseUrl,
    pluginToken: currentPluginToken,
  }
  for (const handler of Array.from(hostChangedListeners)) {
    try {
      handler(normalized)
    } catch {
      // 忽略单个监听器异常，避免影响其他监听器
    }
  }
})

const normalizedPlatform =
  process.platform === "darwin" ||
  process.platform === "linux" ||
  process.platform === "win32"
    ? process.platform
    : "linux"

// 主窗口文件拖入桥接：通过 Electron 官方 webUtils.getPathForFile 提取本地文件路径
const fileDropListeners = new Set()
let fileDropAttached = false
let dragDepth = 0

function hasFileTransfer(event) {
  const dt = event?.dataTransfer
  if (!dt) return false
  if (dt.files && dt.files.length > 0) return true
  if (dt.types) {
    for (let i = 0; i < dt.types.length; i += 1) {
      if (dt.types[i] === "Files") return true
    }
  }
  return false
}

function extractDropPaths(event) {
  const files = event?.dataTransfer?.files
  if (!files || files.length === 0) return []
  const paths = []
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    let filePath = ""
    try {
      if (webUtils && typeof webUtils.getPathForFile === "function") {
        filePath = webUtils.getPathForFile(file)
      } else if (typeof file?.path === "string") {
        filePath = file.path
      }
    } catch {
      filePath = ""
    }
    if (filePath) {
      paths.push(filePath)
    }
  }
  return paths
}

function emitFileDrop(payload) {
  for (const handler of Array.from(fileDropListeners)) {
    try {
      handler(payload)
    } catch {
      // 忽略单个监听器异常，避免影响其他监听器
    }
  }
}

function ensureFileDropBridgeAttached() {
  if (fileDropAttached || typeof window === "undefined") return
  fileDropAttached = true

  window.addEventListener(
    "dragenter",
    (event) => {
      if (!hasFileTransfer(event)) return
      dragDepth += 1
      if (dragDepth === 1) {
        emitFileDrop({
          type: "enter",
          paths: extractDropPaths(event),
          position: { x: event.clientX, y: event.clientY },
        })
      }
    },
    true
  )

  window.addEventListener(
    "dragover",
    (event) => {
      if (!hasFileTransfer(event)) return
      emitFileDrop({
        type: "over",
        paths: extractDropPaths(event),
        position: { x: event.clientX, y: event.clientY },
      })
    },
    true
  )

  window.addEventListener(
    "dragleave",
    (event) => {
      if (dragDepth <= 0) return
      dragDepth -= 1
      if (dragDepth === 0) {
        emitFileDrop({
          type: "leave",
          paths: [],
          position: { x: event.clientX, y: event.clientY },
        })
      }
    },
    true
  )

  window.addEventListener(
    "drop",
    (event) => {
      if (!hasFileTransfer(event)) return
      dragDepth = 0
      emitFileDrop({
        type: "drop",
        paths: extractDropPaths(event),
        position: { x: event.clientX, y: event.clientY },
      })
    },
    true
  )
}

const bridge = Object.freeze({
  isDesktop: true,
  hostBaseUrl: currentHostBaseUrl,
  pluginToken: currentPluginToken,
  platform: normalizedPlatform,

  // 应用与窗口生命周期
  reloadWindow: () => ipcRenderer.invoke("berth:reload-window"),
  getVersion: () => ipcRenderer.invoke("berth:get-version"),
  exit: (code) => ipcRenderer.invoke("berth:exit", code),
  relaunch: () => ipcRenderer.invoke("berth:relaunch"),
  getHostBaseUrl: () => currentHostBaseUrl,
  getPluginToken: () => currentPluginToken,
  onHostChanged: (handler) => {
    if (typeof handler !== "function") return () => {}
    hostChangedListeners.add(handler)
    return () => {
      hostChangedListeners.delete(handler)
    }
  },
  onPowerEvent: (handler) => {
    if (typeof handler !== "function") return () => {}
    const listener = (_event, payload) => {
      if (payload && typeof payload.type === "string") {
        handler(payload)
      }
    }
    ipcRenderer.on("berth:power-event", listener)
    return () => {
      ipcRenderer.removeListener("berth:power-event", listener)
    }
  },

  // 窗口控制
  window: Object.freeze({
    show: () => ipcRenderer.invoke("berth:window-show"),
    hide: () => ipcRenderer.invoke("berth:window-hide"),
    minimize: () => ipcRenderer.invoke("berth:window-minimize"),
    toggleMaximize: () => ipcRenderer.invoke("berth:window-toggle-maximize"),
    isMaximized: () => ipcRenderer.invoke("berth:window-is-maximized"),
    isVisible: () => ipcRenderer.invoke("berth:window-is-visible"),
    isFocused: () => ipcRenderer.invoke("berth:window-is-focused"),
    setTitle: (title) => ipcRenderer.invoke("berth:window-set-title", title),
    startDragging: () => ipcRenderer.invoke("berth:window-start-dragging"),
    startResizeDragging: (direction) =>
      ipcRenderer.invoke("berth:window-start-resize-dragging", direction),
    setAlwaysOnTop: (alwaysOnTop) =>
      ipcRenderer.invoke("berth:window-set-always-on-top", alwaysOnTop),
    setTrafficLightPosition: (x, y) =>
      ipcRenderer.invoke("berth:window-set-traffic-light-position", x, y),
    setThemeSource: (mode) =>
      ipcRenderer.invoke("berth:window-set-theme-source", mode),
    setTrayLocale: (locale) =>
      ipcRenderer.invoke("berth:window-set-tray-locale", locale),
    onStateChange: (handler) => {
      if (typeof handler !== "function") return () => {}
      const listener = (_event, state) => {
        handler(state)
      }
      ipcRenderer.on("berth:window-state-change", listener)
      return () => {
        ipcRenderer.removeListener("berth:window-state-change", listener)
      }
    },
  }),

  // 系统打开与对话框
  opener: Object.freeze({
    openUrl: (url) => ipcRenderer.invoke("berth:opener-open-url", url),
    openPath: (targetPath) =>
      ipcRenderer.invoke("berth:opener-open-path", targetPath),
    revealItemInDir: (targetPath) =>
      ipcRenderer.invoke("berth:opener-reveal-item-in-dir", targetPath),
    openLogsDir: () => ipcRenderer.invoke("berth:opener-open-logs-dir"),
  }),

  dialog: Object.freeze({
    open: (options) => ipcRenderer.invoke("berth:dialog-open", options),
    save: (options) => ipcRenderer.invoke("berth:dialog-save", options),
    confirm: (options) => ipcRenderer.invoke("berth:dialog-confirm", options),
  }),

  // 文件拖拽与剪贴板
  fileDrag: Object.freeze({
    startDrag: (paths, iconPath) =>
      ipcRenderer.invoke("berth:file-drag-start", paths, iconPath),
    onFileDrop: (handler) => {
      if (typeof handler !== "function") return () => {}
      ensureFileDropBridgeAttached()
      fileDropListeners.add(handler)
      return () => {
        fileDropListeners.delete(handler)
      }
    },
  }),

  fileClipboard: Object.freeze({
    readFiles: () => ipcRenderer.invoke("berth:file-clipboard-read"),
    writeFiles: (paths) =>
      ipcRenderer.invoke("berth:file-clipboard-write", paths),
  }),

  // 系统通知
  notification: Object.freeze({
    send: (title, body) =>
      ipcRenderer.invoke("berth:notification-send", title, body),
  }),

  // 自动更新
  update: Object.freeze({
    getState: () => ipcRenderer.invoke("berth:update-get-state"),
    check: () => ipcRenderer.invoke("berth:update-check"),
    perform: () => ipcRenderer.invoke("berth:update-perform"),
    restart: () => ipcRenderer.invoke("berth:update-restart"),
  }),

  // 内置浏览器
  browser: Object.freeze({
    isAvailable: () => ipcRenderer.invoke("berth:browser-is-available"),
    action: (action, payload) =>
      ipcRenderer.invoke("berth:browser-action", action, payload),
    passwords: (command, args) =>
      ipcRenderer.invoke("berth:browser-passwords", command, args),
    page: (command, args) =>
      ipcRenderer.invoke("berth:browser-page", command, args),
    onEvent: (handler) => {
      if (typeof handler !== "function") return () => {}
      const listener = (_event, data) => {
        if (data && typeof data.event === "string") {
          handler(data.event, data.payload)
        }
      }
      ipcRenderer.on("berth:browser-event", listener)
      return () => {
        ipcRenderer.removeListener("berth:browser-event", listener)
      }
    },
  }),
})

contextBridge.exposeInMainWorld("berthDesktop", bridge)
