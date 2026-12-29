"use strict"

const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const querystring = require("node:querystring")
const { buildExtractArticleScript } = require("./article-extractor-bundle.cjs")
const { PageError, connectPage } = require("./browser-frames.cjs")
const {
  flatTree,
  legacyFields,
  resolveBrowserTarget,
} = require("./browser-page.cjs")
const { buildBrowserContextMenu } = require("./browser-context-menu.cjs")

const DEFAULT_PARTITION = "persist:berth-browser"
const DEFAULT_URL = "https://www.google.com"
// 网页刚建出时的地址；真正的地址由主进程校验后加载
const GUEST_BLANK_URL = "about:blank"
const GUEST_MOUNT_TIMEOUT_MS = 10_000
// 隐藏网页在一次操作结束后继续出画面的时长
const PAINT_LINGER_MS = 1_000
const DEFAULT_EVAL_TIMEOUT_MS = 10_000
const PDF_TIMEOUT_MS = 15_000
const MAX_FETCH_TIMEOUT_MS = 30_000
const MAX_CONSOLE_LOGS = 100
const ZOOM_STEPS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200]
const DEFAULT_AUTO_SLEEP_MS = 30 * 60 * 1000
const DEFAULT_SLEEP_CHECK_INTERVAL_MS = 30_000
const DEFAULT_SCROLL_CAPTURE_TIMEOUT_MS = 1_000
const DEFAULT_DIRTY_CHECK_TIMEOUT_MS = 1_500
// 脏表单豁免指数退避：60s -> 120s -> 240s -> 300s 上限
const DEFAULT_DIRTY_EXEMPTION_INITIAL_BACKOFF_MS = 60_000
const DEFAULT_DIRTY_EXEMPTION_MAX_BACKOFF_MS = 300_000
// 投屏流 WS 背压阈值（2 MiB）
const DEFAULT_STREAM_BACKPRESSURE_BYTES = 2 * 1024 * 1024

// 读取页面当前滚动位置（只读、零副作用）
const READ_SCROLL_SCRIPT = `(() => ({
  scrollX: Math.max(0, Math.round(window.scrollX || document.documentElement?.scrollLeft || 0)),
  scrollY: Math.max(0, Math.round(window.scrollY || document.documentElement?.scrollTop || 0)),
}))()`

// R11 轻量只读脏表单检测：发现任何未保存输入或异常时返回 dirty=true，保守跳过自动休眠。
// `typed`：这个网页里有过输入。React 等框架会把草稿同步成初始值，比不出改没改，
// 这时文本框里还有字就当作没提交。
const dirtyFormCheckScript = (typed) => `(() => {
  try {
    if (${Boolean(typed)}) {
      const other = /^(hidden|submit|button|reset|image|checkbox|radio|range|color|file)$/;
      const hasText = (root) => {
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot && hasText(el.shadowRoot)) return true;
          const text = el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !other.test(el.type));
          if (text && !el.disabled && !el.readOnly && el.value) return true;
        }
        return false;
      };
      if (hasText(document)) return { dirty: true, reason: "typed-text" };
    }
    if (typeof window.onbeforeunload === "function") return { dirty: true, reason: "beforeunload" };
    const fields = document.querySelectorAll("input, textarea, select");
    for (const el of fields) {
      if (el.disabled || el.readOnly) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === "input") {
        const type = (el.getAttribute("type") || "text").toLowerCase();
        if (type === "hidden" || type === "submit" || type === "button" || type === "reset" || type === "image") continue;
        if (type === "checkbox" || type === "radio") {
          if (el.checked !== el.defaultChecked) return { dirty: true, reason: "input-checked" };
        } else if (type === "file") {
          if (el.files && el.files.length > 0) return { dirty: true, reason: "file-input" };
        } else if (el.value !== el.defaultValue) {
          return { dirty: true, reason: "input-value" };
        }
      } else if (tag === "textarea") {
        if (el.value !== el.defaultValue) return { dirty: true, reason: "textarea-value" };
      } else if (tag === "select") {
        for (const opt of el.options) {
          if (opt.selected !== opt.defaultSelected) return { dirty: true, reason: "select-changed" };
        }
      }
    }
    const editables = document.querySelectorAll("[contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']");
    for (const el of editables) {
      if (document.activeElement === el || (el.innerText || "").trim().length > 0) {
        return { dirty: true, reason: "contenteditable" };
      }
    }
    return { dirty: false };
  } catch {
    return { dirty: true, reason: "check-error" };
  }
})()`

// 会往网页里填内容的动作
const TYPING_ACTIONS = new Set(["fill", "press_key", "input", "upload_file"])
// 不算在用这个网页的动作：界面自己查询、摆放
const PASSIVE_ACTIONS = new Set([
  "bounds",
  "pin",
  "nav_state",
  "attach_guest",
  "sleep",
  "theme_selection",
  "selection_actions",
])

// Agent / CLI 控制面最小动作白名单（禁止 eval / bounds / devtools）
const CONTROL_ACTIONS = new Set([
  "open",
  "list",
  "navigate",
  "back",
  "forward",
  "reload",
  "stop",
  "nav_state",
  "snapshot",
  "console",
  "click",
  "fill",
  "press_key",
  "scroll",
  "upload_file",
  "handle_dialog",
  "fetch_rendered",
  "screenshot",
  "close",
])

// 网页还没接上也能做的动作（open 自己会等）
const UNMOUNTED_ACTIONS = new Set([
  "open",
  "close",
  "list",
  "bounds",
  "pin",
  "console",
  "attach_guest",
  "list_guests",
  "selection_actions",
])

// 截图与输入要求网页正在出画面（Agent 的动作另由 activeAutomationOps 判断）
const PAINTED_ACTIONS = new Set(["screenshot", "mouse", "input"])

// 页面弹着原生对话框时，在页面里执行的脚本全部卡住，这些动作要先 handle_dialog
const PAGE_SCRIPT_ACTIONS = new Set([
  "snapshot",
  "click",
  "fill",
  "press_key",
  "scroll",
  "upload_file",
])

// 远程 Web 客户端额外允许投屏交互，但仍禁止 eval / bounds / devtools
const REMOTE_ACTIONS = new Set([
  ...CONTROL_ACTIONS,
  "nav_state",
  "mouse",
  "input",
  "streamControl",
])

// CDP 修饰键位（远程端沿用）→ sendInputEvent 的名字
const INPUT_MODIFIERS = [
  [1, "alt"],
  [2, "control"],
  [4, "meta"],
  [8, "shift"],
]

const KEY_MODIFIERS = {
  alt: 1,
  option: 1,
  ctrl: 2,
  control: 2,
  cmd: 4,
  command: 4,
  meta: 4,
  shift: 8,
}
// 键名 → Windows 虚拟键码（CDP 按它触发默认行为，如回车提交、方向键移动）
const NAMED_KEYS = {
  Enter: 13,
  Tab: 9,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  Insert: 45,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  Space: 32,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  ...Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i])
  ),
}

/** `Enter`、`a`、`Control+Shift+K` → CDP 按键参数；不认识的键报错，不静默漏按。 */
function parseKeyCombo(raw) {
  const combo = typeof raw === "string" ? raw : ""
  // 末尾的 + 是按键本身（`Control++`）
  const cut = combo.length > 1 ? combo.lastIndexOf("+", combo.length - 2) : -1
  const name = combo.slice(cut + 1)
  let modifiers = 0
  for (const part of cut > 0 ? combo.slice(0, cut).split("+") : []) {
    const bit = KEY_MODIFIERS[part.trim().toLowerCase()]
    if (!bit) throw new Error(`Unknown modifier: ${part}`)
    modifiers |= bit
  }
  // Ctrl/Meta 组合键是快捷键，不能再产生文字
  const shortcut = () => (modifiers & 6) !== 0
  if ([...name].length === 1) {
    // 大写字母就是按着 Shift 打出来的
    if (name !== name.toLowerCase()) modifiers |= 8
    const key = modifiers & 8 ? name.toUpperCase() : name
    const upper = name.toUpperCase()
    const kind = /[A-Z]/.test(upper) ? "Key" : /\d/.test(upper) ? "Digit" : ""
    return {
      key,
      code: kind && kind + upper,
      windowsVirtualKeyCode: kind ? upper.charCodeAt(0) : 0,
      modifiers,
      text: shortcut() ? "" : key,
    }
  }
  const code = Object.keys(NAMED_KEYS).find(
    (item) => item.toLowerCase() === name.trim().toLowerCase()
  )
  if (!code)
    throw new Error(
      `Unknown key: ${JSON.stringify(raw ?? "")}; use one character or one of ${Object.keys(NAMED_KEYS).join(", ")}, with modifiers like Control+A`
    )
  const text = { Enter: "\r", Space: " " }[code] ?? ""
  return {
    key: code === "Space" ? " " : code,
    code,
    windowsVirtualKeyCode: NAMED_KEYS[code],
    modifiers,
    text: shortcut() ? "" : text,
  }
}

/** 远程投屏的一条鼠标/键盘指令 → 要依次发给网页的输入事件。 */
function toInputEvents(control) {
  const modifiers = INPUT_MODIFIERS.filter(
    ([bit]) => (control.modifiers ?? 0) & bit
  ).map(([, name]) => name)
  if (control.type === "key") {
    const { key } = control
    // DOM 的方向键叫 ArrowUp，sendInputEvent 叫 Up；空格同理
    const keyCode = key === " " ? "Space" : key.replace(/^Arrow/, "")
    if (control.kind === "up") return [{ type: "keyUp", keyCode, modifiers }]
    const text = key === "Enter" ? "\r" : control.text
    // Ctrl/Meta 组合键是快捷键，不能再产生文字
    const typed = text && !((control.modifiers ?? 0) & 6)
    return [
      { type: "keyDown", keyCode, modifiers },
      ...(typed ? [{ type: "char", keyCode: text, modifiers }] : []),
    ]
  }
  const at = {
    x: Math.max(0, Math.round(control.x ?? 0)),
    y: Math.max(0, Math.round(control.y ?? 0)),
    modifiers,
  }
  if (control.kind === "wheel")
    return [
      {
        ...at,
        type: "mouseWheel",
        // 与 DOM 的滚动方向相反
        deltaX: -Math.round(control.deltaX ?? 0),
        deltaY: -Math.round(control.deltaY ?? 0),
        canScroll: true,
      },
    ]
  const held = control.buttons ?? 0
  if (control.kind === "move") {
    if (held & 1) modifiers.push("leftButtonDown")
    return [{ ...at, type: "mouseMove" }]
  }
  const press = {
    ...at,
    button: ["middle", "right"].includes(control.button)
      ? control.button
      : "left",
    clickCount: Math.max(1, control.clickCount ?? 1),
  }
  if (control.kind === "down") return [{ ...press, type: "mouseDown" }]
  if (control.kind === "up") return [{ ...press, type: "mouseUp" }]
  return [
    { ...at, type: "mouseMove" },
    { ...press, type: "mouseDown" },
    { ...press, type: "mouseUp" },
  ]
}

// 一次最多读几个可见的子 frame；嵌套的也算
const MAX_FRAMES = 20
const FRAME_TEXT_CHARS = 8_000
const MAX_ARTICLE_CHARS = 2_000_000
const MAX_PDF_BYTES = 50 * 1024 * 1024
// 元素滚到看得见之后，等画面跟上再截图
const REVEAL_MS = 200

/** 规范化用户输入 URL，并强制仅允许 http/https 协议。 */
function normalizeBrowserUrl(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  let candidate = trimmed || DEFAULT_URL
  if (candidate.startsWith(":")) {
    candidate = `http://localhost${candidate}`
  } else if (
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(candidate)
  ) {
    candidate = `http://${candidate}`
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    candidate =
      !/\s/.test(candidate) && candidate.includes(".")
        ? `https://${candidate}`
        : `https://www.google.com/search?q=${encodeURIComponent(candidate)}`
  }
  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error(`Invalid browser URL: ${raw}`)
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked browser URL protocol: ${parsed.protocol}`)
  }
  return parsed.toString()
}

/** 要上传的本地文件；只收绝对路径的普通文件。 */
async function checkUploadFiles(paths) {
  const files = (Array.isArray(paths) ? paths : [paths]).map((file) =>
    typeof file === "string" ? file.trim() : ""
  )
  if (!files.length || files.includes("")) throw new Error("paths is required")
  for (const file of files) {
    if (!path.isAbsolute(file))
      throw new Error(`path must be absolute: ${file}`)
    if (!(await fs.promises.stat(file)).isFile())
      throw new Error(`not a regular file: ${file}`)
  }
  return files
}

/** 校验选区主题色，拒绝可能逃逸 CSS 的字符。 */
function sanitizeSelectionColor(raw) {
  if (typeof raw !== "string") return ""
  const color = raw.trim()
  return !color || color.length > 128 || /[{};<>]/.test(color) ? "" : color
}

function nextZoomPercent(current, mode) {
  if (mode === "reset") return 100
  if (mode === "in")
    return (
      ZOOM_STEPS.find((s) => s > current) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]
    )
  if (mode === "out") {
    for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
      if (ZOOM_STEPS[i] < current) return ZOOM_STEPS[i]
    }
    return ZOOM_STEPS[0]
  }
  return current
}

function withTimeout(promise, timeoutMs, label) {
  const ms = Math.max(100, Number(timeoutMs) || DEFAULT_EVAL_TIMEOUT_MS)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms
    )
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      }
    )
  })
}

function getNavState(wc) {
  const h = wc.navigationHistory
  return {
    canGoBack: Boolean(
      h?.canGoBack ? h.canGoBack() : (wc.canGoBack?.() ?? false)
    ),
    canGoForward: Boolean(
      h?.canGoForward ? h.canGoForward() : (wc.canGoForward?.() ?? false)
    ),
    isLoading: Boolean(wc.isLoading?.() ?? false),
  }
}

function navigateHistory(wc, direction) {
  const h = wc.navigationHistory
  if (direction === "back") {
    if (h?.goBack) {
      if (h.canGoBack()) h.goBack()
    } else if (wc.goBack && (!wc.canGoBack || wc.canGoBack())) wc.goBack()
  } else {
    if (h?.goForward) {
      if (h.canGoForward()) h.goForward()
    } else if (wc.goForward && (!wc.canGoForward || wc.canGoForward()))
      wc.goForward()
  }
}

/**
 * 打开地址，等加载完。加载被打断（停止、关标签、改开别的地址、转成下载）不算失败；
 * 断网、域名错误等照常抛出。打断时 loadURL 也会 reject（ERR_ABORTED / ERR_FAILED），
 * 与真失败的区别是没有主框架的 did-fail-load。
 */
async function loadPage(entry, url, start = (wc) => wc.loadURL(url)) {
  const wc = entry.view.webContents
  let failed = false
  const onFail = (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) failed = true
  }
  wc.on?.("did-fail-load", onFail)
  entry.blockedRedirect = false
  try {
    await start(wc)
    // 上一个网页迟到的 did-finish-load 会让 loadURL 提前完成，这时读到的还是旧网页
    if (!wc.isDestroyed?.() && wc.isLoadingMainFrame?.())
      await new Promise((resolve) => {
        wc.once("did-stop-loading", resolve)
        wc.once("destroyed", resolve)
      })
  } catch (error) {
    if (entry.blockedRedirect || failed) throw error
    if (error?.code !== "ERR_ABORTED" && error?.code !== "ERR_FAILED")
      throw error
  } finally {
    if (!wc.isDestroyed?.()) wc.off?.("did-fail-load", onFail)
  }
}

/** 规范化用户排除休眠的站点主机名列表。 */
function normalizeExcludeHosts(hosts) {
  if (!Array.isArray(hosts)) return []
  const set = new Set()
  for (const raw of hosts) {
    if (typeof raw !== "string") continue
    const trimmed = raw.trim().toLowerCase()
    if (trimmed) set.add(trimmed)
  }
  return Array.from(set)
}

/** 判断 URL 是否命中排除站点列表（支持精确匹配与 *.domain.com 通配符）。 */
function isHostExcluded(rawUrl, excludeHosts) {
  if (!Array.isArray(excludeHosts) || excludeHosts.length === 0) return false
  let hostname = ""
  try {
    hostname = new URL(rawUrl).hostname.toLowerCase()
  } catch {
    // URL 无法解析时保守视为豁免，避免误销毁
    return true
  }
  for (const rule of excludeHosts) {
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(2)
      if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`)))
        return true
    } else if (rule.startsWith(".")) {
      const suffix = rule.slice(1)
      if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`)))
        return true
    } else if (hostname === rule) {
      return true
    }
  }
  return false
}

function destroyView(view) {
  try {
    const wc = view?.webContents
    if (wc && !wc.isDestroyed?.()) {
      if (typeof wc.close === "function") wc.close()
      else wc.destroy?.()
    }
  } catch {}
}

/**
 * 流式读取响应体并严格限制最大字节数，避免无 Content-Length 时将超大响应无界读入内存。
 * 超过 limitBytes 立即取消 reader 并中止请求。
 */
async function readResponseBufferWithLimit(response, limitBytes, controller) {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader()
    const chunks = []
    let totalBytes = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        totalBytes += value.byteLength
        if (totalBytes > limitBytes) {
          try {
            await reader.cancel()
          } catch {}
          controller.abort()
          return {
            ok: false,
            error: `File exceeds max size (${totalBytes} > ${limitBytes} bytes)`,
          }
        }
        chunks.push(
          Buffer.isBuffer(value)
            ? value
            : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        )
      }
    } finally {
      try {
        reader.releaseLock?.()
      } catch {}
    }
    return { ok: true, buffer: Buffer.concat(chunks, totalBytes) }
  }

  // 兼容未暴露 ReadableStream 的自定义/Mock Response
  const rawBuf = Buffer.from(await response.arrayBuffer())
  if (rawBuf.length > limitBytes) {
    return {
      ok: false,
      error: `File exceeds max size (${rawBuf.length} > ${limitBytes} bytes)`,
    }
  }
  return { ok: true, buffer: rawBuf }
}

/**
 * 创建内置浏览器管理器。网页是主窗口里的 `<webview>`：本模块决定何时要、何时不要，
 * 由渲染端固定层（src/components/browser/browser-guest-layer.tsx）建出并贴到面板上。
 * 严格实现 electron/contracts.d.ts 中的 BrowserManagerApi。
 */
function createBrowserManager({
  mainWindow,
  sendBrowserEvent,
  electron: injectedElectron,
  partition = DEFAULT_PARTITION,
  blockedOrigins = [],
  hostBaseUrl = "",
  getLocale = () => "",
  sleepPolicy: initialSleepPolicy = {},
  // 网页里唯一的 Berth 脚本（识别登录表单、填充密码）；与网页脚本隔离，只在顶层页面运行
  guestPreload,
  onGuestAttached = () => {},
  dirtyExemptionInitialBackoffMs = DEFAULT_DIRTY_EXEMPTION_INITIAL_BACKOFF_MS,
  dirtyExemptionMaxBackoffMs = DEFAULT_DIRTY_EXEMPTION_MAX_BACKOFF_MS,
} = {}) {
  const { WebContentsView, webContents, session, Menu, clipboard } =
    injectedElectron || require("electron")
  const emitEvent =
    typeof sendBrowserEvent === "function" ? sendBrowserEvent : () => {}

  const dirtyBackoffInitialMs =
    typeof dirtyExemptionInitialBackoffMs === "number" &&
    Number.isFinite(dirtyExemptionInitialBackoffMs) &&
    dirtyExemptionInitialBackoffMs > 0
      ? Math.round(dirtyExemptionInitialBackoffMs)
      : DEFAULT_DIRTY_EXEMPTION_INITIAL_BACKOFF_MS
  const dirtyBackoffMaxMs = Math.max(
    dirtyBackoffInitialMs,
    typeof dirtyExemptionMaxBackoffMs === "number" &&
      Number.isFinite(dirtyExemptionMaxBackoffMs) &&
      dirtyExemptionMaxBackoffMs > 0
      ? Math.round(dirtyExemptionMaxBackoffMs)
      : DEFAULT_DIRTY_EXEMPTION_MAX_BACKOFF_MS
  )

  let disposed = false
  let nextAgentTabSeq = 1
  let nextDownloadSeq = 1
  let activeSelectionColor = ""
  // 右键菜单里的划词动作；由界面按启用的插件整份下发（`selection_actions`），这里不改
  let selectionActions = []
  let sleepSweepTimer = null
  let sweeping = false

  const tabs = new Map()
  const webContentsToTab = new Map()
  const injectingInput = new WeakSet()
  // 网页 → 还有几次按键没处理完，期间不让快捷键传给应用菜单
  const menuHolds = new WeakMap()
  const streams = new Map()
  // 按 tabId 共享抓帧管线，避免多路观看同一 Tab 时重复 capturePage() 与 JPEG 编码
  const tabPipelines = new Map()

  const resetDirtyExemptionBackoff = (entry) => {
    if (!entry) return
    entry.dirtyExemptionUntil = 0
    entry.dirtyExemptionBackoffMs = 0
  }

  const computeCheckInterval = (idleTimeoutMs, requestedInterval) => {
    if (
      typeof requestedInterval === "number" &&
      Number.isFinite(requestedInterval) &&
      requestedInterval >= 10
    ) {
      return Math.round(requestedInterval)
    }
    if (idleTimeoutMs <= 0) return DEFAULT_SLEEP_CHECK_INTERVAL_MS
    return Math.max(
      10,
      Math.min(DEFAULT_SLEEP_CHECK_INTERVAL_MS, Math.floor(idleTimeoutMs / 2))
    )
  }

  // 默认不自动销毁隐藏 Tab，只降频：唤醒靠重新加载，会丢导航历史与页面内状态，
  // 而脏表单检测认不出受控输入框（React 会同步 defaultValue）、富文本和 addEventListener 注册的 beforeunload。
  const sleepPolicy = {
    enabled: Boolean(initialSleepPolicy.enabled),
    idleTimeoutMs:
      typeof initialSleepPolicy.idleTimeoutMs === "number" &&
      Number.isFinite(initialSleepPolicy.idleTimeoutMs) &&
      initialSleepPolicy.idleTimeoutMs >= 0
        ? Math.round(initialSleepPolicy.idleTimeoutMs)
        : DEFAULT_AUTO_SLEEP_MS,
    checkIntervalMs: DEFAULT_SLEEP_CHECK_INTERVAL_MS,
    excludeHosts: normalizeExcludeHosts(initialSleepPolicy.excludeHosts),
  }
  sleepPolicy.checkIntervalMs = computeCheckInterval(
    sleepPolicy.idleTimeoutMs,
    initialSleepPolicy.checkIntervalMs
  )

  const getSleepPolicySnapshot = () => ({
    enabled: sleepPolicy.enabled,
    idleTimeoutMs: sleepPolicy.idleTimeoutMs,
    checkIntervalMs: sleepPolicy.checkIntervalMs,
    excludeHosts: sleepPolicy.excludeHosts.slice(),
  })

  const getWindow = () => {
    const win = typeof mainWindow === "function" ? mainWindow() : mainWindow
    return win && !win.isDestroyed?.() ? win : null
  }

  // 收集主界面来源与本地宿主来源，严禁内置浏览器自嵌套
  const collectBlockedOrigins = () => {
    const set = new Set()
    const addOrigin = (u) => {
      try {
        if (u) set.add(new URL(u).origin)
      } catch {}
    }
    blockedOrigins.forEach(addOrigin)
    addOrigin(typeof hostBaseUrl === "function" ? hostBaseUrl() : hostBaseUrl)
    addOrigin(getWindow()?.webContents?.getURL?.())
    return set
  }

  const assertSafeExternalUrl = (rawUrl) => {
    const normalized = normalizeBrowserUrl(rawUrl)
    const parsed = new URL(normalized)
    if (parsed.protocol === "berth-app:")
      throw new Error("Self-nesting berth-app:// URL is forbidden")
    if (collectBlockedOrigins().has(parsed.origin)) {
      throw new Error(`Self-nesting main origin is forbidden: ${parsed.origin}`)
    }
    return normalized
  }

  const isUrlAllowed = (rawUrl) => {
    try {
      assertSafeExternalUrl(rawUrl)
      return true
    } catch {
      return false
    }
  }

  const hasActiveStream = (tabId) => {
    for (const stream of streams.values()) {
      if (stream.tabId === tabId) return true
    }
    return false
  }

  // 在隔离分区 session 上监听下载事件（与主页面 defaultSession 完全隔离），并追踪活跃下载供 R11 豁免判断
  const browserSession = session?.fromPartition
    ? session.fromPartition(partition)
    : null
  const onWillDownload = (_event, item, webContents) => {
    const tabId = webContentsToTab.get(webContents?.id)
    if (!tabId) return
    const entry = tabs.get(tabId)
    if (entry) entry.activeDownloads += 1
    let settled = false
    const settleDownload = () => {
      if (settled) return
      settled = true
      const current = tabs.get(tabId)
      if (current && current.activeDownloads > 0) current.activeDownloads -= 1
    }
    const id = `dl-${Date.now()}-${nextDownloadSeq++}`
    const fileName = item.getFilename?.() || "download"
    emitEvent("browser://download", {
      tabId,
      id,
      fileName,
      path: item.getSavePath?.() || null,
      state: "started",
    })
    item.once?.("done", (_doneEvent, state) => {
      settleDownload()
      emitEvent("browser://download", {
        tabId,
        id,
        fileName: item.getFilename?.() || fileName,
        path: item.getSavePath?.() || null,
        state: state === "completed" ? "completed" : "failed",
      })
    })
  }
  browserSession?.on?.("will-download", onWillDownload)

  // 严格安全隔离：独立 partition、不带 preload、禁止 nodeIntegration、强制沙箱与上下文隔离
  const isolatedPreferences = {
    partition,
    preload: undefined,
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
  }
  const createIsolatedView = () =>
    new WebContentsView({ webPreferences: { ...isolatedPreferences } })

  // `<webview>` 的参数由渲染端写，一律不信：只放行本分区的空白页，安全设置强制覆盖
  // （做法取自 Orca 的 browser-webview-host-policy）。地址之后由主进程校验并加载。
  const admittedGuests = new WeakSet()
  const onWillAttachWebview = (event, webPreferences, params) => {
    if (
      disposed ||
      webPreferences.partition !== partition ||
      params.src !== GUEST_BLANK_URL
    ) {
      event.preventDefault()
      return
    }
    // 加载过任何网页（空白页也算）就不能恢复浏览记录了
    params.src = ""
    delete params.preload
    delete webPreferences.preloadURL
    delete webPreferences.additionalArguments
    Object.assign(webPreferences, isolatedPreferences, {
      preload: guestPreload,
      nodeIntegrationInSubFrames: false,
      enableBlinkFeatures: "",
      disableBlinkFeatures: "",
      // 网页全屏只铺满自己的区域，不带着主窗口一起全屏
      disableHtmlFullscreenWindowResize: true,
      transparent: false,
    })
  }
  const hostContents = getWindow()?.webContents
  hostContents?.on?.("will-attach-webview", onWillAttachWebview)
  hostContents?.on?.("did-attach-webview", (_event, guest) => {
    admittedGuests.add(guest)
  })

  const requireTab = (tabId) => {
    if (!tabId || typeof tabId !== "string" || !tabId.trim())
      throw new Error("tabId is required")
    const entry = tabs.get(tabId)
    if (!entry) throw new Error(`Browser tab not found: ${tabId}`)
    return entry
  }

  /** 记下浏览记录，网页销毁后（休眠、主界面重载）重建时用。 */
  const rememberHistory = (entry, wc) => {
    const history = wc.navigationHistory
    if (!history?.getAllEntries || !history.restore) return
    const active = history.getActiveIndex()
    const kept = history
      .getAllEntries()
      .map(({ url, title }, at) => ({ url, title, at }))
      .filter(({ url }) => url !== GUEST_BLANK_URL && isUrlAllowed(url))
    const index = kept.findIndex(({ at }) => at === active)
    entry.history =
      index < 0
        ? null
        : {
            // 不留 pageState：里面可能有提交过的表单，恢复时会再提交一次
            entries: kept.map(({ url, title }) => ({ url, title })),
            index,
          }
  }

  /** 重建后的网页回到 `entry.url`，前进后退照旧；睡着时换了地址的接在后面。 */
  const reloadPage = async (entry) => {
    const { history, url } = entry
    if (!history) return await loadPage(entry, url)
    if (history.entries[history.index].url === url)
      return await loadPage(entry, url, (wc) =>
        wc.navigationHistory.restore(history)
      )
    void entry.view.webContents.navigationHistory
      .restore(history)
      .catch(() => {})
    await loadPage(entry, url)
  }

  const applySelectionCss = async (entry, color) => {
    const wc = entry.view?.webContents
    if (!wc || wc.isDestroyed?.()) return
    if (entry.selectionCssKey && wc.removeInsertedCSS) {
      try {
        await wc.removeInsertedCSS(entry.selectionCssKey)
      } catch {}
      entry.selectionCssKey = null
    }
    if (color && wc.insertCSS) {
      try {
        entry.selectionCssKey = await wc.insertCSS(
          `::selection { background-color: ${color}; }`
        )
      } catch {}
    }
  }

  const restoreScrollPosition = async (entry) => {
    const pending = entry.pendingScrollRestore
    const wc = entry.view?.webContents
    if (
      !pending ||
      !wc ||
      wc.isDestroyed?.() ||
      typeof wc.executeJavaScript !== "function"
    )
      return
    entry.pendingScrollRestore = null
    const x = Math.max(0, Math.round(pending.x || 0))
    const y = Math.max(0, Math.round(pending.y || 0))
    if (x === 0 && y === 0) return
    try {
      await withTimeout(
        wc.executeJavaScript(`window.scrollTo(${x}, ${y})`, true),
        DEFAULT_SCROLL_CAPTURE_TIMEOUT_MS,
        "browser scroll restore"
      )
    } catch {}
  }

  const needsPaint = (entry) =>
    entry.paintHolds > 0 || hasActiveStream(entry.tabId)

  // 主窗口收进托盘后，主界面和网页都停止出画面；关掉后台降频才会继续（窗口本身不显示）。
  // 已经停下的要先开再关才会被唤醒。做法取自 Orca 的 withPaintingWhileHidden。
  const setPainting = (contents, painting, throttle) => {
    if (!contents || contents.isDestroyed?.()) return
    contents.setBackgroundThrottling?.(painting || throttle)
    if (painting) contents.setBackgroundThrottling?.(false)
  }
  let hostPainting = false
  const syncPainting = (entry) => {
    const painting = needsPaint(entry)
    if (painting !== entry.painting) {
      entry.painting = painting
      setPainting(entry.view?.webContents, painting, !entry.visible)
    }
    const anyPainting = Array.from(tabs.values()).some((tab) => tab.painting)
    if (anyPainting === hostPainting) return
    hostPainting = anyPainting
    setPainting(getWindow()?.webContents, anyPainting, true)
  }

  /** 渲染端固定层应有的状态；每次发完整的一份，重复收到无副作用。 */
  const guestState = (entry) => ({
    tabId: entry.tabId,
    mounted: true,
    // 没显示在界面上也要照常出画面（截图、推流、Agent 操作）；否则渲染端不排版它
    paint: needsPaint(entry),
    width: entry.bounds.width,
    height: entry.bounds.height,
  })
  const syncGuest = (entry) => {
    syncPainting(entry)
    if (entry.view || entry.settleMount)
      emitEvent("browser://guest", guestState(entry))
  }

  /** 让隐藏网页保持出画面，直到调用返回的函数；稍后才放开，连续操作不来回切。 */
  const holdPaint = (entry) => {
    entry.paintHolds += 1
    if (entry.paintHolds === 1) syncGuest(entry)
    let released = false
    return () => {
      if (released) return
      released = true
      setTimeout(() => {
        entry.paintHolds -= 1
        if (entry.paintHolds > 0) return
        if (tabs.get(entry.tabId) === entry) syncGuest(entry)
        else syncPainting(entry)
      }, PAINT_LINGER_MS).unref?.()
    }
  }

  /** 画面的逻辑尺寸：可见网页的大小由界面布局决定，以截到的图为准。 */
  const frameSize = (entry, image) => {
    const size = image.getSize?.()
    return size?.width > 0 && size?.height > 0
      ? { width: size.width, height: size.height }
      : { width: entry.bounds.width, height: entry.bounds.height }
  }

  /** 记下显隐与隐藏时用的尺寸；真正的位置由渲染端 CSS 决定。 */
  const applyPlacement = (entry, { width, height, visible }) => {
    if (typeof width === "number" && typeof height === "number") {
      entry.bounds = {
        width: Math.max(0, Math.round(width)),
        height: Math.max(0, Math.round(height)),
      }
    }
    if (entry.sleeping) {
      entry.visible = false
      return
    }
    entry.visible = Boolean(
      visible && entry.bounds.width >= 4 && entry.bounds.height >= 4
    )
    // FR-010 背景降频：非活跃 Tab 自动开启后台降频，切回活跃 Tab 时立即恢复
    if (!entry.painting)
      entry.view?.webContents.setBackgroundThrottling?.(!entry.visible)
    if (entry.visible) {
      entry.lastActiveAt = Date.now()
      entry.hiddenAt = null
      resetDirtyExemptionBackoff(entry)
    } else if (entry.hiddenAt === null) {
      entry.hiddenAt = Date.now()
    }
  }

  const emitNavState = (entry) => {
    const wc = entry.view?.webContents
    if (wc && !wc.isDestroyed?.())
      emitEvent("browser://nav-state", {
        tabId: entry.tabId,
        ...getNavState(wc),
      })
  }

  /** 请渲染端建出网页并等它接上；期间的其他操作等同一个 `entry.mounting`。 */
  const mountGuest = (entry) => {
    const mounting = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => entry.settleMount?.(new Error("Browser page did not attach")),
        GUEST_MOUNT_TIMEOUT_MS
      )
      entry.settleMount = (error) => {
        clearTimeout(timer)
        entry.settleMount = null
        entry.mounting = null
        if (error) reject(error)
        else resolve()
      }
    })
    entry.mounting = mounting
    syncGuest(entry)
    return mounting
  }

  /** 不再要这个网页：渲染端移除 `<webview>`，网页随之销毁。 */
  const unmountGuest = (entry) => {
    const wc = entry.view?.webContents
    if (wc?.id !== undefined) webContentsToTab.delete(wc.id)
    if (wc && !wc.isDestroyed?.() && wc.isDevToolsOpened?.())
      wc.closeDevTools?.()
    entry.view = null
    entry.selectionCssKey = null
    emitEvent("browser://guest", { tabId: entry.tabId, mounted: false })
    entry.settleMount?.(new Error("Browser tab was closed"))
  }

  /** 系统原生右键菜单；网页开出的小窗口也用它，但那里没有界面放划词结果，不给 `tabId`。 */
  const installContextMenu = (wc, onNavigated, tabId = null) => {
    wc.on?.("context-menu", (_event, params) => {
      Menu.buildFromTemplate(
        buildBrowserContextMenu({
          wc,
          params,
          locale: getLocale(),
          canOpenLink: isUrlAllowed,
          openLink: (url) => emitEvent("browser://open-tab", { url }),
          navigate: (direction) => {
            navigateHistory(wc, direction)
            onNavigated()
          },
          writeText: (text) => void clipboard.writeText(text),
          selectionActions: tabId ? selectionActions : [],
          // `<webview>` 的右键坐标（内嵌框里的也是）已经是主窗口坐标，不用再加网页的位置
          runSelectionAction: (key, text) =>
            emitEvent("browser://selection-action", {
              tabId,
              key,
              text,
              x: params.x,
              y: params.y,
              url: wc.getURL(),
              title: wc.getTitle?.() ?? "",
            }),
        })
      ).popup({
        window: getWindow(),
        ...(params.frame ? { frame: params.frame } : {}),
        sourceType: params.menuSourceType,
      })
    })
  }

  const attachGuest = (entry, wc) => {
    entry.view = { webContents: wc }
    entry.selectionCssKey = null
    entry.typed = false
    entry.usingMedia = false
    setPainting(wc, entry.painting, !entry.visible)
    // 主界面重载会连网页一起销毁：当作休眠，下次用到时按地址重新加载
    wc.once?.("destroyed", () => {
      if (wc.id !== undefined) webContentsToTab.delete(wc.id)
      if (entry.view?.webContents !== wc) return
      entry.view = null
      entry.selectionCssKey = null
      entry.pendingDialog = null
      entry.dialogWatchWc = null
      entry.visible = false
      entry.sleeping = true
      entry.sleptAt = Date.now()
    })
    if (wc?.id !== undefined) webContentsToTab.set(wc.id, entry.tabId)
    onGuestAttached(wc)

    // 导航与重定向防自嵌套拦截
    const guardNav = (event, targetUrl) => {
      if (!isUrlAllowed(targetUrl)) event.preventDefault?.()
    }
    wc.on?.("will-navigate", guardNav)
    wc.on?.("will-redirect", (event, targetUrl) => {
      guardNav(event, targetUrl)
      if (!isUrlAllowed(targetUrl)) entry.blockedRedirect = true
    })

    // 用按键判断有没有输入过：输入法和跨站内嵌框里的也收得到；右键粘贴没有按键
    wc.on?.("before-input-event", (_event, input) => {
      if (input.type === "keyDown") entry.typed = true
    })
    wc.on?.("context-menu", (_event, params) => {
      if (params?.isEditable) entry.typed = true
    })

    const onNavigated = (_event, nextUrl) => {
      if (typeof nextUrl === "string" && nextUrl) entry.url = nextUrl
      rememberHistory(entry, wc)
      entry.navigationRevision += 1
      resetDirtyExemptionBackoff(entry)
      emitEvent("browser://navigated", { tabId: entry.tabId, url: entry.url })
      emitNavState(entry)
    }
    wc.on?.("did-navigate", (event, nextUrl) => {
      entry.typed = false
      entry.usingMedia = false
      onNavigated(event, nextUrl)
    })
    wc.on?.("did-navigate-in-page", (event, nextUrl, isMainFrame) => {
      // 内嵌框换锚点不是这个标签换了地址
      if (isMainFrame !== false) onNavigated(event, nextUrl)
    })
    wc.on?.("page-title-updated", (_event, title) => {
      entry.title = typeof title === "string" ? title : ""
      emitEvent("browser://title-changed", {
        tabId: entry.tabId,
        title: entry.title,
      })
    })
    wc.on?.("did-start-loading", () => emitNavState(entry))
    wc.on?.("did-stop-loading", () => {
      emitNavState(entry)
      if (activeSelectionColor)
        void applySelectionCss(entry, activeSelectionColor)
      if (entry.pendingScrollRestore) void restoreScrollPosition(entry)
    })

    // 主进程直接收集 warning / error，零页面侵入
    wc.on?.("console-message", (details) => {
      const normalized =
        details.level === "error"
          ? "error"
          : details.level === "warning"
            ? "warn"
            : null
      if (!normalized) return
      entry.consoleLogs.push({
        level: normalized,
        text: String(details.message || "").slice(0, 2000),
        at: Date.now(),
      })
      if (entry.consoleLogs.length > MAX_CONSOLE_LOGS) entry.consoleLogs.shift()
    })

    installContextMenu(wc, () => emitNavState(entry), entry.tabId)

    entry.settleMount?.()
  }

  /**
   * R11 安全豁免白名单检查：命中任一条件（或无法可靠判断页面脏状态）时返回豁免原因，绝不自动销毁。
   * 返回 null 表示允许自动休眠。
   */
  const getAutoSleepExemption = async (entry) => {
    if (!entry || entry.sleeping || !entry.view) return "already-sleeping"
    // 1. 当前活跃可见 Tab
    if (entry.visible) return "active-visible"
    // 4. 固定页或命中用户排除站点
    if (entry.pinned) return "pinned"
    if (isHostExcluded(entry.url, sleepPolicy.excludeHosts))
      return "excluded-host"
    // 3. 进行中的下载、活跃推流或自动化会话
    if (entry.activeDownloads > 0) return "active-download"
    if (hasActiveStream(entry.tabId)) return "active-stream"
    if (entry.activeAutomationOps > 0) return "active-automation"
    // 用过摄像头或麦克风（到离开这个网页为止）
    if (entry.usingMedia) return "media-capture"
    // 2. 正在播放媒体
    const wc = entry.view.webContents
    if (!wc || wc.isDestroyed?.()) return "view-destroyed"
    if (wc.isCurrentlyAudible?.()) return "audible"
    if (wc.isDevToolsOpened?.()) return "devtools"
    // 5. 未保存表单/脏输入只读检测（无法可靠判断时保守跳过销毁）
    if (typeof wc.executeJavaScript !== "function")
      return "dirty-form-uncertain"
    try {
      const lastActiveAt = entry.lastActiveAt
      const script = dirtyFormCheckScript(entry.typed)
      const result = await withTimeout(
        wc.executeJavaScript(script, true),
        DEFAULT_DIRTY_CHECK_TIMEOUT_MS,
        "browser dirty form check"
      )
      if (
        !result ||
        typeof result !== "object" ||
        typeof result.dirty !== "boolean"
      ) {
        return "dirty-form-uncertain"
      }
      if (result.dirty) return "dirty-form"
      const main = wc.mainFrame
      const frames = main?.framesInSubtree?.filter((frame) => frame !== main)
      for (const frame of await Promise.all(
        (frames ?? []).map((frame) =>
          withTimeout(
            frame.executeJavaScript(script, true),
            DEFAULT_DIRTY_CHECK_TIMEOUT_MS,
            "browser frame dirty form check"
            // 禁了脚本的内嵌框读不到：有过输入才当作可能没提交
          ).catch(() => ({ dirty: entry.typed }))
        )
      ))
        if (frame?.dirty) return "dirty-form"
      // 检测期间又被用过
      if (entry.lastActiveAt !== lastActiveAt) return "state-changed"
    } catch {
      return "dirty-form-uncertain"
    }
    // 异步检测返回后复核状态，防止期间 Tab 被切回、开始播放或触发下载/自动化
    if (
      disposed ||
      entry.sleeping ||
      entry.visible ||
      entry.pinned ||
      !entry.view ||
      entry.activeDownloads > 0 ||
      hasActiveStream(entry.tabId) ||
      entry.activeAutomationOps > 0 ||
      entry.usingMedia ||
      entry.view.webContents?.isCurrentlyAudible?.() ||
      entry.view.webContents?.isDevToolsOpened?.()
    ) {
      return "state-changed"
    }
    return null
  }

  const sleepTab = async (entry, { reason = "manual" } = {}) => {
    if (entry.sleeping) {
      return {
        tabId: entry.tabId,
        sleeping: true,
        alreadySleeping: true,
        reason,
        url: entry.url,
        title: entry.title,
        scrollX: entry.scrollPosition.x,
        scrollY: entry.scrollPosition.y,
      }
    }
    if (entry.transitioning) {
      return {
        tabId: entry.tabId,
        sleeping: entry.sleeping,
        skipped: true,
        reason: "transitioning",
      }
    }
    entry.transitioning = true
    try {
      // 手动休眠时清理该 Tab 关联的推流
      for (const [streamId, stream] of streams.entries()) {
        if (stream.tabId === entry.tabId) await stopStream(streamId)
      }
      const wc = entry.view?.webContents
      if (wc && !wc.isDestroyed?.()) {
        if (typeof wc.getZoomFactor === "function")
          entry.zoomFactor = wc.getZoomFactor() ?? entry.zoomFactor
        const liveUrl = wc.getURL?.()
        if (liveUrl && isUrlAllowed(liveUrl)) entry.url = liveUrl
        if (typeof wc.executeJavaScript === "function") {
          try {
            const pos = await withTimeout(
              wc.executeJavaScript(READ_SCROLL_SCRIPT, true),
              DEFAULT_SCROLL_CAPTURE_TIMEOUT_MS,
              "browser scroll capture"
            )
            if (
              pos &&
              typeof pos === "object" &&
              Number.isFinite(pos.scrollX) &&
              Number.isFinite(pos.scrollY)
            ) {
              entry.scrollPosition = {
                x: Math.max(0, Math.round(pos.scrollX)),
                y: Math.max(0, Math.round(pos.scrollY)),
              }
            }
          } catch {}
        }
      }
      unmountGuest(entry)
      entry.visible = false
      entry.sleeping = true
      entry.sleptAt = Date.now()

      const status = {
        tabId: entry.tabId,
        sleeping: true,
        reason,
        url: entry.url,
        title: entry.title,
        scrollX: entry.scrollPosition.x,
        scrollY: entry.scrollPosition.y,
      }
      emitEvent("browser://sleep-changed", status)
      return status
    } finally {
      entry.transitioning = false
    }
  }

  const wakeTab = async (entry, opts = {}) => {
    if (entry.mounting) await entry.mounting
    if (!entry.sleeping && entry.view) {
      if (opts.width !== undefined || opts.visible !== undefined) {
        applyPlacement(entry, {
          width: opts.width,
          height: opts.height,
          visible:
            opts.visible !== undefined ? Boolean(opts.visible) : entry.visible,
        })
      }
      return {
        tabId: entry.tabId,
        sleeping: false,
        alreadyAwake: true,
        url: entry.url,
        title: entry.title,
        scrollX: entry.scrollPosition.x,
        scrollY: entry.scrollPosition.y,
      }
    }
    if (!getWindow()) throw new Error("Main window is not available")
    entry.transitioning = true
    entry.sleeping = false
    applyPlacement(entry, {
      width: opts.width ?? entry.bounds.width,
      height: opts.height ?? entry.bounds.height,
      visible: opts.visible !== undefined ? Boolean(opts.visible) : true,
    })
    const releasePaint = holdPaint(entry)
    try {
      try {
        await mountGuest(entry)
      } catch (error) {
        entry.sleeping = true
        entry.visible = false
        throw error
      }
      const wc = entry.view.webContents
      if (entry.zoomFactor !== 1) wc.setZoomFactor?.(entry.zoomFactor)
      if (
        !opts.skipScrollRestore &&
        (entry.scrollPosition.x > 0 || entry.scrollPosition.y > 0)
      ) {
        entry.pendingScrollRestore = { ...entry.scrollPosition }
      }
      entry.sleptAt = null
      entry.lastActiveAt = Date.now()
      resetDirtyExemptionBackoff(entry)
      if (!opts.skipLoadUrl) {
        await reloadPage(entry)
        if (entry.pendingScrollRestore) await restoreScrollPosition(entry)
      }
      const status = {
        tabId: entry.tabId,
        sleeping: false,
        url: entry.url,
        title: entry.title,
        scrollX: entry.scrollPosition.x,
        scrollY: entry.scrollPosition.y,
      }
      emitEvent("browser://sleep-changed", status)
      return status
    } finally {
      releasePaint()
      entry.transitioning = false
    }
  }

  const ensureAwake = async (entry, opts = {}) => {
    if (entry.mounting) await entry.mounting
    if (entry.sleeping || !entry.view) {
      await wakeTab(entry, { visible: entry.visible, ...opts })
    }
    return entry
  }

  const sweepIdleTabs = async () => {
    if (
      disposed ||
      sweeping ||
      !sleepPolicy.enabled ||
      sleepPolicy.idleTimeoutMs <= 0
    )
      return
    sweeping = true
    try {
      const now = Date.now()
      for (const entry of Array.from(tabs.values())) {
        if (disposed) break
        if (
          entry.sleeping ||
          entry.transitioning ||
          !entry.view ||
          entry.visible
        )
          continue
        // Agent 在后台用的网页一直没显示过，要连同最近一次操作一起算
        const idleSince = Math.max(entry.hiddenAt ?? 0, entry.lastActiveAt)
        if (now - idleSince < sleepPolicy.idleTimeoutMs) continue
        // 脏表单豁免退避期内跳过 JS 注入检查，避免每 30s 唤醒已降频渲染进程
        if (entry.dirtyExemptionUntil > now) continue
        const exemption = await getAutoSleepExemption(entry)
        if (exemption !== null) {
          if (
            exemption === "dirty-form" ||
            exemption === "dirty-form-uncertain"
          ) {
            const nextBackoff =
              entry.dirtyExemptionBackoffMs > 0
                ? Math.min(entry.dirtyExemptionBackoffMs * 2, dirtyBackoffMaxMs)
                : dirtyBackoffInitialMs
            entry.dirtyExemptionBackoffMs = nextBackoff
            entry.dirtyExemptionUntil = Date.now() + nextBackoff
          }
          continue
        }
        resetDirtyExemptionBackoff(entry)
        await sleepTab(entry, { reason: "auto" })
      }
    } finally {
      sweeping = false
    }
  }

  const restartSleepSweepTimer = () => {
    if (sleepSweepTimer !== null) {
      clearInterval(sleepSweepTimer)
      sleepSweepTimer = null
    }
    if (disposed || !sleepPolicy.enabled || sleepPolicy.idleTimeoutMs <= 0)
      return
    sleepSweepTimer = setInterval(() => {
      void sweepIdleTabs()
    }, sleepPolicy.checkIntervalMs)
    sleepSweepTimer.unref?.()
  }
  restartSleepSweepTimer()

  const openOrReuseTab = async (args) => {
    const tabId = typeof args.tabId === "string" ? args.tabId.trim() : ""
    if (!tabId) throw new Error("tabId is required")
    const url = assertSafeExternalUrl(args.url || DEFAULT_URL)
    const width = Number.isFinite(args.width)
      ? Math.max(0, Math.round(args.width))
      : 800
    const height = Number.isFinite(args.height)
      ? Math.max(0, Math.round(args.height))
      : 600
    const visible = args.visible !== undefined ? Boolean(args.visible) : true
    const seq = typeof args.seq === "number" ? args.seq : null

    const existing = tabs.get(tabId)
    if (existing) {
      if (existing.mounting) await existing.mounting
      if (typeof args.pinned === "boolean") existing.pinned = args.pinned
      const urlChanged = Boolean(args.url && existing.url !== url)
      if (urlChanged) {
        existing.url = url
        existing.scrollPosition = { x: 0, y: 0 }
        existing.pendingScrollRestore = null
        resetDirtyExemptionBackoff(existing)
      }
      if (existing.sleeping) {
        if (visible || urlChanged) {
          if (seq !== null && seq >= existing.lastSeq) existing.lastSeq = seq
          await wakeTab(existing, {
            width,
            height,
            visible,
            skipScrollRestore: urlChanged,
          })
        } else if (seq === null || seq >= existing.lastSeq) {
          if (seq !== null) existing.lastSeq = seq
          applyPlacement(existing, { width, height, visible: false })
        }
        return { tabId, url: existing.url, reused: true }
      }
      if (urlChanged) await loadPage(existing, url)
      if (seq === null || seq >= existing.lastSeq) {
        if (seq !== null) existing.lastSeq = seq
        applyPlacement(existing, { width, height, visible })
      }
      return { tabId, url: existing.url, reused: true }
    }

    if (!getWindow()) throw new Error("Main window is not available")

    const now = Date.now()
    const entry = {
      tabId,
      view: null,
      url,
      title: "",
      bounds: { width, height },
      visible: false,
      lastSeq: seq ?? 0,
      consoleLogs: [],
      selectionCssKey: null,
      sleeping: false,
      sleptAt: null,
      pinned: Boolean(args.pinned),
      scrollPosition: { x: 0, y: 0 },
      pendingScrollRestore: null,
      zoomFactor: 1,
      lastActiveAt: now,
      hiddenAt: visible ? null : now,
      activeDownloads: 0,
      activeAutomationOps: 0,
      navigationRevision: 0,
      history: null,
      typed: false,
      usingMedia: false,
      transitioning: false,
      dirtyExemptionUntil: 0,
      dirtyExemptionBackoffMs: 0,
      paintHolds: 0,
      painting: false,
      mounting: null,
      settleMount: null,
    }
    tabs.set(tabId, entry)
    applyPlacement(entry, { width, height, visible })
    const releasePaint = holdPaint(entry)
    try {
      try {
        await mountGuest(entry)
      } catch (error) {
        // 还没接上就被关掉不算失败
        if (tabs.get(tabId) !== entry) return { tabId, url, reused: false }
        tabs.delete(tabId)
        unmountGuest(entry)
        throw error
      }
      if (!args.watchDialogs) {
        await loadPage(entry, url)
        return { tabId, url, reused: false }
      }
      watchDialogs(entry)
      const loaded = await loadForAgent(entry, url, args.timeoutMs)
      return { tabId, url, reused: false, ...loaded }
    } finally {
      releasePaint()
    }
  }

  const closeTab = async (tabId) => {
    const entry = tabs.get(tabId)
    for (const [streamId, stream] of streams.entries()) {
      if (stream.tabId === tabId) await stopStream(streamId)
    }
    if (entry) {
      tabs.delete(tabId)
      unmountGuest(entry)
    }
    return { closed: tabId }
  }

  const fetchRendered = async (args) => {
    const url = assertSafeExternalUrl(args.url || DEFAULT_URL)
    const timeoutMs = Math.min(
      Number(args.timeoutMs) || DEFAULT_EVAL_TIMEOUT_MS,
      MAX_FETCH_TIMEOUT_MS
    )
    const view = createIsolatedView()
    const wc = view.webContents
    wc.setWindowOpenHandler?.(() => ({ action: "deny" }))
    wc.on?.("will-navigate", (event, targetUrl) => {
      if (!isUrlAllowed(targetUrl)) event.preventDefault?.()
    })
    try {
      view.setBounds?.({ x: 0, y: 0, width: 1280, height: 900 })
      view.setVisible?.(false)
      await withTimeout(wc.loadURL(url), timeoutMs, "fetch_rendered loadURL")
      return await readPage({ view }, { ...args, timeoutMs: 5_000 })
    } finally {
      destroyView(view)
    }
  }

  /**
   * 读一次页面：主文档、看得见的子 frame，各自的正文、音视频与带编号的结构。
   * 没要 `structure` 时只给早先的那些字段。子 frame 的编号带前缀（f1:e3），`f1` 在这个标签里一直指同一个 frame。
   */
  async function readPage(entry, args) {
    const wc = entry.view.webContents
    const deadline =
      Date.now() + (Number(args.timeoutMs) || DEFAULT_EVAL_TIMEOUT_MS)
    const left = () => Math.max(100, deadline - Date.now())
    const page = await withTimeout(connectPage(wc), left(), "browser snapshot")
    // 截止后才返回的结果没人要了，也不能变成未处理的异常
    const timed = (work) => withTimeout(work, left(), "browser snapshot")
    entry.frameRefs ??= new Map()
    const media = Boolean(args.structure)
    const articles = []
    const unread = []

    const readFrame = async (frame) => {
      const id = frame === page.main ? "" : frameName(entry, frame.id)
      // 标签休眠后再唤醒，顶层 frame 会换；编号照样接着往下数
      const key = id ? frame.id : "main"
      const seen = entry.frameRefs.get(key)
      const read = await timed(
        page.call(
          frame,
          "read",
          [{ from: seen?.next ?? 1, prefix: id && `${id}:`, media }],
          { timeoutMs: left() }
        )
      )
      entry.frameRefs.set(key, { ...seen, next: read.next ?? seen?.next ?? 1 })
      if (media && read.tree) {
        const at = articles.push({ frame: id, url: read.url, markdown: "" })
        const script = buildExtractArticleScript({
          maxTextChars: MAX_ARTICLE_CHARS,
        })
        // 正文提取失败或太慢时结构仍然完整
        const share = left() / 2
        const article = await withTimeout(
          page.evaluate(frame, script, { timeoutMs: share }),
          share,
          "article"
        ).catch(() => null)
        articles[at - 1].markdown = article?.value?.markdown ?? ""
      }
      return { id, frame, ...read }
    }

    try {
      const main = await readFrame(page.main)
      if (main.contentType === "application/pdf")
        return {
          url: main.url,
          title: main.title || entry.title || "",
          ...legacyFields({}),
          ...(media
            ? {
                structure: {
                  pdf: await fetchPdf(entry, main.url, args.fileDir),
                },
              }
            : {}),
        }
      if (!main.tree) throw new Error("the page is empty")
      const legacy = { url: main.url, title: main.title, ...legacyFields(main) }

      const reads = new Map([[page.main, main]])
      const waiting = await timed(page.childFrames())
      let skipped = 0
      while (waiting.length) {
        // 上级读过了才知道这个 iframe 看不看得见；同一层的一起读
        const level = waiting.filter((frame) => reads.has(frame.parent))
        const batch = level.length ? level : waiting
        for (const frame of batch) waiting.splice(waiting.indexOf(frame), 1)
        await Promise.all(
          batch.map(async (frame) => {
            const parent = reads.get(frame.parent)
            if (!parent) return
            const ref = await timed(
              page.callOwner(frame, "refOfElement")
            ).catch(() => null)
            const holder = ref && findNode(parent.tree, ref, parent.id)
            if (!holder) return
            if (reads.size > MAX_FRAMES) {
              skipped += 1
              return
            }
            reads.set(frame, null)
            try {
              const read = await readFrame(frame)
              reads.set(frame, read)
              holder.frame = read.id
              if (read.url) holder.url = read.url
              holder.children = read.tree ?? []
              if (read.contentType === "application/pdf")
                unread.push(
                  `${read.url} (a PDF inside the page; open this address in a tab to read it)`
                )
            } catch (error) {
              reads.delete(frame)
              unread.push(`${frame.url || "iframe"} (${error.message})`)
            }
          })
        )
      }
      if (skipped) unread.push(`${skipped} more iframes`)

      const frames = [...reads.values()]
        .slice(1)
        .filter((read) => read?.tree?.length)
        .map((read) => {
          const { text, inputs, elements } = legacyFields(read)
          return {
            id: read.id,
            url: read.url,
            title: read.title,
            text: text.slice(0, FRAME_TEXT_CHARS),
            inputs,
            elements,
          }
        })
      const all = [...reads.values()].filter(Boolean)
      return {
        ...legacy,
        ...(frames.length ? { frames } : {}),
        ...(media
          ? {
              structure: {
                nodes: flatTree(main.tree),
                articles: articles.filter((article) => article.markdown),
                media: all.flatMap((read) => read.media ?? []),
                selection: all.find((read) => read.selection)?.selection ?? "",
                hidden: all.reduce((sum, read) => sum + (read.hidden ?? 0), 0),
                loading: Boolean(wc.isLoading?.()),
                unread,
              },
            }
          : {}),
      }
    } finally {
      page.close()
    }
  }

  /** 子 frame 在这个标签里的短名；换页后同一个 frame 名字不变，别的 frame 也不会用到它。 */
  function frameName(entry, frameId) {
    const seen = entry.frameRefs.get(frameId)
    if (seen?.name) return seen.name
    entry.frameSeq = (entry.frameSeq ?? 0) + 1
    entry.frameRefs.set(frameId, { name: `f${entry.frameSeq}`, next: 1 })
    return `f${entry.frameSeq}`
  }

  function findNode(tree, ref, prefix) {
    const wanted = prefix ? `${prefix}:${ref}` : ref
    const stack = [...tree]
    while (stack.length) {
      const node = stack.pop()
      if (node.ref === wanted) return node
      if (node.children) stack.push(...node.children)
    }
    return null
  }

  /**
   * 标签里打开的 PDF：用这个标签的登录状态取原文件，存进宿主给的私有目录（由宿主清理）。
   * 没再导航就用上次取到的那份。
   */
  async function fetchPdf(entry, url, dir) {
    if (!dir) return { error: "the original file was not requested" }
    const revision = entry.navigationRevision
    const got = entry.pdf
    if (got && got.revision === revision && fs.existsSync(got.path))
      return { path: got.path }
    if (!/^https?:/.test(url))
      return { error: "it was generated inside the page and has no address" }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PDF_TIMEOUT_MS)
    try {
      const response = await entry.view.webContents.session.fetch(url, {
        // 浏览器刚下载过，缓存里有就不再下
        cache: "force-cache",
        signal: controller.signal,
      })
      if (!response.ok)
        return { error: `the server answered HTTP ${response.status}` }
      const body = await readResponseBufferWithLimit(
        response,
        MAX_PDF_BYTES,
        controller
      )
      if (!body.ok) return { error: body.error }
      if (!body.buffer.subarray(0, 1024).includes("%PDF-"))
        return {
          error:
            "asking for it again returned something else (login expired, or it was made by submitting a form)",
        }
      const name = querystring
        .unescape(new URL(url).pathname.split("/").pop())
        .replace(/\.pdf$/i, "")
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .slice(0, 40)
      const file = path.join(
        dir,
        `${name || "page"}-${crypto.randomUUID().slice(0, 8)}.pdf`
      )
      await fs.promises.writeFile(file, body.buffer, {
        mode: 0o600,
        flag: "wx",
      })
      entry.pdf = { revision, path: file }
      return { path: file }
    } catch (error) {
      return {
        error: controller.signal.aborted
          ? `downloading it took over ${PDF_TIMEOUT_MS / 1000} seconds`
          : error.message,
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 给 Agent 操作的 tab 挂 CDP，记下页面弹出的 alert / confirm / prompt。
   * 原生对话框照常弹给用户；Page.enable 不等返回——新建的 webContents 还没有渲染进程，
   * 等它会卡住，而命令会在渲染进程起来后生效，赶得上加载期间的弹窗。
   */
  function watchDialogs(entry) {
    const wc = entry.view?.webContents
    if (!wc?.debugger || entry.dialogWatchWc === wc) return
    entry.dialogWatchWc = wc
    entry.pendingDialog = null
    try {
      if (!wc.debugger.isAttached()) wc.debugger.attach("1.3")
    } catch (err) {
      entry.dialogWatchWc = null
      console.warn(`[browser] 挂载弹窗监听失败 ${entry.tabId}: ${err.message}`)
      return
    }
    wc.debugger.on("message", (_event, method, params) => {
      if (entry.dialogWatchWc !== wc) return
      if (method === "Page.javascriptDialogOpening") {
        entry.pendingDialog = {
          type: params.type,
          message: params.message,
          ...(params.type === "prompt"
            ? { defaultPrompt: params.defaultPrompt || "" }
            : {}),
        }
        entry.onDialog?.(entry.pendingDialog)
      } else if (method === "Page.javascriptDialogClosed") {
        entry.pendingDialog = null
      }
    })
    wc.debugger.on("detach", () => {
      if (entry.dialogWatchWc !== wc) return
      entry.dialogWatchWc = null
      entry.pendingDialog = null
    })
    wc.debugger.sendCommand("Page.enable").catch((err) => {
      console.warn(`[browser] Page.enable 失败 ${entry.tabId}: ${err.message}`)
    })
  }

  /**
   * 页面弹窗会让触发它的脚本 / 加载一直挂着；弹窗先出现就立即把它返回给 Agent，
   * 被挂住的那次调用在 handle_dialog 之后自行结束。
   */
  async function raceDialog(entry, work) {
    let notify
    const opened = new Promise((resolve) => (notify = resolve))
    entry.onDialog = notify
    try {
      return await Promise.race([
        work,
        opened.then((dialog) => ({ ok: true, dialog })),
      ])
    } finally {
      if (entry.onDialog === notify) entry.onDialog = null
    }
  }

  /**
   * Agent 打开 / 跳转网页：到时还没加载完也算已打开，标 `loading` 返回，
   * 不当失败——否则 Agent 会把已经生效的动作再做一遍。
   */
  async function loadForAgent(entry, url, timeoutMs) {
    const ms = Math.min(
      Number(timeoutMs) || DEFAULT_EVAL_TIMEOUT_MS,
      MAX_FETCH_TIMEOUT_MS
    )
    let timer
    const slow = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ loading: true }), ms)
    })
    try {
      const loaded = await Promise.race([
        raceDialog(entry, loadPage(entry, url)),
        slow,
      ])
      return {
        ...(loaded?.dialog ? { dialog: loaded.dialog } : {}),
        ...(loaded?.loading ? { loading: true } : {}),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 连上网页并找到目标所在的 frame，做完断开；网页自己报的错当作结果交给 Agent。 */
  async function inTarget(entry, selector, work) {
    const { frameId, target } = resolveBrowserTarget(selector)
    const page = await connectPage(entry.view.webContents)
    try {
      let frame = page.main
      if (frameId) {
        frame = (await page.childFrames()).find(
          (item) => entry.frameRefs?.get(item.id)?.name === frameId
        )
        if (!frame)
          throw new PageError(`frame ${frameId} is gone; take a new snapshot`)
      }
      return await work(page, frame, target)
    } catch (error) {
      if (error instanceof PageError) return { ok: false, error: error.message }
      throw error
    } finally {
      page.close()
    }
  }

  /** 在目标 frame 里调用 browser-page.cjs 的一个动作。 */
  const actOn = (entry, selector, method, args, timeoutMs) =>
    withTimeout(
      inTarget(entry, selector, (page, frame, target) =>
        page.call(frame, method, [target, ...args], { act: true })
      ),
      timeoutMs,
      `browser ${method}`
    )

  /** 目标在标签画面里的位置（缩放后的像素）；先滚到看得见。 */
  async function revealTarget(entry, selector) {
    const wc = entry.view.webContents
    const found = await inTarget(
      entry,
      selector,
      async (page, frame, target) => {
        const box = await page.call(frame, "box", [target])
        for (let at = frame; at.parent; at = at.parent) {
          const { x, y } = await page.callOwner(at, "contentOrigin")
          box.x += x
          box.y += y
        }
        const view = await page.evaluate(
          page.main,
          "({ width: innerWidth, height: innerHeight })"
        )
        return { box, view: view.value }
      }
    )
    if (found.error) throw new Error(found.error)
    const { box, view } = found
    const zoom = wc.getZoomFactor?.() ?? 1
    const x = Math.max(0, box.x)
    const y = Math.max(0, box.y)
    const width = Math.min(view.width, box.x + box.width) - x
    const height = Math.min(view.height, box.y + box.height) - y
    if (width < 1 || height < 1) throw new Error("the element is not visible")
    await new Promise((resolve) => setTimeout(resolve, REVEAL_MS))
    return {
      x: Math.floor(x * zoom),
      y: Math.floor(y * zoom),
      width: Math.ceil(width * zoom),
      height: Math.ceil(height * zoom),
    }
  }

  /**
   * 往网页里发按键前调用：网页没处理的快捷键会传给应用菜单（Ctrl+W 关掉主窗口、Ctrl+R 重载）。
   * 返回的函数在发完后调用，等页面处理完再恢复；连着按时最后一个处理完才恢复。
   */
  function holdMenuShortcuts(wc) {
    menuHolds.set(wc, (menuHolds.get(wc) ?? 0) + 1)
    wc.setIgnoreMenuShortcuts?.(true)
    return async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      // 页面忙时按键会晚些才处理，等它回过话；按键引起跳转时可能不再回话，所以有上限
      const answered = Promise.resolve(wc.executeJavaScript("0"))
        .catch(() => {})
        .then(() => wait(100))
      await Promise.race([answered, wait(5_000)])
      const left = menuHolds.get(wc) - 1
      menuHolds.set(wc, left)
      if (left === 0 && !wc.isDestroyed?.()) wc.setIgnoreMenuShortcuts?.(false)
    }
  }

  /**
   * 按一个键。不能对网页自己的 CDP 会话发按键：<webview> 没有焦点时会落到 Berth 主界面。
   * 主文档用 sendInputEvent；跨域 iframe 它送不到，改连那个 iframe 自己的 CDP 会话。
   */
  async function pressKey(entry, selector, { text, ...key }) {
    const wc = entry.view.webContents
    return inTarget(entry, selector, async (page, frame, target) => {
      await page.call(frame, "focus", [target], { act: true })
      injectingInput.add(wc)
      const releaseMenu = holdMenuShortcuts(wc)
      try {
        if (frame.session) {
          const send = (params) =>
            page.send(
              "Input.dispatchKeyEvent",
              { ...key, ...params },
              frame.session
            )
          await send(text ? { type: "keyDown", text } : { type: "rawKeyDown" })
          await send({ type: "keyUp" })
        } else {
          for (const kind of ["down", "up"])
            for (const event of toInputEvents({
              ...key,
              text,
              type: "key",
              kind,
            }))
              wc.sendInputEvent(event)
        }
      } finally {
        const handled = releaseMenu()
        void handled.then(() => injectingInput.delete(wc))
        await Promise.race([
          handled,
          new Promise((resolve) => setTimeout(resolve, 1_000)),
        ])
      }
      return { ok: true }
    })
  }

  /** 直接把文件交给上传框（跨源 iframe 里也行），不弹系统文件框。 */
  const uploadFiles = (entry, selector, files) =>
    inTarget(entry, selector, async (page, frame, target) => {
      const { objectId } = await page.call(
        frame,
        "uploadTarget",
        [target, files.length],
        { byValue: false }
      )
      await page.send(
        "DOM.setFileInputFiles",
        { files, objectId },
        frame.session
      )
      return { ok: true, files: files.map((file) => path.basename(file)) }
    })

  async function handleAction(action, payload = {}, caller = "main") {
    if (disposed) throw new Error("BrowserManager has been disposed")
    const args = payload && typeof payload === "object" ? payload : {}
    const act = String(action || "").trim()
    if (!act) throw new Error("Browser action is required")
    // 标签 id 都带 `browser:` 前缀；Agent 常把它当成类型名省掉
    if (
      caller !== "main" &&
      typeof args.tabId === "string" &&
      !tabs.has(args.tabId) &&
      tabs.has(`browser:${args.tabId}`)
    )
      args.tabId = `browser:${args.tabId}`

    // 按 caller 强制执行最小权限边界
    if (caller === "cli" || caller === "plugin") {
      if (!CONTROL_ACTIONS.has(act))
        throw new Error(`Unsupported browser action for ${caller}: ${act}`)
      if (
        ["click", "fill", "press_key", "upload_file"].includes(act) &&
        !requireTab(args.tabId).visible
      ) {
        throw new Error(
          `Browser tab ${args.tabId} is not visible; ${act} only works on visible tabs`
        )
      }
      if (act === "open") {
        if (typeof args.tabId === "string" && args.tabId.trim())
          return handleAction("navigate", args, caller)
        const generatedId = `browser:agent-${Date.now()}-${nextAgentTabSeq++}`
        const opened = await openOrReuseTab({
          ...args,
          tabId: generatedId,
          visible: false,
          watchDialogs: true,
        })
        emitEvent("browser://open-tab", {
          tabId: opened.tabId,
          url: opened.url,
        })
        return opened
      }
      if (act === "close") {
        const res = await closeTab(requireTab(args.tabId).tabId)
        emitEvent("browser://closed", { tabId: res.closed })
        return res
      }
      const target =
        typeof args.tabId === "string" ? tabs.get(args.tabId) : null
      if (target?.pendingDialog && PAGE_SCRIPT_ACTIONS.has(act)) {
        const { type, message } = target.pendingDialog
        throw new Error(
          `Page is showing a ${type} dialog (${JSON.stringify(message)}); answer it with handle_dialog first`
        )
      }
    } else if (caller === "remote" && !REMOTE_ACTIONS.has(act)) {
      throw new Error(`Unsupported browser action for remote: ${act}`)
    }
    // 往本机写文件的位置只由宿主的控制面给出
    if (caller !== "cli") {
      delete args.path
      delete args.fileDir
    }

    // 网页还没接上时，除关闭与摆放外都等它接上
    const addressed = typeof args.tabId === "string" && tabs.get(args.tabId)
    if (addressed?.mounting && !UNMOUNTED_ACTIONS.has(act))
      await addressed.mounting

    // 追踪活跃自动化操作，期间 R11 豁免自动休眠
    const isAutomationOp =
      caller === "cli" ||
      caller === "plugin" ||
      act === "snapshot" ||
      act === "eval" ||
      act === "click" ||
      act === "fill" ||
      act === "upload_file"
    const trackedTab =
      isAutomationOp && typeof args.tabId === "string"
        ? tabs.get(args.tabId)
        : null
    if (trackedTab) trackedTab.activeAutomationOps += 1
    const usedTab =
      !PASSIVE_ACTIONS.has(act) && typeof args.tabId === "string"
        ? tabs.get(args.tabId)
        : null
    if (usedTab) usedTab.lastActiveAt = Date.now()
    if (usedTab && TYPING_ACTIONS.has(act)) usedTab.typed = true
    const paintedTab =
      trackedTab || (PAINTED_ACTIONS.has(act) && tabs.get(args.tabId))
    const releasePaint = paintedTab ? holdPaint(paintedTab) : null

    try {
      switch (act) {
        case "attach_guest": {
          const entry = tabs.get(args.tabId)
          const wc = webContents.fromId(args.webContentsId)
          if (!entry?.settleMount || !wc || !admittedGuests.has(wc))
            return { attached: false }
          attachGuest(entry, wc)
          return { attached: true }
        }
        case "selection_actions":
          selectionActions = (
            Array.isArray(args.actions) ? args.actions : []
          ).filter(
            (item) =>
              item?.key &&
              item.title &&
              typeof item.key === "string" &&
              typeof item.title === "string"
          )
          return { ok: true }
        case "list_guests":
          return {
            guests: Array.from(tabs.values())
              .filter((entry) => !entry.sleeping)
              .map(guestState),
          }
        case "open":
          return await openOrReuseTab(args)
        case "close": {
          const tabId = typeof args.tabId === "string" ? args.tabId.trim() : ""
          if (!tabId) throw new Error("tabId is required")
          const res = await closeTab(tabId)
          if (caller !== "main") emitEvent("browser://closed", { tabId })
          return res
        }
        case "list":
          return {
            tabs: Array.from(tabs.values()).map((t) => ({
              tabId: t.tabId,
              url: t.url,
              title: t.title,
              visible: t.visible,
              sleeping: t.sleeping,
              pinned: t.pinned,
              scrollX: t.scrollPosition.x,
              scrollY: t.scrollPosition.y,
              width: t.bounds.width,
              height: t.bounds.height,
            })),
          }
        case "sleep": {
          const entry = requireTab(args.tabId)
          return await sleepTab(entry, { reason: "manual" })
        }
        case "wake": {
          const entry = requireTab(args.tabId)
          return await wakeTab(entry, {
            width: args.width,
            height: args.height,
            visible: args.visible !== undefined ? Boolean(args.visible) : true,
          })
        }
        case "set_sleep_policy": {
          if (typeof args.enabled === "boolean")
            sleepPolicy.enabled = args.enabled
          if (
            typeof args.idleTimeoutMs === "number" &&
            Number.isFinite(args.idleTimeoutMs) &&
            args.idleTimeoutMs >= 0
          ) {
            sleepPolicy.idleTimeoutMs = Math.round(args.idleTimeoutMs)
          }
          if (Array.isArray(args.excludeHosts)) {
            sleepPolicy.excludeHosts = normalizeExcludeHosts(args.excludeHosts)
          }
          sleepPolicy.checkIntervalMs = computeCheckInterval(
            sleepPolicy.idleTimeoutMs,
            args.checkIntervalMs
          )
          restartSleepSweepTimer()
          return getSleepPolicySnapshot()
        }
        case "pin": {
          const entry = requireTab(args.tabId)
          entry.pinned =
            args.pinned !== undefined ? Boolean(args.pinned) : !entry.pinned
          return { tabId: entry.tabId, pinned: entry.pinned }
        }
        case "bounds": {
          const entry = requireTab(args.tabId)
          const seq = typeof args.seq === "number" ? args.seq : null
          if (seq !== null && seq < entry.lastSeq)
            return { visible: entry.visible, accepted: false }
          if (seq !== null) entry.lastSeq = seq
          if (typeof args.pinned === "boolean") entry.pinned = args.pinned
          const nextVisible =
            args.visible !== undefined ? Boolean(args.visible) : entry.visible
          const nextWidth =
            typeof args.width === "number"
              ? Math.max(0, Math.round(args.width))
              : entry.bounds.width
          const nextHeight =
            typeof args.height === "number"
              ? Math.max(0, Math.round(args.height))
              : entry.bounds.height
          // 切回已休眠 Tab（置可见且尺寸合法）时自动唤醒并还原 URL 与滚动位置
          if (
            entry.sleeping &&
            nextVisible &&
            nextWidth >= 4 &&
            nextHeight >= 4
          ) {
            await wakeTab(entry, {
              width: args.width,
              height: args.height,
              visible: true,
            })
            return { visible: entry.visible, accepted: true, woke: true }
          }
          applyPlacement(entry, {
            width: args.width,
            height: args.height,
            visible: nextVisible,
          })
          return { visible: entry.visible, accepted: true }
        }
        case "navigate": {
          const entry = requireTab(args.tabId)
          const url = assertSafeExternalUrl(args.url || "")
          entry.url = url
          entry.scrollPosition = { x: 0, y: 0 }
          entry.pendingScrollRestore = null
          if (entry.sleeping) {
            await wakeTab(entry, {
              visible: entry.visible,
              skipScrollRestore: true,
            })
            return { url }
          }
          if (caller !== "cli" && caller !== "plugin") {
            await loadPage(entry, url)
            return { url }
          }
          watchDialogs(entry)
          return { url, ...(await loadForAgent(entry, url, args.timeoutMs)) }
        }
        case "back":
        case "forward": {
          const entry = await ensureAwake(requireTab(args.tabId))
          navigateHistory(entry.view.webContents, act)
          emitNavState(entry)
          return { ok: true }
        }
        case "reload": {
          const entry = await ensureAwake(requireTab(args.tabId))
          entry.view.webContents.reload?.()
          return { ok: true }
        }
        case "stop": {
          const entry = requireTab(args.tabId)
          if (!entry.sleeping && entry.view) {
            entry.view.webContents.stop?.()
            emitNavState(entry)
          }
          return { ok: true }
        }
        case "nav_state": {
          const entry = requireTab(args.tabId)
          if (entry.sleeping || !entry.view) {
            return {
              canGoBack: false,
              canGoForward: false,
              isLoading: false,
              sleeping: true,
              url: entry.url,
              navigationRevision: entry.navigationRevision,
            }
          }
          return {
            ...getNavState(entry.view.webContents),
            url: entry.view.webContents.getURL?.() || entry.url,
            navigationRevision: entry.navigationRevision,
          }
        }
        case "devtools": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const wc = entry.view.webContents
          const mode = args.mode || "toggle"
          const isOpen = Boolean(wc.isDevToolsOpened?.())
          if (mode === "open" || (mode === "toggle" && !isOpen)) {
            if (!isOpen) wc.openDevTools?.({ mode: "detach" })
            return { open: true }
          }
          if (isOpen) wc.closeDevTools?.()
          return { open: false }
        }
        case "find": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const wc = entry.view.webContents
          const query = typeof args.query === "string" ? args.query : ""
          if (!query) wc.stopFindInPage?.("clearSelection")
          else
            wc.findInPage?.(query, {
              forward: args.forward !== false,
              matchCase: Boolean(args.matchCase),
              findNext: Boolean(args.findNext),
            })
          return { ok: true }
        }
        case "stop_find": {
          const entry = requireTab(args.tabId)
          if (!entry.sleeping && entry.view)
            entry.view.webContents.stopFindInPage?.("clearSelection")
          return { ok: true }
        }
        case "zoom": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const wc = entry.view.webContents
          const current = Math.round(
            (wc.getZoomFactor?.() ?? entry.zoomFactor ?? 1) * 100
          )
          let target = current
          if (typeof args.percent === "number") {
            target = Math.max(50, Math.min(200, Math.round(args.percent)))
            wc.setZoomFactor?.(target / 100)
            entry.zoomFactor = target / 100
          } else if (
            args.mode === "in" ||
            args.mode === "out" ||
            args.mode === "reset"
          ) {
            target = nextZoomPercent(current, args.mode)
            wc.setZoomFactor?.(target / 100)
            entry.zoomFactor = target / 100
          }
          return { percent: target }
        }
        case "theme_selection": {
          const color = sanitizeSelectionColor(args.color)
          activeSelectionColor = color
          const targetId =
            typeof args.tabId === "string" ? args.tabId.trim() : ""
          if (targetId && tabs.has(targetId))
            await applySelectionCss(tabs.get(targetId), color)
          else
            await Promise.all(
              Array.from(tabs.values()).map((entry) =>
                applySelectionCss(entry, color)
              )
            )
          return { ok: true }
        }
        case "eval": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const js = typeof args.js === "string" ? args.js.trim() : ""
          if (!js) throw new Error("js is required")
          return await withTimeout(
            entry.view.webContents.executeJavaScript(js, true),
            args.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS,
            "browser eval"
          )
        }
        case "console":
          return requireTab(args.tabId).consoleLogs.slice()
        case "snapshot": {
          const entry = await ensureAwake(requireTab(args.tabId))
          return await readPage(entry, args)
        }
        case "click":
        case "fill": {
          const entry = await ensureAwake(requireTab(args.tabId))
          if (!args.selector) throw new Error("selector is required")
          if (caller === "cli" || caller === "plugin") watchDialogs(entry)
          return await raceDialog(
            entry,
            actOn(
              entry,
              args.selector,
              act,
              act === "fill" ? [args.text] : [],
              args.timeoutMs ?? 5_000
            )
          )
        }
        case "press_key": {
          const key = parseKeyCombo(args.key)
          const entry = await ensureAwake(requireTab(args.tabId))
          watchDialogs(entry)
          return await raceDialog(
            entry,
            withTimeout(
              pressKey(entry, args.selector, key),
              args.timeoutMs ?? 5_000,
              "browser press_key"
            )
          )
        }
        case "scroll": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const delta = Number.isFinite(args.deltaY) ? args.deltaY : null
          return await actOn(
            entry,
            args.selector,
            act,
            [delta],
            args.timeoutMs ?? 5_000
          )
        }
        case "upload_file": {
          const entry = await ensureAwake(requireTab(args.tabId))
          if (!args.selector) throw new Error("selector is required")
          const files = await checkUploadFiles(args.paths)
          if (caller === "cli" || caller === "plugin") watchDialogs(entry)
          return await raceDialog(
            entry,
            withTimeout(
              uploadFiles(entry, args.selector, files),
              args.timeoutMs ?? 15_000,
              "browser upload_file"
            )
          )
        }
        case "handle_dialog": {
          const entry = requireTab(args.tabId)
          if (
            !entry.pendingDialog ||
            entry.dialogWatchWc !== entry.view?.webContents
          )
            throw new Error("No dialog is open on this tab")
          const dialog = entry.pendingDialog
          await entry.view.webContents.debugger.sendCommand(
            "Page.handleJavaScriptDialog",
            {
              accept: args.accept !== false,
              ...(typeof args.promptText === "string"
                ? { promptText: args.promptText }
                : {}),
            }
          )
          entry.pendingDialog = null
          return {
            ok: true,
            handled: dialog.type,
            accepted: args.accept !== false,
          }
        }
        case "screenshot": {
          let entry = tabs.get(args.tabId)
          if (!entry && args.tabId && args.url) {
            await openOrReuseTab({
              tabId: args.tabId,
              url: args.url,
              width: args.width ?? 960,
              height: args.height ?? 680,
              visible: false,
            })
            entry = tabs.get(args.tabId)
          }
          if (!entry) throw new Error(`Browser tab not found: ${args.tabId}`)
          await ensureAwake(entry, { visible: entry.visible })
          const quality = Math.max(
            35,
            Math.min(95, Math.round(args.quality ?? 72))
          )
          const image = await withTimeout(
            (async () => {
              const area = args.selector
                ? await revealTarget(entry, args.selector)
                : undefined
              return entry.view.webContents.capturePage(area)
            })(),
            args.timeoutMs ?? 8_000,
            "browser screenshot"
          )
          if (args.path) {
            if (image.isEmpty()) throw new Error("the page has no picture yet")
            await fs.promises.writeFile(args.path, image.toPNG(), {
              mode: 0o600,
              flag: "wx",
            })
            return {
              path: args.path,
              ...image.getSize(),
              url: entry.url,
              title: entry.title,
            }
          }
          return {
            dataUrl: `data:image/jpeg;base64,${image.toJPEG(quality).toString("base64")}`,
            ...frameSize(entry, image),
            url: entry.url,
            title: entry.title,
          }
        }
        case "mouse": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const wc = entry.view.webContents
          const x = Math.max(0, Math.round(args.x ?? 0)),
            y = Math.max(0, Math.round(args.y ?? 0))
          if (args.kind === "wheel") {
            wc.sendInputEvent?.({
              type: "mouseWheel",
              x,
              y,
              deltaX: Math.round(args.deltaX ?? 0),
              deltaY: Math.round(args.deltaY ?? 0),
            })
          } else {
            wc.sendInputEvent?.({ type: "mouseMove", x, y })
            wc.sendInputEvent?.({
              type: "mouseDown",
              x,
              y,
              button: "left",
              clickCount: 1,
            })
            wc.sendInputEvent?.({
              type: "mouseUp",
              x,
              y,
              button: "left",
              clickCount: 1,
            })
          }
          return { ok: true }
        }
        case "input": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const wc = entry.view.webContents
          if (typeof args.text === "string" && args.text.length > 0)
            await wc.insertText?.(args.text)
          if (typeof args.key === "string" && args.key.length > 0) {
            const releaseMenu = holdMenuShortcuts(wc)
            injectingInput.add(wc)
            wc.sendInputEvent?.({ type: "keyDown", keyCode: args.key })
            wc.sendInputEvent?.({ type: "keyUp", keyCode: args.key })
            injectingInput.delete(wc)
            void releaseMenu()
          }
          return { ok: true }
        }
        case "streamControl": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const wc = entry.view.webContents
          const control = args.control ?? {}
          if (control.type === "resize") resizeForViewer(entry, control)
          else if (control.type === "refresh") {
            const pipeline = tabPipelines.get(entry.tabId)
            if (pipeline) pipeline.lastFrameBuf = null
            await pipeline?.captureAndPush()
          } else if (control.type === "insertText")
            await wc.insertText?.(String(control.text ?? ""))
          else if (control.type === "mouse" || control.type === "key") {
            const releaseMenu =
              control.type === "key" ? holdMenuShortcuts(wc) : null
            injectingInput.add(wc)
            for (const event of toInputEvents(control)) wc.sendInputEvent(event)
            injectingInput.delete(wc)
            void releaseMenu?.()
          } else throw new Error(`Unsupported stream control: ${control.type}`)
          return { ok: true }
        }
        case "fetch_rendered":
          return await fetchRendered(args)
        default:
          throw new Error(`Unsupported browser action: ${act}`)
      }
    } finally {
      releasePaint?.()
      if (usedTab) usedTab.lastActiveAt = Date.now()
      if (trackedTab && trackedTab.activeAutomationOps > 0)
        trackedTab.activeAutomationOps -= 1
    }
  }

  /** 本机没在看这个网页时，按远程那边的面板大小排版；正在看就不动它。 */
  const resizeForViewer = (entry, { width, height }) => {
    if (entry.visible || !(width >= 4) || !(height >= 4)) return
    applyPlacement(entry, { width, height, visible: false })
    syncGuest(entry)
  }

  /** 根据订阅者集合动态同步该 tabId 共享管线的采样间隔与画质。 */
  const syncPipelineParams = (pipeline) => {
    let maxFps = 1
    let maxQuality = 35
    for (const sub of pipeline.subscribers.values()) {
      if (sub.fps > maxFps) maxFps = sub.fps
      if (sub.quality > maxQuality) maxQuality = sub.quality
    }
    pipeline.quality = maxQuality
    const nextIntervalMs = Math.max(50, Math.round(1000 / maxFps))
    if (pipeline.intervalMs !== nextIntervalMs || !pipeline.timer) {
      if (pipeline.timer) {
        clearInterval(pipeline.timer)
        pipeline.timer = null
      }
      pipeline.intervalMs = nextIntervalMs
      pipeline.timer = setInterval(() => {
        void pipeline.captureAndPush()
      }, nextIntervalMs)
      pipeline.timer.unref?.()
    }
  }

  /** 判断订阅者当前是否处于 WS 发送背压状态。 */
  const isSubscriberBackpressured = (sub) => {
    if (typeof sub.isBackpressured !== "function") return false
    try {
      return Boolean(sub.isBackpressured(DEFAULT_STREAM_BACKPRESSURE_BYTES))
    } catch {
      return false
    }
  }

  /** 获取或创建按 tabId 共享的抓帧管线。 */
  const getOrCreateTabPipeline = (tabId) => {
    const existing = tabPipelines.get(tabId)
    if (existing) return existing

    const pipeline = {
      tabId,
      subscribers: new Map(),
      intervalMs: 0,
      quality: 75,
      timer: null,
      inFlight: false,
      stopped: false,
      lastFrameBuf: null,
      lastFrameBase64: null,
      lastFrameSize: null,
      stop: () => {
        pipeline.stopped = true
        if (pipeline.timer) {
          clearInterval(pipeline.timer)
          pipeline.timer = null
        }
      },
      captureAndPush: async () => {
        if (
          pipeline.stopped ||
          disposed ||
          pipeline.inFlight ||
          pipeline.subscribers.size === 0
        ) {
          return
        }
        const current = tabs.get(tabId)
        if (!current || !current.view) {
          const ids = Array.from(pipeline.subscribers.keys())
          for (const sid of ids) await stopStream(sid)
          return
        }

        // 所有订阅者均处于背压状态时直接跳帧，避免无意义的截屏与编码开销
        let hasReadySubscriber = false
        for (const sub of pipeline.subscribers.values()) {
          if (!isSubscriberBackpressured(sub)) {
            hasReadySubscriber = true
            break
          }
        }
        if (!hasReadySubscriber) return

        pipeline.inFlight = true
        try {
          const image = await current.view.webContents.capturePage()
          if (pipeline.stopped || disposed || pipeline.subscribers.size === 0) {
            return
          }
          const rawJpeg = image.toJPEG(pipeline.quality)
          const jpegBuf = Buffer.isBuffer(rawJpeg)
            ? rawJpeg
            : Buffer.from(rawJpeg)
          // 使用 Buffer.equals 按字节比对，画面未变时避免整帧 base64 编码与字符串比对
          const unchanged =
            pipeline.lastFrameBuf !== null &&
            pipeline.lastFrameBuf.equals(jpegBuf)

          const targets = []
          for (const sub of pipeline.subscribers.values()) {
            if (isSubscriberBackpressured(sub)) continue
            if (!unchanged || sub.forceAllFrames || !sub.hasReceivedFrame) {
              targets.push(sub)
            }
          }

          if (!unchanged) {
            pipeline.lastFrameBuf = jpegBuf
            pipeline.lastFrameBase64 = null
            pipeline.lastFrameSize = frameSize(current, image)
          }
          if (targets.length === 0) return

          // 仅在画面变化且至少存在一个未背压接收方时才编码 base64，多路订阅共享同一份字符串
          if (pipeline.lastFrameBase64 === null) {
            pipeline.lastFrameBase64 = jpegBuf.toString("base64")
          }
          const base64 = pipeline.lastFrameBase64

          for (const sub of targets) {
            sub.seq += 1
            sub.hasReceivedFrame = true
            try {
              sub.sendFrame(
                {
                  tabId,
                  mime: "image/jpeg",
                  data: base64,
                  ...pipeline.lastFrameSize,
                  url: current.url,
                  title: current.title,
                  seq: sub.seq,
                },
                false
              )
            } catch {}
          }
        } catch {
        } finally {
          pipeline.inFlight = false
        }
      },
    }

    tabPipelines.set(tabId, pipeline)
    return pipeline
  }

  async function startStream(streamId, params = {}, sendFrame, options = {}) {
    if (disposed) throw new Error("BrowserManager has been disposed")
    if (!streamId) throw new Error("streamId is required")
    if (typeof sendFrame !== "function")
      throw new Error("sendFrame callback is required")
    if (streams.has(streamId)) await stopStream(streamId)

    const tabId = typeof params.tabId === "string" ? params.tabId.trim() : ""
    if (!tabId) throw new Error("tabId is required for browser stream")
    if (!tabs.has(tabId) && params.url) {
      await openOrReuseTab({
        tabId,
        url: params.url,
        width: params.width ?? 960,
        height: params.height ?? 680,
        visible: false,
      })
    }
    const entry = await ensureAwake(requireTab(tabId), { visible: false })
    resizeForViewer(entry, params)
    const fps = Math.max(1, Math.min(15, Number(params.fps) || 6))
    const quality = Math.max(35, Math.min(95, Math.round(params.quality ?? 75)))
    const forceAllFrames = Boolean(params.forceAllFrames)
    const isBackpressured =
      typeof options?.isBackpressured === "function"
        ? options.isBackpressured
        : typeof params.isBackpressured === "function"
          ? params.isBackpressured
          : null

    const subscriber = {
      streamId,
      tabId: entry.tabId,
      fps,
      quality,
      forceAllFrames,
      isBackpressured,
      sendFrame,
      seq: 0,
      hasReceivedFrame: false,
    }

    const pipeline = getOrCreateTabPipeline(entry.tabId)
    pipeline.subscribers.set(streamId, subscriber)
    streams.set(streamId, subscriber)
    syncGuest(entry)
    syncPipelineParams(pipeline)

    // 已有缓存帧时直接向新订阅者回放首帧，避免重复 capturePage()
    if (pipeline.lastFrameBuf !== null) {
      if (!isSubscriberBackpressured(subscriber)) {
        if (pipeline.lastFrameBase64 === null) {
          pipeline.lastFrameBase64 = pipeline.lastFrameBuf.toString("base64")
        }
        subscriber.seq += 1
        subscriber.hasReceivedFrame = true
        try {
          subscriber.sendFrame(
            {
              tabId: entry.tabId,
              mime: "image/jpeg",
              data: pipeline.lastFrameBase64,
              ...pipeline.lastFrameSize,
              url: entry.url,
              title: entry.title,
              seq: subscriber.seq,
            },
            false
          )
        } catch {}
      }
    } else {
      await pipeline.captureAndPush()
    }
  }

  async function stopStream(streamId) {
    const subscriber = streams.get(streamId)
    if (!subscriber) return
    streams.delete(streamId)
    const entry = tabs.get(subscriber.tabId)
    if (entry) syncGuest(entry)
    const pipeline = tabPipelines.get(subscriber.tabId)
    if (pipeline) {
      pipeline.subscribers.delete(streamId)
      if (pipeline.subscribers.size === 0) {
        pipeline.stop()
        tabPipelines.delete(subscriber.tabId)
      } else {
        syncPipelineParams(pipeline)
      }
    }
    try {
      subscriber.sendFrame({ tabId: subscriber.tabId, stopped: true }, true)
    } catch {}
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (sleepSweepTimer !== null) {
      clearInterval(sleepSweepTimer)
      sleepSweepTimer = null
    }
    for (const pipeline of tabPipelines.values()) pipeline.stop()
    tabPipelines.clear()
    streams.clear()
    for (const entry of tabs.values()) unmountGuest(entry)
    tabs.clear()
    webContentsToTab.clear()
    browserSession?.removeListener?.("will-download", onWillDownload)
  }

  /** 按在网页里、网页没处理的快捷键，交给它的标签；不是标签里的网页时返回 false。 */
  function sendShortcut(wc, shortcut) {
    const tabId = wc && webContentsToTab.get(wc.id)
    if (!tabId) return false
    emitEvent("browser://shortcut", { tabId, shortcut })
    return true
  }

  return {
    isAvailable: () => !disposed,
    handleAction,
    sendShortcut,
    startStream,
    stopStream,
    tabIdOf: (webContentsId) => webContentsToTab.get(webContentsId) ?? null,
    /** 网页拿到了摄像头或麦克风。 */
    markMediaCapture: (id) => {
      const entry = tabs.get(webContentsToTab.get(id))
      if (entry) entry.usingMedia = true
    },
    webContentsIdOf: (tabId) => tabs.get(tabId)?.view?.webContents?.id ?? null,
    isInjectingInput: (wc) => injectingInput.has(wc),
    isUrlAllowed,
    attachPopup: (wc) => installContextMenu(wc, () => {}),
    dispose,
  }
}

module.exports = {
  DEFAULT_PARTITION,
  DEFAULT_AUTO_SLEEP_MS,
  DEFAULT_DIRTY_EXEMPTION_INITIAL_BACKOFF_MS,
  DEFAULT_DIRTY_EXEMPTION_MAX_BACKOFF_MS,
  DEFAULT_STREAM_BACKPRESSURE_BYTES,
  CONTROL_ACTIONS,
  REMOTE_ACTIONS,
  normalizeBrowserUrl,
  parseKeyCombo,
  checkUploadFiles,
  isHostExcluded,
  readResponseBufferWithLimit,
  createBrowserManager,
}
