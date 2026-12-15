import assert from "node:assert/strict"
import test from "node:test"

import * as original from "../../private/core/original.js"
import { replayHttp } from "./fake.mjs"

const PDF = Buffer.from("%PDF-1.5 body").toString("base64")
const HTML = Buffer.from("<html>").toString("base64")

/** 内存 fs + 假 curl：`-o` 指定的文件写入 `body`（base64），`code` 非 0 时不写。 */
function fakes({ body = PDF, code = 0, files = {} } = {}) {
  const data = new Map(Object.entries(files))
  const fs = {
    data,
    mkdir: async () => {},
    stat: async (path) =>
      data.has(path)
        ? {
            kind: "file",
            size: Buffer.from(data.get(path), "base64").length,
            mtimeMs: 0,
          }
        : null,
    readBase64: async (path) => data.get(path),
    rename: async (from, to) => {
      data.set(to, data.get(from))
      data.delete(from)
    },
    remove: async (path) => void data.delete(path),
  }
  const process = {
    exec: async (cmd, args) => {
      assert.equal(cmd, "curl")
      if (code === 0) data.set(args[args.indexOf("-o") + 1], body)
      return {
        code,
        stdout: "application/pdf",
        stderr: code ? "curl: (22) 404" : "",
      }
    },
  }
  return { fs, process }
}

test("isPdf: .pdf path and arXiv /pdf/ need no request, otherwise HEAD decides", async () => {
  const http = replayHttp({
    "HEAD https://a.org/download": {
      status: 200,
      headers: { "Content-Type": "application/pdf" },
    },
    "HEAD https://a.org/page": {
      status: 200,
      headers: { "content-type": "text/html" },
    },
  })
  const deps = { http }
  assert.equal(await original.isPdf(deps, "https://x.org/a/B.PDF?x=1"), true)
  assert.equal(
    await original.isPdf(deps, "https://arxiv.org/pdf/1706.03762"),
    true
  )
  assert.equal(http.calls.length, 0)
  assert.equal(await original.isPdf(deps, "https://a.org/download"), true)
  assert.equal(await original.isPdf(deps, "https://a.org/page"), false)
  // HEAD 失败当作不是 PDF，走原来的抓正文。
  assert.equal(await original.isPdf(deps, "https://down.org/x"), false)
})

test("fileName: title first, else last URL segment, reserved characters removed", () => {
  assert.equal(
    original.fileName(
      "Attention: Is All/You Need?",
      "https://arxiv.org/pdf/1706.03762"
    ),
    "Attention Is All You Need.pdf"
  )
  assert.equal(
    original.fileName("", "https://arxiv.org/pdf/1706.03762"),
    "1706.03762.pdf"
  )
  assert.equal(
    original.fileName(undefined, "https://x.org/%E8%AE%BA%E6%96%87.pdf"),
    "论文.pdf"
  )
  assert.equal(original.fileName("  ...  ", "https://x.org/"), "source.pdf")
  assert.equal(
    original.fileName("", "https://u:p@x.org:8080/a/%E0%A4.pdf#p=1"),
    "%E0%A4.pdf"
  )
})

test("download: keeps existing files, renames the finished download", async () => {
  const { fs, process } = fakes({ files: { "/k/来源/a.pdf": PDF } })
  const result = await original.download(
    { fs, process },
    "https://x.org/a.pdf",
    "/k/来源",
    "a.pdf"
  )
  assert.deepEqual(result, { ok: true, path: "/k/来源/a (2).pdf" })
  assert.deepEqual([...fs.data.keys()].sort(), [
    "/k/来源/a (2).pdf",
    "/k/来源/a.pdf",
  ])
})

test("download: failures and non-PDF bodies leave nothing behind", async () => {
  for (const [options, error] of [
    [{ code: 22 }, /下载失败：curl: \(22\) 404/],
    [{ body: HTML }, /不是 PDF/],
    [{ body: "" }, /空的/],
  ]) {
    const { fs, process } = fakes(options)
    const result = await original.download(
      { fs, process },
      "https://x.org/a.pdf",
      "/k/来源",
      "a.pdf"
    )
    assert.equal(result.ok, false)
    assert.match(result.error, error)
    assert.equal(fs.data.size, 0)
  }
})
