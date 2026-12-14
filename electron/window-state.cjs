"use strict"

const fs = require("node:fs")
const path = require("node:path")

const DEFAULT_WIDTH = 1280
const DEFAULT_HEIGHT = 820
const MIN_WIDTH = 640
const MIN_HEIGHT = 480
const SAVE_DEBOUNCE_MS = 300

/**
 * 判断窗口矩形是否与至少一个显示器的可见工作区有足够重叠（至少 100x60 像素）。
 */
function isBoundsVisibleOnDisplays(bounds, displays) {
  if (
    !bounds ||
    typeof bounds.x !== "number" ||
    typeof bounds.y !== "number" ||
    typeof bounds.width !== "number" ||
    typeof bounds.height !== "number"
  ) {
    return false
  }
  if (!Array.isArray(displays) || displays.length === 0) {
    return true
  }
  for (const display of displays) {
    const area = display?.workArea || display?.bounds
    if (!area) continue
    const overlapW =
      Math.min(bounds.x + bounds.width, area.x + area.width) -
      Math.max(bounds.x, area.x)
    const overlapH =
      Math.min(bounds.y + bounds.height, area.y + area.height) -
      Math.max(bounds.y, area.y)
    if (overlapW >= 100 && overlapH >= 60) {
      return true
    }
  }
  return false
}

/**
 * 从独立 userData 目录读取窗口几何状态，异常或越界时安全回退默认值。
 */
function loadWindowState(userDataDir, options = {}) {
  const defaults = {
    width: options.defaultWidth ?? DEFAULT_WIDTH,
    height: options.defaultHeight ?? DEFAULT_HEIGHT,
    isMaximized: false,
  }
  if (!userDataDir) return defaults

  const statePath = path.join(userDataDir, "window-state.json")
  let parsed = null
  try {
    if (!fs.existsSync(statePath)) return defaults
    parsed = JSON.parse(fs.readFileSync(statePath, "utf8"))
  } catch {
    return defaults
  }

  if (!parsed || typeof parsed !== "object") return defaults

  const width =
    typeof parsed.width === "number" && Number.isFinite(parsed.width)
      ? Math.max(MIN_WIDTH, Math.round(parsed.width))
      : defaults.width
  const height =
    typeof parsed.height === "number" && Number.isFinite(parsed.height)
      ? Math.max(MIN_HEIGHT, Math.round(parsed.height))
      : defaults.height
  const isMaximized = Boolean(parsed.isMaximized)

  const hasPosition =
    typeof parsed.x === "number" &&
    Number.isFinite(parsed.x) &&
    typeof parsed.y === "number" &&
    Number.isFinite(parsed.y)

  if (hasPosition) {
    const candidate = {
      x: Math.round(parsed.x),
      y: Math.round(parsed.y),
      width,
      height,
    }
    const displays =
      typeof options.getDisplays === "function" ? options.getDisplays() : []
    if (isBoundsVisibleOnDisplays(candidate, displays)) {
      return { ...candidate, isMaximized }
    }
  }

  return { width, height, isMaximized }
}

/**
 * 将窗口几何状态原子写回 userData 目录。
 */
function saveWindowState(userDataDir, state) {
  if (!userDataDir || !state) return
  try {
    fs.mkdirSync(userDataDir, { recursive: true })
    const statePath = path.join(userDataDir, "window-state.json")
    const tmpPath = `${statePath}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), "utf8")
    fs.renameSync(tmpPath, statePath)
  } catch {
    // 忽略磁盘写失败，不影响主进程运行
  }
}

/**
 * 绑定主窗口的几何状态持久化监听。
 */
function attachWindowStatePersistence(win, userDataDir, initialState) {
  let current = {
    x: initialState?.x,
    y: initialState?.y,
    width: initialState?.width ?? DEFAULT_WIDTH,
    height: initialState?.height ?? DEFAULT_HEIGHT,
    isMaximized: Boolean(initialState?.isMaximized),
  }
  let saveTimer = null

  const captureBounds = () => {
    if (!win || win.isDestroyed()) return
    const maximized = win.isMaximized()
    current.isMaximized = maximized
    if (!maximized && !win.isMinimized()) {
      const bounds = win.getBounds()
      current.x = bounds.x
      current.y = bounds.y
      current.width = Math.max(MIN_WIDTH, bounds.width)
      current.height = Math.max(MIN_HEIGHT, bounds.height)
    }
  }

  const scheduleSave = () => {
    captureBounds()
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      saveWindowState(userDataDir, current)
    }, SAVE_DEBOUNCE_MS)
  }

  const flushSave = () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    captureBounds()
    saveWindowState(userDataDir, current)
  }

  win.on("resize", scheduleSave)
  win.on("move", scheduleSave)
  win.on("maximize", scheduleSave)
  win.on("unmaximize", scheduleSave)
  win.on("close", flushSave)

  return { flushSave }
}

module.exports = {
  DEFAULT_WIDTH,
  DEFAULT_HEIGHT,
  isBoundsVisibleOnDisplays,
  loadWindowState,
  saveWindowState,
  attachWindowStatePersistence,
}
