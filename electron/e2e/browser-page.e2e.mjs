// 读网页与按编号操作：真实 Chromium、真实的 browser-manager，只有自造网页。
// 不需要 `pnpm build` 和宿主：
//   xvfb-run -a node --test electron/e2e/browser-page.e2e.mjs
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
// 可执行文件的路径；还没下载时会先下载
import electronBin from "electron"

const electronDir = join(dirname(fileURLToPath(import.meta.url)), "..")
const TAB = "browser:test"
const tmp = mkdtempSync(join(tmpdir(), "berth-page-e2e-"))
const requests = []
let child
let server
let port
let calls = 0
const waiting = new Map()

const PDF = `%PDF-1.1
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
trailer<</Root 1 0 R>>
%%EOF`

/** 三秒的静音 WAV：`<video>` 能放，也有时长。 */
function wav(seconds = 3, rate = 8000) {
  const head = Buffer.alloc(44)
  head.write("RIFF")
  head.writeUInt32LE(36 + seconds * rate, 4)
  head.write("WAVEfmt ", 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate, 28)
  head.writeUInt16LE(1, 32)
  head.writeUInt16LE(8, 34)
  head.write("data", 36)
  head.writeUInt32LE(seconds * rate, 40)
  return Buffer.concat([head, Buffer.alloc(seconds * rate, 128)])
}

const list = (count, item) =>
  Array.from({ length: count }, (_, at) => item(at + 1)).join("")

const PAGES = {
  "/form": `<title>Form</title>
    <article>First short card</article><article>Second short card</article>
    <main><p>Main text here</p></main>
    <form>
      <label>Name <input name="who" value="Alice"></label>
      <label>City <select name="city"><option value="r">Rome<option value="p" selected>Paris<option disabled>Oslo</select></label>
      <label><input type="checkbox" checked> Subscribe</label>
      <input type="password" value="hunter2" aria-label="Password">
      <textarea aria-label="Notes">one\ntwo</textarea>
      <input type="file" aria-label="Attach" onchange="this.files[0].text().then((text) => hit = this.files[0].name + ':' + text)">
      <button type="button" onclick="hit = 'saved ' + who.value + ' ' + city.value">Save</button>
      <button type="button" disabled>Pay</button>
      <button type="button" onclick="hit = confirm('Sure?')">Ask</button>
    </form>
    <x-card></x-card>
    <svg role="img" aria-label="Sales rose to 42" width="300" height="150"><rect width="9" height="9"/></svg>
    <canvas width="300" height="150"></canvas>
    <img alt="Team photo" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" width="60" height="60">
    <p>Read <span style="cursor:pointer" onclick="hit = 'inline'">the terms</span> first.</p>
    <script>
      var hit = "", keys = []
      const { who, city } = document.forms[0]
      addEventListener("keydown", (event) => keys.push(event.key))
      const shadow = document.querySelector("x-card").attachShadow({ mode: "open" })
      shadow.innerHTML = "<p>Inside the component</p><button>Component go</button>"
      shadow.querySelector("button").onclick = () => (hit = "component")
      // 像 React 那样在实例上记住旧值，值没变就不理会 input 事件
      let last = who.value
      const own = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
      Object.defineProperty(who, "value", { get() { return own.get.call(this) }, set(value) { last = value; own.set.call(this, value) } })
      who.addEventListener("input", () => { if (who.value !== last) { last = who.value; window.model = last } })
    </script>`,
  "/table": `<title>Orders</title>
    <nav><ul>${list(12, (n) => `<li><a href="/n${n}">Nav ${n}</a></li>`)}</ul></nav>
    <table><thead><tr><th>No</th><th>Customer</th><th>Action</th></tr></thead>
    <tbody>${list(60, (n) => `<tr><td>Order ${n}</td><td>Customer ${n}</td><td><button onclick="hit='edit ${n}'">Edit</button> <span style="cursor:pointer" onclick="hit='delete ${n}'">Delete</span></td></tr>`)}</tbody></table>
    <script>var hit = ""</script>`,
  "/frames": `<title>Outer</title><p>Outer text</p>
    <iframe src="//localhost:PORT/inner" width="500" height="300"></iframe>
    <iframe srcdoc="<p>Doc text</p><button onclick='parent.hit = 1'>Doc go</button>" width="300" height="100"></iframe>
    <iframe src="/inner?hidden" style="display:none"></iframe>`,
  "/inner": `<title>Inner</title><p>The frame says hello.</p>
    <input aria-label="Code" value="typed"><input type="checkbox" checked aria-label="Agree">
    <button onclick="hit = 'inner'" style="background:#f00;border:0;width:120px;height:40px">Inner go</button>
    <iframe src="//127.0.0.1:PORT/deep" width="300" height="100"></iframe>
    <script>var hit = "", keys = []; addEventListener("keydown", (event) => keys.push(event.key))</script>`,
  "/deep": `<p>Deep text</p><button onclick="hit = 'deep'">Deep go</button><script>var hit = ""</script>`,
  "/recycled": `<title>Recycled</title><ul id="list" style="height:200px;overflow:auto">${list(5, (n) => `<li><span>Row ${n}</span> <button onclick="hit = this.parentElement.innerText">Delete</button></li>`)}</ul>
    <script>var hit = ""; function shift(by) { document.querySelectorAll("li span").forEach((el, at) => (el.textContent = "Row " + (at + 1 + by))) }</script>`,
  "/dialog": `<title>Dialog</title><button>Behind</button>
    <div style="position:fixed;inset:0;background:#0008"><div role="dialog" aria-label="Confirm" style="margin:200px;background:#fff"><button>Yes</button></div></div>`,
  "/spinner": `<title>Spinner</title><button>Under</button><div style="position:fixed;inset:0">...</div>`,
  "/media": `<title>Media</title>
    <video aria-label="Intro" src="/clip.wav" width="320" height="180"><track kind="subtitles" label="English" srclang="en" src="/clip.vtt"><track kind="subtitles" label="Deutsch" src="/clip.vtt"></video>
    <audio controls src="/clip.wav" title="Jingle"></audio>
    <script>var log = []; const clip = document.querySelector("video"); for (const name of ["play", "pause", "seeking"]) clip.addEventListener(name, () => log.push(name)); clip.currentTime = 1</script>`,
  "/strict": `<title>Strict</title><article><h1>Strict page</h1><p>${"Readable words. ".repeat(40)}</p></article><button>Strict go</button>`,
  "/details": `<title>Details</title>
    <address>12 Main St<br>Paris<br><b>France</b></address>
    <div><span style="display:inline-block">Qty</span><span style="display:inline-block">5</span></div>
    <progress value="3" max="10" aria-label="Upload"></progress><meter value="0.6">old browser</meter>
    <div role="slider" tabindex="0" aria-label="Volume" aria-valuenow="30" style="width:90px;height:20px"></div>
    <div contenteditable="true" aria-label="Body"><p>Dear <b>Ann</b></p></div>
    <iframe src="/plain.pdf" width="300" height="100"></iframe>`,
  "/next": `<title>Next</title><p>Arrived</p>`,
  "/scroll": `<title>Scroll</title><div style="height:5000px">Tall</div>`,
  // 像 React 那样把草稿同步成初始值
  "/draft": `<title>Draft</title><textarea aria-label="Draft" oninput="this.defaultValue = this.value"></textarea>`,
  "/draft-frame": `<title>Draft frame</title><iframe src="//localhost:PORT/draft" width="500" height="300"></iframe>`,
  "/leave": `<title>Leave</title><a href="/next">Go on</a><form action="/next"><input aria-label="Search"></form><script>onkeydown = (event) => { if (event.key === "a") alert("hey") }</script>`,
}

function respond(request, response) {
  const { pathname } = new URL(request.url, "http://x")
  requests.push(pathname)
  const send = (type, body, headers = {}) =>
    response.writeHead(200, { "content-type": type, ...headers }).end(body)
  const loggedIn = /session=yes/.test(request.headers.cookie ?? "")
  if (pathname === "/login")
    return send("text/html", "<title>Login</title>", {
      "set-cookie": "session=yes; HttpOnly",
    })
  if (pathname === "/private.pdf" && loggedIn)
    return send("application/pdf", PDF, { "cache-control": "no-store" })
  if (pathname === "/plain.pdf") return send("application/pdf", PDF)
  // 第二次再要就只有登录页
  if (
    pathname === "/once.pdf" &&
    requests.filter((path) => path === pathname).length === 1
  )
    return send("application/pdf", PDF, { "cache-control": "no-store" })
  if (pathname.endsWith(".pdf")) return send("text/html", "<p>Please log in")
  if (pathname === "/clip.wav") {
    // 能按范围取的才能跳转
    const file = wav()
    const from = Number(/=(\d+)/.exec(request.headers.range ?? "")?.[1] ?? 0)
    return response
      .writeHead(206, {
        "content-type": "audio/wav",
        "content-range": `bytes ${from}-${file.length - 1}/${file.length}`,
      })
      .end(file.subarray(from))
  }
  if (pathname === "/clip.vtt")
    return send(
      "text/vtt",
      "WEBVTT\n\n00:00.500 --> 00:01.000\nHello <b>there</b>\n\n00:02.000 --> 00:02.500\nBye\n"
    )
  const page = PAGES[pathname]
  if (!page) return response.writeHead(404).end()
  send(
    "text/html",
    page.replaceAll("PORT", port),
    pathname === "/strict"
      ? {
          "content-security-policy":
            "default-src 'none'; require-trusted-types-for 'script'; trusted-types 'none'",
        }
      : {}
  )
}

const rpc = (call, ...args) =>
  new Promise((resolve, reject) => {
    waiting.set(++calls, { resolve, reject })
    child.stdin.write(`${JSON.stringify({ id: calls, call, args })}\n`)
  })
const act = (action, args = {}) =>
  rpc("act", action, { tabId: TAB, ...args }, "cli")
const inPage = (script, frame) => rpc("page", script, frame)
const url = (path) => `http://127.0.0.1:${port}${path}`

async function visit(path) {
  await act("navigate", { url: url(path) })
  return read()
}
const read = () => act("snapshot", { structure: true, fileDir: tmp })

/** 结构里第一个角色、名字都对得上的编号，写成可以直接用的样子。 */
function ref(page, role, name = "") {
  const label = (at) => {
    const { nodes } = page.structure
    const words = [nodes[at].name]
    for (let i = at + 1; nodes[i]?.depth > nodes[at].depth; i++)
      words.push(nodes[i].name)
    return words.join(" ")
  }
  const at = page.structure.nodes.findIndex(
    (node, index) =>
      node.ref && node.role === role && label(index).includes(name)
  )
  assert.notEqual(at, -1, `no ${role} ${name}`)
  return `@${page.structure.nodes[at].ref}`
}
const node = (page, selector) =>
  page.structure.nodes.find((item) => `@${item.ref}` === selector)
const everything = (page) => JSON.stringify(page.structure)
const failed = async (work, pattern) => {
  const result = await work.catch((error) => ({ error: error.message }))
  assert.match(result.error ?? "it worked", pattern)
}

before(
  async () => {
    server = createServer(respond)
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    port = server.address().port
    child = spawn(
      electronBin,
      ["--no-sandbox", join(electronDir, "e2e/browser-page/main.cjs")],
      {
        env: {
          PATH: process.env.PATH,
          DISPLAY: process.env.DISPLAY,
          XAUTHORITY: process.env.XAUTHORITY,
          HOME: tmp,
          XDG_CONFIG_HOME: join(tmp, "config"),
          XDG_CACHE_HOME: join(tmp, "cache"),
          XDG_RUNTIME_DIR: tmp,
        },
        stdio: ["pipe", "pipe", "ignore"],
      }
    )
    await new Promise((resolve, reject) => {
      child.once("exit", (code) =>
        reject(new Error(`Electron exited: ${code}`))
      )
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (!line.startsWith("{")) return
        const { ready, id, value, error } = JSON.parse(line)
        if (ready) return resolve()
        const call = waiting.get(id)
        waiting.delete(id)
        if (error) call.reject(new Error(error))
        else call.resolve(value)
      })
    })
    await rpc("act", "open", {
      tabId: TAB,
      url: url("/next"),
      width: 900,
      height: 700,
      visible: true,
    })
  },
  { timeout: 60_000 }
)

after(async () => {
  if (child?.exitCode === null) {
    const gone = new Promise((resolve) => child.once("exit", resolve))
    child.kill()
    await gone
  }
  server?.closeAllConnections()
  server?.close()
  rmSync(tmp, { recursive: true, force: true })
})

test("the whole page is read: every article, components, form values, chart and image names", async () => {
  const page = await visit("/form")
  for (const text of [
    "First short card",
    "Second short card",
    "Main text here",
    "Inside the component",
    "Sales rose to 42",
    "Team photo",
  ])
    assert.ok(everything(page).includes(text), text)
  assert.equal(node(page, ref(page, "textbox", "Name")).value, "Alice")
  assert.equal(node(page, ref(page, "textbox", "Notes")).value, "one\ntwo")
  const city = node(page, ref(page, "combobox", "City"))
  assert.deepEqual(
    [city.value, city.options],
    ["Paris", ["Rome", "Paris", "Oslo"]]
  )
  assert.equal(node(page, ref(page, "checkbox", "Subscribe")).checked, true)
  assert.equal(node(page, ref(page, "button", "Pay")).disabled, true)
  assert.equal(node(page, ref(page, "textbox", "Password")).value, "(hidden)")
  assert.ok(!JSON.stringify(page).includes("hunter2"))
  assert.ok(ref(page, "canvas") && ref(page, "chart"))
})

test("line breaks, gauges, editors and a PDF inside the page are not lost", async () => {
  const page = await visit("/details")
  const names = page.structure.nodes.map((item) => item.name).filter(Boolean)
  assert(names.includes("12 Main St Paris France"), names.join(" | "))
  assert(!/ParisFrance|Qty5/.test(page.text), page.text)
  const value = (role) =>
    page.structure.nodes.find((item) => item.role === role)?.value
  assert.equal(value("progressbar"), "30%")
  assert.equal(value("meter"), "0.6")
  assert.equal(value("slider"), "30")
  assert.equal(value("textbox"), "Dear Ann")
  assert(!names.includes("old browser"))
  // 读不了就说出来，不能当它不存在
  assert.match(page.structure.unread.join(), /plain\.pdf.*PDF/)
})

test("the page cannot see that it was read", async () => {
  await visit("/form")
  assert.deepEqual(
    await inPage(
      "[Object.keys(window).filter((key) => /berth|playwright|injected/i.test(key)), document.documentElement.outerHTML.includes('data-berth')]"
    ),
    [[], false]
  )
})

test("the fields older callers use are still there", async () => {
  const page = await visit("/form")
  for (const key of ["url", "title", "text", "links", "inputs", "elements"])
    assert.ok(key in page, key)
  assert.match(page.text, /Main text here/)
  const save = page.elements.find((item) => item.text === "Save")
  assert.equal(save.role, "button")
  assert.equal(
    page.elements.find((item) => item.value === "Paris").role,
    "select"
  )
  assert.equal(page.inputs[0].name, "who")
  const plain = await act("snapshot")
  assert.equal(plain.structure, undefined)
  await act("click", { selector: `@${save.ref}` })
  assert.equal(await inPage("hit"), "saved Alice p")
})

test("fill, select, type, upload and dialogs work by ref", async () => {
  const page = await visit("/form")
  await act("fill", { selector: ref(page, "textbox", "Name"), text: "Bob" })
  assert.equal(await inPage("model"), "Bob")
  await act("fill", { selector: ref(page, "combobox", "City"), text: "Rome" })
  await act("click", { selector: ref(page, "button", "Save") })
  assert.equal(await inPage("hit"), "saved Bob r")
  await failed(
    act("fill", { selector: ref(page, "combobox", "City"), text: "Bonn" }),
    /no such option.*Rome \| Paris/
  )
  await failed(
    act("click", { selector: ref(page, "button", "Pay") }),
    /disabled/
  )

  await act("press_key", { selector: ref(page, "textbox", "Name"), key: "x" })
  assert.deepEqual(await inPage("keys"), ["x"])
  assert.equal(await inPage("who.value.length"), 4)

  const file = join(tmp, "note.txt")
  writeFileSync(file, "content")
  const files = page.structure.nodes.find((item) => item.name === "Attach")
  await act("upload_file", { selector: `@${files.ref}`, paths: [file] })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(await inPage("hit"), "note.txt:content")

  await act("click", { selector: ref(page, "button", "Component go") })
  assert.equal(await inPage("hit"), "component")
  await act("click", { selector: ref(page, "clickable", "the terms") })
  assert.equal(await inPage("hit"), "inline")
  await act("click", { selector: "form button" })
  assert.equal(await inPage("hit"), "saved Bobx r")

  const asked = await act("click", { selector: ref(page, "button", "Ask") })
  assert.equal(asked.dialog.type, "confirm")
  await act("handle_dialog", { accept: true })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(await inPage("hit"), true)
})

test("every button in a 60-row table can be used", async () => {
  const page = await visit("/table")
  const rows = page.structure.nodes.filter((item) => item.role === "row")
  assert.equal(rows.length, 61)
  const controls = page.structure.nodes.filter((item) =>
    ["button", "clickable"].includes(item.role)
  )
  assert.equal(controls.length, 120)
  const clicked = await act("click", { selector: `@${controls[46 * 2].ref}` })
  assert.deepEqual([clicked.text, clicked.row], ["Edit", "Order 47"])
  assert.equal(await inPage("hit"), "edit 47")
  await act("click", { selector: `@${controls[59 * 2 + 1].ref}` })
  assert.equal(await inPage("hit"), "delete 60")
  const down = await act("scroll", { selector: `@${controls[118].ref}` })
  assert.ok(down.top > 0)
})

test("iframes, also from another origin and nested, are read and used", async () => {
  const page = await visit("/frames")
  for (const text of ["The frame says hello.", "Deep text", "Doc text"])
    assert.ok(everything(page).includes(text), text)
  assert.ok(!everything(page).includes("?hidden"))
  assert.equal(page.frames.length, 3)
  assert.match(page.frames[0].elements[0].ref, /^f\d+:e\d+$/)
  const code = ref(page, "textbox", "Code")
  assert.equal(node(page, code).value, "typed")
  assert.equal(node(page, ref(page, "checkbox", "Agree")).checked, true)

  await act("fill", { selector: code, text: "new" })
  assert.equal(
    await inPage("document.querySelector('input').value", "/inner"),
    "new"
  )
  await act("press_key", { selector: code, key: "Enter" })
  assert.deepEqual(await inPage("keys", "/inner"), ["Enter"])
  await act("click", { selector: ref(page, "button", "Inner go") })
  assert.equal(await inPage("hit", "/inner"), "inner")
  await act("click", { selector: ref(page, "button", "Deep go") })
  assert.equal(await inPage("hit", "/deep"), "deep")
  await act("click", { selector: ref(page, "button", "Doc go") })
  assert.equal(await inPage("hit"), 1)

  const again = await read()
  assert.equal(
    ref(again, "button", "Inner go"),
    ref(page, "button", "Inner go")
  )
  await visit("/next")
  await failed(act("click", { selector: code }), /is gone; take a new snapshot/)
})

test("a ref never lands on something else", async () => {
  const page = await visit("/recycled")
  const third = page.structure.nodes.filter((item) => item.role === "button")[2]
  await inPage("shift(10)")
  await failed(
    act("click", { selector: `@${third.ref}` }),
    /take a new snapshot/
  )
  assert.equal(await inPage("hit"), "")
  const after = await read()
  const used = new Set(page.structure.nodes.map((item) => item.ref))
  const fresh = after.structure.nodes.filter((item) => item.role === "button")
  assert.ok(fresh.every((item) => !used.has(item.ref)))
  await act("click", { selector: `@${fresh[2].ref}` })
  assert.match(await inPage("hit"), /Row 13/)
  await inPage("document.querySelectorAll('li')[2].remove()")
  await failed(
    act("click", { selector: `@${fresh[2].ref}` }),
    /no longer on the page/
  )
  // 换了网页，旧编号也不会落在新网页的元素上
  await visit("/table")
  await failed(
    act("click", { selector: `@${fresh[0].ref}` }),
    /take a new snapshot/
  )
})

test("a click that leaves the page counts as done", async () => {
  const page = await visit("/leave")
  assert.equal(
    (await act("click", { selector: ref(page, "link", "Go on") })).ok,
    true
  )
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.match(everything(await read()), /Arrived/)

  const selector = ref(await visit("/leave"), "textbox", "Search")
  assert.equal(
    (await act("press_key", { selector, key: "a" })).dialog.message,
    "hey"
  )
  await act("handle_dialog")
  assert.equal((await act("press_key", { selector, key: "Enter" })).ok, true)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.match(everything(await read()), /Arrived/)
})

test("only what a full-page layer really blocks is left out", async () => {
  const dialog = await visit("/dialog")
  assert.ok(ref(dialog, "button", "Yes"))
  assert.ok(!everything(dialog).includes("Behind"))
  assert.ok(dialog.structure.hidden > 0)
  assert.ok(ref(await visit("/spinner"), "button", "Under"))
})

test("a PDF tab gives the original file, once, with the user's login", async () => {
  await visit("/login")
  const { structure } = await visit("/private.pdf")
  assert.equal(readFileSync(structure.pdf.path, "utf8"), PDF)
  const count = () => requests.filter((path) => path === "/private.pdf").length
  const before = count()
  assert.equal((await read()).structure.pdf.path, structure.pdf.path)
  assert.equal(count(), before)
  // 再要一次却拿到登录页：说明原因，不当成 PDF
  const gone = await visit("/once.pdf")
  assert.match(gone.structure.pdf.error, /returned something else/)
})

test("video and audio: length, position, timed subtitles; playback is left alone", async () => {
  await visit("/media")
  await inPage(
    "clip.readyState || new Promise((done) => (clip.onloadeddata = done)).then(() => 1)"
  )
  await inPage("log.length = 0")
  const { structure } = await read()
  const [video, audio] = structure.media
  assert.equal(video.title, "Intro")
  assert.deepEqual([video.duration, video.position, video.paused], [3, 1, true])
  assert.deepEqual(video.subtitles, {
    name: "English",
    cues: [
      [0.5, "Hello there"],
      [2, "Bye"],
    ],
  })
  assert.deepEqual(video.otherSubtitles, ["Deutsch"])
  assert.equal(audio.subtitles, null)
  assert.deepEqual(
    await inPage(
      "[[...clip.textTracks].map((track) => track.mode), clip.currentTime, clip.paused, log]"
    ),
    [["disabled", "disabled"], 1, true, []]
  )
})

test("reading works under a strict CSP and with devtools open", async () => {
  const page = await visit("/strict")
  assert.match(page.structure.articles[0].markdown, /Readable words/)
  await rpc("devtools", true)
  try {
    const open = await read()
    assert.equal(
      (await act("click", { selector: ref(open, "button", "Strict go") })).ok,
      true
    )
  } finally {
    await rpc("devtools", false)
  }
  assert.ok(ref(await read(), "button", "Strict go"))
})

test("screenshots show the page or one element, also inside an iframe", async () => {
  const page = await visit("/frames")
  const size = (file) => {
    const png = readFileSync(file)
    return [png.readUInt32BE(16), png.readUInt32BE(20)]
  }
  const whole = join(tmp, "whole.png")
  const part = join(tmp, "part.png")
  await act("screenshot", { path: whole })
  assert.deepEqual(size(whole), [900, 700])
  await act("screenshot", {
    path: part,
    selector: ref(page, "button", "Inner go"),
  })
  const [width, height] = size(part)
  assert.ok(
    width >= 120 && width <= 122 && height >= 40 && height <= 42,
    `${width}x${height}`
  )
  await failed(
    act("screenshot", { path: join(tmp, "no.png"), selector: "@e999" }),
    /take a new snapshot/
  )
})

test("a page can be read in the background", async () => {
  const page = await act("fetch_rendered", {
    url: url("/form"),
    structure: true,
    fileDir: tmp,
  })
  assert.equal(page.title, "Form")
  assert.match(everything(page), /Inside the component/)
  const { structure } = await act("fetch_rendered", {
    url: url("/plain.pdf"),
    structure: true,
    fileDir: tmp,
  })
  assert.equal(readFileSync(structure.pdf.path, "latin1"), PDF)
})

test("shortcuts pressed inside the page reach its tab, unless the page handles them", async () => {
  await visit("/form")
  const mod = process.platform === "darwin" ? "meta" : "control"
  const keys = [["F12"], ...["F", "L", "R", "=", "-", "0"].map((k) => [k, mod])]
  const got = await rpc("press", "guest", keys)
  assert.ok(
    got.every((item) => item.tabId === TAB),
    JSON.stringify(got)
  )
  assert.deepEqual(
    got.map((item) => item.shortcut),
    ["devtools", "find", "address", "reload", "zoomIn", "zoomOut", "zoomReset"]
  )
  // 焦点不在网页里：重载的还是窗口，其余不管
  assert.deepEqual(await rpc("press", "host", keys), ["reload window"])

  await inPage(
    "addEventListener('keydown', (e) => e.key === 'f' && e.preventDefault())"
  )
  assert.deepEqual(await rpc("press", "guest", [["F", mod]]), [])
})

const own = (action, args = {}) => rpc("act", action, { tabId: TAB, ...args })
const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail("timed out")
}
const at = async () => (await own("nav_state")).url
const asleep = async () => (await own("nav_state")).sleeping === true

test("a page that slept comes back at the same place, with back and forward", async () => {
  await visit("/next")
  await visit("/scroll")
  await visit("/form")
  await own("back")
  await until(async () => (await at()) === url("/scroll"))
  await until(() => inPage("document.readyState === 'complete'"))
  await inPage("scrollTo(0, 1200)")

  await own("sleep")
  assert.equal(await asleep(), true)
  await own("bounds", { visible: true, width: 900, height: 700 })
  assert.equal(await inPage("document.title"), "Scroll")
  await until(async () => (await inPage("scrollY")) === 1200)

  await own("forward")
  await until(async () => (await inPage("document.title")) === "Form")
  await own("back")
  await until(async () => (await inPage("document.title")) === "Scroll")
  await own("back")
  await until(async () => (await inPage("document.title")) === "Next")

  // 睡着时换地址：接在原来的记录后面
  await own("sleep")
  await own("navigate", { url: url("/table") })
  assert.equal(await inPage("document.title"), "Orders")
  await own("back")
  await until(async () => (await inPage("document.title")) === "Next")
})

test("an idle background page sleeps, but not with a draft or devtools open", async () => {
  await own("set_sleep_policy", {
    enabled: true,
    idleTimeoutMs: 500,
    checkIntervalMs: 100,
  })
  const hide = () => own("bounds", { visible: false })
  const show = () => own("bounds", { visible: true, width: 900, height: 700 })
  const stays = async () => {
    await hide()
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.equal(await asleep(), false)
    await show()
  }
  try {
    for (const [path, frame] of [["/draft"], ["/draft-frame", "/draft"]]) {
      const page = await visit(path)
      if (frame) {
        await act("fill", { selector: ref(page, "textbox"), text: "half a" })
      } else {
        // 用户自己按的键
        await inPage("document.querySelector('textarea').focus()")
        await rpc("type", "h")
        assert.equal(
          await inPage("document.querySelector('textarea').value"),
          "h"
        )
      }
      await stays()
    }
    await visit("/next")
    await rpc("devtools", true)
    await stays()
    await rpc("devtools", false)
    await visit("/draft")
    await hide()
    await until(asleep)
    await show()
    assert.equal(await inPage("document.title"), "Draft")
  } finally {
    await own("set_sleep_policy", { enabled: false })
  }
})
