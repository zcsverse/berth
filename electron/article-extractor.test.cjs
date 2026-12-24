"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const { EventEmitter } = require("node:events")
const { JSDOM } = require("jsdom")
const {
  createBrowserManager,
  isBlockedPrivateHost,
  validateImageFetchUrl,
  decodeDataImageUrl,
} = require("./browser-manager.cjs")

const SAMPLE_ARTICLE_HTML = `<!doctype html>
<html>
<head>
  <title>Web Clipping Architecture | Berth</title>
  <link rel="canonical" href="/posts/web-clipping">
  <meta name="author" content="Alice Zhang">
  <meta property="article:published_time" content="2026-04-10T08:30:00Z">
  <meta property="og:site_name" content="Berth Engineering">
</head>
<body>
  <nav class="sidebar">
    <a href="/home">Sidebar Home</a>
    <a href="/pricing">Sidebar Pricing Menu</a>
  </nav>
  <aside class="ad-banner">
    <p>Sponsored Ad Banner Should Not Be Clipped</p>
  </aside>
  <article>
    <h1>Web Clipping Architecture</h1>
    <p>Berth extracts rendered DOM content directly from the active WebContentsView without issuing duplicate network requests, preserving authenticated views and dynamic content.</p>
    <h2>Code Example</h2>
    <pre><code class="language-ts">export function clip(tabId: string): string {
  return tabId.trim()
}</code></pre>
    <h2>Component Matrix</h2>
    <table>
      <thead>
        <tr><th>Library</th><th>Responsibility</th></tr>
      </thead>
      <tbody>
        <tr><td>Defuddle</td><td>Main content extraction</td></tr>
        <tr><td>DOMPurify</td><td>HTML sanitization</td></tr>
      </tbody>
    </table>
    <h3>Visual Diagrams</h3>
    <figure>
      <img src="/assets/pipeline.png" alt="Pipeline Diagram" onerror="alert('xss')">
      <figcaption>Figure 1: Clipping Pipeline</figcaption>
    </figure>
    <p>
      <img src="https://cdn.example.com/images/preview.jpg" alt="Preview Shot" onclick="stealCookie()">
    </p>
    <script>window.__injected = true</script>
    <iframe src="https://evil.example.net/embed"></iframe>
    <form action="https://evil.example.net"><input name="token" value="super-secret-token"></form>
  </article>
</body>
</html>`

/** 创建带真实 JSDOM 执行与可控 session.fetch 的 Mock Electron 环境 */
function createDomMockEnv({
  html = SAMPLE_ARTICLE_HTML,
  selectionText = "",
} = {}) {
  const fetchCalls = []
  let fetchImpl = async (url) => ({
    ok: true,
    status: 200,
    statusText: "OK",
    url,
    headers: new Map([["content-type", "image/png; charset=binary"]]),
    arrayBuffer: async () => Uint8Array.from([137, 80, 78, 71]).buffer,
  })

  const mockSession = new EventEmitter()
  mockSession.fetch = (url, opts) => {
    fetchCalls.push({ url, opts })
    return fetchImpl(url, opts)
  }

  let currentHtml = html
  let currentSelection = selectionText
  const createdViews = []

  class DomWebContents extends EventEmitter {
    constructor(options) {
      super()
      this.id = 200 + createdViews.length
      this.options = options
      this.session = mockSession
      this.destroyed = false
      this.currentUrl = ""
      this.dom = null
    }
    isDestroyed() {
      return this.destroyed
    }
    getURL() {
      return this.currentUrl
    }
    isLoading() {
      return false
    }
    setWindowOpenHandler() {}
    setBackgroundThrottling() {}
    async loadURL(url) {
      this.currentUrl = url
      this.dom = new JSDOM(currentHtml, {
        url,
        runScripts: "outside-only",
      })
      if (currentSelection) {
        this.dom.window.getSelection = () => ({
          toString: () => currentSelection,
        })
      }
      this.emit("did-navigate", {}, url)
      this.emit("did-stop-loading")
    }
    async executeJavaScript(script) {
      if (!this.dom) throw new Error("DOM not loaded")
      // 模拟 Electron executeJavaScript 跨 IPC 的结构化克隆语义
      return structuredClone(this.dom.window.eval(script))
    }
    close() {
      this.destroyed = true
      this.dom?.window?.close?.()
    }
  }

  const hostContents = new EventEmitter()
  hostContents.id = 1
  hostContents.getURL = () => "berth-app://app/"
  const guests = new Map()

  const manager = createBrowserManager({
    mainWindow: { isDestroyed: () => false, webContents: hostContents },
    // 模拟渲染端固定层：要网页就建一个接上
    sendBrowserEvent: (event, { tabId, mounted }) => {
      if (event !== "browser://guest" || !mounted || guests.has(tabId)) return
      const wc = new DomWebContents()
      wc.id = 100 + guests.size
      guests.set(tabId, wc)
      createdViews.push({ webContents: wc })
      hostContents.emit("did-attach-webview", {}, wc)
      void manager.handleAction("attach_guest", { tabId, webContentsId: wc.id })
    },
    electron: {
      webContents: {
        fromId: (id) => [...guests.values()].find((wc) => wc.id === id),
      },
      session: { fromPartition: () => mockSession },
    },
  })

  return {
    manager,
    createdViews,
    fetchCalls,
    setFetchImpl: (fn) => {
      fetchImpl = fn
    },
    setHtml: (next) => {
      currentHtml = next
    },
    setSelection: (next) => {
      currentSelection = next
    },
  }
}

test("extract_article：正文/代码块/表格/两张图完整保留，侧栏与 script/onerror/iframe/表单被清除", async () => {
  const { manager } = createDomMockEnv({
    selectionText: "  rendered DOM content  ",
  })

  await manager.handleAction("open", {
    tabId: "browser:clip",
    url: "https://blog.example.com/posts/web-clipping?utm=1",
    width: 1024,
    height: 768,
    visible: true,
  })

  const article = await manager.handleAction("extract_article", {
    tabId: "browser:clip",
  })

  assert.equal(article.tabId, "browser:clip")
  assert.equal(article.url, "https://blog.example.com/posts/web-clipping?utm=1")
  assert.equal(
    article.canonicalUrl,
    "https://blog.example.com/posts/web-clipping"
  )
  assert.equal(article.navigationRevision, 1)
  assert.equal(article.title, "Web Clipping Architecture")
  assert.equal(article.author, "Alice Zhang")
  assert.equal(article.published, "2026-04-10T08:30:00Z")
  assert.equal(article.siteName, "Berth Engineering")
  assert.ok(!Number.isNaN(Date.parse(article.capturedAt)))
  assert.equal(article.selection, "rendered DOM content")
  assert.ok(article.textLength > 100)

  // 正文、TS 代码块、GFM 表格与两张图片均保留
  assert.ok(article.markdown.includes("WebContentsView"))
  assert.ok(article.markdown.includes("```ts"))
  assert.ok(article.markdown.includes("export function clip"))
  assert.ok(article.markdown.includes("| Library | Responsibility |"))
  assert.ok(article.markdown.includes("| Defuddle | Main content extraction |"))
  assert.ok(
    article.markdown.includes("https://blog.example.com/assets/pipeline.png")
  )
  assert.ok(
    article.markdown.includes("https://cdn.example.com/images/preview.jpg")
  )
  assert.ok(article.markdown.includes("Figure 1: Clipping Pipeline"))

  // 侧栏与广告不入库
  assert.equal(article.markdown.includes("Sidebar Pricing Menu"), false)
  assert.equal(
    article.markdown.includes("Sponsored Ad Banner Should Not Be Clipped"),
    false
  )

  // cleanHtml 彻底清除 script、onerror/onclick、iframe 与表单输入值
  assert.equal(typeof article.cleanHtml, "string")
  assert.equal(/<script/i.test(article.cleanHtml), false)
  assert.equal(/onerror/i.test(article.cleanHtml), false)
  assert.equal(/onclick/i.test(article.cleanHtml), false)
  assert.equal(/<iframe/i.test(article.cleanHtml), false)
  assert.equal(article.cleanHtml.includes("super-secret-token"), false)

  // 图片规范化为绝对 URL 并附带 alt / caption
  assert.equal(article.images.length, 2)
  assert.deepEqual(article.images[0], {
    src: "https://blog.example.com/assets/pipeline.png",
    alt: "Pipeline Diagram",
    caption: "Figure 1: Clipping Pipeline",
  })
  assert.deepEqual(article.images[1], {
    src: "https://cdn.example.com/images/preview.jpg",
    alt: "Preview Shot",
  })

  // 轻量目录提取正确（H1-H3，含 1-based 行号）
  assert.ok(article.outline.length >= 3)
  assert.ok(
    article.outline.some(
      (item) =>
        item.label === "Code Example" && item.level === 2 && item.line > 0
    )
  )
  assert.ok(
    article.outline.some(
      (item) =>
        item.label === "Visual Diagrams" && item.level === 3 && item.line > 0
    )
  )

  // includeCleanHtml=false 时不返回 cleanHtml
  const slim = await manager.handleAction("extract_article", {
    tabId: "browser:clip",
    includeCleanHtml: false,
  })
  assert.equal("cleanHtml" in slim, false)

  // 导航后 navigationRevision 递增，防止切页误存
  await manager.handleAction("navigate", {
    tabId: "browser:clip",
    url: "https://blog.example.com/posts/next-page",
  })
  const nextArticle = await manager.handleAction("extract_article", {
    tabId: "browser:clip",
  })
  assert.equal(nextArticle.navigationRevision, 2)

  manager.dispose()
})

test("fetch_image：SSRF 拦截（file/localhost/127.0.0.1/169.254/内网）与 data:image 解码", async () => {
  const blockedUrls = [
    "file:///etc/passwd",
    "http://127.0.0.1/secret.png",
    "http://localhost:3000/a.png",
    "http://[::1]/a.png",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/internal.png",
    "http://192.168.1.10/router.png",
    "http://172.16.0.1/priv.png",
    "http://[::ffff:127.0.0.1]/mapped.png",
    "data:text/html,<script>alert(1)</script>",
  ]

  for (const url of blockedUrls) {
    assert.throws(() => validateImageFetchUrl(url), `应拒绝不安全地址: ${url}`)
  }
  assert.equal(isBlockedPrivateHost("cdn.example.com"), false)
  assert.equal(isBlockedPrivateHost("172.32.0.1"), false)

  // 1x1 透明 PNG 的 data:image/png;base64 解码
  const tinyPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
  const dataUrl = `data:image/png;base64,${tinyPngBase64}`
  const decoded = decodeDataImageUrl(dataUrl)
  assert.equal(decoded.ok, true)
  assert.equal(decoded.contentType, "image/png")
  assert.equal(decoded.base64, tinyPngBase64)
  assert.equal(decoded.byteLength, Buffer.from(tinyPngBase64, "base64").length)

  // 通过 BrowserManager handleAction("fetch_image") 集成校验
  const { manager, fetchCalls, setFetchImpl } = createDomMockEnv()
  await manager.handleAction("open", {
    tabId: "browser:img",
    url: "https://blog.example.com/posts/1",
  })

  // SSRF 地址返回 { ok: false, error } 且绝不触发 session.fetch
  for (const bad of [
    "file:///etc/hosts",
    "http://127.0.0.1/a.png",
    "http://localhost/a.png",
    "http://169.254.169.254/a.png",
  ]) {
    const res = await manager.handleAction("fetch_image", {
      tabId: "browser:img",
      url: bad,
    })
    assert.equal(res.ok, false)
    assert.ok(res.error)
  }
  assert.equal(fetchCalls.length, 0)

  // data:image/* 走本地解码，不触发 session.fetch
  const dataRes = await manager.handleAction("fetch_image", {
    tabId: "browser:img",
    url: dataUrl,
  })
  assert.equal(dataRes.ok, true)
  assert.equal(dataRes.contentType, "image/png")
  assert.equal(dataRes.base64, tinyPngBase64)
  assert.equal(fetchCalls.length, 0)

  // 公网图片走同 session.fetch 并携带当前页面 Referer
  const netRes = await manager.handleAction("fetch_image", {
    tabId: "browser:img",
    url: "https://cdn.example.com/protected/pic.png",
  })
  assert.equal(netRes.ok, true)
  assert.equal(netRes.contentType, "image/png")
  assert.equal(netRes.byteLength, 4)
  assert.equal(fetchCalls.length, 1)
  assert.equal(
    fetchCalls[0].opts.headers.Referer,
    "https://blog.example.com/posts/1"
  )
  assert.equal(fetchCalls[0].opts.redirect, "follow")

  // 重定向至回环地址时必须拦截
  setFetchImpl(async () => ({
    ok: true,
    status: 200,
    url: "http://127.0.0.1/internal.png",
    headers: new Map([["content-type", "image/png"]]),
    arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
  }))
  const redirectRes = await manager.handleAction("fetch_image", {
    tabId: "browser:img",
    url: "https://cdn.example.com/redirect-to-local",
  })
  assert.equal(redirectRes.ok, false)
  assert.match(redirectRes.error, /Blocked private or loopback host/)

  // 超出 maxBytes 限制应拒绝
  setFetchImpl(async (url) => ({
    ok: true,
    status: 200,
    url,
    headers: new Map([["content-type", "image/png"]]),
    arrayBuffer: async () => Buffer.alloc(64).buffer,
  }))
  const oversized = await manager.handleAction("fetch_image", {
    tabId: "browser:img",
    url: "https://cdn.example.com/big.png",
    maxBytes: 16,
  })
  assert.equal(oversized.ok, false)
  assert.match(oversized.error, /exceeds max size/)

  manager.dispose()
})

test("fetch_image：无 Content-Length 流式超限立即中断与大图落临时文件", async () => {
  const fs = require("node:fs")
  const os = require("node:os")
  const path = require("node:path")
  const { manager, setFetchImpl } = createDomMockEnv()
  await manager.handleAction("open", {
    tabId: "browser:stream-img",
    url: "https://blog.example.com/posts/2",
  })

  // 1. 服务端无 Content-Length 且流式输出超限时，应在超限瞬间 cancel reader + abort signal，不继续消费后续 chunk
  let chunksRead = 0
  let readerCanceled = false
  let signalAborted = false
  setFetchImpl(async (url, opts) => {
    opts.signal?.addEventListener?.("abort", () => {
      signalAborted = true
    })
    return {
      ok: true,
      status: 200,
      url,
      headers: new Map([["content-type", "image/png"]]),
      body: {
        getReader() {
          return {
            async read() {
              chunksRead += 1
              if (chunksRead <= 10) {
                return {
                  done: false,
                  value: new Uint8Array(8).fill(chunksRead),
                }
              }
              return { done: true, value: undefined }
            },
            async cancel() {
              readerCanceled = true
            },
            releaseLock() {},
          }
        },
      },
    }
  })

  const streamOversized = await manager.handleAction("fetch_image", {
    tabId: "browser:stream-img",
    url: "https://cdn.example.com/huge-no-cl.png",
    maxBytes: 20,
  })
  assert.equal(streamOversized.ok, false)
  assert.match(streamOversized.error, /exceeds max size/)
  assert.equal(readerCanceled, true, "超限时必须立即 cancel reader")
  assert.equal(signalAborted, true, "超限时必须立即 abort 请求")
  assert.equal(chunksRead, 3, "累计 24B 超过 20B 后应立即停止读取后续 chunk")

  // 2. allowTempFile=true 且图片超过 512 KiB 时落盘返回 tempPath（0600 权限）而非超大 base64
  const largePayload = Buffer.alloc(600 * 1024, 0xab)
  setFetchImpl(async (url) => ({
    ok: true,
    status: 200,
    url: `${url}?final=1`,
    headers: new Map([["content-type", "image/jpeg; charset=binary"]]),
    body: {
      getReader() {
        let sent = false
        return {
          async read() {
            if (sent) return { done: true, value: undefined }
            sent = true
            return { done: false, value: new Uint8Array(largePayload) }
          },
          async cancel() {},
          releaseLock() {},
        }
      },
    },
  }))

  const tempRes = await manager.handleAction("fetch_image", {
    tabId: "browser:stream-img",
    url: "https://cdn.example.com/large.jpg",
    allowTempFile: true,
  })
  assert.equal(tempRes.ok, true)
  assert.equal(tempRes.contentType, "image/jpeg")
  assert.equal(tempRes.byteLength, largePayload.length)
  assert.equal(tempRes.finalUrl, "https://cdn.example.com/large.jpg?final=1")
  assert.equal("base64" in tempRes, false)
  assert.ok(typeof tempRes.tempPath === "string" && tempRes.tempPath.length > 0)
  assert.equal(path.dirname(tempRes.tempPath), os.tmpdir())
  try {
    const written = fs.readFileSync(tempRes.tempPath)
    assert.equal(Buffer.compare(written, largePayload), 0)
    if (process.platform !== "win32") {
      const mode = fs.statSync(tempRes.tempPath).mode & 0o777
      assert.equal(mode, 0o600)
    }
  } finally {
    fs.rmSync(tempRes.tempPath, { force: true })
  }

  // 3. allowTempFile=true 但小图（<= 512 KiB）保持 base64 返回兼容 GUI；preferTempFile=true 则强制落盘
  const smallPayload = Buffer.from([1, 2, 3, 4, 5])
  setFetchImpl(async (url) => ({
    ok: true,
    status: 200,
    url,
    headers: new Map([["content-type", "image/png"]]),
    arrayBuffer: async () =>
      smallPayload.buffer.slice(
        smallPayload.byteOffset,
        smallPayload.byteOffset + smallPayload.byteLength
      ),
  }))

  const smallRes = await manager.handleAction("fetch_image", {
    tabId: "browser:stream-img",
    url: "https://cdn.example.com/small.png",
    allowTempFile: true,
  })
  assert.equal(smallRes.ok, true)
  assert.equal(smallRes.base64, smallPayload.toString("base64"))
  assert.equal("tempPath" in smallRes, false)

  const preferRes = await manager.handleAction("fetch_image", {
    tabId: "browser:stream-img",
    url: "https://cdn.example.com/small.png",
    preferTempFile: true,
  })
  assert.equal(preferRes.ok, true)
  assert.ok(preferRes.tempPath)
  assert.equal("base64" in preferRes, false)
  fs.rmSync(preferRes.tempPath, { force: true })

  manager.dispose()
})
