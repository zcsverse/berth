"use strict"

const { spawn, execFileSync } = require("node:child_process")
const fs = require("node:fs")
const http = require("node:http")
const path = require("node:path")

const TEST_ROOT = "/tmp/berth-electron-g3-test"
const BERTH_HOME = path.join(TEST_ROOT, "home")
const BERTH_DATA_DIR = path.join(TEST_ROOT, "data")
const TEST_PROJECT = path.join(TEST_ROOT, "project")
const TEST_TMP = path.join(TEST_ROOT, "tmp")
const TEST_RUN = path.join(TEST_ROOT, "run")
const TEST_STATIC_DIR = path.join(TEST_ROOT, "static-app")
const STATUS_FILE = path.join(TEST_ROOT, "status.json")
const CDP_PORT = 9233
const RELOAD_ITERATIONS = 20

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function isPidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readProcMemoryKb(pid) {
  let rssKb = 0
  let pssKb = 0
  let comm = ""
  let cmdline = ""
  try {
    comm = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim()
  } catch {
    return null
  }
  try {
    cmdline = fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .replace(/\0/g, " ")
      .trim()
  } catch {
    // ignore
  }
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8")
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)
    if (m) rssKb = Number(m[1])
  } catch {
    // ignore
  }
  try {
    const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
    const m = /^Pss:\s+(\d+)\s+kB/m.exec(rollup)
    if (m) pssKb = Number(m[1])
  } catch {
    // ignore
  }
  return {
    pid,
    comm,
    cmdline,
    rssMb: +(rssKb / 1024).toFixed(1),
    pssMb: +(pssKb / 1024).toFixed(1),
  }
}

function listDescendantPids(rootPid) {
  const result = []
  const byPpid = new Map()
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
      const rparen = stat.lastIndexOf(")")
      const fields = stat.slice(rparen + 2).split(" ")
      const ppid = Number(fields[1])
      if (!byPpid.has(ppid)) byPpid.set(ppid, [])
      byPpid.get(ppid).push(pid)
    } catch {
      // ignore
    }
  }
  const queue = [rootPid]
  while (queue.length > 0) {
    const cur = queue.shift()
    result.push(cur)
    const children = byPpid.get(cur) || []
    for (const c of children) queue.push(c)
  }
  return result
}

function findIsolatedTermdPids() {
  const pids = []
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    try {
      const cmd = fs
        .readFileSync(`/proc/${pid}/cmdline`, "utf8")
        .replace(/\0/g, " ")
      if (
        !(
          cmd.includes("__internal-daemon") ||
          cmd.includes("termd") ||
          cmd.includes("terminald")
        )
      ) {
        continue
      }
      let envStr = ""
      try {
        envStr = fs.readFileSync(`/proc/${pid}/environ`, "utf8")
      } catch {
        // ignore
      }
      if (cmd.includes(TEST_ROOT) || envStr.includes(TEST_ROOT)) {
        pids.push({ pid, cmd: cmd.trim() })
      }
    } catch {
      // ignore
    }
  }
  return pids
}

function classifyElectronProcess(info) {
  if (info.cmdline.includes("berth-desktop-host")) return "berth-desktop-host"
  if (info.cmdline.includes("--type=renderer")) return "Electron Renderer"
  if (info.cmdline.includes("--type=gpu-process")) return "Electron GPU"
  if (info.cmdline.includes("--type=utility")) {
    const m = /--utility-sub-type=([^\s]+)/.exec(info.cmdline)
    return `Electron Utility (${m ? m[1] : "misc"})`
  }
  if (info.cmdline.includes("--type=zygote")) return "Electron Zygote"
  return "Electron Main"
}

function captureMemorySnapshot(mainPid, termdPids) {
  const termdSubtreePids = new Set()
  for (const t of termdPids) {
    for (const p of listDescendantPids(t.pid)) termdSubtreePids.add(p)
  }
  const treePids = listDescendantPids(mainPid).filter(
    (pid) => !termdSubtreePids.has(pid)
  )
  const procStats = []
  let electronRssTotal = 0
  let electronPssTotal = 0
  for (const pid of treePids) {
    const info = readProcMemoryKb(pid)
    if (!info) continue
    const role = classifyElectronProcess(info)
    procStats.push({
      role,
      pid: info.pid,
      rssMb: info.rssMb,
      pssMb: info.pssMb,
    })
    electronRssTotal += info.rssMb
    electronPssTotal += info.pssMb
  }
  const termdStats = termdPids
    .map((t) => readProcMemoryKb(t.pid))
    .filter(Boolean)
    .map((info) => ({
      role: "termd (isolated)",
      pid: info.pid,
      rssMb: info.rssMb,
      pssMb: info.pssMb,
    }))
  return {
    processCount: procStats.length,
    electronAndHost: procStats,
    termd: termdStats,
    electronPlusHostTotalRssMb: +electronRssTotal.toFixed(1),
    electronPlusHostTotalPssMb: +electronPssTotal.toFixed(1),
  }
}

async function waitForStatus(predicate, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  let lastData = null
  while (Date.now() < deadline) {
    if (fs.existsSync(STATUS_FILE)) {
      try {
        const data = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"))
        lastData = data
        if (predicate(data)) return data
      } catch {
        // partial write
      }
    }
    await sleep(60)
  }
  throw new Error(
    `Timed out waiting for Electron status snapshot. Last: ${JSON.stringify(lastData)}`
  )
}

function startLocalTestHttpServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/page2") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(
          `<!doctype html><html><head><title>Berth G3 Page 2</title></head><body><h1 id="heading">Page 2</h1></body></html>`
        )
        return
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      res.end(
        `<!doctype html><html><head><title>Berth G3 Browser Test</title><style>body{background:#121826;color:#f8fafc;font-family:sans-serif;padding:24px}</style></head><body><h1 id="heading">Hello Berth G3</h1><a id="next" href="/page2">Go Page 2</a></body></html>`
      )
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      })
    })
  })
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.exceptions = []
    this.closed = false
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true })
      this.ws.addEventListener("error", reject, { once: true })
    })
    this.ws.addEventListener("close", () => {
      this.closed = true
      for (const { reject } of this.pending.values()) {
        reject(new Error("CDP WebSocket closed"))
      }
      this.pending.clear()
    })
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      } else if (msg.method === "Runtime.exceptionThrown") {
        this.exceptions.push(
          msg.params?.exceptionDetails?.text ||
            msg.params?.exceptionDetails?.exception?.description ||
            "unknown exception"
        )
      }
    })
    await this.send("Runtime.enable")
    await this.send("Page.enable")
  }

  send(method, params = {}) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP WebSocket is not open"))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error(
        `Page eval exception: ${
          res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text
        }`
      )
    }
    return res.result?.value
  }

  close() {
    this.closed = true
    try {
      this.ws?.close()
    } catch {
      // ignore
    }
  }
}

async function connectCdpPage(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
      const list = await res.json()
      const page = list.find(
        (t) =>
          t.type === "page" &&
          t.webSocketDebuggerUrl &&
          t.url.startsWith("berth-app://")
      )
      if (page) {
        const client = new CdpClient(page.webSocketDebuggerUrl)
        await client.connect()
        return client
      }
    } catch {
      // retry
    }
    await sleep(150)
  }
  throw new Error("Timed out connecting to Electron main berth-app:// CDP page")
}

async function evalOnMainPage(cdpHolder, expression, retries = 3) {
  let lastErr = null
  for (let i = 0; i < retries; i += 1) {
    try {
      if (!cdpHolder.client || cdpHolder.client.closed) {
        cdpHolder.client = await connectCdpPage(15000)
      }
      return await cdpHolder.client.eval(expression)
    } catch (err) {
      lastErr = err
      if (
        String(err?.message || "").includes("Execution context") ||
        String(err?.message || "").includes("WebSocket") ||
        String(err?.message || "").includes("Inspected target navigated")
      ) {
        cdpHolder.client?.close()
        cdpHolder.client = null
        await sleep(250)
        continue
      }
      throw err
    }
  }
  throw lastErr
}

function hasXvfbRun() {
  try {
    execFileSync("which", ["xvfb-run"], { stdio: "ignore" })
    return true
  } catch {
    return false
  }
}

function spawnElectron() {
  try {
    fs.unlinkSync(STATUS_FILE)
  } catch {
    // ignore
  }
  const electronBin = path.join(__dirname, "node_modules", ".bin", "electron")
  // 优先在隔离 xvfb 虚拟显示中以可见窗口运行：既不打扰用户桌面，又确保 Chromium compositor 正常渲染（capturePage 可产出真实截图）
  const useXvfb = process.env.BERTH_USE_XVFB !== "0" && hasXvfbRun()
  const env = {
    ...process.env,
    BERTH_HOME,
    BERTH_DATA_DIR,
    BERTH_TMPDIR: TEST_TMP,
    TMPDIR: TEST_TMP,
    XDG_RUNTIME_DIR: TEST_RUN,
    BERTH_STATIC_DIR: TEST_STATIC_DIR,
    BERTH_G1_STATUS_FILE: STATUS_FILE,
    BERTH_ELECTRON_SHOW: useXvfb ? "1" : "0",
    BERTH_ELECTRON_HIDE_ON_CLOSE: "0",
  }
  delete env.BERTH
  delete env.BERTH_RENDERER_URL
  delete env.BERTH_INTERNAL_CLAUDE_MAIN_SOCKET
  delete env.BERTH_INTERNAL_CLAUDE_SWARM_SOCKET

  const cmd = useXvfb ? "xvfb-run" : electronBin
  const args = useXvfb
    ? [
        "-a",
        "-s",
        "-screen 0 1280x900x24",
        electronBin,
        ".",
        `--remote-debugging-port=${CDP_PORT}`,
        "--no-sandbox",
      ]
    : [".", `--remote-debugging-port=${CDP_PORT}`, "--no-sandbox"]

  const child = spawn(cmd, args, {
    cwd: __dirname,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stderr.on("data", (chunk) => {
    const s = chunk.toString("utf8")
    if (
      s.includes("[electron]") ||
      s.includes("[host]") ||
      s.includes("[berth-desktop-host]")
    ) {
      process.stderr.write(s)
    }
  })
  return child
}

function buildTerminalAttachAndEchoScript(terminalId, marker, clientPrefix) {
  return `(async () => {
    const base = window.berthDesktop.hostBaseUrl
    const terminalId = ${JSON.stringify(terminalId)}
    const marker = ${JSON.stringify(marker)}
    const clientId = ${JSON.stringify(clientPrefix)} + "-" + Math.random().toString(36).slice(2)
    const ws = new WebSocket(base.replace(/^http/, "ws") + "/__berth/term?client=" + encodeURIComponent(clientId) + "&received=0")
    ws.binaryType = "arraybuffer"
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = () => reject(new Error("term ws failed"))
    })
    let receivedText = ""
    const dec = new TextDecoder()
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") {
        receivedText += dec.decode(new Uint8Array(ev.data), { stream: true })
      }
    }
    const attachResp = await fetch(base + "/__berth/invoke/terminal_attach_channel", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "berth-term": clientId
      },
      body: JSON.stringify({
        terminalId,
        clientId,
        onOutput: "__CHANNEL__:1",
        frameVersion: 2
      })
    })
    if (!attachResp.ok) throw new Error("attach failed: " + attachResp.status + " " + (await attachResp.text()))
    await attachResp.arrayBuffer()

    const bytes = new TextEncoder().encode("echo " + marker + "\\n")
    const frame = new Uint8Array(13 + bytes.length)
    const dv = new DataView(frame.buffer)
    frame[0] = 4 // FRAME_INPUT
    dv.setUint32(1, 1)
    dv.setBigUint64(5, 0n)
    frame.set(bytes, 13)
    ws.send(frame)

    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      if (receivedText.includes(marker)) break
      await new Promise((r) => setTimeout(r, 80))
    }
    const echoed = receivedText.includes(marker)
    ws.close(4000, "bye")
    return { echoed, marker }
  })()`
}

async function main() {
  const failures = []
  const recordCheck = (name, ok, detail) => {
    if (!ok) {
      failures.push({ name, detail })
    }
    return ok
  }

  const report = {
    startedAt: new Date().toISOString(),
    testRoot: TEST_ROOT,
    checks: {},
    timings: {},
    memory: {},
    summary: { passed: false, failures },
  }

  // 清理上一次残留的隔离 termd 与临时目录（绝不碰用户真实 ~/.berth）
  for (const t of findIsolatedTermdPids()) {
    try {
      process.kill(t.pid, "SIGTERM")
    } catch {
      // ignore
    }
  }
  fs.rmSync(TEST_ROOT, { recursive: true, force: true })
  fs.mkdirSync(BERTH_HOME, { recursive: true })
  fs.mkdirSync(BERTH_DATA_DIR, { recursive: true })
  fs.mkdirSync(TEST_PROJECT, { recursive: true })
  fs.mkdirSync(TEST_TMP, { recursive: true })
  fs.mkdirSync(TEST_RUN, { recursive: true, mode: 0o700 })
  fs.mkdirSync(TEST_STATIC_DIR, { recursive: true })
  fs.writeFileSync(path.join(TEST_PROJECT, "README.md"), "# G3 Test Project\n")
  fs.writeFileSync(
    path.join(TEST_STATIC_DIR, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><title>Berth G3 Harness</title></head><body><main id="app">Berth G3 Harness</main></body></html>`
  )

  const localHttp = await startLocalTestHttpServer()
  let electron1 = null
  let electron2 = null
  let electron2MainPid = null
  const cdpHolder = { client: null }

  try {
    // --- 阶段 0：冷启动 Electron（静态 berth-app:// 协议） ---
    console.log("[verify-g3] Launching Electron with isolated env:", TEST_ROOT)
    const launchAt = Date.now()
    electron1 = spawnElectron()
    const status1 = await waitForStatus(
      (s) => s.hostPid && s.hostPort && s.didFinishLoadMs !== null,
      25000
    )
    report.timings.coldStartWallMs = Date.now() - launchAt
    report.timings.hostReadyMs = status1.hostReadyMs
    report.timings.domReadyMs = status1.domReadyMs
    report.timings.didFinishLoadMs = status1.didFinishLoadMs
    cdpHolder.client = await connectCdpPage(15000)

    // --- 验收项 1：内置浏览器实机 E2E ---
    console.log("[verify-g3] [1/4] Running embedded browser E2E checks...")
    const browserStartAt = Date.now()
    const testPageUrl = `${localHttp.baseUrl}/`
    const browserRes = await evalOnMainPage(
      cdpHolder,
      `(async () => {
        const b = window.berthDesktop.browser
        const hostBaseUrl = window.berthDesktop.hostBaseUrl
        const tabId = "g3-e2e-tab-1"
        const available = await b.isAvailable()
        if (!available) throw new Error("browser.isAvailable() returned false")

        const opened = await b.action("open", {
          tabId,
          url: ${JSON.stringify(testPageUrl)},
          x: 40,
          y: 80,
          width: 640,
          height: 420,
          visible: true,
          seq: 1,
        })

        const boundsOk = await b.action("bounds", {
          tabId,
          x: 60,
          y: 100,
          width: 720,
          height: 480,
          visible: true,
          seq: 2,
        })
        const boundsStale = await b.action("bounds", {
          tabId,
          x: 0,
          y: 0,
          width: 300,
          height: 300,
          visible: true,
          seq: 1,
        })

        const navState = await b.action("nav_state", { tabId })
        const evalRes = await b.action("eval", {
          tabId,
          js: "({ title: document.title, heading: document.getElementById('heading')?.textContent || '', hasBerthDesktop: typeof window.berthDesktop !== 'undefined' })",
        })
        // 等待一帧渲染完成再截图
        await new Promise((r) => setTimeout(r, 250))
        const shot = await b.action("screenshot", { tabId, quality: 72 })

        const tryBlocked = async (url) => {
          const probeTabId = "g3-blocked-" + Math.random().toString(36).slice(2)
          try {
            await b.action("open", { tabId: probeTabId, url })
            // 若意外放行则主动关闭，避免污染后续 close_and_release 断言
            try { await b.action("close", { tabId: probeTabId }) } catch {}
            return { blocked: false, error: null }
          } catch (err) {
            return { blocked: true, error: String(err?.message || err) }
          }
        }
        const blockBerthApp = await tryBlocked("berth-app://app/")
        const blockHostBase = await tryBlocked(hostBaseUrl)
        const blockFileUrl = await tryBlocked("file:///etc/passwd")

        const closed = await b.action("close", { tabId })
        const listAfterClose = await b.action("list", {})

        return {
          available,
          opened,
          boundsOk,
          boundsStale,
          navState,
          evalRes,
          screenshot: {
            hasJpegPrefix: typeof shot?.dataUrl === "string" && shot.dataUrl.startsWith("data:image/jpeg;base64,"),
            dataUrlLength: typeof shot?.dataUrl === "string" ? shot.dataUrl.length : 0,
            width: shot?.width,
            height: shot?.height,
          },
          antiSelfNesting: {
            blockBerthApp,
            blockHostBase,
            blockFileUrl,
          },
          closed,
          remainingTabs: Array.isArray(listAfterClose?.tabs) ? listAfterClose.tabs.length : -1,
        }
      })()`
    )
    report.timings.browserE2eMs = Date.now() - browserStartAt
    report.checks.browserE2e = browserRes
    recordCheck(
      "browser.open_and_eval",
      browserRes.available &&
        browserRes.evalRes?.title === "Berth G3 Browser Test" &&
        browserRes.evalRes?.heading === "Hello Berth G3" &&
        browserRes.evalRes?.hasBerthDesktop === false,
      browserRes.evalRes
    )
    recordCheck(
      "browser.bounds",
      browserRes.boundsOk?.accepted === true &&
        browserRes.boundsOk?.visible === true &&
        browserRes.boundsStale?.accepted === false,
      { boundsOk: browserRes.boundsOk, boundsStale: browserRes.boundsStale }
    )
    recordCheck(
      "browser.nav_state",
      typeof browserRes.navState?.canGoBack === "boolean" &&
        typeof browserRes.navState?.canGoForward === "boolean" &&
        typeof browserRes.navState?.isLoading === "boolean",
      browserRes.navState
    )
    recordCheck(
      "browser.screenshot",
      browserRes.screenshot?.hasJpegPrefix === true &&
        browserRes.screenshot?.dataUrlLength > 500 &&
        browserRes.screenshot?.width === 720 &&
        browserRes.screenshot?.height === 480,
      browserRes.screenshot
    )
    recordCheck(
      "browser.anti_self_nesting.berth_app",
      browserRes.antiSelfNesting?.blockBerthApp?.blocked === true,
      browserRes.antiSelfNesting?.blockBerthApp
    )
    recordCheck(
      "browser.anti_self_nesting.host_base_url",
      browserRes.antiSelfNesting?.blockHostBase?.blocked === true,
      browserRes.antiSelfNesting?.blockHostBase
    )
    recordCheck(
      "browser.anti_self_nesting.file_protocol",
      browserRes.antiSelfNesting?.blockFileUrl?.blocked === true,
      browserRes.antiSelfNesting?.blockFileUrl
    )
    recordCheck(
      "browser.close_and_release",
      browserRes.closed?.closed === "g3-e2e-tab-1" &&
        browserRes.remainingTabs === 0,
      { closed: browserRes.closed, remainingTabs: browserRes.remainingTabs }
    )

    // --- 验收项 2：连续 20 次 Reload 泄漏压测 ---
    console.log(
      `[verify-g3] [2/4] Creating terminal & running ${RELOAD_ITERATIONS}x Reload stress test...`
    )
    const createdTerm = await evalOnMainPage(
      cdpHolder,
      `(async () => {
        const base = window.berthDesktop.hostBaseUrl
        const res = await fetch(base + "/__berth/invoke/terminal_create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cwd: ${JSON.stringify(TEST_PROJECT)},
            cols: 100,
            rows: 30,
            title: "G3-Stress"
          })
        })
        const data = await res.json()
        const terminalId = data.terminalId || data.id
        if (!terminalId) throw new Error("No terminalId: " + JSON.stringify(data))
        return { terminalId }
      })()`
    )
    const terminalId = createdTerm.terminalId
    const initEcho = await evalOnMainPage(
      cdpHolder,
      buildTerminalAttachAndEchoScript(terminalId, "G3_INIT_OK", "g3-init")
    )
    recordCheck("terminal.init_echo", initEcho.echoed === true, initEcho)

    const termdBefore = findIsolatedTermdPids()
    recordCheck("termd.isolated_running", termdBefore.length > 0, termdBefore)

    const memBeforeReload = captureMemorySnapshot(status1.mainPid, termdBefore)
    const initialHostPid = status1.hostPid
    const reloadDurations = []
    let allHostPidUnchanged = true

    for (let i = 1; i <= RELOAD_ITERATIONS; i += 1) {
      const iterStart = Date.now()
      await evalOnMainPage(
        cdpHolder,
        `window.__g3ReloadToken = ${i}; window.berthDesktop.reloadWindow()`
      )
      const st = await waitForStatus(
        (s) => s.reloadCount >= i && s.lastReloadMs !== null,
        15000
      )
      if (st.hostPid !== initialHostPid) {
        allHostPidUnchanged = false
      }
      // 等待新页面上下文真正接管（旧 window.__g3ReloadToken 消失）且 berthDesktop 就绪
      const readyDeadline = Date.now() + 10000
      while (Date.now() < readyDeadline) {
        const ok = await evalOnMainPage(
          cdpHolder,
          `Boolean(window.berthDesktop?.isDesktop && window.__g3ReloadToken === undefined)`
        )
        if (ok) break
        await sleep(30)
      }
      reloadDurations.push(Date.now() - iterStart)
    }

    const afterReload20Echo = await evalOnMainPage(
      cdpHolder,
      buildTerminalAttachAndEchoScript(
        terminalId,
        "G3_RELOAD20_OK",
        "g3-reload20"
      )
    )
    await sleep(300)
    const memAfterReload = captureMemorySnapshot(status1.mainPid, termdBefore)

    const sortedDurations = [...reloadDurations].sort((a, b) => a - b)
    const avgReloadMs = +(
      reloadDurations.reduce((a, b) => a + b, 0) / reloadDurations.length
    ).toFixed(1)
    const p95ReloadMs =
      sortedDurations[
        Math.min(
          sortedDurations.length - 1,
          Math.floor(sortedDurations.length * 0.95)
        )
      ]
    const rssDeltaMb = +(
      memAfterReload.electronPlusHostTotalRssMb -
      memBeforeReload.electronPlusHostTotalRssMb
    ).toFixed(1)
    const pssDeltaMb = +(
      memAfterReload.electronPlusHostTotalPssMb -
      memBeforeReload.electronPlusHostTotalPssMb
    ).toFixed(1)
    const processCountDelta =
      memAfterReload.processCount - memBeforeReload.processCount

    report.timings.reload20 = {
      iterations: RELOAD_ITERATIONS,
      minMs: sortedDurations[0],
      avgMs: avgReloadMs,
      p95Ms: p95ReloadMs,
      maxMs: sortedDurations[sortedDurations.length - 1],
    }
    report.memory.beforeReload20 = memBeforeReload
    report.memory.afterReload20 = memAfterReload
    report.memory.reload20Delta = {
      processCountDelta,
      rssDeltaMb,
      pssDeltaMb,
    }
    report.checks.reload20Stress = {
      iterations: RELOAD_ITERATIONS,
      initialHostPid,
      hostPidUnchanged: allHostPidUnchanged,
      terminalInteractiveAfter20: afterReload20Echo.echoed,
      processCountDelta,
      rssDeltaMb,
      pssDeltaMb,
    }

    recordCheck("reload20.host_pid_unchanged", allHostPidUnchanged, {
      initialHostPid,
    })
    recordCheck(
      "reload20.terminal_interactive",
      afterReload20Echo.echoed === true,
      afterReload20Echo
    )
    recordCheck("reload20.no_process_leak", processCountDelta <= 1, {
      before: memBeforeReload.processCount,
      after: memAfterReload.processCount,
      delta: processCountDelta,
    })
    recordCheck("reload20.no_rss_leak", rssDeltaMb < 150, {
      beforeRssMb: memBeforeReload.electronPlusHostTotalRssMb,
      afterRssMb: memAfterReload.electronPlusHostTotalRssMb,
      rssDeltaMb,
    })

    // --- 验收项 3：Host 意外崩溃自动恢复（R05） ---
    console.log(
      "[verify-g3] [3/4] Killing berth-desktop-host with SIGKILL to verify auto-restart..."
    )
    const statusBeforeHostKill = JSON.parse(
      fs.readFileSync(STATUS_FILE, "utf8")
    )
    const oldHostPid = statusBeforeHostKill.hostPid
    const oldHostPort = statusBeforeHostKill.hostPort
    const reloadCountBeforeCrash = statusBeforeHostKill.reloadCount || 0

    const hostCrashAt = Date.now()
    process.kill(oldHostPid, "SIGKILL")

    const statusAfterHostRestart = await waitForStatus(
      (s) =>
        s.hostPid &&
        s.hostPid !== oldHostPid &&
        s.hostPort &&
        s.hostPort !== oldHostPort &&
        (s.reloadCount || 0) > reloadCountBeforeCrash,
      20000
    )
    const hostRestartMs = Date.now() - hostCrashAt
    report.timings.hostCrashRecoveryMs = hostRestartMs

    // 验证新 Host 端口凭证生效 & 外部未授权 401 & 终端会话仍在
    await sleep(300)
    const unauthNewHostPing = await fetch(
      `http://127.0.0.1:${statusAfterHostRestart.hostPort}/__berth/ping`
    )
    const afterHostCrashPage = await evalOnMainPage(
      cdpHolder,
      `(async () => {
        const base = window.berthDesktop.hostBaseUrl
        const ping = await fetch(base + "/__berth/ping")
        const homeResp = await fetch(base + "/__berth/invoke/get_home_directory", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}"
        })
        const sessionsResp = await fetch(base + "/__berth/invoke/terminal_list_sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}"
        })
        const sessionsJson = await sessionsResp.json()
        const list = Array.isArray(sessionsJson) ? sessionsJson : (sessionsJson.sessions || [])
        const found = list.find((s) => (s.terminalId || s.id) === ${JSON.stringify(terminalId)})
        return {
          hostBaseUrl: base,
          pingStatus: ping.status,
          homeStatus: homeResp.status,
          sessionPreserved: Boolean(found),
        }
      })()`
    )

    report.checks.hostCrashRecovery = {
      oldHostPid,
      newHostPid: statusAfterHostRestart.hostPid,
      oldHostPort,
      newHostPort: statusAfterHostRestart.hostPort,
      recoveryMs: hostRestartMs,
      unauthNewHostStatus: unauthNewHostPing.status,
      pageCheck: afterHostCrashPage,
    }
    recordCheck(
      "host_crash.auto_restarted_new_port",
      statusAfterHostRestart.hostPid !== oldHostPid &&
        statusAfterHostRestart.hostPort !== oldHostPort,
      report.checks.hostCrashRecovery
    )
    recordCheck(
      "host_crash.auth_and_comm_restored",
      afterHostCrashPage.hostBaseUrl ===
        `http://127.0.0.1:${statusAfterHostRestart.hostPort}` &&
        afterHostCrashPage.pingStatus === 204 &&
        afterHostCrashPage.homeStatus === 200 &&
        unauthNewHostPing.status === 401,
      report.checks.hostCrashRecovery
    )
    recordCheck(
      "host_crash.terminal_session_preserved",
      afterHostCrashPage.sessionPreserved === true,
      afterHostCrashPage
    )

    // --- 验收项 4：Main SIGKILL 强杀恢复（R05） ---
    const activeHostPid = statusAfterHostRestart.hostPid
    console.log(
      `[verify-g3] [4/4] Sending SIGKILL to Electron Main PID ${status1.mainPid} (active host PID ${activeHostPid})...`
    )
    cdpHolder.client?.close()
    cdpHolder.client = null

    const killMainAt = Date.now()
    process.kill(status1.mainPid, "SIGKILL")

    let hostExitMs = null
    const exitDeadline = killMainAt + 3000
    while (Date.now() < exitDeadline) {
      if (!isPidAlive(activeHostPid)) {
        hostExitMs = Date.now() - killMainAt
        break
      }
      await sleep(10)
    }
    const termdAliveAfterMainKill = termdBefore.every((t) => isPidAlive(t.pid))
    report.timings.hostExitAfterMainSigkillMs = hostExitMs

    // 重启第二个 Electron 实例验证 host_lock 已释放且原终端会话可恢复并交互
    const restartLaunchAt = Date.now()
    electron2 = spawnElectron()
    const status2 = await waitForStatus(
      (s) => s.hostPid && s.hostPort && s.didFinishLoadMs !== null,
      25000
    )
    electron2MainPid = status2.mainPid
    report.timings.coldRestartAfterSigkillMs = Date.now() - restartLaunchAt

    cdpHolder.client = await connectCdpPage(15000)
    const recoveredSession = await evalOnMainPage(
      cdpHolder,
      `(async () => {
        const base = window.berthDesktop.hostBaseUrl
        const res = await fetch(base + "/__berth/invoke/terminal_list_sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}"
        })
        const sessions = await res.json()
        const list = Array.isArray(sessions) ? sessions : (sessions.sessions || [])
        const found = list.find((s) => (s.terminalId || s.id) === ${JSON.stringify(terminalId)})
        return {
          totalSessions: list.length,
          recovered: Boolean(found),
          status: found?.status || null,
        }
      })()`
    )
    const recoveryEcho = await evalOnMainPage(
      cdpHolder,
      buildTerminalAttachAndEchoScript(
        terminalId,
        "G3_RECOVERY_OK",
        "g3-recover"
      )
    )

    report.memory.afterMainSigkillRestart = captureMemorySnapshot(
      status2.mainPid,
      termdBefore
    )
    report.checks.mainSigkillRecovery = {
      killedMainPid: status1.mainPid,
      killedActiveHostPid: activeHostPid,
      hostExitMs,
      hostExitedUnder1s: hostExitMs !== null && hostExitMs <= 1000,
      termdAliveAfterMainKill,
      hostLockReleasedAndRestarted: Boolean(
        status2.hostPid && status2.hostPort
      ),
      restartedMainPid: status2.mainPid,
      restartedHostPid: status2.hostPid,
      recoveredSession,
      recoveryEcho,
    }
    recordCheck(
      "main_sigkill.host_exited_under_1s",
      hostExitMs !== null && hostExitMs <= 1000,
      { hostExitMs }
    )
    recordCheck(
      "main_sigkill.termd_survived",
      termdAliveAfterMainKill === true,
      { termdBefore }
    )
    recordCheck(
      "main_sigkill.host_lock_released_and_restarted",
      Boolean(status2.hostPid && status2.hostPort),
      { status2 }
    )
    recordCheck(
      "main_sigkill.session_recovered_and_interactive",
      recoveredSession.recovered === true && recoveryEcho.echoed === true,
      { recoveredSession, recoveryEcho }
    )

    report.summary.passed = failures.length === 0
    console.log("\n=== G3/G4 VERIFICATION REPORT ===")
    console.log(JSON.stringify(report, null, 2))
    if (!report.summary.passed) {
      process.exitCode = 1
    }
  } finally {
    cdpHolder.client?.close()
    try {
      localHttp.server.closeAllConnections?.()
      localHttp.server.close()
    } catch {
      // ignore
    }
    if (electron2MainPid) {
      try {
        process.kill(electron2MainPid, "SIGTERM")
      } catch {
        // ignore
      }
    }
    for (const proc of [electron1, electron2]) {
      if (proc && proc.pid) {
        try {
          process.kill(-proc.pid, "SIGTERM")
        } catch {
          try {
            proc.kill("SIGTERM")
          } catch {
            // ignore
          }
        }
      }
    }
    await sleep(300)
    for (const t of findIsolatedTermdPids()) {
      try {
        process.kill(t.pid, "SIGTERM")
      } catch {
        // ignore
      }
    }
  }
}

main().catch((err) => {
  console.error("[verify-g3] FATAL:", err)
  process.exit(1)
})
