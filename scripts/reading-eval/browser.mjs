// 浏览器考题用的一整套 Berth（壳、宿主、界面、内置浏览器），全在临时目录里，由 run.py 启动。
// 标准输入一行一个样本名：打开它，答一行开好的标签。输入空行：答一行网页记下的实际操作。
import { execFile, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { isolatedEnv } from "../../electron/e2e/isolated-env.mjs"

const here = dirname(fileURLToPath(import.meta.url))
// 换一份壳、宿主或命令行来比较：BERTH_E2E_SHELL、BERTH_HOST_BIN、BERTH_BIN
const electronDir = process.env.BERTH_E2E_SHELL || join(here, "../../electron")
const berth = process.argv[2]
const { _electron } = createRequire(join(here, "../../electron/package.json"))(
  "playwright-core"
)

const tmp = mkdtempSync(join(tmpdir(), "berth-eval-"))
mkdirSync(join(tmp, "run"), { mode: 0o700 })
// 考题只用本机的网页，不让这套 Berth 上外网
const env = {
  ...isolatedEnv(tmp),
  http_proxy: "http://127.0.0.1:9",
  https_proxy: "http://127.0.0.1:9",
  no_proxy: "127.0.0.1,localhost",
}
const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)

let did = []
const server = createServer((request, response) => {
  const name = basename(new URL(request.url, "http://x").pathname)
  if (name === "did") {
    request.setEncoding("utf8")
    request.on("data", (text) => did.push(text))
    return request.on("end", () => response.writeHead(204).end())
  }
  try {
    if (name.endsWith(".pdf"))
      return response
        .writeHead(200, { "content-type": "application/pdf" })
        .end(readFileSync(join(here, "samples", name)))
    const page = readFileSync(join(here, "pages", name), "utf8")
    response
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(
        `<script>const did = (text) => navigator.sendBeacon("/did", text)</script>${page}`.replaceAll(
          "PORT",
          server.address().port
        )
      )
  } catch {
    response.writeHead(404).end()
  }
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))

const app = await _electron.launch({
  executablePath: join(electronDir, "node_modules", ".bin", "electron"),
  args: [
    electronDir,
    "--no-sandbox",
    "--enable-unsafe-swiftshader",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ],
  env,
  cwd: tmp,
  timeout: 60_000,
})
try {
  const page = await app.firstWindow()
  await page
    .getByRole("button", { name: "Open Folder" })
    .first()
    .waitFor({ timeout: 60_000 })
  say({ env })
  let tab
  for await (const name of createInterface({ input: process.stdin })) {
    if (!name) {
      say(did)
      continue
    }
    did = []
    const url = `http://127.0.0.1:${server.address().port}/${name}`
    if (tab)
      await page.evaluate(
        (args) => window.berthDesktop.browser.action("navigate", args),
        { tabId: tab, url }
      )
    else {
      const open = await promisify(execFile)(berth, ["browser", "open", url], {
        env,
      })
      tab = JSON.parse(open.stdout).tabId
    }
    // 界面把标签摆出来之后才能点
    await page.waitForFunction(async (tabId) => {
      const { tabs } = await window.berthDesktop.browser.action("list", {})
      return tabs.some((item) => item.tabId === tabId && item.visible)
    }, tab)
    say({ tab })
  }
} finally {
  await app.close()
  server.closeAllConnections()
  server.close()
  // 终端服务比窗口活得久，自己收
  try {
    execFileSync("pkill", ["-f", "--", `${tmp}/`])
  } catch {
    // 一个也没剩
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10 })
}
