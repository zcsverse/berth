// 真实 Electron + 正式静态包 + berth-desktop-host 的端到端回归，补 jsdom 单测测不到的一类问题：
// 正式 CSP、内置浏览器 <webview> 的摆放与层叠、终端协议接系统剪贴板、WebGL 上下文上限。
//
// 运行（Linux，需要 xvfb；默认用仓库里的 out/ 与开发态宿主，先 `pnpm build`）：
//   xvfb-run -a node --test electron/e2e/*.e2e.mjs
// 不重新构建、直接用正在跑的 `pnpm dev`：BERTH_RENDERER_URL=http://127.0.0.1:3000
// 换一份壳目录（试新版 Electron，不动正在运行的 node_modules）：BERTH_E2E_SHELL=<目录>
// 测打包产物：BERTH_E2E_APP=<Electron 可执行文件> xvfb-run -a node --test electron/e2e/*.e2e.mjs
// 全部数据目录、socket、HOME 都在临时目录里，不碰本机的正式版与开发实例。
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { once } from "node:events"
import { connect } from "node:net"
import { createServer } from "node:http"
import { createServer as createSecureServer } from "node:https"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { _electron } from "playwright-core"
import { isolatedEnv } from "./isolated-env.mjs"

const electronDir =
  process.env.BERTH_E2E_SHELL ||
  join(dirname(fileURLToPath(import.meta.url)), "..")
const tmp = mkdtempSync(join(tmpdir(), "berth-e2e-"))
const projA = join(tmp, "proj-a")
const projB = join(tmp, "proj-b")
const pageErrors = []
const consoleMessages = []
let app
let page
let server
let pageUrl
let secureServer
let secureUrl

/** 界面上所有网页（<webview>）：地址、是否显示、位置。 */
function guests() {
  return page.evaluate(() =>
    [...document.querySelectorAll("webview")].map((el) => {
      const { x, y, width, height } = el.getBoundingClientRect()
      return {
        url: el.getURL(),
        visible: el.checkVisibility({
          visibilityProperty: true,
          opacityProperty: true,
        }),
        x,
        y,
        width,
        height,
      }
    })
  )
}

/** 在第一个网页里执行脚本。 */
function inGuest(script) {
  return app.evaluate(
    ({ webContents }, js) =>
      webContents
        .getAllWebContents()
        .find((wc) => wc.getType() === "webview")
        .executeJavaScript(js),
    script
  )
}

/** 侧栏里某个目录的行；悬停提示是多行的「名称 / 路径 / 分支」。 */
const memberRow = (win, dir) =>
  win.locator(`button[data-folder-id][title*="${dir}"]`)

/** 经真实「打开文件夹」按钮或「添加」菜单加项目：只替换原生选择框。 */
async function addProject(dir, open) {
  await app.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [picked],
    })
  }, dir)
  await open()
  await memberRow(page, dir).waitFor()
}

async function selectProject(dir) {
  const header = page.locator("button[data-project-id]", {
    hasText: dir.split("/").pop(),
  })
  if ((await header.getAttribute("aria-expanded")) !== "true") {
    await header.click()
  }
  await memberRow(page, dir).click()
  await page.waitForTimeout(800)
}

/** 终端面板的开关。中间一个标签都没有时面板占满中间，要先收起才看得到「新建」。 */
const terminalPanelToggle = (win) =>
  win.getByRole("button", { name: /^Toggle Auxiliary Panel/ })

async function newTerminal() {
  const before = await page.locator('[role=tab][aria-label^="bash"]').count()
  await page.locator("button:has(svg.lucide-plus)").last().click()
  await page.getByText("New Terminal").click()
  await page
    .locator('[role=tab][aria-label^="bash"]')
    .nth(before)
    .waitFor({ timeout: 20_000 })
  await page.waitForTimeout(500)
}

/** 当前可见终端的 WebGL 上下文是否活着。WebGL 画布是 .xterm-screen 下没有 class 的那张
 * （另两张是链接层与概览标尺的 2D 画布）；同类型 getContext 只取回已有上下文，不新建。 */
function visibleTerminalUsesLiveWebgl() {
  return page.evaluate(() => {
    const term = [...document.querySelectorAll(".xterm")].find((el) =>
      el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    )
    const canvas = term?.querySelector(".xterm-screen > canvas:not([class])")
    const gl = canvas?.getContext("webgl2")
    return Boolean(gl && !gl.isContextLost())
  })
}

before(async () => {
  // 控制 socket 只肯放在仅本人可进的目录里
  mkdirSync(join(tmp, "run"), { mode: 0o700 })
  for (const dir of [projA, projB]) {
    mkdirSync(dir)
    writeFileSync(join(dir, "main.ts"), "export const x: number = 1\n")
  }
  // 只有一个划词动作的插件：把收到的文字原样包一层返回
  const plugin = join(tmp, "home", "tools", "e2e-select")
  mkdirSync(plugin, { recursive: true })
  writeFileSync(
    join(plugin, "tool.json"),
    JSON.stringify({
      $schema: "urn:berth:tool-asset:1",
      protocol: "berth.tool/1",
      id: "e2e-select",
      version: "1.0.0",
      runsOn: "current",
      contributes: {
        identity: { name: "E2E Select", roles: [], tags: [], description: "" },
        selectionAction: [
          {
            id: "wrap",
            title: "E2E wrap",
            icon: "languages",
            script: "run.js",
          },
        ],
      },
    })
  )
  writeFileSync(
    join(plugin, "run.js"),
    "export default ({ text }) => ({ text: `<<${text}>>` })\n"
  )
  server = createServer((req, res) => {
    // 永远不回应：用来在加载途中打断
    if (req.url === "/hang") return
    res.setHeader("content-type", "text/html")
    if (req.url === "/autofocus") {
      res.end(
        "<title>auto</title><input autofocus><script>document.querySelector('input').focus()</script>"
      )
      return
    }
    if (req.url === "/login") {
      res.end(
        `<title>Login</title><form method="post" action="/welcome">
        <input name="email" type="email" autocomplete="username" style="position:fixed;left:20px;top:100px;width:200px;height:30px">
        <input name="password" type="password" autocomplete="current-password" style="position:fixed;left:20px;top:150px;width:200px;height:30px">
        <button style="position:fixed;left:20px;top:200px;width:100px;height:30px">Sign in</button></form>`
      )
      return
    }
    if (req.url === "/welcome") {
      res.end("<title>Welcome</title><h1>signed in</h1>")
      return
    }
    if (req.url === "/auth") {
      if (req.headers.authorization === `Basic ${btoa("bob:pw-e2e")}`) {
        res.end("<title>Authed</title>")
        return
      }
      res.statusCode = 401
      res.setHeader("www-authenticate", 'Basic realm="e2e"')
      res.end("<title>Denied</title>")
      return
    }
    if (req.url === "/asks") {
      const button = (top, text, js) =>
        `<button onclick="${js}" style="position:fixed;left:20px;top:${top}px;width:200px;height:30px">${text}</button>`
      res.end(
        `<title>Asks</title>
        ${button(60, "geo", "navigator.geolocation.getCurrentPosition(() => geo = 'ok', (e) => geo = e.code)")}
        ${button(100, "notify", "Notification.requestPermission().then((r) => notify = r)")}
        ${button(140, "popup", "child = open('/child', 'login', 'width=420,height=320')")}
        ${button(180, "app", "location.href = 'berth-e2e-app:hello'")}
        <a href="/next" target="_blank" style="position:fixed;left:20px;top:220px;width:200px;height:30px">tab</a>
        <script>var geo, notify, child, fromChild; onmessage = (e) => fromChild = e.data</script>`
      )
      return
    }
    if (req.url === "/remote") {
      res.end(
        `<title>Remote</title><body style="height:3000px;background:#cde">
        <form onsubmit="event.preventDefault(); sent = this.q.value">
        <input name="q" style="position:absolute;left:20px;top:100px;width:200px;height:30px"></form>
        <script>var sent</script>`
      )
      return
    }
    if (req.url === "/keys" || req.url === "/keys-frame") {
      const { port } = server.address()
      res.end(
        `<title>Keys</title><body style="margin:0;height:100vh;overflow:hidden">
        <form onsubmit="event.preventDefault(); sent = this.q.value"><input name="q"></form>
        <select id="s"><option value="1">One</option><option value="2">Two  words</option></select>
        <div id="list" style="height:200px;overflow:auto"><div style="height:2000px">rows</div><p id="last">last</p></div>
        <script>var sent, keys = [], picked; onkeydown = (e) => keys.push((e.ctrlKey ? "C-" : "") + e.key); s.onchange = () => picked = s.value</script>` +
          (req.url === "/keys"
            ? `<iframe src="http://localhost:${port}/keys-frame" width="400" height="200"></iframe>`
            : "")
      )
      return
    }
    if (req.url === "/child") {
      res.end(
        "<title>Child</title><script>opener.postMessage('token-from-child', '*')</script>"
      )
      return
    }
    res.end(
      `<title>E2E Page</title><h1>hello e2e</h1>
      <input style="position:fixed;left:20px;top:100px;width:200px;height:30px">
      <a href="/next" style="position:fixed;left:20px;top:150px">next page</a>
      <div oncontextmenu="event.preventDefault()"
        style="position:fixed;left:20px;top:200px;width:200px;height:30px">own menu</div>`
    )
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  pageUrl = `http://127.0.0.1:${server.address().port}/`

  const [key, cert] = [join(tmp, "key.pem"), join(tmp, "cert.pem")]
  execFileSync(
    "openssl",
    `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout ${key} -out ${cert}`.split(
      " "
    ),
    { stdio: "ignore" }
  )
  secureServer = createSecureServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (_req, res) => {
      res.setHeader("content-type", "text/html")
      res.end("<title>Secure</title>")
    }
  )
  await new Promise((resolve) => secureServer.listen(0, "127.0.0.1", resolve))
  secureUrl = `https://localhost:${secureServer.address().port}/`

  const packaged = process.env.BERTH_E2E_APP
  app = await _electron.launch({
    executablePath:
      packaged || join(electronDir, "node_modules", ".bin", "electron"),
    // xvfb 里没有显卡，Chromium 137 起要显式允许软件 WebGL
    args: [
      ...(packaged ? [] : [electronDir]),
      "--no-sandbox",
      "--enable-unsafe-swiftshader",
    ],
    env: isolatedEnv(tmp),
    cwd: tmp,
    timeout: 60_000,
  })
  page = await app.firstWindow()
  page.on("pageerror", (error) => pageErrors.push(String(error)))
  page.on("console", (msg) => consoleMessages.push(msg.text()))
  await page
    .getByRole("button", { name: "Open Folder" })
    .first()
    .waitFor({ timeout: 60_000 })
  // Next 开发服务器的悬浮按钮正好盖住左下角的「设置」；页面重载后也要藏住
  if (process.env.BERTH_RENDERER_URL) {
    const hide = () =>
      page.addStyleTag({ content: "nextjs-portal { display: none }" })
    page.on("load", () => void hide().catch(() => {}))
    await hide()
  }
})

after(async () => {
  await app?.close()
  server?.close()
  secureServer?.close()
  // 终端服务本来就要比窗口活得久，没下完的插件目录也还在下，测试完得自己收
  try {
    execFileSync("pkill", ["-f", "--", `${tmp}/`])
  } catch {
    // 一个也没剩
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10 })
})

const closeSettings = () =>
  page
    .locator("[data-settings-tab]")
    .getByRole("button", { name: /close/i })
    .click()

test("正式 CSP 下主窗口能编译 WASM（Shiki 依赖），没有 CSP 拦截", async () => {
  const wasm = await page.evaluate(() =>
    WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])).then(
      () => "ok",
      (error) => String(error)
    )
  )
  assert.equal(wasm, "ok")
  assert.deepEqual(
    consoleMessages.filter((text) => text.includes("Content Security Policy")),
    []
  )
})

test("刚添加的项目立即属于空间，不报「不属于任何空间」", async () => {
  await addProject(projA, () =>
    page.getByRole("button", { name: "Open Folder" }).first().click()
  )
  await addProject(projB, async () => {
    await page.getByRole("button", { name: "Add", exact: true }).click()
    await page.getByRole("menuitem", { name: "Add project" }).click()
  })
  // 群对话/任务紧接着按新项目查空间；空间成员缓存曾有 2 秒旧数据
  await page.waitForTimeout(500)
  assert.equal(await page.getByText("berth project add").count(), 0)
})

/** 像 `berth doctor` 一样经控制 socket 看窗口。 */
function inspectUi() {
  const socket = connect(join(tmp, "run", "gui.sock"))
  const send = (id, method, params) =>
    socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  send(1, "berth.hello", {
    wire_version: 1,
    client: { name: "e2e", version: "0" },
    capabilities: [],
  })
  return new Promise((resolve, reject) => {
    socket.on("error", reject)
    createInterface({ input: socket }).on("line", (line) => {
      const reply = JSON.parse(line)
      if (reply.error) reject(new Error(line))
      else if (reply.id === 1) send(2, "ui.inspect", {})
      else {
        socket.end()
        resolve(reply.result)
      }
    })
  })
}

test("berth doctor 看得到窗口：截图与刚才的操作", async () => {
  await selectProject(projA)
  const seen = await inspectUi()

  const png = readFileSync(seen.screenshot)
  assert.equal(png.subarray(1, 4).toString(), "PNG")
  assert.equal(statSync(seen.screenshot).mode & 0o777, 0o600)
  assert.ok(seen.screenshot.startsWith(join(tmp, "run")))
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)]
  assert.ok(width >= seen.page.viewport[0] && height > 0)

  const kinds = seen.page.timeline.map((entry) => entry.kind)
  assert.ok(kinds.includes("click") && kinds.includes("command"))
})

test("切项目后回到那边上次看的文件，网页 tab 还在，点一下照常显示（#13）", async () => {
  // proj-a 上次看的是 main.ts
  await selectProject(projA)
  await page.getByText("main.ts", { exact: true }).first().click()
  await selectProject(projB)
  await terminalPanelToggle(page).click()
  await page.getByRole("button", { name: "New file" }).last().click()
  // 等新建框的输入框拿到焦点再输入，否则先到的按键会丢
  await page.locator("input:focus").waitFor()
  await page.keyboard.type(pageUrl)
  await page.keyboard.press("Enter")
  await page.getByRole("textbox", { name: /Enter URL/ }).waitFor()
  // 刚接上的网页是空白页，等它走到目标地址
  await page.waitForFunction(
    (url) => {
      try {
        return document.querySelector("webview")?.getURL() === url
      } catch {
        return false
      }
    },
    pageUrl,
    { timeout: 10_000 }
  )
  await terminalPanelToggle(page).click()
  const [opened] = await guests()
  assert.equal(opened.url, pageUrl)
  assert.equal(opened.visible, true)

  await selectProject(projA)
  const tab = (name) => page.getByRole("tab", { name })
  assert.equal(await tab("main.ts").getAttribute("aria-selected"), "true")
  await page.getByText("export const x").waitFor()
  assert.equal((await guests())[0].visible, false)

  await tab("E2E Page").click()
  await page.waitForTimeout(500)
  const [view] = await guests()
  assert.equal(view.visible, true)
  assert.ok(view.width > 0)
  // 地址栏同样不能消失
  await page.getByRole("textbox", { name: /Enter URL/ }).waitFor()
})

/** 页面上某点最上层的元素是不是网页。 */
const topIsGuest = (x, y) =>
  page.evaluate(
    ([px, py]) => document.elementFromPoint(px, py)?.tagName === "WEBVIEW",
    [x, y]
  )

test("网页贴住面板；地址历史与弹窗盖在网页上，网页照常显示（#26）", async () => {
  const address = page.getByRole("textbox", { name: /Enter URL/ })
  const [guest] = await guests()
  const pane = await page
    .locator('[data-pointer-mode="browser"]:visible')
    .last()
    .boundingBox()
  for (const key of ["x", "y", "width", "height"])
    assert.ok(Math.abs(guest[key] - pane[key]) < 1, `${key}: ${guest[key]}`)
  assert.equal(await topIsGuest(guest.x + 50, guest.y + 50), true)

  await address.click()
  await address.fill("127")
  const history = page.getByRole("listbox")
  await history.waitFor()
  const box = await history.boundingBox()
  assert.ok(box.y + box.height > guest.y)
  assert.equal(
    await topIsGuest(box.x + 20, Math.max(box.y + 5, guest.y + 3)),
    false
  )
  await page.keyboard.press("Escape")

  // 反复开关：旧做法有概率漏掉让位，弹窗被网页盖住
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Control+Space")
    const dialog = page.getByRole("dialog")
    await dialog.waitFor()
    await page.waitForTimeout(200)
    const rect = await dialog.boundingBox()
    assert.equal(
      await topIsGuest(rect.x + rect.width / 2, rect.y + rect.height / 2),
      false
    )
    assert.equal((await guests())[0].visible, true)
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "detached" })
  }
})

test("顶栏的菜单与页内查找盖在网页上，选了查找直接能打字", async () => {
  const shot = (name) =>
    process.env.BERTH_E2E_SHOT_BROWSER
      ? page.screenshot({
          path: `${process.env.BERTH_E2E_SHOT_BROWSER}-${name}.png`,
        })
      : null
  await shot("bar")
  await page.getByRole("button", { name: "More", exact: true }).last().click()
  const item = page.getByRole("menuitem", { name: "Find in page" })
  await item.waitFor()
  await page.waitForTimeout(300)
  const at = await item.boundingBox()
  assert.equal(await topIsGuest(at.x + 20, at.y + at.height / 2), false)
  await shot("menu")
  // 缩放连点不关菜单
  await page.getByRole("menuitem", { name: "Zoom in" }).click()
  await page.getByRole("menuitem", { name: /Reset zoom 1[1-9]\d%/ }).click()
  await page.getByRole("menuitem", { name: /Reset zoom 100%/ }).waitFor()
  await item.click()

  const find = page.getByRole("textbox", { name: "Find in page…" })
  await find.waitFor()
  await page.waitForTimeout(400)
  await page.keyboard.type("hello")
  assert.equal(await find.inputValue(), "hello")
  const box = await find.boundingBox()
  assert.equal(await topIsGuest(box.x + 20, box.y + box.height / 2), false)
  await shot("find")
  await page.keyboard.press("Escape")
  await find.waitFor({ state: "detached" })
})

test("Agent 按键、滚动、选下拉项：跨域 iframe 里同样落在目标上（#22）", async () => {
  const act = (action, args = {}) =>
    page.evaluate(
      async ([action, args]) => {
        const { tabs } = await window.berthDesktop.browser.action("list", {})
        return window.berthDesktop.browser.action(action, {
          tabId: tabs[0].tabId,
          ...args,
        })
      },
      [action, args]
    )
  await page.evaluate(() => {
    window.strayKeys = []
    window.addEventListener(
      "keydown",
      (e) => window.strayKeys.push(e.key),
      true
    )
  })
  await act("navigate", { url: `${pageUrl}keys` })
  await page.waitForTimeout(800)

  for (const [prefix, frameIndex] of [
    ["", null],
    ["f1:", 0],
  ]) {
    const inTarget = (script) =>
      frameIndex === null
        ? inGuest(script)
        : app.evaluate(
            ({ webContents }, js) =>
              webContents
                .getAllWebContents()
                .find((wc) => wc.getType() === "webview")
                .mainFrame.frames[0].executeJavaScript(js),
            script
          )
    const snap = await act("snapshot")
    const elements = prefix ? snap.frames[0].elements : snap.elements
    const ref = (role) =>
      `@${elements.find((item) => item.role === role).ref.replace(/^(f1:)?/, prefix)}`

    await act("fill", { selector: ref("input"), text: "hi" })
    await act("press_key", { selector: ref("input"), key: "End" })
    for (const key of ["X", "Enter", "Control+k", "Control+w"])
      await act("press_key", { selector: ref("input"), key })
    await page.waitForTimeout(300)
    assert.equal(await inTarget("sent"), "hiX", `frame ${prefix}`)
    assert.deepEqual(await inTarget("keys"), [
      "End",
      "X",
      "Enter",
      "C-k",
      "C-w",
    ])

    await act("fill", { selector: ref("select"), text: "Two words" })
    assert.equal(await inTarget("picked"), "2")
    const missing = await act("fill", { selector: ref("select"), text: "Nope" })
    assert.match(missing.error, /One \| Two words/)
  }

  // 按键只进网页：没落到主界面，Ctrl+W 也没把窗口关掉
  assert.deepEqual(await page.evaluate(() => window.strayKeys), [])

  const first = await act("scroll")
  assert.ok(first.ok && first.top > 0 && !first.atEnd, JSON.stringify(first))
  assert.equal((await act("scroll", { selector: "#last" })).atEnd, true)
  assert.equal(
    (await act("scroll", { selector: "#last", deltaY: -99999 })).top,
    0
  )

  // 回车提交并跳转、按键弹出对话框：都及时返回，不报超时
  await act("navigate", { url: `${pageUrl}login` })
  await inGuest("document.forms[0].noValidate = true")
  const submitted = await act("press_key", {
    selector: "input[name=email]",
    key: "Enter",
  })
  assert.equal(submitted.ok, true)
  await page.waitForTimeout(800)
  assert.equal(await inGuest("document.title"), "Welcome")
  await inGuest("onkeydown = () => alert('hey'); 0")
  const alerted = await act("press_key", { key: "a" })
  // 弹窗随后由 Playwright 自动关掉，不用再答
  assert.equal(alerted.dialog?.message, "hey")

  await act("navigate", { url: pageUrl })
  await page.waitForTimeout(800)
})

test("远程投屏发来的快捷键只进网页，不触发应用菜单（Ctrl+R 会重载主窗口）", async () => {
  await page.evaluate(() => (window.notReloaded = true))
  await inGuest("window.got = []; onkeydown = (e) => got.push(e.key); 0")
  await page.evaluate(async () => {
    const { action } = window.berthDesktop.browser
    const { tabs } = await action("list", {})
    for (const kind of ["down", "up"])
      await action("streamControl", {
        tabId: tabs[0].tabId,
        control: { type: "key", kind, key: "r", modifiers: 2 },
      })
  })
  await page.waitForTimeout(1500)
  assert.equal(await page.evaluate(() => window.notReloaded), true)
  assert.deepEqual(await inGuest("window.got"), ["r"])
  await inGuest("onkeydown = null; 0")
})

test("切走再切回：网页不重载、草稿还在；隐藏时照样能截图", async () => {
  await inGuest(
    "window.marker = 1; document.querySelector('input').value = 'draft'"
  )
  await selectProject(projA)
  await page
    .getByRole("tab", { name: /main\.ts/ })
    .first()
    .click()
  await page.waitForTimeout(1500)
  assert.equal((await guests())[0].visible, false)

  const shot = await page.evaluate(async () => {
    const list = await window.berthDesktop.browser.action("list", {})
    return window.berthDesktop.browser.action("screenshot", {
      tabId: list.tabs[0].tabId,
      timeoutMs: 3000,
    })
  })
  assert.ok(shot.width > 100 && shot.dataUrl.length > 2000)

  await page
    .getByRole("tab", { name: /E2E Page/ })
    .first()
    .click()
  await page.waitForTimeout(500)
  assert.equal((await guests())[0].visible, true)
  assert.equal(
    await inGuest("window.marker + document.querySelector('input').value"),
    "1draft"
  )
  await inGuest("document.querySelector('input').value = ''")
})

test("在主界面按住鼠标拖过网页时，网页不截走指针；松开后恢复", async () => {
  const [guest] = await guests()
  const x = guest.x + guest.width / 2
  const y = guest.y + guest.height / 2
  await page.mouse.move(guest.x + 60, guest.y - 10)
  await page.mouse.down()
  await page.mouse.move(x, y, { steps: 5 })
  assert.equal(await topIsGuest(x, y), false)
  await page.mouse.up()
  assert.equal(await topIsGuest(x, y), true)
})

test("把网页 Tab 拖到右侧分屏：落点提示盖在网页上，网页跟过去且不重载", async () => {
  await inGuest("window.marker = 'moved'")
  const [before] = await guests()
  const tab = await page
    .getByRole("tab", { name: /E2E Page/ })
    .first()
    .boundingBox()
  const x = before.x + before.width - 40
  const y = before.y + before.height / 2
  await page.mouse.move(tab.x + 40, tab.y + tab.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, y, { steps: 12 })
  await page.waitForTimeout(200)
  const hint = page.locator(".border-dashed, .border-primary.bg-primary\\/10")
  assert.ok((await hint.count()) > 0)
  await page.mouse.up()
  await page.waitForTimeout(800)
  const [after] = await guests()
  assert.ok(after.x > before.x + 100, JSON.stringify({ before, after }))
  assert.equal(after.visible, true)
  assert.equal(await topIsGuest(after.x + 60, after.y + 60), true)
  assert.equal(await inGuest("window.marker"), "moved")
})

test("网页右键弹系统菜单，粘贴进输入框；网页自带右键菜单时不叠加", async () => {
  await app.evaluate(({ Menu, clipboard }) => {
    globalThis.e2eMenus = []
    globalThis.e2ePopup = Menu.prototype.popup
    Menu.prototype.popup = function () {
      globalThis.e2eMenus.push(this)
    }
    return clipboard.writeText("pasted by menu")
  })
  const rightClick = async (x, y) => {
    await app.evaluate(
      ({ webContents }, point) => {
        globalThis.e2eMenus.length = 0
        const wc = webContents
          .getAllWebContents()
          .find((item) => item.getType() === "webview")
        for (const type of ["mouseDown", "mouseUp"])
          wc.sendInputEvent({ type, button: "right", clickCount: 1, ...point })
      },
      { x, y }
    )
    await page.waitForTimeout(500)
    return app.evaluate(() =>
      globalThis.e2eMenus.map((menu) => menu.items.map((item) => item.label))
    )
  }
  try {
    const [blank] = await rightClick(300, 300)
    assert.ok(blank.includes("Reload"), JSON.stringify(blank))
    const [link] = await rightClick(30, 158)
    assert.ok(link.includes("Copy Link"), JSON.stringify(link))
    assert.deepEqual(await rightClick(40, 215), [])
    const [input] = await rightClick(40, 115)
    assert.ok(input.includes("Paste"), JSON.stringify(input))
    await app.evaluate(() => {
      globalThis.e2eMenus[0].items
        .find((item) => item.label === "Paste")
        .click()
    })
    await page.waitForTimeout(500)
    const value = await inGuest("document.querySelector('input').value")
    assert.equal(value, "pasted by menu")
  } finally {
    await app.evaluate(({ Menu }) => {
      Menu.prototype.popup = globalThis.e2ePopup
    })
  }
})

test("网页里选中文字，右键菜单里有插件的划词动作；面板开在右键处，点回网页就关", async () => {
  await app.evaluate(({ Menu }) => {
    globalThis.e2ePopup = Menu.prototype.popup
    Menu.prototype.popup = function () {
      globalThis.e2eMenu = this
    }
  })
  // 面板只在看得见的网页上开；网页所在的项目可能已经切走
  if (!(await guests())[0].visible) await selectProject(projB)
  const [guest] = await guests()
  assert.equal(guest.visible, true)
  const toolbar = page.getByRole("toolbar", { name: "Selection Actions" })
  const mouse = (type, button, x, y) =>
    app.evaluate(
      ({ webContents }, event) =>
        webContents
          .getAllWebContents()
          .find((item) => item.getType() === "webview")
          .sendInputEvent({ clickCount: 1, ...event }),
      { type, button, x, y }
    )
  // 标题在 (8, 21) 附近，点在它的文字上才算点中选区
  const openPanel = async (x, y) => {
    await inGuest(
      "getSelection().selectAllChildren(document.querySelector('h1'))"
    )
    await mouse("mouseDown", "right", x, y)
    await mouse("mouseUp", "right", x, y)
    await page.waitForTimeout(500)
    await app.evaluate(() =>
      globalThis.e2eMenu.items.find((item) => item.label === "E2E wrap").click()
    )
    await page.getByText("<<hello e2e>>").waitFor({ timeout: 10_000 })
    // 开场动画带缩放，放完再量位置
    await toolbar
      .locator("..")
      .evaluate((el) =>
        Promise.all(el.getAnimations().map((item) => item.finished))
      )
  }
  try {
    for (const zoom of [1, 1.5]) {
      await app.evaluate(
        ({ webContents }, factor) =>
          webContents
            .getAllWebContents()
            .find((item) => item.getType() === "webview")
            .setZoomFactor(factor),
        zoom
      )
      await page.waitForTimeout(300)
      const [x, y] = [60 * zoom, 38 * zoom]
      await openPanel(x, y)
      // 面板在右键处的正下方（上面放不下），左右居中；靠边时往里收
      const box = await toolbar.locator("..").boundingBox()
      const left = Math.max(12, guest.x + x - box.width / 2)
      assert.ok(Math.abs(box.x - left) < 2, `x ${box.x} 应为 ${left}`)
      const below = guest.y + y + 8
      const above = guest.y + y - 8 - box.height
      assert.ok(
        Math.min(Math.abs(box.y - below), Math.abs(box.y - above)) < 2,
        `y ${box.y} 应为 ${below} 或 ${above}`
      )

      await page.mouse.click(guest.x + 300, guest.y + guest.height - 20)
      await toolbar.waitFor({ state: "detached", timeout: 3000 })
    }
    await openPanel(90, 57)
    await page.keyboard.press("Escape")
    await toolbar.waitFor({ state: "detached", timeout: 3000 })
    await openPanel(90, 57)
    await inGuest("location.href = '/next'")
    await toolbar.waitFor({ state: "detached", timeout: 3000 })
  } finally {
    await app.evaluate(({ Menu, webContents }) => {
      Menu.prototype.popup = globalThis.e2ePopup
      webContents
        .getAllWebContents()
        .find((item) => item.getType() === "webview")
        .setZoomFactor(1)
    })
    await inGuest(`location.href = ${JSON.stringify(pageUrl)}`)
    await page.waitForTimeout(500)
  }
})

test("后台打开会自动聚焦的网页，不抢主界面的焦点；窗口收进托盘后仍能截图", async () => {
  const address = page.getByRole("textbox", { name: /Enter URL/ })
  await address.click()
  const opened = await page.evaluate(
    (url) =>
      window.berthDesktop.browser.action("open", {
        tabId: "browser:e2e-hidden",
        url,
        visible: false,
      }),
    `${pageUrl}autofocus`
  )
  await page.waitForTimeout(500)
  await page.keyboard.type("zz")
  assert.ok((await address.inputValue()).includes("zz"))
  await page.keyboard.press("Escape")

  const shoot = () =>
    page.evaluate(
      (tabId) =>
        window.berthDesktop.browser.action("screenshot", {
          tabId,
          timeoutMs: 3000,
        }),
      opened.tabId
    )
  await page.waitForTimeout(1500)
  assert.ok((await shoot()).dataUrl.length > 2000)
  await page.waitForTimeout(1500)
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].hide()
  )
  try {
    assert.ok((await shoot()).dataUrl.length > 2000)
  } finally {
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].show()
    )
  }
  await page.evaluate(
    (tabId) => window.berthDesktop.browser.action("close", { tabId }),
    opened.tabId
  )
  await page.waitForTimeout(300)
  assert.equal((await guests()).length, 1)
})

test("主界面重载后，网页按原地址恢复并贴回面板", async () => {
  await page.reload()
  await page.getByRole("textbox", { name: /Enter URL/ }).waitFor()
  await page.waitForTimeout(2000)
  const list = await guests()
  assert.equal(list.length, 1)
  assert.equal(list[0].url, pageUrl)
  assert.equal(list[0].visible, true)
  assert.ok(list[0].width > 100)
})

test("网页加载途中点停止不弹错误；地址真打不开仍提示", async () => {
  const address = page.getByRole("textbox", { name: /Enter URL/ })
  // 提示进活动栏底部的告警中心，点开读完再收起；有告警时名称带条数
  const alerts = page.getByRole("button", { name: /^Alerts/ })
  const errorCount = async () => {
    await alerts.click()
    await page.waitForTimeout(300)
    const count = await page.getByText(/ERR_[A-Z_]+/).count()
    await page.keyboard.press("Escape")
    await page.waitForTimeout(200)
    return count
  }
  await address.fill(`${pageUrl}hang`)
  await address.press("Enter")
  await page.waitForTimeout(500)
  await app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .find((wc) => wc.getType() === "webview")
      .stop()
  )
  await page.waitForTimeout(800)
  assert.equal(await errorCount(), 0)

  await address.fill("http://127.0.0.1:9/")
  await address.press("Enter")
  await page.waitForTimeout(1500)
  assert.ok((await errorCount()) > 0)
  await address.fill(pageUrl)
  await address.press("Enter")
  await page.waitForTimeout(500)
})

test("网页密码：登录后保存、加密落盘、按网站填充；设置里能看到并删除", async () => {
  // xvfb 里没有系统钥匙串：换成可逆的假加解密，其余全走真实代码
  await app.evaluate(({ safeStorage }) => {
    safeStorage.getSelectedStorageBackend = () => "gnome_libsecret"
    safeStorage.isAsyncEncryptionAvailable = async () => true
    safeStorage.encryptStringAsync = async (text) => Buffer.from(`fake:${text}`)
    safeStorage.decryptStringAsync = async (sealed) => ({
      result: sealed.toString().slice(5),
      shouldReEncrypt: false,
    })
  })
  // 任何密码命令都会让主进程重新去取密钥
  const command = (name, args = {}) =>
    page.evaluate(
      ([key, value]) => window.berthDesktop.browser.passwords(key, value),
      [name, args]
    )
  assert.equal((await command("status")).availability.available, true)

  const address = page.getByRole("textbox", { name: /Enter URL/ })
  const open = async (url, title) => {
    await address.fill(url)
    await address.press("Enter")
    for (let i = 0; i < 50; i++) {
      const loaded = await inGuest(
        "document.readyState === 'complete' && document.title"
      ).catch(() => false)
      if (loaded === title) break
      await page.waitForTimeout(100)
    }
    await page.waitForTimeout(300)
  }
  // 走主窗口的真实鼠标键盘，由 Chromium 转给网页
  const click = async (x, y) => {
    const [guest] = await guests()
    await page.mouse.click(guest.x + x, guest.y + y)
    await page.waitForTimeout(300)
  }
  const type = (text) =>
    app.evaluate(({ webContents }, value) => {
      const wc = webContents
        .getAllWebContents()
        .find((item) => item.getType() === "webview")
      for (const keyCode of value) wc.sendInputEvent({ type: "char", keyCode })
    }, text)
  const values = () =>
    inGuest("[...document.querySelectorAll('input')].map((el) => el.value)")

  await open(`${pageUrl}login`, "Login")
  await click(60, 115)
  await type("alice@example.com")
  await click(60, 165)
  await type("hunter2-e2e")
  await page.waitForTimeout(400)
  await click(60, 215)
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.waitForTimeout(500)
  const [entry] = await command("list")
  assert.equal(entry.username, "alice@example.com")
  assert.equal(entry.origin, new URL(pageUrl).origin)
  const directory = await app.evaluate(({ app: main }) =>
    main.getPath("userData")
  )
  const onDisk = readFileSync(join(directory, "browser-passwords.json"), "utf8")
  assert.ok(!/alice|hunter2|127\.0\.0\.1/.test(onDisk))

  // 聚焦登录框才出列表；网页自己读不到，点选后才填
  const saved = page.getByRole("option", { name: "alice@example.com" })
  await open(`${pageUrl}login`, "Login")
  await click(60, 115)
  await saved.waitFor()
  const list = await saved.boundingBox()
  const [guest] = await guests()
  assert.ok(Math.abs(list.x - guest.x - 20) < 20, JSON.stringify(list))
  assert.ok(list.y > guest.y + 130, JSON.stringify(list))
  assert.deepEqual(await values(), ["", ""])
  await page.waitForTimeout(600)
  await saved.click()
  await page.waitForTimeout(500)
  assert.deepEqual(await values(), ["alice@example.com", "hunter2-e2e"])
  assert.equal(await saved.count(), 0)

  // 已保存的同一个账号再登录，不重复询问
  await click(60, 215)
  await page.waitForTimeout(4_000)
  assert.equal(
    await page.getByRole("button", { name: "Save", exact: true }).count(),
    0
  )

  // 别的网站拿不到：不出列表，直接要求填充也被拒绝
  await open(`${pageUrl.replace("127.0.0.1", "localhost")}login`, "Login")
  await click(60, 115)
  await page.waitForTimeout(800)
  assert.equal(await saved.count(), 0)
  const { tabs } = await page.evaluate(() =>
    window.berthDesktop.browser.action("list", {})
  )
  const refused = await command("fill", {
    tabId: tabs[0].tabId,
    fieldToken: "guess",
    entryId: entry.id,
  })
  assert.equal(refused.ok, false)
  assert.deepEqual(await values(), ["", ""])
  await open(pageUrl, "E2E Page")

  await page.getByRole("button", { name: "Open Settings" }).click()
  await page.getByRole("tab", { name: "General" }).click()
  await page.getByRole("button", { name: "Built-in browser" }).click()
  const row = page
    .getByRole("listitem")
    .filter({ hasText: "alice@example.com" })
  await row.waitFor()
  assert.deepEqual(pageErrors, [])
  if (process.env.BERTH_E2E_SHOT)
    await page.screenshot({ path: process.env.BERTH_E2E_SHOT })
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({
      response: 1,
      checkboxChecked: false,
    })
    dialog.showMessageBoxSync = () => 1
  })
  await row.hover()
  await row.getByRole("button", { name: /^Delete/ }).click()
  await row.waitFor({ state: "detached" })
  assert.deepEqual(await command("list"), [])
  await closeSettings()
})

test("设置里改 Agent 说明：看得到默认，写进共享目录，恢复后不留文件", async () => {
  await page.getByRole("button", { name: "Open Settings" }).click()
  await page.getByRole("tab", { name: "General" }).click()
  const nav = page.getByRole("button", { name: "Agent instructions" })
  await nav.click()
  const guides = join(tmp, "home", "guides")
  const read = (name) => readFileSync(join(guides, name), "utf8")

  await page.getByRole("button", { name: "Every session" }).click()
  await page.getByText("你在 Berth 的终端里").waitFor()
  await page.getByLabel("Every session, my text").fill("Answer in French.")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.getByRole("button", { name: "Every session Edited" }).waitFor()
  assert.equal(read("guide.md"), "Answer in French.\n")

  await page.getByRole("button", { name: "berth_office" }).click()
  const office = page.getByLabel("berth_office, my text")
  assert.match(await office.inputValue(), /^修改已有的 Word/)
  await office.fill("Only when I ask.")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await page.getByRole("button", { name: "berth_office Edited" }).waitFor()
  assert.equal(read("tools.md"), "## berth_office\nOnly when I ask.\n")
  if (process.env.BERTH_E2E_SHOT)
    await page.screenshot({ path: process.env.BERTH_E2E_SHOT })

  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({
      response: 1,
      checkboxChecked: false,
    })
  })
  for (const name of ["Every session", "berth_office"]) {
    await page.getByRole("button", { name: "Restore default" }).first().click()
    await page.getByRole("button", { name, exact: true }).waitFor()
  }
  assert.deepEqual(readdirSync(guides), [])
  await closeSettings()
})

test("网页提问：权限、登录弹窗、HTTP 登录框、外部应用、自签证书", async () => {
  const address = page.getByRole("textbox", { name: /Enter URL/ })
  const go = async (url) => {
    await address.fill(url)
    await address.press("Enter")
  }
  const until = async (what, probe) => {
    for (let i = 0; i < 60; i++) {
      const value = await probe().catch(() => undefined)
      if (value) return value
      await page.waitForTimeout(100)
    }
    throw new Error(`等不到：${what}`)
  }
  const title = async (expected) => {
    await until(`标题 ${expected}`, () =>
      inGuest(
        `document.readyState === 'complete' && document.title === ${JSON.stringify(expected)}`
      )
    )
    // 换完文档后网页要稍等一下才接收鼠标
    await page.waitForTimeout(300)
  }
  const click = async (y) => {
    const guest = (await guests()).find((item) => item.visible)
    await page.mouse.click(guest.x + 60, guest.y + y)
  }
  const dialog = page.getByRole("dialog")
  // 刚弹出的半秒内不认确认
  const reply = async (name) => {
    await dialog.waitFor()
    await page.waitForTimeout(600)
    await dialog.getByRole("button", { name, exact: true }).click()
    await dialog.waitFor({ state: "detached" })
  }
  const origin = new URL(pageUrl).origin

  await go(`${pageUrl}asks`)
  await title("Asks")
  const agent = await inGuest("navigator.userAgent")
  assert.match(agent, /\(KHTML, like Gecko\) Chrome\/\S+ Electron\//)

  // 默认不放行：先问，阻止后记住
  await click(75)
  await dialog.getByText("Know your location").waitFor()
  assert.equal(await inGuest("String(geo)"), "undefined")
  await reply("Block")
  await until("定位被拒", () => inGuest("geo === 1"))
  await inGuest("geo = 0")
  await click(75)
  await until("记住了阻止", () => inGuest("geo === 1"))
  assert.equal(await dialog.count(), 0)
  await click(115)
  await reply("Allow")
  await until("通知已允许", () => inGuest("notify === 'granted'"))
  assert.deepEqual(
    await page.evaluate(() =>
      window.berthDesktop.browser.page("sitePermissions", {})
    ),
    [{ origin, decisions: { location: "block", notifications: "allow" } }]
  )

  // 第三方登录靠 window.opener 把结果交回来
  const contents = () =>
    app.evaluate(({ webContents }) =>
      webContents.getAllWebContents().map((wc) => wc.getURL())
    )
  await click(155)
  await until("弹窗回传", () => inGuest("fromChild === 'token-from-child'"))
  assert.equal(await inGuest("child.closed"), false)
  await inGuest("child.close()")
  await until(
    "弹窗关闭",
    async () => !(await contents()).some((url) => url.endsWith("/child"))
  )

  // 其他应用的链接：取消就什么都不发生
  await click(195)
  await dialog.getByText("berth-e2e-app").first().waitFor()
  await reply("Cancel")
  await title("Asks")

  // 普通 target=_blank 仍是新标签，不是小窗口
  const before = (await guests()).length
  await click(230)
  await until("新标签", async () => (await guests()).length === before + 1)
  await page.waitForTimeout(500)
  const opened = page.locator('[role=tab][aria-selected="true"]').last()
  await opened.hover()
  await opened.getByRole("button", { name: "Close" }).click()
  await until("关掉新标签", async () => (await guests()).length === before)

  // HTTP 登录框：输错会再问
  const signIn = async (password) => {
    await dialog.getByLabel("Username").fill("bob")
    await dialog.getByLabel("Password").fill(password)
    await page.waitForTimeout(600)
    await dialog.getByRole("button", { name: "Sign in" }).click()
  }
  await go(`${pageUrl}auth`)
  await signIn("wrong")
  await dialog.getByRole("alert").waitFor()
  await signIn("pw-e2e")
  await title("Authed")

  // 本机自签证书：说明原因，可以继续；不弹提示条
  await go(secureUrl)
  await page.getByRole("heading", { name: /isn't trusted/ }).waitFor()
  if (process.env.BERTH_E2E_SHOT_CERT)
    await page.screenshot({ path: process.env.BERTH_E2E_SHOT_CERT })
  await page.getByRole("button", { name: /Proceed anyway/ }).click()
  await title("Secure")
  assert.equal(
    await page.getByRole("heading", { name: /isn't trusted/ }).count(),
    0
  )
  await go(pageUrl)
  await title("E2E Page")
  assert.deepEqual(pageErrors, [])
})

test("终端 OSC 52 写入系统剪贴板（#14）", async () => {
  await app.evaluate(({ clipboard }) => clipboard.writeText("sentinel"))
  await newTerminal()
  await page.locator(".xterm:visible").first().click()
  await page.keyboard.type(
    "printf '\\033]52;c;%s\\a' \"$(printf e2e-osc52 | base64)\""
  )
  await page.keyboard.press("Enter")
  await assert.doesNotReject(async () => {
    for (let i = 0; i < 30; i++) {
      const text = await app.evaluate(({ clipboard }) => clipboard.readText())
      if (text === "e2e-osc52") return
      await page.waitForTimeout(100)
    }
    throw new Error("clipboard not written")
  })
})

test("复制文件写进系统剪贴板再读回，文件管理器认的两种格式都在", async () => {
  const file = join(projA, "main.ts")
  const paths = await page.evaluate(async (path) => {
    await window.berthDesktop.fileClipboard.writeFiles([path])
    return window.berthDesktop.fileClipboard.readFiles()
  }, file)
  assert.deepEqual(paths, [file])
  const types = await app.evaluate(async ({ clipboard }) =>
    (await clipboard.read()).flatMap((item) => item.types).join()
  )
  assert.match(types, /uri-list/)
  assert.match(types, /gnome-copied-files/)
})

test("输入法预览层贴着光标、单行，行尾不竖排（#21）", async () => {
  await newTerminal()
  await page.locator(".xterm:visible").first().click()
  const cdp = await page.context().newCDPSession(page)
  const compose = async (text) => {
    await cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    })
    await page.waitForTimeout(100)
    return page.evaluate(() => {
      const view = document.querySelector(".composition-view.active")
      // xterm 把单元格高度写进行内 height；CSS 若把它覆盖成 auto，实际高度会大于它
      const cell = parseFloat(view.style.height)
      const box = view.getBoundingClientRect()
      const left = parseFloat(view.style.left)
      return {
        left,
        width: box.width,
        height: box.height,
        cell,
        lineEnd: left + parseFloat(view.style.maxWidth),
        offset: box.left - view.offsetParent.getBoundingClientRect().left,
      }
    })
  }
  const cancel = async () => {
    await cdp.send("Input.insertText", { text: "" })
    await page.keyboard.press("Control+U")
  }

  const mid = await compose("nihao")
  // 短拼音不被拉到右边缘：宽度只够这几个字，位置就在光标列
  assert.ok(mid.width < mid.lineEnd - mid.left - 1, JSON.stringify(mid))
  assert.ok(Math.abs(mid.offset - mid.left) < 1, JSON.stringify(mid))
  assert.ok(mid.height <= mid.cell * 1.5, JSON.stringify(mid))
  await cancel()

  // 光标推到离行尾两格左右再输入：仍是一行，超出部分由 xterm 自己从左侧裁掉
  const cellWidth = mid.width / 5
  const cols = Math.round((mid.lineEnd - mid.left) / cellWidth)
  await page.keyboard.type("x".repeat(Math.max(cols - 2, 1)))
  const end = await compose("zhongwenshurufa")
  assert.ok(end.height <= end.cell * 1.5, JSON.stringify(end))
  assert.ok(end.width <= end.lineEnd - end.left + 1, JSON.stringify(end))
  await cancel()
  await cdp.detach()
})

test("卸载的终端立即释放 WebGL 上下文，可见终端始终是活的 WebGL（xterm.js#6068）", async () => {
  // 每页 WebGL 上下文约 16 个上限，超出浏览器会挤掉最老的（可能正是可见终端）。
  // 卸载后若只等 GC 回收，上下文会越积越多；这里断言任一时刻活着的上下文不超过挂着的终端数。
  const total = 20
  const tabs = page.locator('[role=tab][aria-label^="bash"]')
  while ((await tabs.count()) < total) await newTerminal()
  await page.evaluate(() => {
    const created = []
    const original = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      const context = original.call(this, type, ...rest)
      if (
        type === "webgl2" &&
        context &&
        !created.some((r) => r.deref() === context)
      ) {
        created.push(new WeakRef(context))
      }
      return context
    }
    window.__e2eLeakedGl = () =>
      created.map((r) => r.deref()).filter((gl) => gl && !gl.isContextLost())
        .length - document.querySelectorAll(".xterm").length
  })
  let worst = -Infinity
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < total; i++) {
      await tabs.nth(i).click()
      await page.waitForTimeout(150)
      worst = Math.max(worst, await page.evaluate(() => window.__e2eLeakedGl()))
    }
  }
  assert.ok(worst <= 0, `卸载后仍活着的 WebGL 上下文：${worst}`)
  assert.equal(await visibleTerminalUsesLiveWebgl(), true)
  assert.deepEqual(
    consoleMessages.filter((text) =>
      /too many active webgl contexts/i.test(text)
    ),
    []
  )
  assert.deepEqual(pageErrors, [])
})

test("宿主崩溃自动重启后，文件树仍会随磁盘变化更新", async () => {
  await selectProject(projA)
  const hostUrl = () =>
    page.evaluate(() => window.berthDesktop.getHostBaseUrl())
  const before = await hostUrl()
  const mainPid = await app.evaluate(() => process.pid)
  execFileSync("pkill", ["-KILL", "-P", String(mainPid), "-f", "desktop-host"])
  for (let i = 0; i < 100 && (await hostUrl()) === before; i++) {
    await page.waitForTimeout(100)
  }
  assert.notEqual(await hostUrl(), before)
  // 等重新登记完成再写文件：测的是之后的变化能否送到，而不是启动时的那次扫描
  await page.waitForTimeout(3_000)
  writeFileSync(join(projA, "after-restart.ts"), "export {}\n")
  await page
    .getByText("after-restart.ts", { exact: true })
    .first()
    .waitFor({ timeout: 10_000 })
})

test("远程网页端：新建菜单里有浏览器，能看到画面、点击、打字、滚动，关标签即关网页", async () => {
  const hostPages = () =>
    page.evaluate(async () => {
      const { tabs } = await window.berthDesktop.browser.action("list", {})
      return tabs
    })
  const before = (await hostPages()).length
  const probe = createServer().listen(0, "127.0.0.1")
  await once(probe, "listening")
  const address = `127.0.0.1:${probe.address().port}`
  await new Promise((resolve) => probe.close(resolve))
  await page.getByRole("button", { name: "Open Settings" }).click()
  await page.getByRole("tab", { name: "General" }).click()
  await page.getByRole("button", { name: "Remote access" }).click()
  const password = page.locator("#remote-access-password")
  await password.fill("remote-e2e")
  await password.press("Enter")
  await page.getByRole("button", { name: "Clear" }).waitFor()
  await page.getByRole("textbox", { name: "Listen addresses" }).fill(address)
  await page.keyboard.press("Enter")
  await page.getByText(`http://${address}/`).first().waitFor()
  // 另一台设备上的普通浏览器：独立会话、没有桌面桥
  const [remote] = await Promise.all([
    app.waitForEvent("window"),
    app.evaluate(({ BrowserWindow }, url) => {
      const win = new BrowserWindow({
        width: 1200,
        height: 800,
        webPreferences: {
          partition: "e2e-remote",
          backgroundThrottling: false,
        },
      })
      void win.loadURL(url)
    }, `http://${address}/`),
  ])
  await remote.waitForLoadState()
  const until = async (what, probe) => {
    for (let i = 0; i < 80; i++) {
      if (await probe().catch(() => false)) return
      await remote.waitForTimeout(100)
    }
    throw new Error(`等不到：${what}`)
  }
  await remote.evaluate(
    (body) => fetch("/__berth/login", { method: "POST", body }),
    "remote-e2e"
  )
  await remote.reload()
  await memberRow(remote, projA).click()
  await terminalPanelToggle(remote).click()
  await remote.getByRole("button", { name: "New file" }).last().click()
  await remote.getByRole("button", { name: /^Browser/ }).waitFor()
  await remote.locator("input:focus").waitFor()
  await remote.keyboard.type(`${pageUrl}remote`)
  await remote.getByRole("button", { name: /^Browser/ }).click()

  const canvas = remote.locator("canvas.touch-none:visible")
  await canvas.waitFor()
  const inRemoteGuest = (script) =>
    app.evaluate(
      ({ webContents }, js) =>
        webContents
          .getAllWebContents()
          .find((wc) => wc.getURL().endsWith("/remote"))
          ?.executeJavaScript(js),
      script
    )
  // 画面到了：画布中央不再是空的
  await until("画面", () =>
    canvas.evaluate(
      (el) =>
        el.getContext("2d").getImageData(el.width / 2, el.height / 2, 1, 1)
          .data[3] === 255
    )
  )
  const box = await canvas.boundingBox()
  await until("网页跟面板一样大", () =>
    inRemoteGuest(`Math.abs(innerWidth - ${box.width}) < 2`)
  )
  await remote.mouse.click(box.x + 60, box.y + 115)
  await until("点进输入框", () =>
    inRemoteGuest("document.activeElement.tagName === 'INPUT'")
  )
  await remote.keyboard.type("Hello remote 123")
  await until("文字按顺序到达", () =>
    inRemoteGuest(
      "document.querySelector('input').value === 'Hello remote 123'"
    )
  )
  await remote.keyboard.press("Backspace")
  await remote.keyboard.press("Enter")
  await until("回车提交表单", () => inRemoteGuest("sent === 'Hello remote 12'"))
  await remote.mouse.move(box.x + 60, box.y + 300)
  await remote.mouse.wheel(0, 300)
  await until("向下滚动", () => inRemoteGuest("scrollY > 0"))
  if (process.env.BERTH_E2E_SHOT_REMOTE)
    await remote.screenshot({ path: process.env.BERTH_E2E_SHOT_REMOTE })

  // 右侧面板可能还开着终端，它也有选中的标签
  const tab = remote
    .locator('[role=tab][aria-selected="true"]')
    .filter({ hasText: await inRemoteGuest("document.title") })
  await tab.hover()
  await tab.getByRole("button", { name: "Close" }).click()
  await until(
    "宿主上的网页一起关掉",
    async () => (await hostPages()).length === before
  )
  await remote.close()
  await closeSettings()
})

test("设置与终端并排：侧栏换走后点回设置，这一下不落空，侧栏切回；doctor 两边都看得到", async () => {
  await selectProject(projA)
  await newTerminal()
  await page.getByRole("button", { name: "Open Settings" }).click()
  const settings = page.locator('[data-workspace-global-tab-id="settings"]')
  const inSidebar = page.locator("[data-settings-list]")
  await page.getByRole("tab", { name: "Tools" }).click()
  await inSidebar.getByRole("button").first().waitFor()

  await page.locator(".xterm:visible").first().click()
  await page.getByRole("button", { name: "To-dos" }).click()
  await settings.locator("aside").waitFor()
  const seen = (await inspectUi()).page
  assert.equal(seen.sidebar, "tasks")
  assert.deepEqual(seen.panes, [
    { pane: "main", shows: "settings", focused: false },
    { pane: "right panel", shows: "terminal", focused: true },
  ])

  // 真人按下到松开有间隔：列表在这中间搬进侧栏的话，这一下就点空了
  const item = settings.locator("aside button.w-full").first()
  await item.evaluate((el) => {
    window.itemClicks = 0
    el.addEventListener("click", () => (window.itemClicks += 1))
  })
  const box = await item.boundingBox()
  await page.mouse.move(box.x + 20, box.y + box.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(150)
  await page.mouse.up()
  assert.equal(await page.evaluate(() => window.itemClicks), 1)
  await inSidebar.getByRole("button").first().waitFor()
  assert.equal(await settings.locator("aside").count(), 0)
  assert.equal((await inspectUi()).page.sidebar, "settings")

  // 设置还是焦点时侧栏收起了：再点齿轮就展开
  await page.keyboard.press("Control+Space")
  await page.getByRole("dialog").waitFor()
  await page.keyboard.press("b")
  await settings.locator("aside").waitFor()
  await page.getByRole("button", { name: "Open Settings" }).click()
  await inSidebar.getByRole("button").first().waitFor()

  await closeSettings()
  assert.equal((await inspectUi()).page.sidebar, "tasks")
  await page.getByRole("button", { name: "Spaces" }).first().click()
})

// 放最后：确认退出后应用就没了
test("有未保存内容时，重载与退出先弹确认；取消后宿主仍在", async () => {
  const answer = (choice) =>
    app.evaluate(({ dialog }, value) => {
      globalThis.leaveAsked = 0
      dialog.showMessageBoxSync = () => {
        globalThis.leaveAsked += 1
        return value
      }
    }, choice)
  const asked = () => app.evaluate(() => globalThis.leaveAsked)
  const markDirty = () =>
    page.evaluate(() => {
      window.leaveMarker = true
      window.addEventListener("beforeunload", (event) => event.preventDefault())
    })
  const stillSamePage = () => page.evaluate(() => window.leaveMarker === true)
  const hostAlive = () =>
    page.evaluate(() =>
      fetch(window.berthDesktop.getHostBaseUrl(), { mode: "no-cors" }).then(
        () => true,
        () => false
      )
    )

  await markDirty()
  await answer(0)
  await page.evaluate(() => window.berthDesktop.reloadWindow())
  await page.waitForTimeout(500)
  assert.equal(await asked(), 1)
  assert.equal(await stillSamePage(), true)

  await answer(1)
  const reloaded = page.waitForEvent("load")
  // 重载会中断这次调用自己的返回
  await page.evaluate(() => void window.berthDesktop.reloadWindow())
  await reloaded
  assert.equal(await asked(), 1)
  assert.equal(await stillSamePage(), false)

  await markDirty()
  await answer(0)
  await app.evaluate(({ app: main }) => main.quit())
  await page.waitForTimeout(1_000)
  assert.equal(await asked(), 1)
  assert.equal(await stillSamePage(), true)
  assert.equal(await hostAlive(), true)

  await answer(1)
  const closed = app.waitForEvent("close", { timeout: 20_000 })
  await app.evaluate(({ app: main }) => main.quit()).catch(() => {})
  await closed
  app = null
})
