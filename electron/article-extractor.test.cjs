"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const { JSDOM } = require("jsdom")
const { buildExtractArticleScript } = require("./article-extractor-bundle.cjs")
const { readResponseBufferWithLimit } = require("./browser-manager.cjs")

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

test("正文提取：代码块、表格、两张图完整保留，侧栏、广告与脚本不进正文", () => {
  const { window } = new JSDOM(SAMPLE_ARTICLE_HTML, {
    url: "https://blog.example.com/posts/web-clipping?utm=1",
    runScripts: "outside-only",
  })
  const { markdown } = window.eval(buildExtractArticleScript())

  for (const kept of [
    "WebContentsView",
    "```ts",
    "export function clip",
    "| Library | Responsibility |",
    "| Defuddle | Main content extraction |",
    "https://blog.example.com/assets/pipeline.png",
    "https://cdn.example.com/images/preview.jpg",
    "Figure 1: Clipping Pipeline",
  ])
    assert.ok(markdown.includes(kept), kept)
  for (const gone of [
    "Sidebar Pricing Menu",
    "Sponsored Ad Banner Should Not Be Clipped",
    "super-secret-token",
    "<script",
  ])
    assert.equal(markdown.includes(gone), false, gone)

  const short = window.eval(buildExtractArticleScript({ maxTextChars: 20 }))
  assert.equal(short.markdown.length, 20)
  window.close()
})

test("读响应体：没有 Content-Length 时超限立即中断", async () => {
  let pulled = 0
  const body = () =>
    new ReadableStream({
      pull(controller) {
        pulled += 1
        controller.enqueue(new Uint8Array(8))
        if (pulled >= 100) controller.close()
      },
    })
  const abort = new AbortController()
  const over = await readResponseBufferWithLimit(
    new Response(body()),
    16,
    abort
  )
  assert.equal(over.ok, false)
  assert.match(over.error, /exceeds max size/)
  assert.ok(abort.signal.aborted && pulled < 10)

  const fits = await readResponseBufferWithLimit(
    new Response(new Uint8Array([1, 2, 3])),
    16,
    new AbortController()
  )
  assert.deepEqual([...fits.buffer], [1, 2, 3])
})
