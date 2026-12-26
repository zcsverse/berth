"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const {
  DEFAULT_PARTITION,
  DEFAULT_AUTO_SLEEP_MS,
  SNAPSHOT_SCRIPT,
  createBrowserManager,
  normalizeBrowserUrl,
  resolveBrowserTarget,
  buildFillScript,
  parseKeyCombo,
  readUploadFiles,
  isHostExcluded,
} = require("./browser-manager.cjs")

/** 创建可控的 Mock Electron 环境（WebContentsView + session + BrowserWindow） */
function createMockEnv({
  mainUrl = "berth-app://app/",
  hostBaseUrl = "http://127.0.0.1:45678",
  sleepPolicy,
  dirtyExemptionInitialBackoffMs,
  dirtyExemptionMaxBackoffMs,
} = {}) {
  let nextWcId = 100
  const createdViews = []
  const partitionSessions = new Map()

  const getSession = (partition) => {
    if (!partitionSessions.has(partition)) {
      const sess = new EventEmitter()
      sess.partition = partition
      partitionSessions.set(partition, sess)
    }
    return partitionSessions.get(partition)
  }

  class MockWebContents extends EventEmitter {
    constructor(opts) {
      super()
      this.id = nextWcId++
      this.opts = opts
      this.destroyed = false
      this.currentUrl = ""
      this.history = []
      this.historyIndex = -1
      this.loading = false
      this.devtoolsOpen = false
      this.zoomFactor = 1
      this.windowOpenHandler = null
      this.findCalls = []
      this.inputEvents = []
      this.insertedTexts = []
      this.insertedCss = new Map()
      this.nextCssKey = 1
      this.evalImpl = async (script) => ({ executed: script })
      this.frameCounter = 0
      this.fixedFrame = null
      this.backgroundThrottling = null
      this.throttlingHistory = []
      this.audible = false
      this.scrollPosition = { x: 0, y: 0 }
      this.restoredScrolls = []
      this.dirtyFormResult = null // 默认 null（无法判断），测试可设为 { dirty: false } / { dirty: true } / "throw"
      this.dirtyFormCheckCount = 0

      this.navigationHistory = {
        canGoBack: () => this.historyIndex > 0,
        canGoForward: () =>
          this.historyIndex >= 0 && this.historyIndex < this.history.length - 1,
        goBack: () => {
          if (this.historyIndex > 0) {
            this.historyIndex -= 1
            this.currentUrl = this.history[this.historyIndex]
          }
        },
        goForward: () => {
          if (this.historyIndex < this.history.length - 1) {
            this.historyIndex += 1
            this.currentUrl = this.history[this.historyIndex]
          }
        },
      }
    }

    isDestroyed() {
      return this.destroyed
    }

    getURL() {
      return this.currentUrl
    }

    isLoading() {
      return this.loading
    }

    setWindowOpenHandler(fn) {
      this.windowOpenHandler = fn
    }

    async loadURL(url) {
      this.loading = true
      this.emit("did-start-loading")
      this.currentUrl = url
      this.history = this.history.slice(0, this.historyIndex + 1)
      this.history.push(url)
      this.historyIndex = this.history.length - 1
      this.emit("did-navigate", {}, url)
      this.loading = false
      this.emit("did-stop-loading")
    }

    reload() {
      this.reloadedCount = (this.reloadedCount || 0) + 1
    }

    stop() {
      this.loading = false
      this.stoppedCount = (this.stoppedCount || 0) + 1
    }

    isDevToolsOpened() {
      return this.devtoolsOpen
    }

    openDevTools() {
      this.devtoolsOpen = true
    }

    closeDevTools() {
      this.devtoolsOpen = false
    }

    findInPage(query, options) {
      this.findCalls.push({ type: "find", query, options })
    }

    stopFindInPage(action) {
      this.findCalls.push({ type: "stop", action })
    }

    getZoomFactor() {
      return this.zoomFactor
    }

    setZoomFactor(factor) {
      this.zoomFactor = factor
    }

    async insertCSS(css) {
      const key = `css-${this.nextCssKey++}`
      this.insertedCss.set(key, css)
      return key
    }

    async removeInsertedCSS(key) {
      this.insertedCss.delete(key)
    }

    setBackgroundThrottling(allowed) {
      this.backgroundThrottling = Boolean(allowed)
      this.throttlingHistory.push(this.backgroundThrottling)
    }

    isCurrentlyAudible() {
      return Boolean(this.audible)
    }

    async executeJavaScript(script) {
      const s = String(script || "")
      if (s.includes("window.scrollTo(")) {
        const m = s.match(/window\.scrollTo\((\d+),\s*(\d+)\)/)
        if (m) {
          const pos = { x: Number(m[1]), y: Number(m[2]) }
          this.scrollPosition = pos
          this.restoredScrolls.push(pos)
        }
        return undefined
      }
      if (s.includes("window.scrollX") && s.includes("scrollY")) {
        return {
          scrollX: this.scrollPosition.x,
          scrollY: this.scrollPosition.y,
        }
      }
      if (s.includes("window.onbeforeunload") && s.includes("defaultChecked")) {
        this.dirtyFormCheckCount += 1
        if (this.dirtyFormResult === "throw") throw new Error("CSP blocked")
        if (this.dirtyFormResult !== null) return this.dirtyFormResult
      }
      return this.evalImpl(script)
    }

    async capturePage() {
      this.frameCounter += 1
      const text = this.fixedFrame ?? `frame-${this.frameCounter}`
      return {
        toJPEG: (quality) => Buffer.from(`${text}:q${quality}`),
      }
    }

    sendInputEvent(evt) {
      this.inputEvents.push(evt)
    }

    async insertText(text) {
      this.insertedTexts.push(text)
    }

    close() {
      this.destroyed = true
      this.devtoolsOpen = false
      this.emit("destroyed")
    }
  }

  class MockWebContentsView {
    constructor(options) {
      this.options = options
      this.webContents = new MockWebContents(options)
      this.bounds = { x: 0, y: 0, width: 0, height: 0 }
      this.visible = true
      createdViews.push(this)
    }

    setBounds(rect) {
      this.bounds = { ...rect }
    }

    setVisible(v) {
      this.visible = Boolean(v)
    }
  }

  const hostContents = new EventEmitter()
  hostContents.id = 1
  hostContents.getURL = () => mainUrl
  const mainWindow = { isDestroyed: () => false, webContents: hostContents }

  const events = []
  // 模拟渲染端固定层：按 browser://guest 建出 / 移除 <webview>。autoAttach=false 时由测试手动接上
  const layer = { autoAttach: true, guests: new Map() }
  const allContents = new Map()
  const attachGuest = (tabId) => {
    const webPreferences = {
      partition: DEFAULT_PARTITION,
      preload: "/evil.js",
      nodeIntegration: true,
    }
    const event = { preventDefault: () => (event.prevented = true) }
    hostContents.emit("will-attach-webview", event, webPreferences, {
      src: "about:blank",
      preload: "/evil.js",
    })
    if (event.prevented) return Promise.resolve({ attached: false })
    const view = new MockWebContentsView({ webPreferences })
    const wc = view.webContents
    allContents.set(wc.id, wc)
    layer.guests.set(tabId, wc)
    hostContents.emit("did-attach-webview", {}, wc)
    return manager.handleAction("attach_guest", {
      tabId,
      webContentsId: wc.id,
    })
  }
  const onGuestEvent = ({ tabId, mounted }) => {
    if (mounted) {
      if (layer.autoAttach && !layer.guests.has(tabId)) void attachGuest(tabId)
      return
    }
    const wc = layer.guests.get(tabId)
    layer.guests.delete(tabId)
    wc?.close()
  }
  // 弹出过的系统菜单与写进剪贴板的文字
  const menus = []
  const copied = []
  const manager = createBrowserManager({
    mainWindow,
    hostBaseUrl,
    getLocale: () => "zh-CN",
    guestPreload: "/berth/browser-guest-preload.cjs",
    sleepPolicy,
    dirtyExemptionInitialBackoffMs,
    dirtyExemptionMaxBackoffMs,
    sendBrowserEvent: (event, payload) => {
      events.push({ event, payload })
      if (event === "browser://guest") onGuestEvent(payload)
    },
    electron: {
      WebContentsView: MockWebContentsView,
      webContents: { fromId: (id) => allContents.get(id) },
      session: { fromPartition: getSession },
      Menu: {
        buildFromTemplate: (items) => ({
          popup: (options) => menus.push({ items, options }),
        }),
      },
      clipboard: { writeText: (text) => copied.push(text) },
    },
  })

  return {
    manager,
    mainWindow,
    layer,
    attachGuest,
    allContents,
    createdViews,
    events,
    getSession,
    menus,
    copied,
  }
}

test("工具函数：URL 规范化与 @eN 选择器解析", () => {
  assert.equal(normalizeBrowserUrl(":3000"), "http://localhost:3000/")
  assert.equal(
    normalizeBrowserUrl("localhost:5173/app"),
    "http://localhost:5173/app"
  )
  assert.equal(normalizeBrowserUrl("example.com"), "https://example.com/")
  assert.throws(
    () => normalizeBrowserUrl("javascript:alert(1)"),
    /Blocked browser URL protocol/
  )
  assert.throws(
    () => normalizeBrowserUrl("berth-app://app/"),
    /Blocked browser URL protocol/
  )

  assert.deepEqual(resolveBrowserTarget("@e12"), {
    frameId: null,
    selector: '[data-berth-ref="e12"]',
  })
  assert.deepEqual(resolveBrowserTarget("ref=e3"), {
    frameId: null,
    selector: '[data-berth-ref="e3"]',
  })
  assert.deepEqual(resolveBrowserTarget("@f2:e5"), {
    frameId: "f2",
    selector: '[data-berth-ref="e5"]',
  })
  assert.deepEqual(resolveBrowserTarget("button.primary"), {
    frameId: null,
    selector: "button.primary",
  })
})

test("Phase 1：Tab 生命周期、摆放乱序去重与导航栈", async () => {
  const { manager, createdViews, events } = createMockEnv()
  assert.equal(manager.isAvailable(), true)

  // 创建 Tab 1 与 Tab 2
  const r1 = await manager.handleAction("open", {
    tabId: "browser:t1",
    url: "https://example.com",
    x: 10,
    y: 20,
    width: 800,
    height: 600,
    visible: true,
    seq: 10,
  })
  assert.equal(r1.reused, false)
  assert.equal(r1.url, "https://example.com/")
  assert.equal(createdViews.length, 1)

  const r2 = await manager.handleAction("open", {
    tabId: "browser:t2",
    url: "https://nodejs.org",
    x: 10,
    y: 20,
    width: 800,
    height: 600,
    visible: true,
    seq: 11,
  })
  assert.equal(r2.reused, false)

  // 过期的 seq 应被丢弃
  const stale = await manager.handleAction("bounds", {
    tabId: "browser:t1",
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    visible: false,
    seq: 5,
  })
  assert.equal(stale.accepted, false)
  const t1 = async () =>
    (await manager.handleAction("list")).tabs.find(
      (tab) => tab.tabId === "browser:t1"
    )
  assert.equal((await t1()).width, 800)
  assert.equal((await t1()).visible, true)

  const updated = await manager.handleAction("bounds", {
    tabId: "browser:t1",
    x: 15,
    y: 25,
    width: 900,
    height: 700,
    visible: true,
    seq: 20,
  })
  assert.equal(updated.accepted, true)
  assert.equal(updated.visible, true)
  assert.equal((await t1()).width, 900)

  // 导航、前进后退、刷新、停止、nav_state
  await manager.handleAction("navigate", {
    tabId: "browser:t1",
    url: "https://example.com/docs",
  })
  let nav = await manager.handleAction("nav_state", { tabId: "browser:t1" })
  assert.deepEqual(nav, {
    canGoBack: true,
    canGoForward: false,
    isLoading: false,
    url: "https://example.com/docs",
    navigationRevision: 2,
  })

  await manager.handleAction("back", { tabId: "browser:t1" })
  nav = await manager.handleAction("nav_state", { tabId: "browser:t1" })
  assert.deepEqual(nav, {
    canGoBack: false,
    canGoForward: true,
    isLoading: false,
    url: "https://example.com/",
    navigationRevision: 2,
  })

  await manager.handleAction("forward", { tabId: "browser:t1" })
  await manager.handleAction("reload", { tabId: "browser:t1" })
  await manager.handleAction("stop", { tabId: "browser:t1" })
  assert.equal(createdViews[0].webContents.reloadedCount, 1)
  assert.equal(createdViews[0].webContents.stoppedCount, 1)

  // 标题变更转发
  createdViews[0].webContents.emit("page-title-updated", {}, "Docs Page")
  assert.ok(
    events.some(
      (e) =>
        e.event === "browser://title-changed" && e.payload.title === "Docs Page"
    )
  )

  // list 与 close
  const listed = await manager.handleAction("list")
  assert.equal(listed.tabs.length, 2)
  await manager.handleAction("close", { tabId: "browser:t1" })
  assert.equal(createdViews[0].webContents.isDestroyed(), true)
  assert.equal((await manager.handleAction("list")).tabs.length, 1)

  manager.dispose()
})

test("Phase 2：安全隔离分区、只有 Berth 自己的 preload、防自嵌套、弹窗拦截与下载事件", async () => {
  const { manager, createdViews, events, getSession } = createMockEnv({
    mainUrl: "http://127.0.0.1:3000/workspace",
    hostBaseUrl: "http://127.0.0.1:45678",
  })

  await manager.handleAction("open", {
    tabId: "browser:sec",
    url: "https://example.com",
  })
  const view = createdViews[0]
  const prefs = view.options.webPreferences

  // 严格安全隔离配置
  assert.equal(prefs.partition, DEFAULT_PARTITION)
  assert.equal(prefs.preload, "/berth/browser-guest-preload.cjs")
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.contextIsolation, true)
  assert.equal(prefs.sandbox, true)
  assert.equal(prefs.webSecurity, true)

  // 防自嵌套：拒绝 berth-app://、file://、主页面 origin 与 hostBaseUrl origin
  await assert.rejects(() =>
    manager.handleAction("navigate", {
      tabId: "browser:sec",
      url: "berth-app://app/",
    })
  )
  await assert.rejects(() =>
    manager.handleAction("navigate", {
      tabId: "browser:sec",
      url: "file:///etc/hosts",
    })
  )
  await assert.rejects(() =>
    manager.handleAction("navigate", {
      tabId: "browser:sec",
      url: "http://127.0.0.1:3000/hack",
    })
  )
  await assert.rejects(() =>
    manager.handleAction("navigate", {
      tabId: "browser:sec",
      url: "http://127.0.0.1:45678/api",
    })
  )

  // will-navigate 拦截页面内重定向至主页面
  let prevented = false
  view.webContents.emit(
    "will-navigate",
    {
      preventDefault: () => {
        prevented = true
      },
    },
    "http://127.0.0.1:3000/"
  )
  assert.equal(prevented, true)

  // 网页开新窗口由 browser-src 的弹窗策略处理，用这条规则挡自嵌套
  assert.equal(manager.isUrlAllowed("https://github.com/berth"), true)
  assert.equal(manager.isUrlAllowed("http://127.0.0.1:3000/secret"), false)
  assert.equal(manager.isUrlAllowed("berth-app://app/index.html"), false)

  // 隔离 session 下载事件
  const browserSess = getSession(DEFAULT_PARTITION)
  const dlItem = new EventEmitter()
  dlItem.getFilename = () => "report.pdf"
  dlItem.getSavePath = () => "/tmp/report.pdf"
  browserSess.emit("will-download", {}, dlItem, view.webContents)
  dlItem.emit("done", {}, "completed")
  const dlEvents = events.filter((e) => e.event === "browser://download")
  assert.equal(dlEvents.length, 2)
  assert.equal(dlEvents[0].payload.state, "started")
  assert.equal(dlEvents[1].payload.state, "completed")
  assert.equal(dlEvents[1].payload.fileName, "report.pdf")

  // DevTools、Find、Zoom、Theme Selection
  assert.deepEqual(
    await manager.handleAction("devtools", {
      tabId: "browser:sec",
      mode: "open",
    }),
    { open: true }
  )
  assert.deepEqual(
    await manager.handleAction("devtools", {
      tabId: "browser:sec",
      mode: "toggle",
    }),
    { open: false }
  )
  await manager.handleAction("find", {
    tabId: "browser:sec",
    query: "hello",
    matchCase: true,
  })
  await manager.handleAction("stop_find", { tabId: "browser:sec" })
  assert.equal(view.webContents.findCalls.length, 2)

  assert.deepEqual(
    await manager.handleAction("zoom", { tabId: "browser:sec", mode: "in" }),
    { percent: 110 }
  )
  assert.deepEqual(
    await manager.handleAction("zoom", { tabId: "browser:sec", mode: "reset" }),
    { percent: 100 }
  )
  assert.deepEqual(
    await manager.handleAction("zoom", { tabId: "browser:sec", percent: 150 }),
    { percent: 150 }
  )

  await manager.handleAction("theme_selection", {
    tabId: "browser:sec",
    color: "rgba(0, 120, 255, 0.3)",
  })
  assert.equal(view.webContents.insertedCss.size, 1)

  manager.dispose()
})

test("Phase 3：截图、受控 JS 注入、Console、Click/Fill、权限边界与远程流生命周期", async () => {
  const { manager, createdViews, events, getSession } = createMockEnv()

  await manager.handleAction("open", {
    tabId: "browser:main",
    url: "https://example.com",
    width: 1024,
    height: 768,
    visible: true,
  })
  const wc = createdViews[0].webContents

  // Console 事件收集（忽略 info，保留 warning 与 error）
  wc.emit("console-message", { level: "info", message: "ignored info" })
  wc.emit("console-message", { level: "warning", message: "warn msg" })
  wc.emit("console-message", { level: "error", message: "error msg" })
  const logs = await manager.handleAction("console", { tabId: "browser:main" })
  assert.equal(logs.length, 2)
  assert.equal(logs[0].level, "warn")
  assert.equal(logs[1].level, "error")

  // 截图与 eval
  const shot = await manager.handleAction("screenshot", {
    tabId: "browser:main",
    quality: 80,
  })
  assert.ok(shot.dataUrl.startsWith("data:image/jpeg;base64,"))
  assert.equal(shot.width, 1024)

  wc.evalImpl = async (script) => ({
    ok: true,
    hasRef: script.includes(JSON.stringify('[data-berth-ref="e5"]')),
  })
  const evalRes = await manager.handleAction("eval", {
    tabId: "browser:main",
    js: "1 + 1",
  })
  assert.equal(evalRes.ok, true)

  const clickRes = await manager.handleAction(
    "click",
    { tabId: "browser:main", selector: "@e5" },
    "cli"
  )
  assert.equal(clickRes.hasRef, true)

  // CLI 权限：禁止 eval / bounds / devtools，禁止对不可见 Tab 执行 click
  await assert.rejects(
    () =>
      manager.handleAction("eval", { tabId: "browser:main", js: "1" }, "cli"),
    /Unsupported/
  )
  await assert.rejects(
    () => manager.handleAction("bounds", { tabId: "browser:main" }, "cli"),
    /Unsupported/
  )
  await assert.rejects(
    () =>
      manager.handleAction(
        "eval",
        { tabId: "browser:main", js: "1" },
        "remote"
      ),
    /Unsupported/
  )

  // CLI 无 tabId open 自动生成 agent Tab 并推送 browser://open-tab，且隐藏 Tab 禁止 click
  const agentTab = await manager.handleAction(
    "open",
    { url: "https://example.org" },
    "cli"
  )
  assert.ok(agentTab.tabId.startsWith("browser:agent-"))
  assert.ok(
    events.some(
      (e) =>
        e.event === "browser://open-tab" && e.payload.tabId === agentTab.tabId
    )
  )
  await assert.rejects(
    () =>
      manager.handleAction(
        "click",
        { tabId: agentTab.tabId, selector: "@e1" },
        "cli"
      ),
    /not visible/
  )

  // 远程 mouse / input
  await manager.handleAction(
    "mouse",
    { tabId: "browser:main", x: 100, y: 200 },
    "remote"
  )
  await manager.handleAction(
    "mouse",
    { tabId: "browser:main", kind: "wheel", x: 100, y: 200, deltaY: -120 },
    "remote"
  )
  await manager.handleAction(
    "input",
    { tabId: "browser:main", text: "abc", key: "Enter" },
    "remote"
  )
  assert.ok(
    wc.inputEvents.some((e) => e.type === "mouseWheel" && e.deltaY === -120)
  )
  assert.deepEqual(wc.insertedTexts, ["abc"])

  // fetch_rendered：创建临时视图抓取后自动销毁
  const viewsBeforeFetch = createdViews.length
  const fetched = await manager.handleAction(
    "fetch_rendered",
    { url: "https://example.net" },
    "cli"
  )
  assert.ok(fetched)
  assert.equal(createdViews.length, viewsBeforeFetch + 1)
  assert.equal(
    createdViews[createdViews.length - 1].webContents.isDestroyed(),
    true
  )

  // 远程流启停：首帧立即推送，后续按帧变化推送，stopStream 通知 done=true
  const frames = []
  await manager.startStream(
    "stream-1",
    { tabId: "browser:main", fps: 15, quality: 70 },
    (payload, done) => frames.push({ payload, done })
  )
  assert.equal(frames.length, 1)
  assert.equal(frames[0].done, false)
  assert.equal(frames[0].payload.mime, "image/jpeg")

  await new Promise((r) => setTimeout(r, 90))
  assert.ok(frames.length >= 2, "流定时采帧应继续推送变化帧")

  await manager.stopStream("stream-1")
  const lastFrame = frames[frames.length - 1]
  assert.equal(lastFrame.done, true)
  const countAfterStop = frames.length
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(frames.length, countAfterStop, "stopStream 后不应再推送帧")

  // dispose 清理所有视图、流与 session 监听
  const sess = getSession(DEFAULT_PARTITION)
  assert.equal(sess.listenerCount("will-download"), 1)
  manager.dispose()
  assert.equal(manager.isAvailable(), false)
  assert.equal(sess.listenerCount("will-download"), 0)
  assert.equal(wc.isDestroyed(), true)
  await assert.rejects(() => manager.handleAction("list"), /disposed/)
})

test("FR-010：背景降频（非活跃开启 setBackgroundThrottling，切回活跃恢复）", async () => {
  const { manager, createdViews } = createMockEnv()

  await manager.handleAction("open", {
    tabId: "browser:active",
    url: "https://example.com",
    width: 800,
    height: 600,
    visible: true,
  })
  await manager.handleAction("open", {
    tabId: "browser:bg",
    url: "https://nodejs.org",
    width: 800,
    height: 600,
    visible: false,
  })

  // 加载期间不降频，稍后才放开
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(createdViews[0].webContents.backgroundThrottling, false)
  assert.equal(createdViews[1].webContents.backgroundThrottling, true)

  // 将活跃 Tab 切到后台，再切回前台
  await manager.handleAction("bounds", {
    tabId: "browser:active",
    visible: false,
  })
  assert.equal(createdViews[0].webContents.backgroundThrottling, true)

  await manager.handleAction("bounds", {
    tabId: "browser:active",
    visible: true,
  })
  assert.equal(createdViews[0].webContents.backgroundThrottling, false)

  // 将后台 Tab 切到前台
  await manager.handleAction("bounds", { tabId: "browser:bg", visible: true })
  assert.equal(createdViews[1].webContents.backgroundThrottling, false)

  manager.dispose()
})

test("FR-010：手动休眠与唤醒恢复（URL/标题/滚动位置/缩放/隔离登录分区）", async () => {
  const { manager, createdViews, events } = createMockEnv()

  await manager.handleAction("open", {
    tabId: "browser:doc",
    url: "https://docs.example.com/guide",
    x: 20,
    y: 30,
    width: 1000,
    height: 700,
    visible: true,
  })
  const firstView = createdViews[0]
  firstView.webContents.emit("page-title-updated", {}, "Berth Guide")
  firstView.webContents.scrollPosition = { x: 120, y: 1450 }
  await manager.handleAction("zoom", { tabId: "browser:doc", percent: 125 })

  // 手动休眠：销毁底层 WebContentsView，保留逻辑元数据并推送状态更新事件
  const sleepRes = await manager.handleAction("sleep", { tabId: "browser:doc" })
  assert.equal(sleepRes.sleeping, true)
  assert.equal(sleepRes.reason, "manual")
  assert.equal(sleepRes.url, "https://docs.example.com/guide")
  assert.equal(sleepRes.title, "Berth Guide")
  assert.equal(sleepRes.scrollX, 120)
  assert.equal(sleepRes.scrollY, 1450)
  assert.equal(firstView.webContents.isDestroyed(), true)

  assert.ok(
    events.some(
      (e) =>
        e.event === "browser://sleep-changed" &&
        e.payload.tabId === "browser:doc" &&
        e.payload.sleeping === true &&
        e.payload.scrollY === 1450
    )
  )

  // list 仍保留逻辑 Tab 元数据
  const listed = await manager.handleAction("list")
  assert.equal(listed.tabs.length, 1)
  assert.equal(listed.tabs[0].sleeping, true)
  assert.equal(listed.tabs[0].title, "Berth Guide")
  assert.equal(listed.tabs[0].scrollY, 1450)

  // 休眠态下 nav_state 不报错且不强制唤醒
  const navWhileSleeping = await manager.handleAction("nav_state", {
    tabId: "browser:doc",
  })
  assert.equal(navWhileSleeping.sleeping, true)
  assert.equal(createdViews.length, 1)

  // 幂等重复休眠
  const sleepAgain = await manager.handleAction("sleep", {
    tabId: "browser:doc",
  })
  assert.equal(sleepAgain.alreadySleeping, true)

  // 通过 bounds 置可见自动唤醒：重建视图、沿用 persist:berth-browser 分区、恢复 URL/滚动/缩放
  const boundsRes = await manager.handleAction("bounds", {
    tabId: "browser:doc",
    x: 20,
    y: 30,
    width: 1000,
    height: 700,
    visible: true,
  })
  assert.equal(boundsRes.accepted, true)
  assert.equal(boundsRes.visible, true)
  assert.equal(boundsRes.woke, true)
  assert.equal(createdViews.length, 2)

  const wokeView = createdViews[1]
  assert.equal(wokeView.options.webPreferences.partition, DEFAULT_PARTITION)
  assert.equal(wokeView.webContents.getURL(), "https://docs.example.com/guide")
  assert.equal(wokeView.webContents.getZoomFactor(), 1.25)
  assert.deepEqual(wokeView.webContents.restoredScrolls, [{ x: 120, y: 1450 }])
  assert.equal(wokeView.webContents.backgroundThrottling, false)

  assert.ok(
    events.some(
      (e) =>
        e.event === "browser://sleep-changed" &&
        e.payload.tabId === "browser:doc" &&
        e.payload.sleeping === false
    )
  )

  // 再次手动休眠后通过显式 action: "wake" 唤醒
  wokeView.webContents.scrollPosition = { x: 0, y: 640 }
  await manager.handleAction("sleep", { tabId: "browser:doc" })
  const wakeRes = await manager.handleAction("wake", { tabId: "browser:doc" })
  assert.equal(wakeRes.sleeping, false)
  assert.equal(createdViews.length, 3)
  assert.deepEqual(createdViews[2].webContents.restoredScrolls, [
    { x: 0, y: 640 },
  ])

  // 权限边界：CLI 与 remote 不允许调用休眠/策略动作
  await assert.rejects(
    () => manager.handleAction("sleep", { tabId: "browser:doc" }, "cli"),
    /Unsupported/
  )
  await assert.rejects(
    () => manager.handleAction("wake", { tabId: "browser:doc" }, "remote"),
    /Unsupported/
  )
  await assert.rejects(
    () => manager.handleAction("set_sleep_policy", { enabled: false }, "cli"),
    /Unsupported/
  )

  // 休眠中的 Tab 也可以正常 close
  await manager.handleAction("sleep", { tabId: "browser:doc" })
  await manager.handleAction("close", { tabId: "browser:doc" })
  assert.equal((await manager.handleAction("list")).tabs.length, 0)

  manager.dispose()
})

test("隐藏的 Tab 默认不自动销毁：重新加载会丢导航历史与页面内状态", async () => {
  const { manager, createdViews } = createMockEnv({
    sleepPolicy: { idleTimeoutMs: 20, checkIntervalMs: 10 },
  })
  await manager.handleAction("open", {
    tabId: "browser:idle",
    url: "https://example.com/draft",
    visible: false,
  })
  // React 受控输入框里的草稿在脏表单检测里就是「干净」
  createdViews[0].webContents.dirtyFormResult = { dirty: false }
  await new Promise((resolve) => setTimeout(resolve, 120))
  const { tabs } = await manager.handleAction("list")
  assert.equal(tabs[0].sleeping, false)
  assert.equal(createdViews.length, 1)
  manager.dispose()
})

test("FR-010：显式开启后超时自动休眠与策略配置（可动态调整）", async () => {
  const { manager, createdViews, events } = createMockEnv()

  // 验证默认常量为 10 分钟
  assert.equal(DEFAULT_AUTO_SLEEP_MS, 10 * 60 * 1000)

  // 配置短超时以触发自动休眠
  const policy = await manager.handleAction("set_sleep_policy", {
    enabled: true,
    idleTimeoutMs: 40,
    checkIntervalMs: 15,
    excludeHosts: ["Docs.Example.com", "*.figma.com"],
  })
  assert.equal(policy.enabled, true)
  assert.equal(policy.idleTimeoutMs, 40)
  assert.deepEqual(policy.excludeHosts, ["docs.example.com", "*.figma.com"])

  // 主机排除匹配辅助校验
  assert.equal(
    isHostExcluded("https://docs.example.com/a", policy.excludeHosts),
    true
  )
  assert.equal(
    isHostExcluded("https://app.figma.com/file/1", policy.excludeHosts),
    true
  )
  assert.equal(isHostExcluded("https://figma.com/", policy.excludeHosts), true)
  assert.equal(
    isHostExcluded("https://example.org/", policy.excludeHosts),
    false
  )

  // 打开一个干净的后台 Tab
  await manager.handleAction("open", {
    tabId: "browser:idle",
    url: "https://example.org/article",
    visible: false,
  })
  const view = createdViews[0]
  view.webContents.dirtyFormResult = { dirty: false }
  view.webContents.scrollPosition = { x: 0, y: 320 }

  await new Promise((r) => setTimeout(r, 110))

  assert.equal(view.webContents.isDestroyed(), true)
  const listed = await manager.handleAction("list")
  assert.equal(listed.tabs[0].sleeping, true)
  assert.equal(listed.tabs[0].scrollY, 320)
  assert.ok(
    events.some(
      (e) =>
        e.event === "browser://sleep-changed" &&
        e.payload.tabId === "browser:idle" &&
        e.payload.sleeping === true &&
        e.payload.reason === "auto"
    )
  )

  manager.dispose()
})

test("R11 安全豁免白名单：5 类场景均不得被自动销毁", async () => {
  const { manager, createdViews, getSession } = createMockEnv({
    sleepPolicy: {
      enabled: true,
      idleTimeoutMs: 35,
      checkIntervalMs: 15,
      excludeHosts: ["excluded.example.com", "*.notion.so"],
    },
  })

  // 1. 活跃可见 Tab
  await manager.handleAction("open", {
    tabId: "t:visible",
    url: "https://example.com/1",
    visible: true,
  })
  // 2. 正在播放媒体的后台 Tab
  await manager.handleAction("open", {
    tabId: "t:audible",
    url: "https://example.com/2",
    visible: false,
  })
  // 3a. 存在进行中下载的后台 Tab
  await manager.handleAction("open", {
    tabId: "t:download",
    url: "https://example.com/3",
    visible: false,
  })
  // 3b. 存在活跃推流的后台 Tab
  await manager.handleAction("open", {
    tabId: "t:stream",
    url: "https://example.com/4",
    visible: false,
  })
  // 3c. 存在活跃自动化会话的后台 Tab
  await manager.handleAction("open", {
    tabId: "t:auto",
    url: "https://example.com/5",
    visible: false,
  })
  // 4a. 固定页（pinned）
  await manager.handleAction("open", {
    tabId: "t:pinned",
    url: "https://example.com/6",
    visible: false,
    pinned: true,
  })
  // 4b. 命中用户排除站点列表（通配符子域名）
  await manager.handleAction("open", {
    tabId: "t:excluded",
    url: "https://team.notion.so/page",
    visible: false,
  })
  // 5a. 页面检测到未保存表单/脏输入
  await manager.handleAction("open", {
    tabId: "t:dirty",
    url: "https://example.com/7",
    visible: false,
  })
  // 5b. 无法可靠判断脏状态（脚本抛错 / 返回非法结构）-> 保守跳过销毁
  await manager.handleAction("open", {
    tabId: "t:uncertain-throw",
    url: "https://example.com/8",
    visible: false,
  })
  await manager.handleAction("open", {
    tabId: "t:uncertain-shape",
    url: "https://example.com/9",
    visible: false,
  })
  // 对照组：无任何豁免的干净后台 Tab（应被自动休眠）
  await manager.handleAction("open", {
    tabId: "t:clean",
    url: "https://example.com/clean",
    visible: false,
  })

  const byId = new Map()
  const ids = [
    "t:visible",
    "t:audible",
    "t:download",
    "t:stream",
    "t:auto",
    "t:pinned",
    "t:excluded",
    "t:dirty",
    "t:uncertain-throw",
    "t:uncertain-shape",
    "t:clean",
  ]
  ids.forEach((id, i) => byId.set(id, createdViews[i]))

  // 默认把前 7 个和对照组标记为表单干净，确保豁免仅由各自对应条件触发
  for (const id of [
    "t:visible",
    "t:audible",
    "t:download",
    "t:stream",
    "t:auto",
    "t:pinned",
    "t:excluded",
    "t:clean",
  ]) {
    byId.get(id).webContents.dirtyFormResult = { dirty: false }
  }
  byId.get("t:dirty").webContents.dirtyFormResult = {
    dirty: true,
    reason: "textarea-value",
  }
  byId.get("t:uncertain-throw").webContents.dirtyFormResult = "throw"
  byId.get("t:uncertain-shape").webContents.dirtyFormResult = null // 回退到 mock 默认 { executed }，无 boolean dirty

  // 触发豁免条件 2：媒体播放中
  byId.get("t:audible").webContents.audible = true

  // 触发豁免条件 3a：进行中的下载
  const browserSess = getSession(DEFAULT_PARTITION)
  const dlItem = new EventEmitter()
  dlItem.getFilename = () => "archive.zip"
  dlItem.getSavePath = () => "/tmp/archive.zip"
  browserSess.emit(
    "will-download",
    {},
    dlItem,
    byId.get("t:download").webContents
  )

  // 触发豁免条件 3b：活跃推流
  await manager.startStream(
    "stream-keep",
    { tabId: "t:stream", fps: 5 },
    () => {}
  )

  // 触发豁免条件 3c：挂起中的自动化 snapshot
  let finishAutomation
  byId.get("t:auto").webContents.evalImpl = () =>
    new Promise((resolve) => {
      finishAutomation = () =>
        resolve({
          url: "https://example.com/5",
          title: "",
          text: "",
          links: [],
          inputs: [],
          elements: [],
        })
    })
  const pendingSnapshot = manager.handleAction(
    "snapshot",
    { tabId: "t:auto" },
    "cli"
  )

  // 等待超过自动休眠周期
  await new Promise((r) => setTimeout(r, 120))

  // 对照组必须已被自动休眠
  assert.equal(
    byId.get("t:clean").webContents.isDestroyed(),
    true,
    "干净的闲置后台 Tab 应被自动休眠"
  )

  // 全部 5 类 R11 豁免场景均绝不得被自动销毁
  for (const exemptId of [
    "t:visible",
    "t:audible",
    "t:download",
    "t:stream",
    "t:auto",
    "t:pinned",
    "t:excluded",
    "t:dirty",
    "t:uncertain-throw",
    "t:uncertain-shape",
  ]) {
    assert.equal(
      byId.get(exemptId).webContents.isDestroyed(),
      false,
      `R11 豁免 Tab ${exemptId} 绝不可被自动销毁`
    )
  }

  // 验证豁免解除后（下载完成、停止推流、自动化完成）可正常进入自动休眠
  dlItem.emit("done", {}, "completed")
  await manager.stopStream("stream-keep")
  finishAutomation()
  await pendingSnapshot

  await new Promise((r) => setTimeout(r, 110))
  assert.equal(
    byId.get("t:download").webContents.isDestroyed(),
    true,
    "下载完成后应允许自动休眠"
  )
  assert.equal(
    byId.get("t:stream").webContents.isDestroyed(),
    true,
    "停流后应允许自动休眠"
  )
  assert.equal(
    byId.get("t:auto").webContents.isDestroyed(),
    true,
    "自动化结束后应允许自动休眠"
  )

  // 仍处于豁免中的 Tab 依然保持存活
  assert.equal(byId.get("t:visible").webContents.isDestroyed(), false)
  assert.equal(byId.get("t:audible").webContents.isDestroyed(), false)
  assert.equal(byId.get("t:pinned").webContents.isDestroyed(), false)
  assert.equal(byId.get("t:excluded").webContents.isDestroyed(), false)
  assert.equal(byId.get("t:dirty").webContents.isDestroyed(), false)

  manager.dispose()
})

test("P0-7：startStream 按 tabId 共享抓帧管线、Buffer.equals 跳重与 WS 背压丢帧", async () => {
  const { manager, createdViews } = createMockEnv()

  await manager.handleAction("open", {
    tabId: "browser:shared",
    url: "https://example.com/live",
    width: 960,
    height: 600,
    visible: true,
  })
  const wc = createdViews[0].webContents

  // 1. 画面不变时：两路订阅共享同一管线与单次 capturePage()，且只编码一次 base64
  wc.fixedFrame = "static-scene"
  let jpegCalls = 0
  let base64Calls = 0
  const origCapture = wc.capturePage.bind(wc)
  wc.capturePage = async () => {
    const img = await origCapture()
    return {
      toJPEG: (q) => {
        jpegCalls += 1
        const buf = img.toJPEG(q)
        const origToString = buf.toString.bind(buf)
        buf.toString = (...args) => {
          if (args[0] === "base64") base64Calls += 1
          return origToString(...args)
        }
        return buf
      },
    }
  }

  const frames1 = []
  const frames2 = []
  await manager.startStream(
    "s-1",
    { tabId: "browser:shared", fps: 15, quality: 75 },
    (payload, done) => frames1.push({ payload, done })
  )
  await manager.startStream(
    "s-2",
    { tabId: "browser:shared", fps: 10, quality: 70 },
    (payload, done) => frames2.push({ payload, done })
  )

  // s-2 加入时直接复用缓存首帧，不触发第二次 capturePage / base64
  assert.equal(frames1.length, 1)
  assert.equal(frames2.length, 1)
  assert.equal(frames1[0].payload.data, frames2[0].payload.data)
  assert.equal(wc.frameCounter, 1)
  assert.equal(jpegCalls, 1)
  assert.equal(base64Calls, 1)

  // 等待多轮定时采帧，画面字节不变：capturePage 继续轮询，但 Buffer.equals 命中后绝不重编 base64 或推帧
  await new Promise((r) => setTimeout(r, 160))
  assert.ok(wc.frameCounter >= 2)
  assert.equal(frames1.length, 1)
  assert.equal(frames2.length, 1)
  assert.equal(base64Calls, 1, "画面未变化时不得重复执行 toString('base64')")

  // 2. 画面变化时：两路同时收到新帧，但只编码一次 base64
  wc.fixedFrame = "scene-2"
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(frames1.length, 2)
  assert.equal(frames2.length, 2)
  assert.equal(frames1[1].payload.data, frames2[1].payload.data)
  assert.equal(base64Calls, 2)

  // 3. 背压丢帧：仅 s-3 处于背压时跳过 s-3 且不影响 s-1；全部背压时连 capturePage 都跳过
  let bp1 = false
  let bp3 = true
  await manager.stopStream("s-2")
  await manager.stopStream("s-1")

  const bpFramesA = []
  const bpFramesB = []
  wc.fixedFrame = null // 每帧递增
  await manager.startStream(
    "bp-a",
    { tabId: "browser:shared", fps: 15 },
    (payload, done) => bpFramesA.push({ payload, done }),
    { isBackpressured: () => bp1 }
  )
  await manager.startStream(
    "bp-b",
    { tabId: "browser:shared", fps: 15 },
    (payload, done) => bpFramesB.push({ payload, done }),
    { isBackpressured: () => bp3 }
  )

  await new Promise((r) => setTimeout(r, 120))
  assert.ok(bpFramesA.length >= 2, "未背压订阅者应持续收帧")
  assert.equal(bpFramesB.length, 0, "背压中的订阅者应跳帧")

  // 全部订阅者背压时跳过 capturePage
  bp1 = true
  const capturesBeforeFullBp = wc.frameCounter
  await new Promise((r) => setTimeout(r, 160))
  assert.equal(
    wc.frameCounter,
    capturesBeforeFullBp,
    "全部订阅者背压时应直接跳过 capturePage()"
  )

  // 解除背压后恢复推帧
  bp3 = false
  await new Promise((r) => setTimeout(r, 120))
  assert.ok(bpFramesB.length >= 1, "解除背压后应恢复推帧")

  await manager.stopStream("bp-a")
  await manager.stopStream("bp-b")
  manager.dispose()
})

test("P1-8：sweepIdleTabs 脏表单豁免指数退避，且在激活或导航时重置", async () => {
  const { manager, createdViews } = createMockEnv({
    sleepPolicy: {
      enabled: true,
      idleTimeoutMs: 25,
      checkIntervalMs: 15,
    },
    dirtyExemptionInitialBackoffMs: 80,
    dirtyExemptionMaxBackoffMs: 320,
  })

  await manager.handleAction("open", {
    tabId: "browser:dirty-backoff",
    url: "https://example.com/form",
    width: 800,
    height: 600,
    visible: false,
  })
  const wc = createdViews[0].webContents
  wc.dirtyFormResult = { dirty: true, reason: "input-value" }

  // 首次超闲置阈值后执行 1 次脏表单检查，随后在 80ms 退避窗口内不再重复注入 JS
  await new Promise((r) => setTimeout(r, 70))
  assert.equal(wc.dirtyFormCheckCount, 1, "退避窗口内不应每 15ms 重复注入检查")

  // 等待超过首次 80ms 退避，应触发第 2 次检查并进入 160ms 退避窗口
  await new Promise((r) => setTimeout(r, 70))
  assert.equal(wc.dirtyFormCheckCount, 2)

  // 在 160ms 二级退避窗口内保持静止
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(
    wc.dirtyFormCheckCount,
    2,
    "指数退避至 160ms 后窗口内不应触发第 3 次检查"
  )

  // 发生导航后退避应立即重置，并在表单变干净后正常进入自动休眠
  wc.dirtyFormResult = { dirty: false }
  wc.emit("did-navigate", {}, "https://example.com/submitted")

  await new Promise((r) => setTimeout(r, 60))
  assert.equal(wc.isDestroyed(), true, "导航重置退避且表单变干净后应自动休眠")

  // 再测激活重置：新建一个脏表单 Tab，进入退避后激活再隐藏应重置退避
  await manager.handleAction("open", {
    tabId: "browser:dirty-activate",
    url: "https://example.com/form2",
    width: 800,
    height: 600,
    visible: false,
  })
  const wc2 = createdViews[1].webContents
  wc2.dirtyFormResult = { dirty: true, reason: "textarea-value" }

  await new Promise((r) => setTimeout(r, 60))
  assert.equal(wc2.dirtyFormCheckCount, 1)

  // 激活后表单变干净再切后台，应按正常 idleTimeoutMs 检查并休眠（不等 80ms 退避）
  await manager.handleAction("bounds", {
    tabId: "browser:dirty-activate",
    visible: true,
  })
  wc2.dirtyFormResult = { dirty: false }
  await manager.handleAction("bounds", {
    tabId: "browser:dirty-activate",
    visible: false,
  })

  await new Promise((r) => setTimeout(r, 60))
  assert.equal(wc2.isDestroyed(), true, "激活重置退避后应按正常超时自动休眠")

  manager.dispose()
})

test("P1-9：SNAPSHOT_SCRIPT 先只读收集再批量 setAttribute，消除 Layout Thrashing", () => {
  const { JSDOM } = require("jsdom")
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <main>
        <a href="https://example.com/1">Link One</a>
        <button aria-label="Submit">Submit</button>
        <input type="text" placeholder="Search" />
        <button style="display:none">Hidden</button>
        <a href="https://example.com/2">Link Two</a>
      </main>
    </body></html>`,
    { url: "https://example.com/", runScripts: "outside-only" }
  )

  const ops = []
  const origGetRect = dom.window.Element.prototype.getBoundingClientRect
  const origSetAttr = dom.window.Element.prototype.setAttribute

  dom.window.Element.prototype.getBoundingClientRect = function (...args) {
    ops.push("read:rect")
    const rect = origGetRect.apply(this, args)
    // JSDOM 默认宽高为 0，这里模拟可见元素非零几何尺寸
    return { ...rect, width: 100, height: 24 }
  }
  dom.window.Element.prototype.setAttribute = function (name, value) {
    if (name === "data-berth-ref") ops.push(`write:${value}`)
    return origSetAttr.call(this, name, value)
  }

  const snap = dom.window.eval(SNAPSHOT_SCRIPT)
  assert.equal(snap.elements.length, 4)

  const firstWriteIdx = ops.findIndex((op) => op.startsWith("write:"))
  const lastReadIdx = ops.lastIndexOf("read:rect")
  assert.ok(firstWriteIdx > 0, "应存在 data-berth-ref 写入")
  assert.ok(
    lastReadIdx < firstWriteIdx,
    `所有只读几何查询应在首次 setAttribute 之前完成，实际序列: ${ops.join(",")}`
  )

  // 验证 DOM 上已批量写好 data-berth-ref
  const marked = dom.window.document.querySelectorAll("[data-berth-ref]")
  assert.equal(marked.length, 4)
  assert.equal(marked[0].getAttribute("data-berth-ref"), "e1")
  assert.equal(marked[3].getAttribute("data-berth-ref"), "e4")

  dom.window.close()
})

test("fill 让 React 受控输入框感知到新值：绕过实例上记录旧值的 setter", () => {
  const { JSDOM } = require("jsdom")
  const dom = new JSDOM(`<!doctype html><input id="name" value="old" />`, {
    runScripts: "outside-only",
  })
  const { window } = dom
  window.HTMLElement.prototype.scrollIntoView = () => {}
  const el = window.document.getElementById("name")
  // 模拟 React 的 inputValueTracking：实例 setter 记下写入值，input 事件时与 DOM 值比较
  const native = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  )
  let tracked = "old"
  Object.defineProperty(el, "value", {
    configurable: true,
    get() {
      return native.get.call(this)
    },
    set(v) {
      tracked = String(v)
      native.set.call(this, v)
    },
  })
  const seen = []
  el.addEventListener("input", () => {
    const current = native.get.call(el)
    if (current !== tracked) seen.push(current)
    tracked = current
  })
  let blurred = false
  el.addEventListener("blur", () => (blurred = true))

  const res = window.eval(buildFillScript("#name", "Alice"))
  assert.equal(res.ok, true)
  assert.deepEqual(seen, ["Alice"], "React 应收到一次值变化")
  assert.equal(blurred, true)
  dom.window.close()
})

test("press_key 认组合键与 + 键，不认识的键报错；只对可见 Tab 生效", async () => {
  const key = (raw) => {
    const { key, text, modifiers } = parseKeyCombo(raw)
    return [key, text, modifiers]
  }
  assert.deepEqual(key("escape"), ["Escape", "", 0])
  assert.deepEqual(key("cmd+shift+k"), ["K", "", 12])
  assert.deepEqual(key("X"), ["X", "X", 8])
  assert.deepEqual(key("+"), ["+", "+", 0])
  assert.deepEqual(key("Control++"), ["+", "", 2])
  for (const bad of ["Foo", "x+Enter", "", undefined])
    assert.throws(() => parseKeyCombo(bad), /Unknown (key|modifier)/)

  const { manager, createdViews } = createMockEnv()
  const open = (tabId, visible) =>
    manager.handleAction("open", {
      tabId,
      url: "https://example.com",
      width: 800,
      height: 600,
      visible,
    })
  await open("browser:shown", true)
  await open("browser:hidden", false)
  await assert.rejects(
    manager.handleAction(
      "press_key",
      { tabId: "browser:hidden", key: "Enter" },
      "cli"
    ),
    /not visible/
  )
  // 聚焦失败时不能把键按到别处
  const wc = createdViews[0].webContents
  wc.evalImpl = async () => ({ ok: false, error: "element not found" })
  const missed = await manager.handleAction(
    "press_key",
    { tabId: "browser:shown", key: "Enter", selector: "#gone" },
    "cli"
  )
  assert.equal(missed.error, "element not found")
  assert.deepEqual(wc.inputEvents, [])
  wc.evalImpl = async () => ({ ok: true })
  const menu = []
  wc.setIgnoreMenuShortcuts = (ignore) =>
    menu.push([ignore, wc.inputEvents.length])
  await manager.handleAction(
    "press_key",
    { tabId: "browser:shown", key: "Enter" },
    "cli"
  )
  assert.deepEqual(
    wc.inputEvents.map((event) => event.type),
    ["keyDown", "char", "keyUp"]
  )
  // 从按下之前到页面处理完，快捷键都不传给应用菜单
  assert.deepEqual(menu, [
    [true, 0],
    [false, 3],
  ])
})

test("snapshot 收进可见子 frame 并加前缀，click 按前缀路由到那个 frame", async () => {
  const { manager, createdViews } = createMockEnv()
  await manager.handleAction("open", {
    tabId: "browser:oa",
    url: "https://oa.example.com",
    width: 1024,
    height: 768,
    visible: true,
  })
  const wc = createdViews[0].webContents
  const frameSnap = (url, visible) => ({
    url,
    title: url,
    text: "x".repeat(20_000),
    links: [],
    inputs: [],
    elements: [{ ref: "e1", role: "input" }],
    visible,
  })
  const makeFrame = (snap) => ({
    detached: false,
    scripts: [],
    async executeJavaScript(script) {
      this.scripts.push(script)
      return script.includes("innerWidth") ? snap : { ok: true, from: snap.url }
    },
  })
  const mainFrame = { detached: false }
  const hidden = makeFrame(frameSnap("https://oa.example.com/hidden", false))
  const form = makeFrame(frameSnap("https://oa.example.com/form", true))
  mainFrame.framesInSubtree = [mainFrame, hidden, form]
  wc.mainFrame = mainFrame
  wc.evalImpl = async (script) =>
    script.includes("innerWidth")
      ? { url: "https://oa.example.com", elements: [], visible: true }
      : { ok: true, from: "main" }

  const snap = await manager.handleAction("snapshot", { tabId: "browser:oa" })
  assert.equal(snap.visible, undefined)
  assert.equal(snap.frames.length, 1, "display:none 的 frame 不收")
  assert.equal(snap.frames[0].id, "f1")
  assert.equal(snap.frames[0].url, "https://oa.example.com/form")
  assert.equal(snap.frames[0].elements[0].ref, "f1:e1")
  assert.equal(snap.frames[0].text.length, 8_000)

  const clicked = await manager.handleAction(
    "click",
    { tabId: "browser:oa", selector: "@f1:e1" },
    "cli"
  )
  assert.equal(clicked.from, "https://oa.example.com/form")
  assert.ok(form.scripts.at(-1).includes('[data-berth-ref=\\"e1\\"]'))

  const onMain = await manager.handleAction(
    "click",
    { tabId: "browser:oa", selector: "@e1" },
    "cli"
  )
  assert.equal(onMain.from, "main")

  form.detached = true
  await assert.rejects(
    () =>
      manager.handleAction(
        "fill",
        { tabId: "browser:oa", selector: "@f1:e1", text: "a" },
        "cli"
      ),
    /frame f1 is gone; take a new snapshot/
  )
  manager.dispose()
})

class MockDebugger extends EventEmitter {
  constructor() {
    super()
    this.attached = false
    this.commands = []
  }
  isAttached() {
    return this.attached
  }
  attach() {
    this.attached = true
  }
  async sendCommand(method, params) {
    this.commands.push([method, params])
    if (method === "Page.handleJavaScriptDialog")
      this.emit("message", {}, "Page.javascriptDialogClosed", {})
    return {}
  }
  openDialog(params) {
    this.emit("message", {}, "Page.javascriptDialogOpening", params)
  }
}

test("页面弹窗不再卡住 Agent：click 立即带回弹窗，答复前拒绝页面脚本，handle_dialog 后恢复", async () => {
  const { manager, createdViews } = createMockEnv()
  await manager.handleAction("open", {
    tabId: "browser:oa",
    url: "https://oa.example.com",
    visible: true,
  })
  const wc = createdViews[0].webContents
  const dbg = (wc.debugger = new MockDebugger())
  wc.evalImpl = (script) => {
    if (script.includes("el.click()")) {
      // 真实页面里 confirm() 会让这次执行一直挂到弹窗被答复
      setImmediate(() =>
        dbg.openDialog({ type: "confirm", message: "确定删除？" })
      )
      return new Promise(() => {})
    }
    return { url: "https://oa.example.com", elements: [], visible: true }
  }

  const clicked = await manager.handleAction(
    "click",
    { tabId: "browser:oa", selector: "@e1", timeoutMs: 50 },
    "cli"
  )
  assert.deepEqual(clicked, {
    ok: true,
    dialog: { type: "confirm", message: "确定删除？" },
  })
  assert.equal(dbg.attached, true)
  assert.deepEqual(dbg.commands[0], ["Page.enable", undefined])

  await assert.rejects(
    () => manager.handleAction("snapshot", { tabId: "browser:oa" }, "cli"),
    /showing a confirm dialog .*handle_dialog/
  )

  const handled = await manager.handleAction(
    "handle_dialog",
    { tabId: "browser:oa", accept: false },
    "cli"
  )
  assert.deepEqual(handled, { ok: true, handled: "confirm", accepted: false })
  assert.deepEqual(dbg.commands.at(-1), [
    "Page.handleJavaScriptDialog",
    { accept: false },
  ])
  const snap = await manager.handleAction(
    "snapshot",
    { tabId: "browser:oa" },
    "cli"
  )
  assert.equal(snap.url, "https://oa.example.com")
  await assert.rejects(
    () => manager.handleAction("handle_dialog", { tabId: "browser:oa" }, "cli"),
    /No dialog is open/
  )

  // 加载期间弹出的提示（如「请先登录」）也让 navigate 带回，而不是挂住
  wc.loadURL = () => {
    setImmediate(() =>
      dbg.openDialog({ type: "prompt", message: "账号", defaultPrompt: "" })
    )
    return new Promise(() => {})
  }
  const nav = await manager.handleAction(
    "navigate",
    { tabId: "browser:oa", url: "https://oa.example.com/login" },
    "cli"
  )
  assert.deepEqual(nav.dialog, {
    type: "prompt",
    message: "账号",
    defaultPrompt: "",
  })
  await manager.handleAction(
    "handle_dialog",
    { tabId: "browser:oa", promptText: "alice" },
    "cli"
  )
  assert.deepEqual(dbg.commands.at(-1), [
    "Page.handleJavaScriptDialog",
    { accept: true, promptText: "alice" },
  ])
  manager.dispose()
})

test("Agent 打开的网页迟迟加载不完：到时返回 loading 而不是失败；标签 id 省掉前缀也认得", async () => {
  const { manager, createdViews } = createMockEnv()
  const { tabId } = await manager.handleAction(
    "open",
    { url: "https://slow.example.com" },
    "cli"
  )
  assert.match(tabId, /^browser:agent-/)
  const short = tabId.slice("browser:".length)
  const wc = createdViews[0].webContents
  wc.debugger = new MockDebugger()
  wc.loadURL = () => new Promise(() => {})
  assert.deepEqual(
    await manager.handleAction(
      "navigate",
      { tabId: short, url: "https://slow.example.com/next", timeoutMs: 30 },
      "cli"
    ),
    { url: "https://slow.example.com/next", loading: true }
  )
  assert.deepEqual(
    await manager.handleAction("close", { tabId: short }, "cli"),
    {
      closed: tabId,
    }
  )
})

test("upload_file 只收绝对路径的普通文件，带上 MIME，并按 ref 路由到子 frame", async () => {
  const fs = require("node:fs")
  const os = require("node:os")
  const path = require("node:path")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "berth-upload-"))
  const pdf = path.join(dir, "论文.PDF")
  fs.writeFileSync(pdf, "%PDF-1")
  try {
    const [file] = await readUploadFiles([pdf])
    assert.deepEqual(file, {
      name: "论文.PDF",
      type: "application/pdf",
      data: Buffer.from("%PDF-1").toString("base64"),
    })
    await assert.rejects(() => readUploadFiles(["a.pdf"]), /must be absolute/)
    await assert.rejects(() => readUploadFiles([dir]), /not a regular file/)
    await assert.rejects(() => readUploadFiles([]), /paths is required/)

    const { manager, createdViews } = createMockEnv()
    await manager.handleAction("open", {
      tabId: "browser:form",
      url: "https://form.example.com",
      visible: true,
    })
    const wc = createdViews[0].webContents
    const frame = {
      detached: false,
      scripts: [],
      async executeJavaScript(script) {
        this.scripts.push(script)
        return script.includes("innerWidth")
          ? {
              url: "https://form.example.com/upload",
              text: "",
              inputs: [],
              elements: [{ ref: "e1", role: "input" }],
              visible: true,
            }
          : { ok: true, files: ["论文.PDF"] }
      },
    }
    wc.mainFrame = { detached: false }
    wc.mainFrame.framesInSubtree = [wc.mainFrame, frame]
    wc.evalImpl = async () => ({ url: "", elements: [], visible: true })
    await manager.handleAction("snapshot", { tabId: "browser:form" }, "cli")
    const res = await manager.handleAction(
      "upload_file",
      { tabId: "browser:form", selector: "@f1:e1", paths: [pdf] },
      "cli"
    )
    assert.deepEqual(res, { ok: true, files: ["论文.PDF"] })
    assert.ok(frame.scripts.at(-1).includes("new DataTransfer()"))
    manager.dispose()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("网页右键弹系统菜单：按链接 / 图片 / 输入框 / 选区 / 空白给不同项，动作作用于该网页", async () => {
  const { manager, mainWindow, createdViews, events, menus, copied } =
    createMockEnv()
  await manager.handleAction("open", {
    tabId: "browser:menu",
    url: "https://example.com",
    visible: true,
  })
  const wc = createdViews[0].webContents
  const calls = []
  for (const name of ["paste", "copy", "copyImageAt", "inspectElement"])
    wc[name] = (...args) => calls.push([name, ...args])
  const rightClick = (params) => {
    wc.emit("context-menu", {}, { x: 5, y: 6, ...params })
    return menus.at(-1).items
  }
  const labels = (items) => items.map((item) => item.label || "-")
  const click = (items, label) =>
    items.find((item) => item.label === label).click()

  const blank = rightClick({})
  assert.deepEqual(labels(blank), ["后退", "前进", "刷新", "-", "检查元素"])
  assert.equal(blank[0].enabled, false)
  assert.equal(menus[0].options.window, mainWindow)
  click(blank, "刷新")
  assert.equal(wc.reloadedCount, 1)
  click(blank, "检查元素")
  assert.equal(wc.isDevToolsOpened(), true)

  const link = rightClick({ linkURL: "https://a.com/" })
  assert.deepEqual(labels(link), ["在新标签打开", "复制链接", "-", "检查元素"])
  click(link, "在新标签打开")
  assert.deepEqual(events.at(-1), {
    event: "browser://open-tab",
    payload: { url: "https://a.com/" },
  })
  click(link, "复制链接")

  // 不允许打开的协议只能复制
  assert.deepEqual(labels(rightClick({ linkURL: "mailto:a@b.c" })), [
    "复制链接",
    "-",
    "检查元素",
  ])

  const image = rightClick({
    mediaType: "image",
    srcURL: "https://a.com/i.png",
    hasImageContents: true,
  })
  click(image, "复制图片")
  click(image, "复制图片地址")
  assert.deepEqual(copied, ["https://a.com/", "https://a.com/i.png"])

  const input = rightClick({ isEditable: true, editFlags: { canPaste: true } })
  assert.deepEqual(labels(input), [
    "撤销",
    "重做",
    "-",
    "剪切",
    "复制",
    "粘贴",
    "全选",
    "-",
    "检查元素",
  ])
  assert.equal(input.find((item) => item.label === "剪切").enabled, false)
  click(input, "粘贴")

  const selection = rightClick({
    selectionText: "hi",
    editFlags: { canCopy: true },
  })
  assert.deepEqual(labels(selection), ["复制", "-", "检查元素"])
  click(selection, "复制")
  assert.deepEqual(calls, [
    ["inspectElement", 5, 6],
    ["copyImageAt", 5, 6],
    ["paste"],
    ["copy"],
  ])
  manager.dispose()
})

test("加载被打断不报错；真失败与被拦的跳转照常报错", async () => {
  const { manager, createdViews } = createMockEnv()
  await manager.handleAction("open", {
    tabId: "browser:load",
    url: "https://example.com",
    visible: true,
  })
  const wc = createdViews[0].webContents
  const reject = (code, before) => {
    wc.loadURL = async () => {
      before?.()
      throw Object.assign(new Error(`${code} loading`), { code })
    }
    return manager.handleAction("navigate", {
      tabId: "browser:load",
      url: "https://example.com/slow",
    })
  }
  // 停止 / 关标签；改开别的地址
  await reject("ERR_FAILED")
  await reject("ERR_ABORTED")
  await assert.rejects(reject("ERR_NAME_NOT_RESOLVED"), /ERR_NAME/)
  await assert.rejects(
    reject("ERR_FAILED", () =>
      wc.emit("did-fail-load", {}, -2, "ERR_FAILED", "https://x", true)
    ),
    /ERR_FAILED/
  )
  await assert.rejects(
    reject("ERR_FAILED", () =>
      wc.emit("will-redirect", { preventDefault() {} }, "berth-app://app/")
    ),
    /ERR_FAILED/
  )
  assert.equal(wc.listenerCount("did-fail-load"), 0)
  manager.dispose()
})

test("<webview> 只放行本分区空白页，渲染端写的 preload / node 权限被强制覆盖", async () => {
  const { manager, mainWindow, createdViews } = createMockEnv()
  const attempt = (partition, src) => {
    const event = { preventDefault: () => (event.prevented = true) }
    mainWindow.webContents.emit(
      "will-attach-webview",
      event,
      { partition },
      { src }
    )
    return Boolean(event.prevented)
  }
  assert.equal(attempt(DEFAULT_PARTITION, "about:blank"), false)
  assert.equal(attempt("persist:other", "about:blank"), true)
  assert.equal(attempt(DEFAULT_PARTITION, "berth-app://app/"), true)

  await manager.handleAction("open", { tabId: "t", url: "https://a.test" })
  const prefs = createdViews[0].options.webPreferences
  assert.equal(prefs.preload, "/berth/browser-guest-preload.cjs")
  assert.equal(prefs.nodeIntegration, false)
  assert.equal(prefs.sandbox, true)

  // 只有渲染端能接上网页，且只认经过放行的
  await assert.rejects(
    manager.handleAction("attach_guest", { tabId: "t" }, "cli"),
    /Unsupported/
  )
  await assert.rejects(
    manager.handleAction("attach_guest", { tabId: "t" }, "remote"),
    /Unsupported/
  )
  manager.dispose()
  assert.equal(attempt(DEFAULT_PARTITION, "about:blank"), true)
})

test("网页接上前：操作等它、关闭不报错、未经放行的页面接不上", async () => {
  const { manager, layer, attachGuest, allContents, createdViews } =
    createMockEnv()
  layer.autoAttach = false
  const opening = manager.handleAction("open", {
    tabId: "t",
    url: "https://a.test",
  })
  const nav = manager.handleAction("nav_state", { tabId: "t" })
  allContents.set(9, { id: 9 })
  assert.deepEqual(
    await manager.handleAction("attach_guest", {
      tabId: "t",
      webContentsId: 9,
    }),
    { attached: false }
  )
  assert.deepEqual(await attachGuest("t"), { attached: true })
  assert.equal((await opening).reused, false)
  assert.equal((await nav).sleeping, undefined)
  assert.equal(createdViews[0].webContents.getURL(), "https://a.test/")

  const closing = manager.handleAction("open", {
    tabId: "gone",
    url: "https://b.test",
  })
  await manager.handleAction("close", { tabId: "gone" })
  assert.equal((await closing).tabId, "gone")
  assert.equal((await manager.handleAction("list")).tabs.length, 1)
  manager.dispose()
})

test("主界面重载连带销毁网页后，再打开同一 Tab 按原地址重建", async () => {
  const { manager, layer, createdViews } = createMockEnv()
  const open = (url) =>
    manager.handleAction("open", { tabId: "t", url, visible: true })
  await open("https://a.test/doc")
  layer.guests.clear()
  createdViews[0].webContents.close()
  assert.equal((await manager.handleAction("list")).tabs[0].sleeping, true)
  assert.deepEqual((await manager.handleAction("list_guests")).guests, [])

  await open("https://a.test/doc")
  assert.equal(createdViews.length, 2)
  assert.equal(createdViews[1].webContents.getURL(), "https://a.test/doc")
  manager.dispose()
})

test("隐藏网页截图与推流期间保持出画面，结束后放开", async () => {
  const { manager, events } = createMockEnv()
  const painting = () =>
    events.filter((e) => e.event === "browser://guest").at(-1).payload.paint
  await manager.handleAction("open", {
    tabId: "t",
    url: "https://a.test",
    visible: false,
  })
  // 加载期间也要排版，稍后放开
  assert.equal(painting(), true)
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(painting(), false)
  await manager.handleAction("screenshot", { tabId: "t" })
  assert.equal(painting(), true)
  await manager.startStream("s", { tabId: "t" }, () => {})
  await new Promise((resolve) => setTimeout(resolve, 1100))
  assert.equal(painting(), true)
  await manager.stopStream("s")
  assert.equal(painting(), false)
  manager.dispose()
})

test("远程投屏的鼠标、键盘、输入法与缩放能传到网页", async () => {
  const { manager, createdViews } = createMockEnv()
  await manager.handleAction("open", {
    tabId: "t",
    url: "https://example.com",
    width: 800,
    height: 600,
    visible: false,
  })
  const wc = createdViews[0].webContents
  const send = (control) =>
    manager.handleAction("streamControl", { tabId: "t", control }, "remote")

  await send({ type: "mouse", kind: "down", x: 5, y: 6, button: "right" })
  await send({ type: "mouse", kind: "up", x: 5, y: 6, button: "right" })
  await send({ type: "mouse", kind: "wheel", x: 5, y: 6, deltaY: 120 })
  await send({ type: "key", kind: "down", key: "A", text: "A", modifiers: 8 })
  await send({ type: "key", kind: "down", key: "c", text: "c", modifiers: 2 })
  await send({ type: "key", kind: "down", key: "ArrowUp" })
  await send({ type: "insertText", text: "你好" })
  assert.deepEqual(
    wc.inputEvents.map((e) => [e.type, e.button ?? e.keyCode ?? e.deltaY]),
    [
      ["mouseDown", "right"],
      ["mouseUp", "right"],
      ["mouseWheel", -120],
      ["keyDown", "A"],
      ["char", "A"],
      ["keyDown", "c"], // 快捷键不产生文字
      ["keyDown", "Up"],
    ]
  )
  assert.deepEqual(wc.inputEvents.at(-2).modifiers, ["control"])
  assert.deepEqual(wc.insertedTexts, ["你好"])

  const size = async () => {
    const { tabs } = await manager.handleAction("list")
    return [tabs[0].width, tabs[0].height]
  }
  await send({ type: "resize", width: 400, height: 700 })
  assert.deepEqual(await size(), [400, 700])
  // 本机正在看：不跟着远程改大小
  await manager.handleAction("bounds", {
    tabId: "t",
    width: 900,
    height: 500,
    visible: true,
  })
  await send({ type: "resize", width: 400, height: 700 })
  assert.deepEqual(await size(), [900, 500])

  await assert.rejects(() => send({ type: "nope" }), /Unsupported/)
  await assert.rejects(
    () => manager.handleAction("streamControl", { tabId: "t" }, "cli"),
    /Unsupported/
  )
  manager.dispose()
})
