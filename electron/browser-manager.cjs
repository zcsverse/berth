"use strict"

const fs = require("node:fs")
const path = require("node:path")
const {
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_IMAGE_TIMEOUT_MS,
  isBlockedPrivateHost,
  validateImageFetchUrl,
  decodeDataImageUrl,
  fetchImageWithSession,
  buildExtractArticleScript,
} = require("./article-extractor.cjs")

const DEFAULT_PARTITION = "persist:berth-browser"
const DEFAULT_URL = "https://www.google.com"
const DEFAULT_EVAL_TIMEOUT_MS = 10_000
const MAX_FETCH_TIMEOUT_MS = 30_000
const MAX_CONSOLE_LOGS = 100
const ZOOM_STEPS = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200]
const DEFAULT_AUTO_SLEEP_MS = 10 * 60 * 1000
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

// R11 轻量只读脏表单检测：发现任何未保存输入或异常时返回 dirty=true，保守跳过自动休眠
const DIRTY_FORM_CHECK_SCRIPT = `(() => {
  try {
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
  "extract_article",
  "fetch_image",
  "console",
  "click",
  "fill",
  "upload_file",
  "handle_dialog",
  "fetch_rendered",
  "close",
])

// 页面弹着原生对话框时，在页面里执行的脚本全部卡住，这些动作要先 handle_dialog
const PAGE_SCRIPT_ACTIONS = new Set([
  "snapshot",
  "extract_article",
  "click",
  "fill",
  "upload_file",
])

// 一次 upload_file 读进内存再交给页面的总字节上限
// ponytail: 文件内容经 executeJavaScript 字符串传入，大文件改走 CDP DOM.setFileInputFiles（跨域 iframe 需另挂子 target）
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const UPLOAD_MIME = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

// 远程 Web 客户端额外允许投屏交互，但仍禁止 eval / bounds / devtools
const REMOTE_ACTIONS = new Set([
  ...CONTROL_ACTIONS,
  "nav_state",
  "screenshot",
  "mouse",
  "input",
])

// 提取页面正文、链接、输入控件与 @eN 可交互引用的快照脚本
const SNAPSHOT_SCRIPT = `(() => {
  const title = document.title || "", url = location.href;
  const root = document.querySelector("article, main, [role='main']") || document.body;
  const text = ((root && root.innerText) || "").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, 24000);
  const links = Array.from(document.querySelectorAll("a[href]")).slice(0, 60)
    .map((a) => ({ text: (a.innerText || a.getAttribute("aria-label") || "").trim().slice(0, 120), href: a.href }))
    .filter((l) => l.href.startsWith("http") && l.text);
  const inputs = Array.from(document.querySelectorAll("input, textarea, select")).slice(0, 30)
    .map((el) => ({
      tag: el.tagName.toLowerCase(), type: el.getAttribute("type") || "",
      name: el.getAttribute("name") || "", placeholder: el.getAttribute("placeholder") || "",
      ariaLabel: el.getAttribute("aria-label") || "",
    }));
  for (const prev of document.querySelectorAll("[data-berth-ref]")) prev.removeAttribute("data-berth-ref");
  const sel = "a[href],button,input:not([type='hidden']),textarea,select,[role='button'],[role='link'],[role='tab'],[role='checkbox'],[role='menuitem'],[contenteditable='true']";
  const elements = [];
  const pendingRefs = [];
  let seq = 1;
  // 第一步：只读遍历收集可见元素与几何/样式信息，避免读写交错触发强制回流
  for (const el of document.querySelectorAll(sel)) {
    if (elements.length >= 80) break;
    const st = window.getComputedStyle(el), r = el.getBoundingClientRect();
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0" || (r.width === 0 && r.height === 0)) continue;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "button" ? "button" : tag);
    const label = (el.getAttribute("aria-label") || el.innerText || el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("name") || "").replace(/\\s+/g, " ").trim().slice(0, 100);
    const href = tag === "a" && el.href && el.href.startsWith("http") ? el.href : "";
    if (!label && !href && tag !== "input" && tag !== "textarea" && tag !== "select") continue;
    const refId = "e" + seq++;
    pendingRefs.push([el, refId]);
    const item = { ref: refId, role };
    if (label) item.text = label;
    if (href) item.href = href;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") item.disabled = true;
    elements.push(item);
  }
  // 第二步：循环结束后统一批量写入 data-berth-ref，消除 Layout Thrashing
  for (const [el, refId] of pendingRefs) el.setAttribute("data-berth-ref", refId);
  // visible 只用于丢弃 display:none 的 iframe（其 innerText 仍会吐出隐藏文本）
  return { url, title, text, links, inputs, elements, visible: innerWidth > 0 && innerHeight > 0 };
})()`

// 子 frame 最多收几个、每个保留多少正文；广告 iframe 多的页面可能挤掉业务 frame
// ponytail: 按出现顺序截断，真遇到被挤掉再按可交互元素数排序
const MAX_SNAPSHOT_FRAMES = 8
const FRAME_TEXT_CHARS = 8_000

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

/**
 * 解析 click / fill 的目标：@e12 / ref=e12 指主文档，@f2:e5 指快照里第 2 个子 frame；
 * 其余按 CSS 选择器在主文档查找。
 */
function resolveBrowserTarget(selector) {
  const trimmed = String(selector || "").trim()
  const m = /^(?:@|ref=)(?:(f\d+):)?(e\d+)$/.exec(trimmed)
  return m
    ? { frameId: m[1] ?? null, selector: `[data-berth-ref="${m[2]}"]` }
    : { frameId: null, selector: trimmed }
}

function buildClickScript(selector) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, error: "element not found" };
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return { ok: false, error: "element is disabled" };
    el.scrollIntoView({ block: "center" }); el.click();
    return { ok: true, tag: el.tagName, text: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 120) };
  })()`
}

/**
 * 填值走原型链上的 value setter：React 在元素实例上挂了记录旧值的 setter，
 * 直接 el.value = x 会让它以为值没变，input 事件被吞、提交时仍是旧值。
 * 最后 blur 一次，让依赖失焦校验 / 同步隐藏域的表单库（EasyUI、Layui）跟上。
 */
function buildFillScript(selector, text) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, error: "element not found" };
    if (el.disabled) return { ok: false, error: "element is disabled" };
    const text = ${JSON.stringify(String(text ?? ""))};
    el.scrollIntoView({ block: "center" }); el.focus();
    if (el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    } else if ("value" in el) {
      let proto = Object.getPrototypeOf(el), desc;
      while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, "value"))) proto = Object.getPrototypeOf(proto);
      if (desc && desc.set) desc.set.call(el, text); else el.value = text;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    el.blur();
    return { ok: true };
  })()`
}

/** 读出要上传的本地文件；只收绝对路径的普通文件，总大小受 MAX_UPLOAD_BYTES 限制。 */
async function readUploadFiles(paths) {
  const list = Array.isArray(paths) ? paths : [paths]
  if (!list.length || list.some((p) => typeof p !== "string" || !p.trim()))
    throw new Error("paths is required")
  const files = []
  let total = 0
  for (const raw of list) {
    const file = raw.trim()
    if (!path.isAbsolute(file))
      throw new Error(`path must be absolute: ${file}`)
    const stat = await fs.promises.stat(file)
    if (!stat.isFile()) throw new Error(`not a regular file: ${file}`)
    total += stat.size
    if (total > MAX_UPLOAD_BYTES)
      throw new Error(`upload exceeds ${MAX_UPLOAD_BYTES} bytes`)
    const name = path.basename(file)
    const ext = path.extname(name).slice(1).toLowerCase()
    files.push({
      name,
      type: UPLOAD_MIME[ext] || "",
      data: (await fs.promises.readFile(file)).toString("base64"),
    })
  }
  return files
}

/** 用 DataTransfer 把文件放进 <input type=file>，跨域 iframe 里也能用，不弹系统文件框。 */
function buildUploadScript(selector, files) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, error: "element not found" };
    if (el.tagName !== "INPUT" || el.type !== "file") return { ok: false, error: "element is not a file input" };
    if (el.disabled) return { ok: false, error: "element is disabled" };
    const files = ${JSON.stringify(files)};
    if (files.length > 1 && !el.multiple) return { ok: false, error: "input accepts a single file" };
    const dt = new DataTransfer();
    for (const f of files) {
      const bin = atob(f.data), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: f.type }));
    }
    el.files = dt.files;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, files: files.map((f) => f.name) };
  })()`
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

function destroyView(win, view) {
  if (!view) return
  try {
    if (win && !win.isDestroyed?.()) win.contentView?.removeChildView?.(view)
  } catch {}
  try {
    const wc = view?.webContents
    if (wc && !wc.isDestroyed?.()) {
      if (wc.isDevToolsOpened?.()) wc.closeDevTools?.()
      if (typeof wc.close === "function") wc.close()
      else wc.destroy?.()
    }
  } catch {}
}

/**
 * 创建内置浏览器管理器（基于 Electron 官方 WebContentsView）。
 * 严格实现 electron/contracts.d.ts 中的 BrowserManagerApi。
 */
function createBrowserManager({
  mainWindow,
  sendBrowserEvent,
  electron: injectedElectron,
  partition = DEFAULT_PARTITION,
  blockedOrigins = [],
  hostBaseUrl = "",
  sleepPolicy: initialSleepPolicy = {},
  dirtyExemptionInitialBackoffMs = DEFAULT_DIRTY_EXEMPTION_INITIAL_BACKOFF_MS,
  dirtyExemptionMaxBackoffMs = DEFAULT_DIRTY_EXEMPTION_MAX_BACKOFF_MS,
} = {}) {
  const { WebContentsView, session } = injectedElectron || require("electron")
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
  let sleepSweepTimer = null
  let sweeping = false

  const tabs = new Map()
  const webContentsToTab = new Map()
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

  // 严格安全隔离：独立 partition、零 preload、禁止 nodeIntegration、强制沙箱与上下文隔离
  const createIsolatedView = () =>
    new WebContentsView({
      webPreferences: {
        partition,
        preload: undefined,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
      },
    })

  const requireTab = (tabId) => {
    if (!tabId || typeof tabId !== "string" || !tabId.trim())
      throw new Error("tabId is required")
    const entry = tabs.get(tabId)
    if (!entry) throw new Error(`Browser tab not found: ${tabId}`)
    return entry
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

  const applyBoundsAndVisibility = (
    entry,
    { x, y, width, height, visible }
  ) => {
    const win = getWindow()
    if (
      typeof x === "number" &&
      typeof y === "number" &&
      typeof width === "number" &&
      typeof height === "number"
    ) {
      entry.bounds = {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(0, Math.round(width)),
        height: Math.max(0, Math.round(height)),
      }
      entry.view?.setBounds?.(entry.bounds)
    }
    const nextVisible = Boolean(
      visible && entry.bounds.width >= 4 && entry.bounds.height >= 4
    )
    if (!entry.view) {
      entry.visible = false
      return
    }
    entry.visible = nextVisible
    entry.view.setVisible?.(nextVisible)
    // FR-010 背景降频：非活跃 Tab 自动开启后台降频，切回活跃 Tab 时立即恢复
    entry.view.webContents?.setBackgroundThrottling?.(!nextVisible)
    if (nextVisible) {
      entry.lastActiveAt = Date.now()
      entry.hiddenAt = null
      resetDirtyExemptionBackoff(entry)
      // 显示时通过 addChildView 将该视图提到 Z-order 顶部
      if (win?.contentView?.addChildView)
        win.contentView.addChildView(entry.view)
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

  const attachViewToEntry = (entry, win) => {
    const view = createIsolatedView()
    const wc = view.webContents
    entry.view = view
    entry.selectionCssKey = null
    if (wc?.id !== undefined) webContentsToTab.set(wc.id, entry.tabId)

    // 拦截弹窗：合法外链通知前端开新 Tab，绝不弹出原生新窗口
    wc.setWindowOpenHandler?.(({ url: targetUrl }) => {
      if (isUrlAllowed(targetUrl))
        emitEvent("browser://open-tab", { url: targetUrl })
      return { action: "deny" }
    })

    // 导航与重定向防自嵌套拦截
    const guardNav = (event, targetUrl) => {
      if (!isUrlAllowed(targetUrl)) event.preventDefault?.()
    }
    wc.on?.("will-navigate", guardNav)
    wc.on?.("will-redirect", guardNav)

    const onNavigated = (_event, nextUrl) => {
      if (typeof nextUrl === "string" && nextUrl) entry.url = nextUrl
      entry.navigationRevision += 1
      resetDirtyExemptionBackoff(entry)
      emitEvent("browser://navigated", { tabId: entry.tabId, url: entry.url })
      emitNavState(entry)
    }
    wc.on?.("did-navigate", onNavigated)
    wc.on?.("did-navigate-in-page", onNavigated)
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

    win.contentView?.addChildView?.(view)
    return view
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
    // 2. 正在播放媒体
    const wc = entry.view.webContents
    if (!wc || wc.isDestroyed?.()) return "view-destroyed"
    if (wc.isCurrentlyAudible?.()) return "audible"
    // 5. 未保存表单/脏输入只读检测（无法可靠判断时保守跳过销毁）
    if (typeof wc.executeJavaScript !== "function")
      return "dirty-form-uncertain"
    try {
      const result = await withTimeout(
        wc.executeJavaScript(DIRTY_FORM_CHECK_SCRIPT, true),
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
      entry.view.webContents?.isCurrentlyAudible?.()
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
        if (wc.id !== undefined) webContentsToTab.delete(wc.id)
      }
      destroyView(getWindow(), entry.view)
      entry.view = null
      entry.selectionCssKey = null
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
    if (!entry.sleeping && entry.view) {
      if (opts.x !== undefined || opts.visible !== undefined) {
        applyBoundsAndVisibility(entry, {
          x: opts.x,
          y: opts.y,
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
    const win = getWindow()
    if (!win) throw new Error("Main window is not available")
    entry.transitioning = true
    try {
      const view = attachViewToEntry(entry, win)
      const wc = view.webContents
      if (entry.zoomFactor !== 1) wc.setZoomFactor?.(entry.zoomFactor)
      if (
        !opts.skipScrollRestore &&
        (entry.scrollPosition.x > 0 || entry.scrollPosition.y > 0)
      ) {
        entry.pendingScrollRestore = { ...entry.scrollPosition }
      }
      entry.sleeping = false
      entry.sleptAt = null
      entry.lastActiveAt = Date.now()
      resetDirtyExemptionBackoff(entry)
      const targetVisible =
        opts.visible !== undefined ? Boolean(opts.visible) : true
      applyBoundsAndVisibility(entry, {
        x: opts.x ?? entry.bounds.x,
        y: opts.y ?? entry.bounds.y,
        width: opts.width ?? entry.bounds.width,
        height: opts.height ?? entry.bounds.height,
        visible: targetVisible,
      })
      if (!opts.skipLoadUrl) {
        await wc.loadURL(entry.url)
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
      entry.transitioning = false
    }
  }

  const ensureAwake = async (entry, opts = {}) => {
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
        const idleSince = entry.hiddenAt ?? entry.lastActiveAt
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
    const x = Number.isFinite(args.x) ? Math.round(args.x) : 0
    const y = Number.isFinite(args.y) ? Math.round(args.y) : 0
    const visible = args.visible !== undefined ? Boolean(args.visible) : true
    const seq = typeof args.seq === "number" ? args.seq : null

    const existing = tabs.get(tabId)
    if (existing) {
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
            x,
            y,
            width,
            height,
            visible,
            skipScrollRestore: urlChanged,
          })
        } else if (seq === null || seq >= existing.lastSeq) {
          if (seq !== null) existing.lastSeq = seq
          applyBoundsAndVisibility(existing, {
            x,
            y,
            width,
            height,
            visible: false,
          })
        }
        return { tabId, url: existing.url, reused: true }
      }
      if (urlChanged) await existing.view.webContents.loadURL(url)
      if (seq === null || seq >= existing.lastSeq) {
        if (seq !== null) existing.lastSeq = seq
        applyBoundsAndVisibility(existing, { x, y, width, height, visible })
      }
      return { tabId, url: existing.url, reused: true }
    }

    const win = getWindow()
    if (!win) throw new Error("Main window is not available")

    const now = Date.now()
    const entry = {
      tabId,
      view: null,
      url,
      title: "",
      bounds: { x, y, width, height },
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
      transitioning: false,
      dirtyExemptionUntil: 0,
      dirtyExemptionBackoffMs: 0,
    }
    tabs.set(tabId, entry)
    const view = attachViewToEntry(entry, win)
    applyBoundsAndVisibility(entry, { x, y, width, height, visible })
    if (!args.watchDialogs) {
      await view.webContents.loadURL(url)
      return { tabId, url, reused: false }
    }
    watchDialogs(entry)
    const loaded = await raceDialog(entry, view.webContents.loadURL(url))
    return {
      tabId,
      url,
      reused: false,
      ...(loaded?.dialog ? { dialog: loaded.dialog } : {}),
    }
  }

  const closeTab = async (tabId) => {
    const entry = tabs.get(tabId)
    for (const [streamId, stream] of streams.entries()) {
      if (stream.tabId === tabId) await stopStream(streamId)
    }
    if (entry) {
      if (entry.view?.webContents?.id !== undefined)
        webContentsToTab.delete(entry.view.webContents.id)
      destroyView(getWindow(), entry.view)
      tabs.delete(tabId)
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
      const { visible: _visible, ...snap } = await withTimeout(
        wc.executeJavaScript(SNAPSHOT_SCRIPT, true),
        5_000,
        "fetch_rendered snapshot"
      )
      return snap
    } finally {
      destroyView(null, view)
    }
  }

  /**
   * 主文档快照外，再对每个可见子 frame 跑同一脚本，ref 加 frame 前缀（f1:e3）。
   * frame 对象按本次快照记在 entry 上，click / fill 凭前缀找回；下次快照整体替换。
   */
  async function snapshotTab(entry, timeoutMs) {
    const wc = entry.view.webContents
    const { visible: _mainVisible, ...main } = await withTimeout(
      wc.executeJavaScript(SNAPSHOT_SCRIPT, true),
      timeoutMs,
      "browser snapshot"
    )
    const children = (wc.mainFrame?.framesInSubtree ?? []).filter(
      (frame) => frame !== wc.mainFrame && !frame.detached
    )
    const results = await Promise.allSettled(
      children.map((frame) =>
        withTimeout(
          frame.executeJavaScript(SNAPSHOT_SCRIPT, true),
          timeoutMs,
          "browser snapshot frame"
        )
      )
    )
    entry.snapshotFrames = new Map()
    const frames = []
    results.forEach((result, index) => {
      const snap = result.status === "fulfilled" ? result.value : null
      if (!snap?.visible || frames.length >= MAX_SNAPSHOT_FRAMES) return
      if (!snap.elements?.length && !snap.text) return
      const id = `f${frames.length + 1}`
      entry.snapshotFrames.set(id, children[index])
      frames.push({
        id,
        url: snap.url,
        title: snap.title,
        text: String(snap.text || "").slice(0, FRAME_TEXT_CHARS),
        inputs: snap.inputs,
        elements: (snap.elements || []).map((el) => ({
          ...el,
          ref: `${id}:${el.ref}`,
        })),
      })
    })
    return frames.length ? { ...main, frames } : main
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

  /** 在主文档或快照记下的子 frame 里执行脚本；frame 已被导航替换时让 Agent 重新快照。 */
  function runInTarget(entry, frameId, script, timeoutMs, label) {
    if (!frameId)
      return withTimeout(
        entry.view.webContents.executeJavaScript(script, true),
        timeoutMs,
        label
      )
    const frame = entry.snapshotFrames?.get(frameId)
    if (!frame || frame.detached)
      throw new Error(`frame ${frameId} is gone; take a new snapshot`)
    return withTimeout(frame.executeJavaScript(script, true), timeoutMs, label)
  }

  async function handleAction(action, payload = {}, caller = "main") {
    if (disposed) throw new Error("BrowserManager has been disposed")
    const args = payload && typeof payload === "object" ? payload : {}
    const act = String(action || "").trim()
    if (!act) throw new Error("Browser action is required")

    // 按 caller 强制执行最小权限边界
    if (caller === "cli" || caller === "plugin") {
      if (!CONTROL_ACTIONS.has(act))
        throw new Error(`Unsupported browser action for ${caller}: ${act}`)
      if (
        (act === "click" || act === "fill" || act === "upload_file") &&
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

    // 追踪活跃自动化操作，期间 R11 豁免自动休眠
    const isAutomationOp =
      caller === "cli" ||
      caller === "plugin" ||
      act === "snapshot" ||
      act === "extract_article" ||
      act === "eval" ||
      act === "click" ||
      act === "fill" ||
      act === "upload_file"
    const trackedTab =
      isAutomationOp && typeof args.tabId === "string"
        ? tabs.get(args.tabId)
        : null
    if (trackedTab) trackedTab.activeAutomationOps += 1

    try {
      switch (act) {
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
            x: args.x,
            y: args.y,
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
              x: args.x,
              y: args.y,
              width: args.width,
              height: args.height,
              visible: true,
            })
            return { visible: entry.visible, accepted: true, woke: true }
          }
          applyBoundsAndVisibility(entry, {
            x: args.x,
            y: args.y,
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
            await entry.view.webContents.loadURL(url)
            return { url }
          }
          watchDialogs(entry)
          const loaded = await raceDialog(
            entry,
            entry.view.webContents.loadURL(url)
          )
          return { url, ...(loaded?.dialog ? { dialog: loaded.dialog } : {}) }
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
          return await snapshotTab(
            entry,
            args.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS
          )
        }
        case "extract_article": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const script = buildExtractArticleScript({
            includeCleanHtml: args.includeCleanHtml,
            maxTextChars: args.maxTextChars,
          })
          const extracted = await withTimeout(
            entry.view.webContents.executeJavaScript(script, true),
            args.timeoutMs ?? DEFAULT_EVAL_TIMEOUT_MS,
            "browser extract_article"
          )
          return {
            ...(extracted && typeof extracted === "object" ? extracted : {}),
            tabId: entry.tabId,
            navigationRevision: entry.navigationRevision,
          }
        }
        case "fetch_image": {
          const entry = await ensureAwake(requireTab(args.tabId))
          const wc = entry.view.webContents
          const targetSession = wc.session || browserSession
          const currentPageUrl = wc.getURL?.() || entry.url
          return await fetchImageWithSession({
            session: targetSession,
            url: args.url,
            referer: currentPageUrl,
            maxBytes: args.maxBytes,
            timeoutMs: args.timeoutMs,
            allowTempFile: Boolean(args.allowTempFile),
            preferTempFile: Boolean(args.preferTempFile),
          })
        }
        case "click": {
          const entry = await ensureAwake(requireTab(args.tabId))
          if (!args.selector) throw new Error("selector is required")
          const target = resolveBrowserTarget(args.selector)
          if (caller === "cli" || caller === "plugin") watchDialogs(entry)
          return await raceDialog(
            entry,
            runInTarget(
              entry,
              target.frameId,
              buildClickScript(target.selector),
              args.timeoutMs ?? 5_000,
              "browser click"
            )
          )
        }
        case "fill": {
          const entry = await ensureAwake(requireTab(args.tabId))
          if (!args.selector) throw new Error("selector is required")
          const target = resolveBrowserTarget(args.selector)
          if (caller === "cli" || caller === "plugin") watchDialogs(entry)
          return await raceDialog(
            entry,
            runInTarget(
              entry,
              target.frameId,
              buildFillScript(target.selector, args.text),
              args.timeoutMs ?? 5_000,
              "browser fill"
            )
          )
        }
        case "upload_file": {
          const entry = await ensureAwake(requireTab(args.tabId))
          if (!args.selector) throw new Error("selector is required")
          const target = resolveBrowserTarget(args.selector)
          const files = await readUploadFiles(args.paths)
          if (caller === "cli" || caller === "plugin") watchDialogs(entry)
          return await raceDialog(
            entry,
            runInTarget(
              entry,
              target.frameId,
              buildUploadScript(target.selector, files),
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
            entry.view.webContents.capturePage(),
            args.timeoutMs ?? 8_000,
            "browser screenshot"
          )
          return {
            dataUrl: `data:image/jpeg;base64,${image.toJPEG(quality).toString("base64")}`,
            width: entry.bounds.width,
            height: entry.bounds.height,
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
            wc.sendInputEvent?.({ type: "keyDown", keyCode: args.key })
            wc.sendInputEvent?.({ type: "keyUp", keyCode: args.key })
          }
          return { ok: true }
        }
        case "fetch_rendered":
          return await fetchRendered(args)
        default:
          throw new Error(`Unsupported browser action: ${act}`)
      }
    } finally {
      if (trackedTab && trackedTab.activeAutomationOps > 0)
        trackedTab.activeAutomationOps -= 1
    }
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
                  width: current.bounds.width,
                  height: current.bounds.height,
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
              width: entry.bounds.width,
              height: entry.bounds.height,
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
    const win = getWindow()
    for (const entry of tabs.values()) destroyView(win, entry.view)
    tabs.clear()
    webContentsToTab.clear()
    browserSession?.removeListener?.("will-download", onWillDownload)
  }

  return {
    isAvailable: () => !disposed,
    handleAction,
    startStream,
    stopStream,
    dispose,
  }
}

module.exports = {
  DEFAULT_PARTITION,
  DEFAULT_AUTO_SLEEP_MS,
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_IMAGE_TIMEOUT_MS,
  DEFAULT_DIRTY_EXEMPTION_INITIAL_BACKOFF_MS,
  DEFAULT_DIRTY_EXEMPTION_MAX_BACKOFF_MS,
  DEFAULT_STREAM_BACKPRESSURE_BYTES,
  SNAPSHOT_SCRIPT,
  CONTROL_ACTIONS,
  REMOTE_ACTIONS,
  normalizeBrowserUrl,
  resolveBrowserTarget,
  buildFillScript,
  buildUploadScript,
  readUploadFiles,
  isHostExcluded,
  isBlockedPrivateHost,
  validateImageFetchUrl,
  decodeDataImageUrl,
  fetchImageWithSession,
  buildExtractArticleScript,
  createBrowserManager,
}
