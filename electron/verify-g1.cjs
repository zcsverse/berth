"use strict"

const { spawn, execFileSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")

const REPO_ROOT = path.resolve(__dirname, "..")
const TEST_ROOT = "/tmp/berth-electron-g1-test"
const BERTH_HOME = path.join(TEST_ROOT, "home")
const BERTH_DATA_DIR = path.join(TEST_ROOT, "data")
const TEST_PROJECT = path.join(TEST_ROOT, "project")
const TEST_TMP = path.join(TEST_ROOT, "tmp")
const TEST_RUN = path.join(TEST_ROOT, "run")
const STATUS_FILE = path.join(TEST_ROOT, "status.json")
const NEXT_PORT = 3199
const CDP_PORT = 9229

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

async function waitForHttp(url, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.status < 500) return
    } catch {
      // retry
    }
    await sleep(250)
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function waitForStatus(predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(STATUS_FILE)) {
      try {
        const data = JSON.parse(fs.readFileSync(STATUS_FILE, "utf8"))
        if (predicate(data)) return data
      } catch {
        // partial write
      }
    }
    await sleep(100)
  }
  throw new Error("Timed out waiting for Electron status snapshot")
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.exceptions = []
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl)
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true })
      this.ws.addEventListener("error", reject, { once: true })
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
          !t.url.startsWith("devtools://")
      )
      if (page) {
        const client = new CdpClient(page.webSocketDebuggerUrl)
        await client.connect()
        return client
      }
    } catch {
      // retry
    }
    await sleep(200)
  }
  throw new Error("Timed out connecting to Electron CDP page")
}

function spawnElectron(rendererUrl) {
  try {
    fs.unlinkSync(STATUS_FILE)
  } catch {
    // ignore
  }
  const electronBin = path.join(__dirname, "node_modules", ".bin", "electron")
  const env = {
    ...process.env,
    BERTH_HOME,
    BERTH_DATA_DIR,
    BERTH_TMPDIR: TEST_TMP,
    TMPDIR: TEST_TMP,
    XDG_RUNTIME_DIR: TEST_RUN,
    BERTH_RENDERER_URL: rendererUrl,
    BERTH_G1_STATUS_FILE: STATUS_FILE,
    BERTH_ELECTRON_SHOW: "0",
  }
  delete env.BERTH
  delete env.BERTH_INTERNAL_CLAUDE_MAIN_SOCKET
  delete env.BERTH_INTERNAL_CLAUDE_SWARM_SOCKET
  // 如果当前无图形显示器则通过 xvfb-run 启动，否则直接用 DISPLAY
  const hasDisplay = Boolean(process.env.DISPLAY)
  const cmd = hasDisplay ? electronBin : "xvfb-run"
  const args = hasDisplay
    ? [".", `--remote-debugging-port=${CDP_PORT}`, "--no-sandbox"]
    : [
        "-a",
        electronBin,
        ".",
        `--remote-debugging-port=${CDP_PORT}`,
        "--no-sandbox",
      ]

  const child = spawn(cmd, args, {
    cwd: __dirname,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stderr.on("data", (chunk) => {
    const s = chunk.toString("utf8")
    if (s.includes("[electron]") || s.includes("[berth-desktop-host]")) {
      process.stderr.write(s)
    }
  })
  return child
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    testRoot: TEST_ROOT,
    checks: {},
    timings: {},
    memory: {},
  }

  // 清理并准备隔离目录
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
  fs.writeFileSync(path.join(TEST_PROJECT, "README.md"), "# G1 Test Project\n")

  // 启动独立临时 Next dev（端口 3199），绝不触碰用户常驻 3000 端口
  const nextBin = path.join(REPO_ROOT, "node_modules", ".bin", "next")
  const nextProc = spawn(
    nextBin,
    ["dev", "-H", "127.0.0.1", "-p", String(NEXT_PORT)],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  )

  let electron1 = null
  let electron2 = null
  let cdp = null
  try {
    const rendererUrl = `http://127.0.0.1:${NEXT_PORT}/`
    console.log("[verify-g1] Waiting for temporary Next dev on", rendererUrl)
    await waitForHttp(rendererUrl, 60000)

    // --- 阶段 1：冷启动 Electron ---
    console.log("[verify-g1] Launching Electron G1 prototype...")
    const launchAt = Date.now()
    electron1 = spawnElectron(rendererUrl)
    const status1 = await waitForStatus(
      (s) => s.phase === "ready" && s.hostPid && s.hostPort,
      25000
    )
    const coldWallMs = Date.now() - launchAt
    report.timings.coldStartWallMs = coldWallMs
    report.timings.hostReadyMs = status1.hostReadyMs
    report.timings.domReadyMs = status1.domReadyMs
    report.timings.didFinishLoadMs = status1.didFinishLoadMs
    console.log("[verify-g1] Cold start ready:", {
      mainPid: status1.mainPid,
      hostPid: status1.hostPid,
      hostPort: status1.hostPort,
      hostReadyMs: status1.hostReadyMs,
      didFinishLoadMs: status1.didFinishLoadMs,
    })

    // --- 阶段 2：外部未授权 401 & bootstrapToken 重放拒绝 ---
    const hostBase = `http://127.0.0.1:${status1.hostPort}`
    const unauthPing = await fetch(`${hostBase}/__berth/ping`)
    const unauthInvoke = await fetch(
      `${hostBase}/__berth/invoke/get_home_directory`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }
    )
    const badExchange = await fetch(`${hostBase}/__berth/local-session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bootstrapToken: "replayed-or-invalid-token" }),
    })
    report.checks.unauthPingStatus = unauthPing.status
    report.checks.unauthInvokeStatus = unauthInvoke.status
    report.checks.badBootstrapStatus = badExchange.status
    if (
      unauthPing.status !== 401 ||
      unauthInvoke.status !== 401 ||
      badExchange.status !== 401
    ) {
      throw new Error(
        "Auth check failed: expected 401 for unauthenticated requests"
      )
    }

    // --- 阶段 3：CDP 连接真实主页面，验证 bridge、凭证注入、无未捕获错误 ---
    cdp = await connectCdpPage()
    const pageInfo = await cdp.eval(`(async () => {
      const deadline = Date.now() + 8000
      while (Date.now() < deadline && (document.body?.innerText?.trim()?.length || 0) === 0) {
        await new Promise((r) => setTimeout(r, 150))
      }
      const bridgeKeys = window.berthDesktop ? Object.keys(window.berthDesktop) : []
      const hasTauriInternals = "__TAURI_INTERNALS__" in window
      const pingResp = await fetch(window.berthDesktop.hostBaseUrl + "/__berth/ping")
      const homeResp = await fetch(window.berthDesktop.hostBaseUrl + "/__berth/invoke/get_home_directory", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      })
      const homeJson = await homeResp.json()
      return {
        origin: location.origin,
        hasTauriInternals,
        bridgeKeys,
        isDesktop: window.berthDesktop?.isDesktop,
        hostBaseUrl: window.berthDesktop?.hostBaseUrl,
        version: await window.berthDesktop?.getVersion(),
        pingStatus: pingResp.status,
        homeStatus: homeResp.status,
        homeDir: homeJson,
        bodyLen: document.body?.innerText?.trim()?.length || 0,
      }
    })()`)
    report.checks.pageInfo = pageInfo
    if (pageInfo.hasTauriInternals) {
      throw new Error("Unexpected __TAURI_INTERNALS__ present in Electron page")
    }
    if (pageInfo.pingStatus !== 204 || pageInfo.homeStatus !== 200) {
      throw new Error(
        `Authenticated request from page failed: ${JSON.stringify(pageInfo)}`
      )
    }
    if (pageInfo.bridgeKeys.some((k) => k.toLowerCase().includes("token"))) {
      throw new Error(
        `Plaintext token exposed in window.berthDesktop: ${pageInfo.bridgeKeys}`
      )
    }

    // --- 阶段 4：在真实页面创建真实终端并持续输出带序号内容 ---
    console.log(
      "[verify-g1] Creating real terminal session and streaming sequenced output..."
    )
    const termStart = await cdp.eval(`(async () => {
      const base = window.berthDesktop.hostBaseUrl
      const invoke = async (cmd, payload) => {
        const res = await fetch(base + "/__berth/invoke/" + cmd, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload || {})
        })
        const text = await res.text()
        if (!res.ok) throw new Error(cmd + " failed " + res.status + ": " + text)
        return text ? JSON.parse(text) : null
      }
      const created = await invoke("terminal_create", {
        cwd: ${JSON.stringify(TEST_PROJECT)},
        cols: 100,
        rows: 30,
        title: "G1-Verify"
      })
      const terminalId = created.terminalId || created.id
      if (!terminalId) throw new Error("No terminalId in create response: " + JSON.stringify(created))

      // 通过真实 /__berth/term WebSocket 专线接收终端输出
      const clientId = "g1-client-" + Math.random().toString(36).slice(2)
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

      // attach 通道 1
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

      // 写入持续输出序号的脚本（后台循环输出，方便 Reload 后继续观察，同时 shell 保持可交互）
      const cmd = "sh -c 'i=0; while [ $i -lt 120 ]; do echo G1_SEQ_$i; i=$((i+1)); sleep 0.2; done' &\\n"
      const bytes = new TextEncoder().encode(cmd)
      const frame = new Uint8Array(13 + bytes.length)
      const dv = new DataView(frame.buffer)
      frame[0] = 4 // FRAME_INPUT
      dv.setUint32(1, 1) // channel 1
      dv.setBigUint64(5, 0n)
      frame.set(bytes, 13)
      ws.send(frame)

      // 等待收到至少 3 条序号输出
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        const matches = receivedText.match(/G1_SEQ_\\d+/g) || []
        if (matches.length >= 3) break
        await new Promise((r) => setTimeout(r, 150))
      }
      const matchesBefore = [...new Set(receivedText.match(/G1_SEQ_\\d+/g) || [])]
      ws.close(4000, "bye")
      return { terminalId, matchesBefore }
    })()`)

    report.checks.terminalBeforeReload = termStart
    if (!termStart.matchesBefore || termStart.matchesBefore.length < 3) {
      throw new Error(
        `Expected >=3 sequenced outputs before reload, got: ${JSON.stringify(termStart)}`
      )
    }
    const termdBefore = findIsolatedTermdPids()
    report.checks.termdBeforeKill = termdBefore
    console.log(
      "[verify-g1] Terminal streaming verified:",
      termStart,
      "termd:",
      termdBefore
    )
    if (termdBefore.length === 0) {
      throw new Error("Expected an isolated termd process under " + TEST_ROOT)
    }

    // --- 阶段 5：触发 Reload Window，验证 Host PID 不变 + 重附加可继续输入 ---
    console.log("[verify-g1] Triggering Reload Window...")
    const reloadStartedAt = Date.now()
    await cdp.eval(`window.berthDesktop.reloadWindow()`)
    const statusAfterReload = await waitForStatus(
      (s) => s.reloadCount >= 1 && s.lastReloadMs !== null,
      15000
    )
    const reloadPageMs = Date.now() - reloadStartedAt
    // 等待重连 CDP 执行终端重新附着与写入
    await sleep(400)
    const afterReload = await cdp.eval(`(async () => {
      const base = window.berthDesktop.hostBaseUrl
      const terminalId = ${JSON.stringify(termStart.terminalId)}
      const clientId = "g1-reload-" + Math.random().toString(36).slice(2)
      const ws = new WebSocket(base.replace(/^http/, "ws") + "/__berth/term?client=" + encodeURIComponent(clientId) + "&received=0")
      ws.binaryType = "arraybuffer"
      await new Promise((resolve, reject) => {
        ws.onopen = resolve
        ws.onerror = () => reject(new Error("term ws after reload failed"))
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
      if (!attachResp.ok) throw new Error("reattach failed: " + attachResp.status)
      const snapBytes = new Uint8Array(await attachResp.arrayBuffer())
      const snapText = dec.decode(snapBytes)

      // 发送一条新的交互命令验证可继续输入
      const marker = "G1_AFTER_RELOAD_INPUT_OK"
      const bytes = new TextEncoder().encode("echo " + marker + "\\n")
      const frame = new Uint8Array(13 + bytes.length)
      const dv = new DataView(frame.buffer)
      frame[0] = 4
      dv.setUint32(1, 1)
      dv.setBigUint64(5, 0n)
      frame.set(bytes, 13)
      ws.send(frame)

      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        if (receivedText.includes(marker)) break
        await new Promise((r) => setTimeout(r, 100))
      }
      const seqAfter = [...new Set((snapText + receivedText).match(/G1_SEQ_\\d+/g) || [])]
      const gotMarker = receivedText.includes(marker)
      ws.close(4000, "bye")
      return { gotMarker, seqCount: seqAfter.length, latestSeq: seqAfter.slice(-3) }
    })()`)
    const reloadTotalInteractiveMs = Date.now() - reloadStartedAt

    report.timings.reloadDidFinishLoadMs = statusAfterReload.lastReloadMs
    report.timings.reloadPageReadyMs = reloadPageMs
    report.timings.reloadTerminalInteractiveMs = reloadTotalInteractiveMs
    report.checks.hostPidUnchangedOnReload =
      status1.hostPid === statusAfterReload.hostPid
    report.checks.terminalAfterReload = afterReload
    report.checks.cdpExceptions = cdp.exceptions
    report.checks.consoleErrors = statusAfterReload.consoleErrors

    if (!report.checks.hostPidUnchangedOnReload) {
      throw new Error(
        `Host PID changed on reload: ${status1.hostPid} -> ${statusAfterReload.hostPid}`
      )
    }
    if (!afterReload.gotMarker) {
      throw new Error(
        `Terminal input after reload not echoed: ${JSON.stringify(afterReload)}`
      )
    }
    console.log("[verify-g1] Reload & reattach verified:", {
      hostPid: statusAfterReload.hostPid,
      reloadDidFinishLoadMs: statusAfterReload.lastReloadMs,
      reloadTerminalInteractiveMs: reloadTotalInteractiveMs,
      afterReload,
    })

    // --- 阶段 6：采集 Linux 进程树 RSS / PSS 内存（区分 Electron+Host 与独立 termd/PTY） ---
    const termdSubtreePids = new Set()
    for (const t of termdBefore) {
      for (const p of listDescendantPids(t.pid)) termdSubtreePids.add(p)
    }
    const treePids = listDescendantPids(status1.mainPid).filter(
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
    const termdStats = termdBefore
      .map((t) => readProcMemoryKb(t.pid))
      .filter(Boolean)
      .map((info) => ({
        role: "termd (isolated)",
        pid: info.pid,
        rssMb: info.rssMb,
        pssMb: info.pssMb,
      }))
    report.memory = {
      electronAndHost: procStats,
      termd: termdStats,
      electronPlusHostTotalRssMb: +electronRssTotal.toFixed(1),
      electronPlusHostTotalPssMb: +electronPssTotal.toFixed(1),
    }

    // --- 阶段 7：kill -9 强杀 Electron Main，验证 Host ≤1s 退出、termd 存活、重启恢复 ---
    console.log(
      "[verify-g1] Sending SIGKILL to Electron Main PID",
      status1.mainPid
    )
    cdp.close()
    cdp = null
    const killAt = Date.now()
    process.kill(status1.mainPid, "SIGKILL")

    let hostExitMs = null
    const exitDeadline = killAt + 3000
    while (Date.now() < exitDeadline) {
      if (!isPidAlive(status1.hostPid)) {
        hostExitMs = Date.now() - killAt
        break
      }
      await sleep(10)
    }
    if (hostExitMs === null) {
      throw new Error(
        `berth-desktop-host (pid=${status1.hostPid}) did not exit within 3s after SIGKILL`
      )
    }
    const termdAliveAfterKill = termdBefore.every((t) => isPidAlive(t.pid))
    report.timings.hostExitAfterSigkillMs = hostExitMs
    report.checks.hostExitedUnder1s = hostExitMs <= 1000
    report.checks.termdAliveAfterSigkill = termdAliveAfterKill
    console.log("[verify-g1] After SIGKILL:", {
      hostExitMs,
      termdAliveAfterKill,
    })
    if (!report.checks.hostExitedUnder1s) {
      throw new Error(`Host exited too slowly after SIGKILL: ${hostExitMs}ms`)
    }
    if (!termdAliveAfterKill) {
      throw new Error("termd was killed after Main SIGKILL!")
    }

    // 重启 Electron Main 验证 host_lock 已释放且可恢复原终端会话
    console.log(
      "[verify-g1] Restarting Electron to verify host_lock release & session recovery..."
    )
    electron2 = spawnElectron(rendererUrl)
    const status2 = await waitForStatus(
      (s) => s.phase === "ready" && s.hostPid && s.hostPort,
      25000
    )
    cdp = await connectCdpPage()
    const recovered = await cdp.eval(`(async () => {
      const base = window.berthDesktop.hostBaseUrl
      const res = await fetch(base + "/__berth/invoke/terminal_list_sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}"
      })
      const sessions = await res.json()
      const list = Array.isArray(sessions) ? sessions : (sessions.sessions || [])
      const found = list.find((s) => (s.terminalId || s.id) === ${JSON.stringify(termStart.terminalId)})
      return {
        totalSessions: list.length,
        recovered: Boolean(found),
        status: found?.status || null,
      }
    })()`)
    report.checks.restartHostPid = status2.hostPid
    report.checks.sessionRecoveredAfterRestart = recovered
    if (!recovered.recovered) {
      throw new Error(
        `Failed to recover terminal session after restart: ${JSON.stringify(recovered)}`
      )
    }

    console.log("\n=== G1 VERIFICATION REPORT ===")
    console.log(JSON.stringify(report, null, 2))
  } finally {
    cdp?.close()
    for (const proc of [electron1, electron2, nextProc]) {
      if (proc && !proc.killed) {
        try {
          proc.kill("SIGTERM")
        } catch {
          // ignore
        }
      }
    }
    await sleep(300)
    // 清理测试专用隔离 termd（绝不碰用户真实 termd）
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
  console.error("[verify-g1] FAILED:", err)
  process.exit(1)
})
