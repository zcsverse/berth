"use strict"

// 只有主窗口、<webview> 和真实的 browser-manager 的最小 Electron，由 ../browser-page.e2e.mjs 启动，经标准输入输出一行一条 JSON 收发
// （用 Node 的 IPC 通道时 devtools 打不开）。
const { createInterface } = require("node:readline")
const {
  app,
  BrowserWindow,
  Menu,
  WebContentsView,
  clipboard,
  session,
  webContents,
} = require("electron")
const {
  createBrowserManager,
  DEFAULT_PARTITION,
} = require("../../browser-manager.cjs")
const {
  buildAppMenuTemplate,
  trackKeyTarget,
} = require("../../native-capabilities.cjs")

const keyTarget = trackKeyTarget(app)

app.on("window-all-closed", () => {})
app.on("session-created", (created) =>
  created.on("will-download", (event) => event.preventDefault())
)

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1000,
    height: 800,
    webPreferences: { webviewTag: true },
  })
  // 与界面的固定层做同一件事：要网页就建一个 <webview>，接上后告诉管理器
  const mount = async ({ tabId, mounted }) => {
    if (Boolean(mounted) === Boolean(mount.done)) return
    mount.done = mounted
    if (!mounted)
      return await win.webContents.executeJavaScript(
        'document.querySelector("webview").remove()'
      )
    const id = await win.webContents
      .executeJavaScript(`new Promise((resolve) => {
      const view = document.createElement("webview")
      view.setAttribute("partition", ${JSON.stringify(DEFAULT_PARTITION)})
      view.setAttribute("src", "about:blank")
      view.style = "position:fixed;left:0;top:0;width:900px;height:700px"
      const attach = () => {
        try { resolve(view.getWebContentsId()) } catch { setTimeout(attach, 10) }
      }
      view.addEventListener("did-attach", attach, { once: true })
      document.body.append(view)
    })`)
    await manager.handleAction("attach_guest", { tabId, webContentsId: id })
  }
  const shortcuts = []
  const manager = createBrowserManager({
    mainWindow: win,
    sendBrowserEvent: (event, payload) => {
      if (event === "browser://guest") void mount(payload)
      if (event === "browser://shortcut") shortcuts.push(payload)
    },
    electron: { WebContentsView, webContents, session, Menu, clipboard },
  })
  await win.loadURL("about:blank")
  // 与 main.cjs 的 buildAppMenu 同样接法
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      buildAppMenuTemplate({
        onReload: () => shortcuts.push("reload window"),
        onBrowserShortcut: (shortcut) =>
          manager.sendShortcut(keyTarget(), shortcut),
      })
    )
  )

  const guest = () =>
    webContents.getAllWebContents().find((item) => item.getType() === "webview")
  const calls = {
    act: (action, args, caller) => manager.handleAction(action, args, caller),
    /** 在网页自己的环境里执行；`frame` 是地址里的一段。 */
    page: (script, frame) =>
      (frame
        ? guest().mainFrame.framesInSubtree.find((item) =>
            item.url.includes(frame)
          )
        : guest()
      ).executeJavaScript(script),
    /** 焦点放在网页或主界面里，像用户一样按键；返回收到的快捷键。 */
    press: async (where, keys) => {
      win.focus()
      await win.webContents.executeJavaScript(`{
        let input = document.querySelector("#host")
        if (!input) {
          input = document.createElement("input")
          input.id = "host"
          document.body.append(input)
        }
        input.value = ""
        ;(${where === "guest"} ? document.querySelector("webview") : input).focus()
      }`)
      shortcuts.length = 0
      for (const [keyCode, ...modifiers] of keys) {
        const wc = where === "guest" ? guest() : win.webContents
        wc.sendInputEvent({ type: "rawKeyDown", keyCode, modifiers })
        wc.sendInputEvent({ type: "keyUp", keyCode, modifiers })
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      return [...shortcuts]
    },
    type: async (keyCode) => {
      win.focus()
      await win.webContents.executeJavaScript(
        'document.querySelector("webview").focus()'
      )
      for (const type of ["keyDown", "char", "keyUp"])
        guest().sendInputEvent({ type, keyCode })
      await new Promise((resolve) => setTimeout(resolve, 200))
    },
    devtools: async (open) => {
      if (open) guest().openDevTools({ mode: "detach" })
      else guest().closeDevTools()
      while (guest().isDevToolsOpened() !== open)
        await new Promise((resolve) => setTimeout(resolve, 50))
    },
  }
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
  createInterface({ input: process.stdin })
    .on("line", async (line) => {
      const { id, call, args } = JSON.parse(line)
      try {
        send({ id, value: await calls[call](...args) })
      } catch (error) {
        send({ id, error: error.message })
      }
    })
    .on("close", () => app.exit(0))
  send({ ready: true })
})
