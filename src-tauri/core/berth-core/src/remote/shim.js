// 浏览器经 URL 打开 Berth 时注入（`remote/mod.rs` 插在 <head> 最前，前面接着协议客户端
// `src/lib/transport/remote-line.js` 的 `createRemoteSession`）：实现 `window.__BERTH_REMOTE__`，
// 让桌面前端通过统一远程桥接运行。连接、补发、终端专线都在协议客户端里。
// - 会动到宿主桌面的调用（窗口、对话框、打开外部程序、更新重启）在这里改成浏览器行为或空操作。
;(function () {
  if (window.__BERTH_REMOTE__) return

  // Next dev 的热更新 WebSocket 连不上宿主，重连 12 次后会整页重载（约 43 秒一次）。
  // 给它一个永远停在 CONNECTING 的假连接：不触发断线，也就不重载；远端要新代码时手动刷新。
  const NativeWebSocket = window.WebSocket
  window.WebSocket = function (url, protocols) {
    if (String(url).includes("/_next/webpack-hmr")) {
      return { readyState: 0, OPEN: 1, send() {}, close() {} }
    }
    return new NativeWebSocket(url, protocols)
  }
  Object.assign(window.WebSocket, NativeWebSocket)
  window.WebSocket.prototype = NativeWebSocket.prototype

  // 终端输出通道注册表：channelId → 回调（接收 `{ index, message }`）
  const terminalChannels = new Map()
  let nextChannelId = 1
  function registerTerminalChannel(handler) {
    const channelId = nextChannelId++
    terminalChannels.set(channelId, handler)
    return {
      channelId,
      ref: `__CHANNEL__:${channelId}`,
      dispose() {
        terminalChannels.delete(channelId)
      },
    }
  }
  function deliverTerminalChannel(channelId, packet) {
    const handler = terminalChannels.get(channelId)
    if (handler) handler(packet)
  }
  function isTerminalChannelAlive(channelId) {
    return terminalChannels.has(channelId)
  }

  // 事件名 → Set<handler>。
  const listeners = new Map()
  function subscribe(event, handler) {
    let set = listeners.get(event)
    const isNew = !set
    if (!set) {
      set = new Set()
      listeners.set(event, set)
    }
    set.add(handler)
    if (isNew) {
      session.setEvents([...listeners.keys()])
    }
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = listeners.get(event)
      if (!current) return
      current.delete(handler)
      if (current.size === 0) {
        listeners.delete(event)
        session.setEvents([...listeners.keys()])
      }
    }
  }

  // 浏览器里没有前端的提示组件可用：一个几秒后消失的浮层。
  function notice(text) {
    const el = document.createElement("div")
    el.textContent = text
    el.style.cssText =
      "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;" +
      "padding:8px 14px;border-radius:8px;background:rgba(0,0,0,.8);color:#fff;" +
      "font:13px system-ui,sans-serif;pointer-events:none"
    document.body.appendChild(el)
    setTimeout(() => el.remove(), 4000)
  }

  // 连接卡住或离线时的唯一状态源：页面底部状态栏可见时由状态栏接管展示，
  // 尚未挂载或状态栏被隐藏（登录页、首屏加载、手机软键盘弹出）时自动回退到顶部兜底浮层。
  let stallEl = null
  let stallTextEl = null
  let connectionStatus = {
    offline: navigator.onLine === false,
    stalledMs: 0,
  }
  const connectionStatusListeners = new Set()
  let connectionStatusHostCount = 0
  const isZh = () => navigator.language.startsWith("zh")
  function removeFallbackStallEl() {
    if (!stallEl) return
    stallEl.remove()
    stallEl = null
    stallTextEl = null
  }
  function ensureStallEl() {
    if (stallEl) return stallEl
    stallEl = document.createElement("div")
    stallEl.setAttribute("role", "status")
    stallEl.style.cssText =
      "position:fixed;left:50%;top:calc(env(safe-area-inset-top) + 6px);transform:translateX(-50%);" +
      "z-index:2147483647;display:flex;align-items:center;gap:8px;padding:4px 10px 4px 12px;" +
      "border-radius:999px;background:rgba(180,83,9,.94);color:#fff;" +
      "font:12px system-ui,sans-serif;white-space:nowrap;box-shadow:0 2px 10px rgba(0,0,0,.22)"
    stallTextEl = document.createElement("span")
    const retryBtn = document.createElement("button")
    retryBtn.type = "button"
    retryBtn.textContent = isZh() ? "重试" : "Retry"
    retryBtn.style.cssText =
      "border:0;border-radius:999px;padding:2px 8px;background:rgba(255,255,255,.22);" +
      "color:#fff;font:inherit;cursor:pointer"
    retryBtn.addEventListener("click", () => {
      session.wake()
    })
    stallEl.append(stallTextEl, retryBtn)
    document.body.appendChild(stallEl)
    return stallEl
  }
  function renderFallbackStall() {
    if (
      connectionStatusHostCount > 0 ||
      (!connectionStatus.offline && connectionStatus.stalledMs === 0)
    ) {
      removeFallbackStallEl()
      return
    }
    ensureStallEl()
    if (connectionStatus.offline) {
      stallTextEl.textContent = isZh() ? "网络已断开" : "Network offline"
      return
    }
    const seconds = Math.floor(connectionStatus.stalledMs / 1000)
    stallTextEl.textContent = isZh()
      ? `连接卡顿：${seconds} 秒未响应`
      : `Stalled: no response (${seconds}s)`
  }
  function emitConnectionStatus() {
    const snapshot = { ...connectionStatus }
    for (const handler of [...connectionStatusListeners]) {
      try {
        handler(snapshot)
      } catch {
        // 单个订阅方异常不影响其他订阅方与兜底渲染
      }
    }
    renderFallbackStall()
  }
  function stall(ms) {
    const offline = navigator.onLine === false
    const stalledMs = !offline && ms > 0 ? Math.floor(ms) : 0
    if (
      connectionStatus.offline === offline &&
      connectionStatus.stalledMs === stalledMs
    ) {
      return
    }
    connectionStatus = { offline, stalledMs }
    emitConnectionStatus()
  }
  function subscribeConnectionStatus(handler) {
    connectionStatusListeners.add(handler)
    try {
      handler({ ...connectionStatus })
    } catch {
      // ignore
    }
    return () => {
      connectionStatusListeners.delete(handler)
    }
  }
  function claimConnectionStatusHost() {
    let active = true
    connectionStatusHostCount += 1
    renderFallbackStall()
    return () => {
      if (!active) return
      active = false
      connectionStatusHostCount = Math.max(0, connectionStatusHostCount - 1)
      renderFallbackStall()
    }
  }
  function retryConnection() {
    session.wake()
  }
  window.addEventListener("offline", () => stall(1))
  window.addEventListener("online", () => stall(0))

  const session = createRemoteSession({
    base: () => location.origin,
    deliver: deliverTerminalChannel,
    alive: isTerminalChannelAlive,
    onEvent(name, payload) {
      const set = listeners.get(name)
      if (!set) return
      for (const handler of [...set]) {
        handler(payload)
      }
    },
    // 宿主丢了这一页的状态（重启、掉线太久、断线超过 5 分钟期间有事件、事件溢出）：界面已不可信，
    // 整页重载拿最新状态；登录失效时重载即回到登录页。
    onReset: () => location.reload(),
    notice,
    stall,
  })

  const WINDOW_READS =
    /^(is_|inner_|outer_|scale_factor|title$|theme$|current_monitor|primary_monitor|available_monitors|monitor_from_point|cursor_position|get_)/
  const BROWSER_UNAVAILABLE = new Set(["perform_app_update", "restart_app"])
  const HOST_ONLY_NOOPS = new Set([
    "open_logs_dir",
    "update_traffic_light_position",
    "send_notification",
    // 宿主托盘菜单的语言跟宿主走，不跟浏览器的语言
    "set_tray_locale",
  ])

  // 返回 undefined 表示交给宿主执行。
  function intercept(cmd, args) {
    if (BROWSER_UNAVAILABLE.has(cmd)) {
      throw "Not available in the browser; use the Berth desktop app."
    }
    if (HOST_ONLY_NOOPS.has(cmd)) return null
    const [, plugin, command] = /^plugin:([^|]+)\|(.+)$/.exec(cmd) || []
    if (!plugin) return undefined
    switch (plugin) {
      case "window":
      case "webview":
        if (WINDOW_READS.test(command)) return undefined
        // 浏览器打开的提交 / 推送等子页：关闭即关掉这个标签页。
        if ((command === "close" || command === "destroy") && window.opener) {
          window.close()
        }
        return null
      case "dialog":
        if (command === "message") {
          window.alert(args.message)
          return "Ok"
        }
        if (command === "ask" || command === "confirm") {
          return window.confirm(args.message)
        }
        // 文件选择框只能开在宿主桌面上：浏览器里按取消处理。
        return null
      case "opener":
        if (command === "open_url") window.open(args.url, "_blank", "noopener")
        return null
      case "process":
      case "updater":
      case "notification":
        return null
      default:
        return undefined
    }
  }

  function invoke(cmd, payload = {}, options) {
    try {
      const local = intercept(cmd, payload || {})
      if (local !== undefined) return Promise.resolve(local)
    } catch (error) {
      return Promise.reject(error)
    }
    const headers = Object.fromEntries(
      new Headers((options && options.headers) || {})
    )
    return session.call(
      cmd,
      payload || {},
      headers,
      options && options.signal,
      options && options.onCall
    )
  }

  // 页面报错记到宿主日志：远端浏览器（iPad Safari 等）不便打开开发者工具。
  function report(kind, error) {
    // Safari 的 stack 不含 message，单独拼上，否则日志与下面的匹配都只剩位置。
    const message = error && error.message ? `${error.message}\n` : ""
    const text = error && error.stack ? message + error.stack : String(error)
    session.log(
      `${kind} ${location.pathname} ${navigator.userAgent}\n${text}`.slice(
        0,
        4000
      )
    )
    // dev 前端改过代码：本页没有热更新（见上方 WebSocket），按需加载的新代码块与旧模块对不上。
    // 手机唤醒时网络未就绪或 chunk 已换代，按需加载会 `Failed to load chunk`，同样重载。
    // 整页重载拿新代码；60 秒内只重载一次，真有 bug 时不至于循环刷新。有未保存内容时不自动重载
    // （iOS Safari 不弹离开确认，会直接丢掉），由用户在错误面板里点重试。
    if (
      text.includes("module factory is not available") ||
      text.includes("Failed to load chunk")
    ) {
      const last = Number(sessionStorage.getItem("berth-stale-reload") || 0)
      const unsaved = !window.dispatchEvent(
        new Event("beforeunload", { cancelable: true })
      )
      if (!unsaved && Date.now() - last > 60000) {
        sessionStorage.setItem("berth-stale-reload", String(Date.now()))
        location.reload()
      }
    }
  }
  window.addEventListener("error", (event) =>
    report("error", event.error || event.message)
  )
  window.addEventListener("unhandledrejection", (event) =>
    report("rejection", event.reason)
  )

  window.__BERTH_REMOTE__ = {
    isRemote: true,
    invoke,
    subscribe,
    registerTerminalChannel,
    deliverTerminalChannel,
    isTerminalChannelAlive,
    subscribeConnectionStatus,
    claimConnectionStatusHost,
    retryConnection,
  }
})()
