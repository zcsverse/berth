// 远程访问协议的客户端，唯一实现（协议见 `src-tauri/core/berth-core/src/remote/mod.rs` 顶部）。两处使用：
// - 浏览器经 URL 打开 Berth：`remote/mod.rs` 把本文件（去掉 `export`）与 `shim.js` 一起注入页面；
// - 本机 Berth 用对方设备的项目：`./device.ts`（命令经本机 Rust 的 h2c 客户端，事件与终端专线直连）。
// 不依赖任何模块、不碰页面全局状态（窗口、桌面桥接归调用方），协议只在这里改。
//
// 命令是 HTTP/2 上的 `POST /__berth/invoke/<命令>`（多路复用、流控、取消、压缩、304 都归协议与浏览器），
// 事件是 SSE `/__berth/events`；终端专线 `/__berth/term` 是一条 WebSocket，只走终端：按键不是一次次
// 命令，本地入队即返回，按字节偏移可靠送达，断线重连后从宿主确认的位置补发，不丢也不重复。

const FRAME_TERMINAL = 1
const FRAME_TERMINAL_DEFLATE = 3
const FRAME_INPUT = 4
// 高优交互命令与后台低优命令：由 `devices::workspace` 分流至独立隧道流，避免与大文件下载互相阻塞。
const INTERACTIVE_COMMANDS = new Set([
  "terminal_attach_channel",
  "terminal_resize_attached",
])
// 当前文档上报会带整份 diff / 未保存缓冲区（实测 589KB）、任务视图约 380KB，晚到无妨：走后台道，
// 不挡打开文件与终端。`runtime_bridge_operation` 按「命令:方法」登记。
const BULK_COMMANDS = new Set([
  "terminal_capture_history",
  "set_current_document_context",
  "runtime_bridge_operation:task.views",
])
// attach / resize 的快照：`[u32 长度][JSON][ANSI 原始字节]`。
const SNAPSHOT_MIME = "application/x-berth-snapshot"
// 同一命令同一小请求体的上次结果：宿主算出结果未变只回 304（轮询省带宽）。
const ETAG_MAX_BODY = 2048
// 上次结果留在页面堆里：单条超过上限不留，总量超过时按 LRU 淘汰最久未用的。
// 派生来源：服务端响应头 `ETag` 与响应体；失效方：每次请求以服务端 `304` / `200` 为唯一权威，
// 超出 ETAG_CACHE_BYTES 预算按 LRU 淘汰，或会话 `dispose()` 时清空。
const ETAG_MAX_RESULT = 4 * 1024 * 1024
const ETAG_CACHE_BYTES = 16 * 1024 * 1024
// 超过 ETAG_STORE_MIN 的结果（插图、插件读的音频等）存进 Cache Storage：刷新页面后照样带 ETag 问，
// 内容没变宿主只回 304。单条超过上限不存。按大小分两档各自计数、先存的先删：一堆小图挤不掉大文件，
// 最坏占用 8 × 64MB + 64 × 1MB。
const ETAG_STORE_MIN = 64 * 1024
const ETAG_STORE_LARGE = 1024 * 1024
const ETAG_STORE_MAX = 64 * 1024 * 1024
const ETAG_STORE_TIERS = [
  { name: "berth-results", above: ETAG_STORE_LARGE, entries: 8 },
  { name: "berth-results-small", above: ETAG_STORE_MIN, entries: 64 },
]
// 超过这么久的命令记到宿主日志（总耗时 vs 宿主执行耗时），用来定位远程卡顿。
const SLOW_IPC_MS = 3000
// 断线前没送到的终端输入，重连时已过这么久就丢弃并提示：断线期间敲的键不在很久之后突然执行。
// 须大于「判死 + 建连」的最长耗时（DEAD_MS + CONNECT_MS），否则卡顿刚开始时敲的键
// 会在重连后被当成过期输入丢掉。
const STALE_INPUT_MS = 30000
// 线路判活：前台时每 PING_MS 探测一次（命令线 `GET /__berth/ping`，终端专线发 `ping`）；DEAD_MS 没回音
// 就当连接已死：命令中止重发、专线与事件流重建。对端 RST 时页面常收不到 close（实测手机上要等 40 秒）；
// 下行可能还在收数据而上行已死，只看「有没有数据进来」会把它当活的，用户的输入全丢。
// 后台不探测（省电），靠宿主 15 秒心跳，IDLE_MS 没数据才重建（iOS 切后台后常无声断开）。
// 新连接 CONNECT_MS 内没建立就放弃重来：线路可能还没恢复，那次握手会一直挂着。
// 阈值按中继链路（RTT 200ms+、偶发丢包）定：TCP 一次丢包重传加退避就要 1–4 秒，判死太早会把
// 自己能恢复的连接拆掉，新连接还要在同一条链路上重新握手，一次 5 秒卡顿被放大成 8–13 秒中断
// （2026-12 实测：专线 5 秒判死时约每 10 秒重建一次）。量级参照 VS Code Remote（20 秒无数据才判超时）。
// ponytail: h2 下命令共用浏览器管的那条连接，页面拆不掉它；判死后的重发仍可能落在死连接上，
// 直到浏览器自己发现（Chrome 靠 PING 健康检查，约 10–20 秒）。
const PING_MS = 2000
const DEAD_MS = 15000
const IDLE_MS = 40000
// 新建连接的握手：SYN 丢包重传 1 + 2 + 4 秒，5 秒不够。
const CONNECT_MS = 10000
// 回到前台时用 ping 探测旧连接，这么久没回音就重建。
const PROBE_MS = 8000
// 断线后第一次立即重连，之后从 RETRY_MIN_MS 起翻倍退避并叠加随机抖动。
// 上限控制在 3s（含 ±25% 抖动最大 3.75s），保证断网恢复后 5s 内可完成探测并恢复首包。
const RETRY_MIN_MS = 500
const RETRY_MAX_MS = 3000
const RETRY_JITTER_RATIO = 0.25
// 断线重连窗口内，仅对高频周期轮询的只读命令启用有界快速失败（毫秒）；
// 首屏一次性初始化命令（如 get_system_language_settings、list_primary_tabs）仍等线路恢复后完成，避免短暂抖动导致卡在加载页。
const OFFLINE_READ_TIMEOUT_MS = 4000
const OFFLINE_FAST_FAIL_POLL_COMMANDS = new Set([
  "terminal_list_sessions",
  "get_git_head",
  "get_git_status",
  "get_git_branch",
])
// 只读幂等查询命令：支持在线/离线同 (cmd, args) in-flight 请求合并。
const IDEMPOTENT_READ_COMMANDS = new Set([
  "terminal_list_sessions",
  "get_git_head",
  "get_git_status",
  "get_git_branch",
  "get_git_log",
  "list_projects",
  "list_folders",
  "list_files",
  "list_sessions",
  "list_devices",
  "get_workspace_snapshot",
  "read_file",
  "read_file_base64",
  "plugin_views",
])
const IDEMPOTENT_READ_PREFIX =
  /^(?:get|list|read|fetch|query|search|stat|check)_/

function isIdempotentReadCommand(cmd) {
  return IDEMPOTENT_READ_COMMANDS.has(cmd) || IDEMPOTENT_READ_PREFIX.test(cmd)
}

function nextBackoffDelay(currentDelay) {
  return Math.min(Math.max(currentDelay * 2, RETRY_MIN_MS), RETRY_MAX_MS)
}

function jitterDelay(baseDelay) {
  if (baseDelay <= 0) return 0
  const spread = baseDelay * RETRY_JITTER_RATIO
  return Math.max(0, Math.round(baseDelay + (Math.random() * 2 - 1) * spread))
}

function offlineTimeoutError(timeoutMs) {
  const error = new Error(`Remote line offline timeout after ${timeoutMs}ms`)
  error.name = "TimeoutError"
  error.code = "OFFLINE_TIMEOUT"
  return error
}
// 前台时线路这么久没收到任何数据（ping 每 PING_MS 一次，正常时在一个往返内回来），就提示
// 用户连接卡住了（同 mosh 的「Last contact N seconds ago」），收到数据即消失。
const STALL_SHOW_MS = 4000
// 断线超过这么久才记日志（看重连到底花了多久）。
const LOG_OUTAGE_MS = 3000
// 主线程卡顿的采样间隔，以及晚到多少才记一次。
const LAG_TICK_MS = 250
const LAG_RECORD_MS = 200
// 若静默期间主线程阻塞超过该阈值，给予一次宽限探测再决定是否判死，避免主线程卡顿引发假断线重连雪崩。
const LAG_GRACE_THRESHOLD_MS = DEAD_MS / 2

// 模块级共享主线程卡顿采样器：多 session 复用单个 250ms 定时器，页面切后台时暂停。
const sharedLagStalls = []
let sharedLagRefCount = 0
let sharedLagTimer = null
let sharedLagTickAt = 0
let sharedLagVisibilityInstalled = false

function isDocumentHidden() {
  return (
    typeof document !== "undefined" &&
    (Boolean(document.hidden) || document.visibilityState === "hidden")
  )
}

function startSharedLagTimer() {
  if (
    sharedLagTimer !== null ||
    sharedLagRefCount === 0 ||
    isDocumentHidden()
  ) {
    return
  }
  sharedLagTickAt = performance.now()
  sharedLagTimer = setInterval(() => {
    const now = performance.now()
    const late = now - sharedLagTickAt - LAG_TICK_MS
    sharedLagTickAt = now
    if (late < LAG_RECORD_MS) return
    sharedLagStalls.push([now, late])
    if (sharedLagStalls.length > 32) sharedLagStalls.shift()
  }, LAG_TICK_MS)
}

function stopSharedLagTimer() {
  if (sharedLagTimer !== null) {
    clearInterval(sharedLagTimer)
    sharedLagTimer = null
  }
}

function onSharedLagVisibilityChange() {
  if (sharedLagRefCount === 0) return
  if (isDocumentHidden()) {
    stopSharedLagTimer()
  } else {
    startSharedLagTimer()
  }
}

function acquireSharedLagSampler() {
  sharedLagRefCount += 1
  if (sharedLagRefCount === 1) {
    sharedLagStalls.length = 0
    sharedLagTickAt = performance.now()
    if (!sharedLagVisibilityInstalled && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onSharedLagVisibilityChange)
      sharedLagVisibilityInstalled = true
    }
    startSharedLagTimer()
  }
  let released = false
  return () => {
    if (released) return
    released = true
    sharedLagRefCount = Math.max(0, sharedLagRefCount - 1)
    if (sharedLagRefCount === 0) {
      stopSharedLagTimer()
      sharedLagStalls.length = 0
      if (sharedLagVisibilityInstalled && typeof document !== "undefined") {
        document.removeEventListener(
          "visibilitychange",
          onSharedLagVisibilityChange
        )
        sharedLagVisibilityInstalled = false
      }
    }
  }
}

// `since` 之后最长的卡顿（含此刻仍在卡的部分）。
function worstLag(since) {
  let worst =
    sharedLagTimer !== null
      ? Math.max(0, performance.now() - sharedLagTickAt - LAG_TICK_MS)
      : 0
  for (const [at, late] of sharedLagStalls) {
    if (at > since) worst = Math.max(worst, late)
  }
  return Math.round(worst)
}

function isLoopbackUrl(raw) {
  try {
    const fallback = typeof location !== "undefined" ? location.href : undefined
    const parsed = raw
      ? new URL(raw, fallback)
      : fallback
        ? new URL(fallback)
        : null
    if (!parsed) return false
    // `/__berth/device/<id>` 经本机宿主代理到远端设备，不属于纯本机回环。
    if (parsed.pathname.startsWith("/__berth/device/")) return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]"
    )
  } catch {
    return false
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
// 能解 deflate-raw 就让宿主压缩终端输出（iOS Safari 16.4+、WebKitGTK）。
const DEFLATE = (() => {
  try {
    new DecompressionStream("deflate-raw")
    return true
  } catch {
    return false
  }
})()

// 沿用原 Tauri IPC 的序列化：字节原样发，其余 JSON（Map 转对象、字节数组转数字数组）。
function serialize(payload) {
  if (
    payload instanceof ArrayBuffer ||
    ArrayBuffer.isView(payload) ||
    Array.isArray(payload)
  ) {
    const data = Array.isArray(payload)
      ? new Uint8Array(payload)
      : payload instanceof ArrayBuffer
        ? new Uint8Array(payload)
        : new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
    return { json: false, data }
  }
  const data = JSON.stringify(payload, (_key, value) => {
    if (value instanceof Map) return Object.fromEntries(value.entries())
    if (value instanceof Uint8Array) return Array.from(value)
    if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value))
    return value
  })
  return { json: true, data }
}

function toBase64(bytes) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () =>
      resolve(reader.result.slice(reader.result.indexOf(",") + 1))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(new Blob([bytes]))
  })
}

/** `onOutput` 是 `registerTerminalChannel` 给的 `__CHANNEL__:<id>` 引用。 */
function channelOfOutput(output) {
  return Number(String(output).replace("__CHANNEL__:", ""))
}

function abortError() {
  return new DOMException("Aborted", "AbortError")
}

/** 非安全上下文（纯 HTTP 局域网 / Tailscale IP）下 `crypto.randomUUID` 为 undefined，降级到 `getRandomValues`。 */
function safeRandomUUID() {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  let hex = ""
  for (let i = 0; i < 16; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0")
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * 页面级共享的聚合 WebSocket 事件通道（`/__berth/events-ws`）：
 * 纯 HTTP/1.1 下宿主 + 多台 SSH 设备的事件流合并进同一条 WS，避免撞上浏览器 6 连接池上限。
 */
function getEventsMux(muxOrigin) {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") {
    return null
  }
  const defaultOrigin =
    typeof location !== "undefined" ? location.origin : undefined
  const origin = muxOrigin || defaultOrigin
  if (!origin) return null
  const isDefaultOrigin = Boolean(defaultOrigin && origin === defaultOrigin)
  if (isDefaultOrigin && window.__BERTH_EVENTS_MUX__) {
    return window.__BERTH_EVENTS_MUX__
  }
  if (!isDefaultOrigin && window.__BERTH_EVENTS_MUX_BY_ORIGIN__?.has(origin)) {
    return window.__BERTH_EVENTS_MUX_BY_ORIGIN__.get(origin)
  }
  const streams = new Map()
  let ws = null
  let open = false
  let everOpened = false
  let unsupported = false
  let retryTimer = null
  let retryDelay = 0
  let idleTimer = null
  let gen = 0
  let attempts = 0
  let lostAt = null
  let connectStartedAt = 0
  let lastConnectMs = 0
  let lastOutageMs = 0

  function sendJson(obj) {
    if (open && ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(obj))
        return true
      } catch {
        return false
      }
    }
    return false
  }

  function resetIdle() {
    clearTimeout(idleTimer)
    if (!ws) return
    idleTimer = setTimeout(() => {
      if (ws) {
        try {
          ws.close()
        } catch {
          // ignore
        }
      }
    }, IDLE_MS)
  }

  function scheduleRetry() {
    if (unsupported || streams.size === 0 || ws || retryTimer !== null) return
    if (lostAt === null) lostAt = performance.now()
    const delay = jitterDelay(retryDelay)
    retryDelay = nextBackoffDelay(retryDelay)
    retryTimer = setTimeout(() => {
      retryTimer = null
      connect()
    }, delay)
  }

  function connect() {
    clearTimeout(retryTimer)
    retryTimer = null
    if (unsupported || streams.size === 0 || ws) return
    const url = `${origin.replace(/^http/, "ws")}/__berth/events-ws`
    let socket
    try {
      socket = new WebSocket(url)
    } catch {
      unsupported = true
      fallbackAll()
      return
    }
    gen += 1
    attempts += 1
    connectStartedAt = performance.now()
    ws = socket
    const connectTimer = setTimeout(() => {
      if (ws === socket && !open) {
        try {
          socket.close()
        } catch {
          // ignore
        }
      }
    }, CONNECT_MS)
    socket.onopen = () => {
      clearTimeout(connectTimer)
      if (ws !== socket) return
      open = true
      everOpened = true
      retryDelay = 0
      const now = performance.now()
      lastConnectMs = Math.max(0, Math.round(now - connectStartedAt))
      lastOutageMs = lostAt === null ? 0 : Math.max(0, Math.round(now - lostAt))
      lostAt = null
      attempts = 0
      resetIdle()
      for (const entry of streams.values()) {
        sendJson(entry.openCmd())
      }
    }
    socket.onmessage = (event) => {
      if (ws !== socket) return
      resetIdle()
      let msg
      try {
        msg = JSON.parse(event.data)
      } catch {
        return
      }
      if (msg.pong || (msg.type === "beat" && !msg.stream)) {
        for (const entry of streams.values()) entry.onBeat()
        return
      }
      const entry = streams.get(msg.stream)
      if (!entry) return
      if (msg.type === "hello") {
        const resumed =
          typeof msg.resumed === "boolean"
            ? msg.resumed
            : Boolean(msg.data?.resumed)
        entry.onHello(resumed)
      } else if (msg.type === "beat") {
        entry.onBeat()
      } else if (msg.type === "event") {
        entry.onEvent(msg.id, msg.data)
      } else if (msg.type === "closed") {
        entry.onClosed(msg.error || "closed")
      }
    }
    socket.onclose = () => {
      clearTimeout(connectTimer)
      clearTimeout(idleTimer)
      if (ws !== socket) return
      const wasOpen = open
      ws = null
      open = false
      if (!everOpened && !wasOpen) {
        // 首次建连即失败（如旧宿主或反代禁用 WS）：回退到原 SSE 通道。
        unsupported = true
        fallbackAll()
        return
      }
      scheduleRetry()
    }
  }

  function fallbackAll() {
    clearTimeout(retryTimer)
    retryTimer = null
    const entries = [...streams.values()]
    streams.clear()
    for (const entry of entries) entry.onFallback()
  }

  const mux = {
    get unsupported() {
      return unsupported
    },
    diagnostics() {
      return {
        gen,
        activeConnections: open ? 1 : 0,
        pendingReconnects: (ws && !open) || retryTimer !== null ? 1 : 0,
        attempts,
        lastConnectMs,
        lastOutageMs,
      }
    },
    attach(stream, entry) {
      streams.set(stream, entry)
      if (open) sendJson(entry.openCmd())
      else if (!ws) connect()
      return () => {
        if (streams.get(stream) !== entry) return
        streams.delete(stream)
        sendJson({ op: "close", stream })
        if (streams.size === 0) {
          clearTimeout(idleTimer)
          clearTimeout(retryTimer)
          retryTimer = null
          if (ws) {
            try {
              ws.close()
            } catch {
              // ignore
            }
            ws = null
            open = false
          }
        }
      }
    },
    wake() {
      if (unsupported || streams.size === 0) return
      if (!ws) {
        retryDelay = 0
        connect()
      } else if (open) {
        try {
          ws.send("ping")
        } catch {
          // ignore
        }
      }
    },
    closeAll() {
      clearTimeout(retryTimer)
      retryTimer = null
      clearTimeout(idleTimer)
      streams.clear()
      if (ws) {
        try {
          ws.close()
        } catch {
          // ignore
        }
        ws = null
        open = false
      }
    },
  }
  if (isDefaultOrigin) {
    window.__BERTH_EVENTS_MUX__ = mux
  } else {
    if (!window.__BERTH_EVENTS_MUX_BY_ORIGIN__) {
      window.__BERTH_EVENTS_MUX_BY_ORIGIN__ = new Map()
    }
    window.__BERTH_EVENTS_MUX_BY_ORIGIN__.set(origin, mux)
  }
  return mux
}

function resolveOriginFromBase(base) {
  if (typeof base === "string" && base.length > 0) {
    try {
      return new URL(base).origin
    } catch {
      // 忽略无效 base，回退到 location.origin
    }
  }
  return typeof location !== "undefined" ? location.origin : null
}

function muxStreamForBase(base, page, hostOrigin) {
  const origin =
    hostOrigin || (typeof location !== "undefined" ? location.origin : null)
  if (!origin) return null
  if (base === origin) {
    return { stream: `host:${page}`, deviceId: undefined, origin }
  }
  const prefix = `${origin}/__berth/device/`
  if (base.startsWith(prefix)) {
    const id = Number(base.slice(prefix.length))
    if (Number.isInteger(id) && id > 0) {
      return { stream: `device:${id}:${page}`, deviceId: id, origin }
    }
  }
  return null
}

/**
 * 到一个宿主的会话。`options`：
 * - `base()`：宿主地址（`https://host`、`http://localhost:<端口>`，不含路径），可返回 Promise；
 *   事件流与终端专线由它推出，失败按断线退避重试；
 * - `request(path, init)`：发一个 HTTP 请求，返回 `Response`；不给就是 `fetch(base() + path)`；
 * - `deliver(channel, packet)` / `alive(channel)`：终端输出交给调用方注册的终端通道回调（`{index, message}`）；
 * - `onEvent(name, payload)`：订阅的事件；
 * - `onReset()`：宿主丢了这一页的状态（重启、掉线太久、断线超过 5 分钟期间有事件、事件溢出）或
 *   登录失效，页面要重拉状态；终端已各自重新同步；
 * - `onState(open, error)`：线路通断；
 * - `notice(text)`：给用户的一句提示；
 * - `stall(ms)`：前台时每秒一次，线路已卡住多久（未到 STALL_SHOW_MS 为 0）；
 * - `liveness`（可选）：线路通断由别处（如本机宿主的设备可达状态）权威给出，本会话不自己探测。
 *   `subscribe(cb)` 返回退订函数，`cb({ state, reason? })` 的 `state` 为 `online` / `connecting` /
 *   `offline` / `unavailable`；`recheck()` 请对方复核（传输出错、调用因不通快速失败时调用，同一 tick 合并一次；
 *   结果仍经 `cb` 到达，限频归对方）。给了它：
 *   不发命令线 HTTP ping、不退避探测；`online` 才放行调用、建事件流与终端专线；`connecting` 时调用排队
 *   （沿用原超时）；`offline` / `unavailable` 时新发与排队的调用立即以带 `code`（`reason`，缺省
 *   `device.notConnected`）的错误失败，事件流与终端专线断了不重连，等到 `online` 立即重连。
 */
export function createRemoteSession(options) {
  const page = safeRandomUUID()
  const request =
    options.request ??
    (async (path, init) => fetch(`${await options.base()}${path}`, init))
  // key → { etag, value, size }；Map 按插入顺序，命中时重新插入即最近使用。
  const lastResult = new Map()
  let lastResultBytes = 0
  function forgetResult(key) {
    const entry = lastResult.get(key)
    if (!entry) return
    lastResult.delete(key)
    lastResultBytes -= entry.size
  }
  function keepResult(key, etag, value, size) {
    forgetResult(key)
    if (size > ETAG_MAX_RESULT) return
    lastResult.set(key, { etag, value, size })
    lastResultBytes += size
    for (const oldest of lastResult.keys()) {
      if (lastResultBytes <= ETAG_CACHE_BYTES) break
      forgetResult(oldest)
    }
  }
  // 较大结果的持久副本：`Cache Storage` 不可用（非安全上下文、非 http 页面）时全部跳过。
  // 每档记着存过哪些：轮询等小调用不必每次去查 Cache Storage。
  const stores = ETAG_STORE_TIERS.map((tier) => {
    const cache =
      typeof caches === "undefined"
        ? Promise.resolve(null)
        : caches.open(tier.name).catch(() => null)
    const known = cache
      .then(async (c) => new Set((await c?.keys())?.map((r) => r.url)))
      .catch(() => new Set())
    return { ...tier, cache, known }
  })
  let resolvedBaseOrigin = null
  const storeUrl = async (key) => {
    let baseHref = resolvedBaseOrigin
    if (!baseHref) {
      try {
        const b = await options.base()
        if (typeof b === "string" && /^https?:\/\//i.test(b)) {
          baseHref = b
          resolvedBaseOrigin = b
        }
      } catch {
        // 忽略，回退到 location.href
      }
    }
    const fallback =
      typeof location !== "undefined" ? location.href : "http://127.0.0.1"
    return new URL(
      `/__berth/result-cache/${encodeURIComponent(key)}`,
      baseHref || fallback
    ).href
  }
  async function storedResult(key) {
    const url = await storeUrl(key)
    for (const store of stores) {
      if (!(await store.known).has(url)) continue
      try {
        const response = await (await store.cache)?.match(url)
        const etag = response?.headers.get("etag")
        if (etag) return { etag, stored: response }
      } catch {
        // 读不出来当没存过
      }
    }
    return undefined
  }
  async function storeResult(key, etag, type, bytes) {
    const url = await storeUrl(key)
    const target = stores.find((store) => bytes.length > store.above)
    try {
      for (const store of stores) {
        const cache = await store.cache
        const known = await store.known
        if (!cache) continue
        if (store !== target) {
          // 同一结果换了档：旧档那份带着旧 ETag，留着会让下次问错
          if (known.delete(url)) await cache.delete(url)
          continue
        }
        await cache.put(
          url,
          new Response(bytes, { headers: { etag, "content-type": type } })
        )
        known.add(url)
        const keys = await cache.keys()
        for (const old of keys.slice(0, -store.entries)) {
          known.delete(old.url)
          await cache.delete(old)
        }
      }
    } catch {
      // 配额满等：下次照常整份下载
    }
  }
  // 最近一次转入后台的时刻：期间挂起的调用不算慢（手机锁屏动辄几分钟）。
  let hiddenAt = 0
  const foreground = () => !isDocumentHidden()
  // dispose 之后：定时器与全局监听全部撤掉，不再重连 / 探测，调用一律中止。
  let disposed = false
  const life = new AbortController()
  const intervals = []
  // 复用模块级全局主线程卡顿采样器，避免多 session 各自挂起 250ms 定时器。
  const releaseLagSampler = acquireSharedLagSampler()
  // 本机回环判断：显式传入 `options.isLoopback` 优先；否则在直连（无自定义 `request`）且目标为回环地址时跳过每 2s HTTP ping。
  const isLoopbackSession = () => {
    if (typeof options.isLoopback === "boolean") return options.isLoopback
    if (options.request) return false
    if (resolvedBaseOrigin) return isLoopbackUrl(resolvedBaseOrigin)
    try {
      const value = options.base()
      if (typeof value === "string") return isLoopbackUrl(value)
    } catch {
      // 忽略，按非回环处理
    }
    return false
  }

  // 线路通断的外部权威（见文档 `liveness`）；没有时本会话自己探测。
  const liveness = options.liveness ?? null
  // 外部给出的最近状态；`lineError` 是 offline / unavailable 时调用失败用的错误，其余为 null。
  let lineState = null
  let lineError = null
  // 排队等线路、要在 offline / unavailable 时立即失败的调用。
  const failers = new Set()
  // 调用因 offline / unavailable 快速失败时请权威复核（对方 GUI 后启动，用户再点一下就能恢复）；
  // 同一 tick 里多个调用失败只请一次。频率由权威把关（宿主 `device.reconnect` 按设备 10 秒限频）。
  let recheckQueued = false
  function lineFailed(error) {
    if (liveness && !recheckQueued && !disposed) {
      recheckQueued = true
      setTimeout(() => {
        recheckQueued = false
        if (!disposed) liveness.recheck()
      }, 0)
    }
    return error
  }

  // —— 命令线的通断：收到宿主的任何回音（命令结果、ping、事件）即为通 ——
  // 有 `liveness` 时只有它报 `online` 才算通；建会话时先当作断着，调用等它的第一个状态。
  let up = false
  let lastContact = performance.now()
  let lostAt = liveness ? performance.now() : null
  let commandLagGraceUsed = false
  let commandsGen = 0
  let commandsAttempts = 0
  let commandsLastConnectMs = 0
  let commandsLastOutageMs = 0
  const waiters = []
  function contact() {
    lastContact = performance.now()
    commandLagGraceUsed = false
    if (up) return
    if (liveness && lineState?.state !== "online") return
    up = true
    commandsGen += 1
    const outage = lostAt === null ? 0 : Math.round(performance.now() - lostAt)
    commandsLastOutageMs = outage
    const attempts = commandsAttempts
    commandsAttempts = 0
    lostAt = null
    if (outage > LOG_OUTAGE_MS) {
      log(
        `commands reconnected gen=${commandsGen} after ${outage}ms attempts=${attempts}`
      )
    }
    options.onState?.(true, null)
    for (const resolve of waiters.splice(0)) resolve()
    flushPendingResizes()
  }
  // 日志里的原因：Error 带名字，结构化错误取 code / message，其余 JSON（不再出现 `[object Object]`）。
  function reasonText(reason) {
    if (reason instanceof Error) return `${reason.name}: ${reason.message}`
    if (reason && typeof reason === "object") {
      if (typeof reason.code === "string") return reason.code
      if (typeof reason.message === "string") return reason.message
      try {
        return JSON.stringify(reason)
      } catch {
        return String(reason)
      }
    }
    return String(reason)
  }
  function down(reason) {
    if (!up && lostAt !== null) return
    if (up) {
      const silent = Math.round(performance.now() - lastContact)
      log(
        `commands drop ${reasonText(reason)} gen=${commandsGen} silent=${silent}ms lag=${worstLag(lastContact)}ms visible=${foreground()}`
      )
    }
    up = false
    lostAt = performance.now()
    options.onState?.(false, reason)
    // 有外部权威时只请它复核，结果经 `liveness` 回来；不自己退避探测。
    if (liveness) liveness.recheck()
    else void probe()
  }
  // 等线路恢复：没通时退避探测，通了一起放行；可选 `timeoutMs` 用于只读查询在断线重连窗口内有界快速失败。
  // `failFast`（调用用）：外部权威报 offline / unavailable 时立即以 `lineError` 失败，排着的也一样。
  function online(timeoutMs, failFast = false) {
    if (up || disposed) return Promise.resolve()
    if (failFast && lineError) return Promise.reject(lineFailed(lineError))
    return new Promise((resolve, reject) => {
      let timer = null
      const settle = (error) => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        const idx = waiters.indexOf(onUp)
        if (idx !== -1) waiters.splice(idx, 1)
        failers.delete(settle)
        if (error) reject(error)
        else resolve()
      }
      const onUp = () => settle()
      waiters.push(onUp)
      if (failFast && liveness) failers.add(settle)
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        timer = setTimeout(
          () => settle(offlineTimeoutError(timeoutMs)),
          timeoutMs
        )
      }
      if (!liveness) void probe()
    })
  }
  let probing = false
  let wakeProbeSleep = null
  function sleepOrWake(ms) {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (wakeProbeSleep === wake) wakeProbeSleep = null
        resolve()
      }, ms)
      const wake = () => {
        clearTimeout(timer)
        if (wakeProbeSleep === wake) wakeProbeSleep = null
        resolve()
      }
      wakeProbeSleep = wake
    })
  }
  async function probe() {
    if (probing || liveness) return
    probing = true
    let delay = 0
    while (!up && !disposed) {
      await sleepOrWake(jitterDelay(delay))
      if (up || disposed) break
      commandsAttempts += 1
      await ping(CONNECT_MS)
      delay = nextBackoffDelay(delay)
    }
    wakeProbeSleep = null
    probing = false
  }
  // 前台每 PING_MS 一次的探测还在途。
  let pinging = false
  // 单飞在途 ping：避免 wake / 定时探测 / probe 并发打出多条 ping。
  let inFlightPing = null
  // 探测一次；`timeout` 内没回音算失败。
  function ping(timeout) {
    if (inFlightPing) return inFlightPing
    const startedAt = performance.now()
    const attempt = new AbortController()
    const timer = setTimeout(() => attempt.abort(), timeout)
    const runPing = (async () => {
      try {
        const response = await request("/__berth/ping", {
          signal: attempt.signal,
          cache: "no-store",
        })
        commandsLastConnectMs = Math.max(
          0,
          Math.round(performance.now() - startedAt)
        )
        if (response.status === 401) unauthorized()
        else contact()
        return true
      } catch {
        return false
      } finally {
        clearTimeout(timer)
        if (inFlightPing === runPing) inFlightPing = null
      }
    })()
    inFlightPing = runPing
    return runPing
  }
  function unauthorized() {
    // 登录失效（改了密码）：整页重载回到登录页；存在本机的结果、PDF 块（`berth-*` 缓存）一并清掉。
    if (typeof caches !== "undefined")
      void caches
        .keys()
        .then((names) =>
          Promise.all(
            names
              .filter((name) => name.startsWith("berth-"))
              .map((name) => caches.delete(name))
          )
        )
        .catch(() => {})
    options.onReset()
  }

  // 日志：没通时攒着，通了再发。
  const outbox = []
  function log(text) {
    outbox.push(text)
    if (outbox.length > 32) outbox.shift()
    if (outbox.length === 1) void flushLog()
  }
  async function flushLog() {
    while (outbox.length) {
      // 外部权威报不通时先等它报通，不发必失败的请求。
      if (liveness && !up) await online()
      if (disposed) return
      try {
        await request("/__berth/log", {
          method: "POST",
          headers: { "berth-lane": "bulk" },
          body: encoder.encode(outbox[0]),
        })
        outbox.shift()
      } catch (error) {
        if (disposed) return
        // 与命令一样判线路断开再等：只 `await online()` 时线路仍标着通，立即返回，
        // 宿主停机期间成了空转重发（实测 0.4 秒 415 次）。
        down(error)
        await online()
      }
    }
  }

  // —— 命令 ——
  // 进行中的请求：判死时一起中止，各自等线路恢复后用同一 id 重发。
  const inflight = new Set()
  let nextCallId = 1
  // 同 (cmd, args) in-flight 请求合并：
  // 1) 高频只读幂等查询（如 terminal_list_sessions）在线/离线均合并，避免弱网或断线时堆积多个相同请求；
  // 2) 断线期间排着的同一小请求合并，避免重连后集中补发几十条相同轮询。
  // 带 signal 的不合并（一方取消不能连带另一方）。
  const inflightCoalesce = new Map()
  function ipc(cmd, payload, headers, signal, term) {
    if (signal?.aborted) return Promise.reject(abortError())
    const { json, data } = serialize(payload)
    const key = json && data.length <= ETAG_MAX_BODY ? `${cmd}\n${data}` : null
    const headerEntries = headers ? Object.entries(headers) : []
    const headersKey =
      headerEntries.length > 0
        ? headerEntries
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => `${k}=${v}`)
            .join("&")
        : ""
    const dedupeKey = key ? (headersKey ? `${key}\n${headersKey}` : key) : null
    const readOnly = !term && isIdempotentReadCommand(cmd)
    const coalesce = Boolean(dedupeKey && !signal && (readOnly || !up))
    if (coalesce && inflightCoalesce.has(dedupeKey)) {
      return inflightCoalesce.get(dedupeKey)
    }
    const promise = run({
      id: nextCallId++,
      cmd,
      // runtime_bridge_operation 一个命令名下几十个方法：慢日志带上方法名才能定位。
      label: payload?.args?.method ? `${cmd}:${payload.args.method}` : cmd,
      key,
      readOnly,
      json,
      body: json ? encoder.encode(data) : data,
      headers: headers || {},
      signal,
      term,
      started: performance.now(),
      reconnects: 0,
    })
    if (coalesce) {
      inflightCoalesce.set(dedupeKey, promise)
      const forget = () => {
        if (inflightCoalesce.get(dedupeKey) === promise) {
          inflightCoalesce.delete(dedupeKey)
        }
      }
      promise.then(forget, forget)
    }
    return promise
  }

  async function run(call) {
    const head = {
      "content-type": call.json
        ? "application/json"
        : "application/octet-stream",
      // 宿主按它去重：断线重发的同一调用只执行一次。
      "berth-call": `${page}:${call.id}`,
    }
    if (call.term) head["berth-term"] = page
    if (INTERACTIVE_COMMANDS.has(call.cmd)) head["berth-lane"] = "interactive"
    else if (BULK_COMMANDS.has(call.cmd) || BULK_COMMANDS.has(call.label))
      head["berth-lane"] = "bulk"
    for (const [name, value] of Object.entries(call.headers))
      head[`berth-h-${name}`] = value
    // 断线重连窗口内，仅高频轮询只读命令有界快速失败，避免堆积旧请求同时不误杀首屏初始化调用。
    const readOfflineTimeout =
      OFFLINE_FAST_FAIL_POLL_COMMANDS.has(call.cmd) && !call.signal
        ? OFFLINE_READ_TIMEOUT_MS
        : undefined
    for (;;) {
      if (call.signal?.aborted || disposed) throw abortError()
      if (!up && lostAt !== null) {
        await online(readOfflineTimeout, true)
        if (call.signal?.aborted || disposed) throw abortError()
      }
      const cached = call.key
        ? (lastResult.get(call.key) ?? (await storedResult(call.key)))
        : undefined
      const attempt = new AbortController()
      const abort = () => attempt.abort()
      call.signal?.addEventListener("abort", abort, { once: true })
      inflight.add(attempt)
      let response
      let bytes
      try {
        response = await request(
          `/__berth/invoke/${encodeURIComponent(call.cmd)}`,
          {
            method: "POST",
            body: call.body,
            // 不用标准 If-None-Match：脚本设它会让请求按 no-store 发、跳过预检缓存（宿主 `respond` 两者都认）
            headers: cached
              ? { ...head, "berth-if-none-match": cached.etag }
              : head,
            signal: attempt.signal,
          }
        )
        bytes = new Uint8Array(await response.arrayBuffer())
      } catch (error) {
        if (call.signal?.aborted || disposed) throw abortError()
        // 网络错误或判死中止：线路恢复后用同一 id 重发。原因（如对方版本过旧）交给调用方显示。
        down(error)
        call.reconnects += 1
        await online(readOfflineTimeout, true)
        continue
      } finally {
        inflight.delete(attempt)
        call.signal?.removeEventListener("abort", abort)
      }
      contact()
      return finish(call, response, bytes, cached)
    }
  }

  async function finish(call, response, bytes, cached) {
    const timing = /host;dur=(\d+)/.exec(
      response.headers.get("server-timing") || ""
    )
    const total = Math.round(performance.now() - call.started)
    const lag = worstLag(call.started)
    // 耗时大半是本页被冻住（锁屏、后台节流不一定触发 visibilitychange）不算线路慢，不记
    if (total > SLOW_IPC_MS && hiddenAt < call.started && lag * 2 < total) {
      log(
        // up / down：请求体、响应体字节；lag：期间页面主线程最长卡顿——区分线路排队与本页卡住
        `slow ${call.label} total=${total}ms host=${timing ? timing[1] : "?"}ms up=${call.body.byteLength}B down=${bytes.byteLength}B lag=${lag}ms reconnects=${call.reconnects}`
      )
    }
    if (response.status === 304 && cached?.stored) {
      return decode(
        cached.stored.headers.get("content-type") || "",
        new Uint8Array(await cached.stored.arrayBuffer()),
        true
      )
    }
    if (response.status === 304 && cached) {
      // 请求途中可能已被淘汰或替换：只刷新仍是这一条的。
      if (lastResult.get(call.key) === cached) {
        lastResult.delete(call.key)
        lastResult.set(call.key, cached)
      }
      return cached.value
    }
    if (response.status === 401) {
      unauthorized()
      throw "sign in required"
    }
    const type = response.headers.get("content-type") || ""
    const value = await decode(type, bytes, response.ok)
    if (!response.ok) throw value
    const etag = response.headers.get("etag")
    if (call.key && etag) {
      keepResult(call.key, etag, value, bytes.length)
      if (bytes.length > ETAG_STORE_MIN && bytes.length <= ETAG_STORE_MAX)
        void storeResult(call.key, etag, type, bytes)
    }
    return value
  }

  async function decode(type, bytes, ok) {
    if (type.startsWith(SNAPSHOT_MIME)) {
      // attach 快照：补回前端要的 base64。
      const len = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0)
      const value = JSON.parse(decoder.decode(bytes.subarray(4, 4 + len)))
      value.ansiBase64 = await toBase64(bytes.subarray(4 + len))
      return value
    }
    if (type.startsWith("application/json"))
      return JSON.parse(decoder.decode(bytes))
    return ok ? bytes.buffer : decoder.decode(bytes)
  }

  // 判死：中止在途的请求（各自重发）、重建事件流与终端专线。
  function dead(reason) {
    down(reason)
    for (const attempt of inflight) attempt.abort()
    restartEvents(reason)
  }

  // —— 事件流（SSE） ——
  let events = []
  let subscribeTimer = null
  function syncSubscriptions() {
    clearTimeout(subscribeTimer)
    subscribeTimer = setTimeout(() => {
      // 失败不重试：事件流重连后的 hello 会重订。外部权威报不通时不发（必失败）。
      if (liveness && !up) return
      request(`/__berth/subscribe?client=${page}`, {
        method: "POST",
        body: encoder.encode(JSON.stringify(events)),
      }).catch(() => {})
    }, 20)
  }

  // 事件按到达顺序交付；处理出错照样往下走，错误异步抛出交给页面的错误上报。
  function queueEvent(message) {
    try {
      options.onEvent(message.e, message.p)
    } catch (error) {
      setTimeout(() => {
        throw error
      })
    }
  }

  let source = null
  let detachMux = null
  // 已收的事件条数：重连时告诉宿主，旧连接上丢的由它补发。
  let received = 0
  let everConnected = false
  let eventsOpen = false
  let eventsWatchTimer = null
  let eventsRetryTimer = null
  let eventsDelay = 0
  let eventsGen = 0
  let eventsAttempts = 0
  let eventsLostAt = null
  let eventsConnectStartedAt = 0
  let eventsLastConnectMs = 0
  let eventsLastOutageMs = 0
  function markEventsHello(resumed, gen) {
    eventsOpen = true
    eventsDelay = 0
    const now = performance.now()
    eventsLastConnectMs = Math.max(0, Math.round(now - eventsConnectStartedAt))
    const outage =
      eventsLostAt === null ? 0 : Math.max(0, Math.round(now - eventsLostAt))
    eventsLastOutageMs = outage
    const attempts = eventsAttempts
    eventsLostAt = null
    eventsAttempts = 0
    if (outage > LOG_OUTAGE_MS) {
      log(
        `events reconnected gen=${gen} after ${outage}ms connect=${eventsLastConnectMs}ms attempts=${attempts} resumed=${resumed}`
      )
    }
    if (everConnected && !resumed) reset()
    everConnected = true
    if (events.length > 0) syncSubscriptions()
  }
  function openSse(base, pending, gen) {
    if (source !== pending) return
    // 浏览器自带的重连沿用这个地址，但带上 Last-Event-ID，宿主优先认它。
    const es = new EventSource(
      `${base}/__berth/events?client=${page}&received=${received}`
    )
    source = es
    watchEvents(es, CONNECT_MS)
    es.addEventListener("hello", (event) => {
      if (source !== es) return
      heard(es)
      const { resumed } = JSON.parse(event.data)
      markEventsHello(resumed, gen)
    })
    es.addEventListener("beat", () => {
      if (source === es) heard(es)
    })
    es.onmessage = (event) => {
      if (source !== es) return
      heard(es)
      received = Number(event.lastEventId) || received + 1
      queueEvent(JSON.parse(event.data))
    }
    es.onerror = () => {
      // 还在 CONNECTING 是浏览器在自行重连；CLOSED 是它放弃了（非 200 等），由这里重建。
      if (source === es && es.readyState === EventSource.CLOSED)
        restartEvents("events closed")
    }
  }
  function openEvents() {
    clearTimeout(eventsRetryTimer)
    eventsRetryTimer = null
    if (disposed || source !== null) return
    if (detachMux) {
      detachMux()
      detachMux = null
    }
    eventsGen += 1
    const currentGen = eventsGen
    eventsAttempts += 1
    eventsConnectStartedAt = performance.now()
    eventsOpen = false
    const pending = {}
    source = pending
    Promise.resolve()
      .then(() => options.base())
      .then(
        (base) => {
          if (source !== pending) return
          const configuredMuxOrigin =
            typeof options.eventsMuxOrigin === "function"
              ? options.eventsMuxOrigin()
              : options.eventsMuxOrigin
          const hostOrigin = configuredMuxOrigin
            ? resolveOriginFromBase(configuredMuxOrigin)
            : typeof location !== "undefined"
              ? location.origin
              : null
          const muxTarget = muxStreamForBase(base, page, hostOrigin)
          const mux = muxTarget ? getEventsMux(muxTarget.origin) : null
          if (mux && !mux.unsupported) {
            const token = {}
            source = token
            detachMux = mux.attach(muxTarget.stream, {
              openCmd: () => ({
                op: "open",
                stream: muxTarget.stream,
                client: page,
                received,
                ...(muxTarget.deviceId !== undefined
                  ? { deviceId: muxTarget.deviceId }
                  : {}),
              }),
              onHello(resumed) {
                if (source !== token) return
                heard(token)
                markEventsHello(resumed, currentGen)
              },
              onBeat() {
                if (source === token) heard(token)
              },
              onEvent(id, data) {
                if (source !== token) return
                heard(token)
                received = Number(id) || received + 1
                queueEvent(data)
              },
              onClosed() {
                if (source === token) restartEvents("events closed")
              },
              onFallback() {
                if (source !== token) return
                detachMux = null
                openSse(base, token, currentGen)
              },
            })
            watchEvents(token, CONNECT_MS)
            return
          }
          openSse(base, pending, currentGen)
        },
        (error) => {
          if (source !== pending) return
          // 取不到地址（如对方 GUI 没开、版本过旧）：原因交给调用方显示
          options.onState?.(false, error)
          restartEvents("events unavailable")
        }
      )
  }
  function heard(es) {
    contact()
    watchEvents(es, IDLE_MS)
  }
  // 宿主每 15 秒一个 beat：久没动静就是连接已无声断掉。
  function watchEvents(es, ms) {
    clearTimeout(eventsWatchTimer)
    eventsWatchTimer = setTimeout(() => {
      if (source === es) restartEvents("events silent")
    }, ms)
  }
  function restartEvents(reason) {
    if (disposed) return
    // 单飞保护：若已断开且已排程重连定时器，不再重复覆盖定时器或翻倍退避。
    if (source === null && eventsRetryTimer !== null) return
    if (detachMux) {
      detachMux()
      detachMux = null
    }
    if (source instanceof EventSource) source.close()
    source = null
    eventsOpen = false
    clearTimeout(eventsWatchTimer)
    eventsWatchTimer = null
    if (eventsLostAt === null) eventsLostAt = performance.now()
    // 只记一连串重试里的第一次（上次连上后 eventsDelay 归零），否则断着时每次退避都刷一行
    if (reason !== "events closed" && eventsDelay === 0)
      log(
        `events restart: ${reasonText(reason)} gen=${eventsGen} attempts=${eventsAttempts}`
      )
    // 外部权威报不通：不排重连，等它报 `online`（`applyLine`）立即重建。
    if (liveness && lineState?.state !== "online") return
    const delay = jitterDelay(eventsDelay)
    eventsDelay = nextBackoffDelay(eventsDelay)
    eventsRetryTimer = setTimeout(() => {
      eventsRetryTimer = null
      openEvents()
    }, delay)
  }

  // —— 终端专线 ——
  // channel → 状态。按键按累计字节偏移编号，宿主确认后丢弃；`next` 是交给 Channel 的下一个包序号。
  const terminals = new Map()
  // 每路终端一个解压流：宿主共享一个 deflate 上下文，块必须按序喂进同一个流。
  const inflaters = new Map()

  function deliver(channel, index, message) {
    const state = terminals.get(channel)
    if (state) state.next = index + 1
    options.deliver(channel, { index, message })
  }

  function inflate(channel, chunk) {
    let state = inflaters.get(channel)
    if (!state) {
      const stream = new DecompressionStream("deflate-raw")
      state = {
        writer: stream.writable.getWriter(),
        index: 0,
        pending: new Uint8Array(0),
      }
      inflaters.set(channel, state)
      readPackets(channel, state, stream.readable.getReader()).catch(() => {})
    }
    state.writer.write(chunk).catch(() => {})
  }
  // 解出的是 `[u32 长度][终端包]` 序列，块边界与包边界无关。
  async function readPackets(channel, state, reader) {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      const buf = new Uint8Array(state.pending.length + value.length)
      buf.set(state.pending)
      buf.set(value, state.pending.length)
      let offset = 0
      while (buf.length - offset >= 4) {
        const len = new DataView(buf.buffer, offset).getUint32(0)
        if (buf.length - offset - 4 < len) break
        if (!options.alive(channel)) {
          inflaters.delete(channel)
          reader.cancel().catch(() => {})
          return
        }
        deliver(
          channel,
          state.index++,
          buf.slice(offset + 4, offset + 4 + len).buffer
        )
        offset += 4 + len
      }
      state.pending = buf.slice(offset)
    }
  }
  function closeInflater(channel) {
    const inflater = inflaters.get(channel)
    if (!inflater) return
    inflaters.delete(channel)
    inflater.writer.abort().catch(() => {})
  }

  function receiveBinary(buffer) {
    const view = new DataView(buffer)
    const kind = view.getUint8(0)
    if (kind === FRAME_TERMINAL) {
      deliver(view.getUint32(1), view.getUint32(5), buffer.slice(9))
    } else if (kind === FRAME_TERMINAL_DEFLATE) {
      inflate(view.getUint32(1), new Uint8Array(buffer, 5))
    } else if (kind === FRAME_INPUT) {
      acked(view.getUint32(1), Number(view.getBigUint64(5)))
    }
  }

  function channelOf(terminalId, clientId) {
    for (const [channel, state] of terminals) {
      if (state.terminalId === terminalId && state.clientId === clientId)
        return channel
    }
    return undefined
  }
  function sendInput(channel, chunk) {
    const out = new Uint8Array(13 + chunk.bytes.length)
    const view = new DataView(out.buffer)
    out[0] = FRAME_INPUT
    view.setUint32(1, channel)
    view.setBigUint64(5, BigInt(chunk.offset))
    out.set(chunk.bytes, 13)
    terminalLine.send(out)
  }
  function acked(channel, end) {
    const state = terminals.get(channel)
    if (!state) return
    while (
      state.chunks.length &&
      state.chunks[0].offset + state.chunks[0].bytes.length <= end
    ) {
      state.chunks.shift()
    }
  }
  // 专线重连：没确认的输入从原偏移补发（宿主去重）；太旧的丢弃，宿主见偏移跳过就跳过。
  function resendInput() {
    const now = performance.now()
    let dropped = false
    for (const [channel, state] of terminals) {
      state.chunks = state.chunks.filter((chunk) => {
        if (now - chunk.at <= STALE_INPUT_MS) return true
        dropped = true
        return false
      })
      for (const chunk of state.chunks) sendInput(channel, chunk)
    }
    if (dropped) {
      options.notice(
        navigator.language.startsWith("zh")
          ? "离线期间的终端输入未发送"
          : "Terminal input typed while offline was not sent"
      )
    }
  }
  // 宿主丢了 attach：给每路终端一个空包，前端判为无效包而重新同步（重新 attach）。
  function rejectPendingResize(state, error) {
    const pending = state?.pendingResize
    if (!pending) return
    state.pendingResize = null
    for (const waiter of pending.waiters) waiter.reject(error)
  }
  function flushPendingResizes() {
    if (disposed || (!up && lostAt !== null) || terminalLine.isReconnecting()) {
      return
    }
    for (const [channel, state] of terminals) {
      const pending = state.pendingResize
      if (!pending) continue
      state.pendingResize = null
      ipc(
        "terminal_resize_attached",
        { ch: channel, rows: pending.rows, cols: pending.cols },
        pending.headers,
        undefined,
        true
      ).then(
        (result) => {
          for (const waiter of pending.waiters) waiter.resolve(result)
        },
        (error) => {
          for (const waiter of pending.waiters) waiter.reject(error)
        }
      )
    }
  }
  function resyncTerminals() {
    const all = [...terminals]
    terminals.clear()
    for (const [channel, state] of all) {
      rejectPendingResize(state, NOT_ATTACHED)
      closeInflater(channel)
      options.deliver(channel, {
        index: state.next,
        message: new ArrayBuffer(0),
      })
    }
  }

  const NOT_ATTACHED = "The terminal is not attached on this connection."

  /** 终端调用（attach / 写入 / resize / detach）；不是终端调用返回 `undefined`。 */
  function terminal(cmd, payload, headers) {
    if (cmd === "terminal_attach_channel") {
      const channel = channelOfOutput(payload.onOutput)
      terminals.set(channel, {
        terminalId: payload.terminalId,
        clientId: payload.clientId,
        offset: 0,
        chunks: [],
        next: 0,
        pendingResize: null,
      })
      return ipc(cmd, payload, headers, undefined, true).catch((error) => {
        terminals.delete(channel)
        throw error
      })
    }
    if (cmd === "terminal_write_attached_raw") {
      const channel = channelOf(
        decodeURIComponent(headers["x-berth-terminal-id"] || ""),
        decodeURIComponent(headers["x-berth-client-id"] || "")
      )
      if (channel === undefined) return Promise.reject(NOT_ATTACHED)
      const state = terminals.get(channel)
      const chunk = {
        offset: state.offset,
        bytes: serialize(payload).data.slice(),
        at: performance.now(),
      }
      state.offset += chunk.bytes.length
      state.chunks.push(chunk)
      sendInput(channel, chunk)
      return Promise.resolve(null)
    }
    if (cmd === "terminal_resize_attached") {
      const channel = channelOf(payload.terminalId, payload.clientId)
      if (channel === undefined) return Promise.reject(NOT_ATTACHED)
      const state = terminals.get(channel)
      // 外部权威报 offline / unavailable：不排队，立即失败。
      if (lineError && !up) return Promise.reject(lineFailed(lineError))
      // 断线或终端专线重连期间，只保留最新一次 (cols, rows)，待链路恢复后合并发送一次最终尺寸。
      if ((!up && lostAt !== null) || terminalLine.isReconnecting()) {
        if (disposed) return Promise.reject(abortError())
        if (!state.pendingResize) {
          state.pendingResize = {
            rows: payload.rows,
            cols: payload.cols,
            headers,
            waiters: [],
          }
        } else {
          state.pendingResize.rows = payload.rows
          state.pendingResize.cols = payload.cols
          state.pendingResize.headers = headers
        }
        return new Promise((resolve, reject) => {
          state.pendingResize.waiters.push({ resolve, reject })
        })
      }
      return ipc(
        cmd,
        { ch: channel, rows: payload.rows, cols: payload.cols },
        headers,
        undefined,
        true
      )
    }
    if (cmd === "terminal_detach") {
      const channel = channelOf(payload.terminalId, payload.clientId)
      if (channel !== undefined) {
        rejectPendingResize(terminals.get(channel), NOT_ATTACHED)
        terminals.delete(channel)
        closeInflater(channel)
      }
      return ipc(cmd, payload, headers, undefined, true)
    }
    return undefined
  }

  // 专线：一条 WebSocket，断了就退避重连，新连接接管宿主上的队列，断线期间的消息补发。
  function createTerminalLine() {
    // 当前连接；地址还在取（`options.base` 异步）时是一个占位对象。
    let socket = null
    // 收到的数据消息条数（不含 resumed 与心跳）：重连时告诉宿主，旧连接上丢的由它补发。
    let received = 0
    let everConnected = false
    let retryDelay = 0
    let retryTimer = null
    let idleTimer = null
    let lostAt = null
    let lastReceivedAt = performance.now()
    let lagGraceUsed = false
    // 在途 ping 的发出时间；收到 pong 清空。
    let pingAt = null
    let attempts = 0
    let termGen = 0
    let connectStartedAt = 0
    let lastConnectMs = 0
    let lastOutageMs = 0
    const line = {
      open: false,
      isReconnecting: () => everConnected && !line.open,
      diagnostics: () => ({
        gen: termGen,
        activeConnections: line.open ? 1 : 0,
        pendingReconnects:
          (socket !== null && !line.open) || retryTimer !== null ? 1 : 0,
        attempts,
        lastConnectMs,
        lastOutageMs,
      }),
      send(data) {
        if (line.open) socket.send(data)
        return line.open
      },
      ping,
      wake,
      // 宿主端点切换（如开发态热替换）：主动放弃旧 WS 并立刻以最新 base() 重连，不走退避等待。
      reconnect() {
        if (disposed) return
        clearTimeout(retryTimer)
        retryTimer = null
        clearTimeout(idleTimer)
        idleTimer = null
        const prev = socket
        socket = null
        line.open = false
        retryDelay = 0
        received = 0
        if (prev instanceof WebSocket) {
          try {
            prev.close(4001, "host-changed")
          } catch {
            // 已关闭。
          }
        }
        connect()
      },
      silentSince: () => lastReceivedAt,
      // 进后台：不再 ping，看门狗换回宿主心跳的节奏。
      relax() {
        if (line.open) watchdog(socket, IDLE_MS, "silent")
      },
      close(code, reason) {
        if (socket instanceof WebSocket) socket.close(code, reason)
      },
      dispose() {
        clearTimeout(retryTimer)
        retryTimer = null
        clearTimeout(idleTimer)
        idleTimer = null
        line.open = false
        line.close(4000, "bye")
        socket = null
      },
    }
    function watchdog(ws, ms, reason) {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        if (
          reason === "silent" &&
          socket === ws &&
          line.open &&
          !lagGraceUsed &&
          worstLag(lastReceivedAt) >= LAG_GRACE_THRESHOLD_MS
        ) {
          lagGraceUsed = true
          pingAt = null
          ping()
          if (socket === ws) watchdog(ws, PROBE_MS, "probe")
          return
        }
        drop(ws, reason)
      }, ms)
    }
    function connect() {
      clearTimeout(retryTimer)
      retryTimer = null
      // 单飞保护：已有活跃连接或在途建连时绝不并发开第二条 WS，防止互相触发 takeover 循环。
      if (disposed || socket !== null) return
      termGen += 1
      const currentGen = termGen
      attempts += 1
      connectStartedAt = performance.now()
      const pending = {}
      socket = pending
      Promise.resolve()
        .then(() => options.base())
        .then(
          (base) => {
            if (socket === pending) open(base, currentGen)
          },
          () => {
            if (socket === pending) {
              socket = null
              retry()
            }
          }
        )
    }
    function open(base, wsGen) {
      const ws = new WebSocket(
        `${base.replace(/^http/, "ws")}/__berth/term?client=${page}&received=${received}${DEFLATE ? "&z=1" : ""}`
      )
      ws.binaryType = "arraybuffer"
      socket = ws
      watchdog(ws, CONNECT_MS, "connect timeout")
      ws.onopen = () => {
        if (socket !== ws) return
        line.open = true
        lastReceivedAt = performance.now()
        lastConnectMs = Math.max(
          0,
          Math.round(lastReceivedAt - connectStartedAt)
        )
        lagGraceUsed = false
        pingAt = null
        retryDelay = 0
        watchdog(ws, foreground() ? DEAD_MS : IDLE_MS, "silent")
      }
      ws.onmessage = (event) => {
        if (socket !== ws) return
        lastReceivedAt = performance.now()
        lagGraceUsed = false
        watchdog(ws, foreground() ? DEAD_MS : IDLE_MS, "silent")
        if (typeof event.data !== "string") {
          received += 1
          receiveBinary(event.data)
          return
        }
        const message = JSON.parse(event.data)
        if (message.pong) {
          pingAt = null
          return
        }
        if (message.resumed === undefined) return
        const outage =
          lostAt === null ? 0 : Math.round(performance.now() - lostAt)
        lastOutageMs = outage
        if (outage > LOG_OUTAGE_MS) {
          log(
            `/__berth/term reconnected gen=${wsGen} after ${outage}ms connect=${lastConnectMs}ms attempts=${attempts} resumed=${message.resumed}`
          )
        }
        lostAt = null
        attempts = 0
        if (everConnected && !message.resumed) reset()
        everConnected = true
        resendInput()
        flushPendingResizes()
      }
      ws.onclose = (event) => drop(ws, `close ${event.code}`, wsGen)
    }
    // 弃用这条连接并安排重连；已死的连接 close 可能很久才回调，不等它。
    function drop(ws, reason, wsGen = termGen) {
      if (socket !== ws) return
      const wasOpen = line.open
      socket = null
      line.open = false
      if (wasOpen) {
        const silent = Math.round(performance.now() - lastReceivedAt)
        log(
          `/__berth/term drop ${reasonText(reason)} gen=${wsGen} silent=${silent}ms lag=${worstLag(lastReceivedAt)}ms visible=${foreground()}`
        )
      }
      clearTimeout(idleTimer)
      idleTimer = null
      try {
        ws.close()
      } catch {
        // 已关闭。
      }
      retry()
    }
    function retry() {
      // 单飞保护：已有连接或已排程重连定时器时不再重复调度。
      if (disposed || socket !== null || retryTimer !== null) return
      if (lostAt === null) lostAt = performance.now()
      // 外部权威报不通：不排重连，等它报 `online` 时 `wake` 立即重连。
      if (liveness && lineState?.state !== "online") return
      const delay = jitterDelay(retryDelay)
      retryDelay = nextBackoffDelay(retryDelay)
      retryTimer = setTimeout(() => {
        retryTimer = null
        connect()
      }, delay)
    }
    function ping() {
      if (!line.open) return
      if (pingAt !== null) {
        if (performance.now() - pingAt > DEAD_MS) {
          if (
            !lagGraceUsed &&
            worstLag(lastReceivedAt) >= LAG_GRACE_THRESHOLD_MS
          ) {
            lagGraceUsed = true
            pingAt = performance.now()
            try {
              socket.send("ping")
            } catch {
              drop(socket, "ping failed")
            }
            return
          }
          drop(socket, "no pong")
        }
        return
      }
      pingAt = performance.now()
      try {
        socket.send("ping")
      } catch {
        drop(socket, "ping failed")
      }
    }
    // 线路可能刚恢复：没连着就立刻重连（不等退避）；连着就探测，死了再重建。
    function wake() {
      if (disposed) return
      if (!socket) {
        clearTimeout(retryTimer)
        retryTimer = null
        retryDelay = 0
        connect()
        return
      }
      if (!line.open) return
      const ws = socket
      pingAt = null
      ping()
      if (socket === ws) watchdog(ws, PROBE_MS, "probe")
    }
    // 有外部权威时等它第一次报 `online` 再连（`applyLine` 调 `wake`）。
    if (!liveness) connect()
    return line
  }

  function reset() {
    resyncTerminals()
    options.onReset()
  }

  const terminalLine = createTerminalLine()
  if (!liveness) openEvents()

  // 前台探测命令线：DEAD_MS 没回音判死（没通时由 `probe` 退避探测）。
  // 若期间主线程发生明显卡顿，给予一次宽限探测避免假断线重连雪崩。
  // 本机回环地址跳过每 2s 的 HTTP `GET /__berth/ping`，保留 WS 自身连接状态与重连逻辑。
  intervals.push(
    setInterval(() => {
      if (!foreground()) return
      terminalLine.ping()
      // 本机回环、或通断由外部权威给出时不发命令线 HTTP ping。
      if (liveness || isLoopbackSession()) return
      if (pinging || !up) return
      pinging = true
      const startedAt = performance.now()
      void ping(DEAD_MS).then((ok) => {
        if (ok || !up || disposed) {
          pinging = false
          return
        }
        const lag = worstLag(Math.min(lastContact, startedAt))
        if (!commandLagGraceUsed && lag >= LAG_GRACE_THRESHOLD_MS) {
          commandLagGraceUsed = true
          log(`commands lag grace lag=${lag}ms`)
          void ping(PROBE_MS).then((graceOk) => {
            pinging = false
            if (!graceOk && up && !disposed) dead("no pong")
          })
          return
        }
        pinging = false
        dead("no pong")
      })
    }, PING_MS)
  )
  // 后台期间不探测、页面也可能被挂起，没收到数据不算卡：从回到前台起算。
  // 仅在调用方实际传入 `options.stall` 回调时创建 1000ms 定时器，未传时不空跑。
  let visibleAt = performance.now()
  if (typeof options.stall === "function") {
    intervals.push(
      setInterval(() => {
        if (!foreground()) return
        const now = performance.now()
        // 终端专线只在有终端挂着时算：没有终端时它被代理重置、重连，用户什么也没少
        const since =
          terminals.size > 0
            ? Math.min(lastContact, terminalLine.silentSince())
            : lastContact
        const silent = now - Math.max(since, visibleAt)
        options.stall(silent >= STALL_SHOW_MS ? Math.round(silent) : 0)
      }, 1000)
    )
  }
  // 页面真正关掉（刷新、关标签页；进 bfcache 不算）：告诉宿主立即丢弃这一页，不等它超时。
  window.addEventListener(
    "pagehide",
    (event) => {
      if (event.persisted) return
      terminalLine.close(4000, "bye")
      if (detachMux) detachMux()
      if (source instanceof EventSource) source.close()
    },
    { signal: life.signal }
  )
  const wakeAll = () => {
    if (disposed) return
    // 通断归外部权威：不在线时什么也不连（唤醒后的复核由调用方向权威发起，如设备会话的 `device.reconnect`）。
    if (liveness && lineState?.state !== "online") return
    terminalLine.wake()
    window.__BERTH_EVENTS_MUX__?.wake()
    if (window.__BERTH_EVENTS_MUX_BY_ORIGIN__) {
      for (const mux of window.__BERTH_EVENTS_MUX_BY_ORIGIN__.values()) {
        mux.wake()
      }
    }
    resumeEvents()
    if (liveness) return
    if (probing) {
      wakeProbeSleep?.()
    } else {
      void ping(PROBE_MS)
    }
  }
  // 事件流没连着就立即重建（不等退避）。
  function resumeEvents() {
    if (source) return
    clearTimeout(eventsRetryTimer)
    eventsRetryTimer = null
    eventsDelay = 0
    openEvents()
  }
  // 宿主端点切换（如开发态热替换）：主动断开旧端口的事件流与终端专线，并立刻按最新 base() 重连。
  const reconnectAll = () => {
    if (disposed) return
    clearTimeout(eventsWatchTimer)
    eventsWatchTimer = null
    clearTimeout(eventsRetryTimer)
    eventsRetryTimer = null
    if (detachMux) {
      detachMux()
      detachMux = null
    }
    if (source instanceof EventSource) {
      source.close()
    }
    source = null
    eventsOpen = false
    eventsDelay = 0
    received = 0
    openEvents()
    terminalLine.reconnect()
    if (probing) {
      wakeProbeSleep?.()
    } else if (!up && !liveness) {
      void ping(PROBE_MS)
    }
  }
  document.addEventListener(
    "visibilitychange",
    () => {
      if (foreground()) {
        visibleAt = performance.now()
        wakeAll()
      } else {
        hiddenAt = performance.now()
        terminalLine.relax()
      }
    },
    { signal: life.signal }
  )
  window.addEventListener("online", wakeAll, { signal: life.signal })

  // 外部权威的状态到达（推送或复核结果）：`online` 放行排队的调用与 resize、立即重建事件流与专线；
  // `offline` / `unavailable` 让新发与排队的调用立即失败；`connecting` 只把命令线标为断着、调用排队。
  let lineNotice = null
  function applyLine(next) {
    if (disposed || !next || typeof next.state !== "string") return
    const was = lineState?.state
    lineState = { state: next.state, reason: next.reason ?? null }
    if (next.state === "online") {
      lineError = null
      lineNotice = null
      contact()
      if (was !== "online") {
        resumeEvents()
        terminalLine.wake()
      }
      return
    }
    if (up) {
      up = false
      log(`commands line ${next.state} gen=${commandsGen}`)
    }
    if (lostAt === null) lostAt = performance.now()
    const failed = next.state === "offline" || next.state === "unavailable"
    if (failed) {
      const code = next.reason || "device.notConnected"
      const error = new Error(code)
      error.code = code
      lineError = error
      if (failers.size > 0) lineFailed(error)
      for (const fail of [...failers]) fail(error)
      for (const state of terminals.values()) rejectPendingResize(state, error)
    } else {
      lineError = null
    }
    // 同一状态重复推送（心跳 RTT 变化也会推）不再通知；首次连接中不带原因（界面不提示）。
    const notice = failed
      ? lineError
      : next.reason || (commandsGen > 0 ? next.state : null)
    const key = `${next.state}:${failed ? lineError.code : notice}`
    if (key === lineNotice) return
    lineNotice = key
    options.onState?.(false, notice)
  }
  const unsubscribeLine = liveness ? liveness.subscribe(applyLine) : null

  return {
    /** 发一条命令（`payload` 按 Tauri IPC 序列化）；终端命令落在专线上；`signal` 中止即取消。 */
    call(cmd, payload, headers = {}, signal) {
      return (
        terminal(cmd, payload, headers) ??
        ipc(cmd, payload, headers, signal, false)
      )
    },
    /** 要收的事件名（全量替换）。 */
    setEvents(names) {
      events = names
      syncSubscriptions()
    },
    /** 记一行到宿主日志。 */
    log,
    /** 立刻探测并重连（跳过退避等待）。 */
    wake: wakeAll,
    /** 宿主地址/端口切换后，主动断开旧连接并立刻按最新 base() 重连。 */
    reconnect: reconnectAll,
    /** 通道追踪诊断快照（连接代次、活跃连接数、在途重连数与耗时）。 */
    diagnostics() {
      return {
        commands: {
          gen: commandsGen,
          activeConnections: up ? 1 : 0,
          pendingReconnects: probing || inFlightPing !== null ? 1 : 0,
          attempts: commandsAttempts,
          lastConnectMs: commandsLastConnectMs,
          lastOutageMs: commandsLastOutageMs,
        },
        events: {
          gen: eventsGen,
          activeConnections: eventsOpen ? 1 : 0,
          pendingReconnects:
            (source !== null && !eventsOpen) || eventsRetryTimer !== null
              ? 1
              : 0,
          attempts: eventsAttempts,
          lastConnectMs: eventsLastConnectMs,
          lastOutageMs: eventsLastOutageMs,
        },
        terminal: terminalLine.diagnostics(),
      }
    },
    get open() {
      return up
    },
    /** 不再使用（如设备已删除）：撤掉定时器、监听与连接，在途与排队的调用以 AbortError 结束。 */
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribeLine?.()
      releaseLagSampler()
      for (const id of intervals) clearInterval(id)
      life.abort()
      clearTimeout(subscribeTimer)
      clearTimeout(eventsWatchTimer)
      eventsWatchTimer = null
      clearTimeout(eventsRetryTimer)
      eventsRetryTimer = null
      wakeProbeSleep?.()
      if (detachMux) {
        detachMux()
        detachMux = null
      }
      if (source instanceof EventSource) source.close()
      source = null
      eventsOpen = false
      for (const state of terminals.values()) {
        rejectPendingResize(state, abortError())
      }
      terminalLine.dispose()
      for (const attempt of inflight) attempt.abort()
      for (const resolve of waiters.splice(0)) resolve()
      inflightCoalesce.clear()
      lastResult.clear()
      lastResultBytes = 0
    },
  }
}
