// 已打开文件 Tab 在磁盘被删除后的生命周期端到端回归：
// 覆盖外部删除（后台文本 / 激活 PDF / 目录）、原子覆盖写防误关、脏 Tab 删除线保留 + Ctrl+S 重建、
// 以及重载恢复时僵尸 Tab 自动剔除。
//
// 运行（Linux，需要 xvfb；默认用仓库里的 out/ 与开发态宿主，先 `pnpm build`）：
//   xvfb-run -a node --test electron/e2e/deleted-file-tabs.e2e.mjs
// 直接用正在跑的 `pnpm dev`：
//   BERTH_RENDERER_URL=http://127.0.0.1:3000 xvfb-run -a node --test electron/e2e/deleted-file-tabs.e2e.mjs
// 测打包产物：
//   BERTH_E2E_APP=<Electron 可执行文件> xvfb-run -a node --test electron/e2e/deleted-file-tabs.e2e.mjs
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { _electron } from "playwright-core"
import { isolatedEnv } from "./isolated-env.mjs"

const electronDir =
  process.env.BERTH_E2E_SHELL ||
  join(dirname(fileURLToPath(import.meta.url)), "..")
const tmp = mkdtempSync(join(tmpdir(), "berth-deleted-tabs-e2e-"))
const proj = join(tmp, "demo-proj")

// 最小合法单页 PDF（pdf.js 可真实解析与渲染）
const MINIMAL_PDF = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>
endobj
4 0 obj
<< /Length 0 >>
stream
endstream
endobj
xref
0 5
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000192 00000 n 
trailer
<< /Size 5 /Root 1 0 R >>
startxref
240
%%EOF
`

let app
let page
const pageErrors = []

function tabLocator(fileName) {
  return page.locator("[data-file-tab-id]", { hasText: fileName })
}

async function listOpenTabTitles() {
  return page.evaluate(() =>
    [...document.querySelectorAll("[data-file-tab-id]")].map((el) => ({
      id: el.getAttribute("data-file-tab-id"),
      text: (el.textContent || "").trim(),
      hasStrike: Boolean(el.querySelector(".line-through")),
    }))
  )
}

before(async () => {
  mkdirSync(join(tmp, "run"), { mode: 0o700 })
  mkdirSync(join(proj, "docs"), { recursive: true })
  writeFileSync(join(proj, "keep.ts"), "export const v = 1\n")
  writeFileSync(join(proj, "bg-clean.md"), "# background clean\n")
  writeFileSync(join(proj, "spec.pdf"), MINIMAL_PDF)
  writeFileSync(join(proj, "dirty.txt"), "initial line\n")
  writeFileSync(join(proj, "docs", "inside.md"), "# inside dir\n")
  writeFileSync(join(proj, "zombie.md"), "# will vanish before reload\n")

  const packaged = process.env.BERTH_E2E_APP
  app = await _electron.launch({
    executablePath:
      packaged || join(electronDir, "node_modules", ".bin", "electron"),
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

  await page
    .getByRole("button", { name: "Open Folder" })
    .first()
    .waitFor({ timeout: 60_000 })

  if (process.env.BERTH_RENDERER_URL) {
    const hideNextPortal = () =>
      page.addStyleTag({ content: "nextjs-portal { display: none }" })
    page.on("load", () => void hideNextPortal().catch(() => {}))
    await hideNextPortal()
  }

  await app.evaluate(({ dialog }, picked) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [picked],
    })
  }, proj)
  await page.getByRole("button", { name: "Open Folder" }).first().click()
  await page.locator(`button[data-folder-id][title*="${proj}"]`).waitFor({
    timeout: 20_000,
  })
  await page.locator(`button[data-folder-id][title*="${proj}"]`).click()
  await page.getByText("keep.ts", { exact: true }).first().waitFor({
    timeout: 20_000,
  })
})

after(async () => {
  await app?.close()
  try {
    execFileSync("pkill", ["-f", "--", `${tmp}/`])
  } catch {
    // 进程已全部退出
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10 })
})

test("外部删除后台文本、激活 PDF 和整个目录：Tab 自动消失且无错误页", async () => {
  await page.getByText("keep.ts", { exact: true }).first().click()
  await tabLocator("keep.ts").waitFor({ timeout: 10_000 })

  await page.getByText("bg-clean.md", { exact: true }).first().click()
  await tabLocator("bg-clean.md").waitFor({ timeout: 10_000 })

  await page.getByText("docs", { exact: true }).first().click()
  await page
    .getByText("inside.md", { exact: true })
    .first()
    .waitFor({ timeout: 10_000 })
  await page.getByText("inside.md", { exact: true }).first().click()
  await tabLocator("inside.md").waitFor({ timeout: 10_000 })

  await page.getByText("spec.pdf", { exact: true }).first().click()
  await tabLocator("spec.pdf").waitFor({ timeout: 10_000 })
  await page.waitForTimeout(800)

  rmSync(join(proj, "bg-clean.md"))
  rmSync(join(proj, "spec.pdf"))
  rmSync(join(proj, "docs"), { recursive: true, force: true })

  await tabLocator("bg-clean.md").waitFor({
    state: "detached",
    timeout: 10_000,
  })
  await tabLocator("spec.pdf").waitFor({ state: "detached", timeout: 10_000 })
  await tabLocator("inside.md").waitFor({ state: "detached", timeout: 10_000 })

  assert.equal(await tabLocator("keep.ts").count(), 1)
  assert.equal(await page.getByText(/File does not exist/i).count(), 0)
  assert.equal(
    await page.getByText(/Couldn't load the PDF|无法加载 PDF/).count(),
    0
  )
})

test("原子覆盖写（写临时文件再 rename 覆盖）不会误关 Tab", async () => {
  const tmpFile = join(proj, ".keep.ts.tmp")
  writeFileSync(tmpFile, "export const v = 2\n")
  renameSync(tmpFile, join(proj, "keep.ts"))

  await page.waitForTimeout(1200)
  assert.equal(await tabLocator("keep.ts").count(), 1)
  await page.getByText("export const v = 2").waitFor({ timeout: 5_000 })
})

test("未保存脏 Tab 外部删除后保留并加删除线，Ctrl+S 可重建文件", async () => {
  await page.getByText("dirty.txt", { exact: true }).first().click()
  await tabLocator("dirty.txt").waitFor({ timeout: 10_000 })
  await page.getByText("initial line").waitFor({ timeout: 10_000 })

  await page.keyboard.press("Control+e")
  await page.waitForTimeout(200)
  await page.keyboard.type("unsaved-rescue ")
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("[data-file-tab-id]")].some(
        (el) =>
          el.textContent?.includes("dirty.txt") && el.textContent?.includes("*")
      ),
    { timeout: 5_000 }
  )

  rmSync(join(proj, "dirty.txt"))

  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("[data-file-tab-id]")].some(
        (el) =>
          el.textContent?.includes("dirty.txt") &&
          Boolean(el.querySelector(".line-through"))
      ),
    { timeout: 10_000 }
  )

  await page.keyboard.press("Control+s")
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll("[data-file-tab-id]")].some(
        (el) =>
          el.textContent?.includes("dirty.txt") &&
          !el.querySelector(".line-through") &&
          !el.textContent?.includes("*")
      ),
    { timeout: 10_000 }
  )
  assert.equal(existsSync(join(proj, "dirty.txt")), true)
  assert.match(readFileSync(join(proj, "dirty.txt"), "utf8"), /unsaved-rescue/)
})

test("重载恢复历史 Tab 时，磁盘已删的僵尸 Tab 自动剔除", async () => {
  await page.getByText("zombie.md", { exact: true }).first().click()
  await tabLocator("zombie.md").waitFor({ timeout: 10_000 })
  await page.waitForTimeout(600)

  await tabLocator("keep.ts").click()
  await page.waitForTimeout(500)

  await page.evaluate(
    (zombiePath) => {
      const raw = window.localStorage.getItem("berth:file-reader-state:v1")
      const parsed = JSON.parse(raw)
      if (!parsed.tabs.some((t) => t.path === zombiePath)) {
        parsed.tabs.push({
          kind: "file",
          path: zombiePath,
          folderId: 1,
          openedInFolderId: 1,
          readonly: false,
        })
      }
      window.localStorage.setItem(
        "berth:file-reader-state:v1",
        JSON.stringify(parsed)
      )
    },
    join(proj, "never-existed-zombie.md")
  )

  await page.reload()
  await tabLocator("keep.ts").waitFor({ timeout: 20_000 })
  await page.waitForFunction(
    () =>
      ![...document.querySelectorAll("[data-file-tab-id]")].some((el) =>
        el.textContent?.includes("never-existed-zombie.md")
      ),
    { timeout: 10_000 }
  )
  const tabs = await listOpenTabTitles()
  assert.ok(
    !tabs.some((t) => t.text.includes("never-existed-zombie.md")),
    `expected zombie tab pruned, got: ${JSON.stringify(tabs)}`
  )
  assert.deepEqual(pageErrors, [])
})
