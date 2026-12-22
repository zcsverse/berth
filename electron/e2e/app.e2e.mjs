// 真实 Electron + 正式静态包 + berth-desktop-host 的端到端回归，补 jsdom 单测测不到的一类问题：
// 正式 CSP、原生 WebContentsView 显隐、终端协议接系统剪贴板、WebGL 上下文上限。
//
// 运行（Linux，需要 xvfb；默认用仓库里的 out/ 与开发态宿主，先 `pnpm build`）：
//   xvfb-run -a node --test electron/e2e/*.e2e.mjs
// 测打包产物：BERTH_E2E_APP=<Electron 可执行文件> xvfb-run -a node --test electron/e2e/*.e2e.mjs
// 全部数据目录、socket、HOME 都在临时目录里，不碰本机的正式版与开发实例。
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { _electron } from "playwright-core"

const electronDir = join(dirname(fileURLToPath(import.meta.url)), "..")
const tmp = mkdtempSync(join(tmpdir(), "berth-e2e-"))
const projA = join(tmp, "proj-a")
const projB = join(tmp, "proj-b")
const pageErrors = []
const consoleMessages = []
let app
let page
let server
let pageUrl

function isolatedEnv() {
  const env = {
    PATH: process.env.PATH,
    DISPLAY: process.env.DISPLAY,
    XAUTHORITY: process.env.XAUTHORITY,
    HOME: tmp,
    BERTH_HOME: join(tmp, "home"),
    BERTH_DATA_DIR: join(tmp, "data"),
    BERTH_TMPDIR: join(tmp, "run"),
    XDG_CONFIG_HOME: join(tmp, "config"),
    XDG_CACHE_HOME: join(tmp, "cache"),
    XDG_DATA_HOME: join(tmp, "share"),
    XDG_RUNTIME_DIR: join(tmp, "run"),
  }
  // 开发态宿主按 CARGO_TARGET_DIR 找；换前端产物 / 宿主二进制用 BERTH_STATIC_DIR / BERTH_HOST_BIN
  for (const name of [
    "CARGO_TARGET_DIR",
    "BERTH_STATIC_DIR",
    "BERTH_HOST_BIN",
  ]) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}

/** 主进程里所有原生 WebContentsView 的地址与显隐。 */
function nativeViews() {
  return app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().flatMap((win) =>
      win.contentView.children.map((view) => ({
        url: view.webContents?.getURL(),
        visible: view.getVisible(),
        width: view.getBounds().width,
      }))
    )
  )
}

/** 经真实「打开文件夹 / 添加项目」按钮加项目：只替换原生选择框。 */
async function addProject(dir, button) {
  await app.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [picked],
    })
  }, dir)
  await page.getByRole("button", { name: button }).first().click()
  await page.locator(`button[data-folder-id][title="${dir}"]`).waitFor()
}

async function selectProject(dir) {
  const header = page.locator("button[data-project-id]", {
    hasText: dir.split("/").pop(),
  })
  if ((await header.getAttribute("aria-expanded")) !== "true") {
    await header.click()
  }
  await page.locator(`button[data-folder-id][title="${dir}"]`).click()
  await page.waitForTimeout(800)
}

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
  for (const dir of [projA, projB]) {
    mkdirSync(dir)
    writeFileSync(join(dir, "main.ts"), "export const x: number = 1\n")
  }
  server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html")
    res.end("<title>E2E Page</title><h1>hello e2e</h1>")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  pageUrl = `http://127.0.0.1:${server.address().port}/`

  const packaged = process.env.BERTH_E2E_APP
  app = await _electron.launch({
    executablePath:
      packaged || join(electronDir, "node_modules", ".bin", "electron"),
    args: packaged ? ["--no-sandbox"] : [electronDir, "--no-sandbox"],
    env: isolatedEnv(),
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
})

after(async () => {
  await app?.close()
  server?.close()
  rmSync(tmp, { recursive: true, force: true })
})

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
  await addProject(projA, "Open Folder")
  await addProject(projB, "Add project")
  // 群对话/任务紧接着按新项目查空间；空间成员缓存曾有 2 秒旧数据
  await page.waitForTimeout(500)
  assert.equal(await page.getByText("berth project add").count(), 0)
})

test("切项目后全局网页 tab 失去 active 仍可见，不白屏（#13）", async () => {
  // proj-a 记住一个普通文件 tab：切回它时全局激活文件变成 main.ts，网页 tab 只是「可见」
  await selectProject(projA)
  await page.getByText("main.ts", { exact: true }).first().click()
  await selectProject(projB)
  await page.getByRole("button", { name: "New file" }).last().click()
  // 等新建框的输入框拿到焦点再输入，否则先到的按键会丢
  await page.locator("input:focus").waitFor()
  await page.keyboard.type(pageUrl)
  await page.keyboard.press("Enter")
  await page.getByRole("textbox", { name: /Enter URL/ }).waitFor()
  await page.waitForTimeout(1500)
  const [opened] = await nativeViews()
  assert.equal(opened.url, pageUrl)
  assert.equal(opened.visible, true)

  await selectProject(projA)
  const [view] = await nativeViews()
  assert.equal(view.visible, true)
  assert.ok(view.width > 0)
  // 地址栏同样不能消失
  await page.getByRole("textbox", { name: /Enter URL/ }).waitFor()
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
