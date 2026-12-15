// 存到知识库「来源」主题（未入网是本机库，入网后是 Hub），之后由用户自己看、自己整理。
// 只在用户要求时调用。记录里有这个网址的正文就直接用，没有先抓；抓取失败不写。
// PDF 链接不抓正文：原件下载到本机资料目录「来源/」，文章正文只放原件链接，笔记由用户自己写。

import * as original from "./core/original.js"
import * as records from "./core/records.js"
import * as route from "./core/route.js"
import { context, entry, parseArgs, UsageError } from "./lib.js"

const USAGE = `berth tools run smart-search private/save.js <网址> [--title <标题>] [--query <当时的问题>]`

/** 正文第一个一级 / 二级标题，没有就用网址。 */
const titleOf = (markdown, url) =>
  markdown.match(/^#{1,2}\s+(.+?)\s*#*\s*$/m)?.[1]?.trim() ||
  url.replace(/^https?:\/\//, "").replace(/\/$/, "")

export async function save(input) {
  const { deps, cfg, project, by } = await context()
  const url = String(input.url ?? "").trim()
  if (!/^https?:\/\//.test(url))
    return {
      ok: false,
      url,
      error_type: "parameter_error",
      error: "url must be http(s)",
    }
  // 页面把只有网址的条目以网址作标题传进来；等于网址就当没给，改从正文或文件名取
  if (String(input.title ?? "").trim() === url)
    input = { ...input, title: undefined }
  const existing = await berth.knowledge.findSource(url)
  if (existing) return { ok: true, url, id: existing.id, existed: true }
  if (await original.isPdf(deps, url)) return savePdf(deps, input, url)
  let content = input.content || (await records.pageFor(deps, url))
  if (!content) {
    const fetched = await route.fetchPage(deps, cfg, url)
    await records.write(
      deps,
      {
        kind: "fetch",
        query: url,
        project,
        by,
        result: { ...fetched, content: undefined },
        pages: fetched.ok ? [{ url, content: fetched.content }] : [],
      },
      cfg.retentionDays
    )
    if (!fetched.ok)
      return {
        ok: false,
        url,
        error_type: fetched.error_type,
        error: `抓取失败，未保存：${fetched.error}`,
      }
    content = fetched.content
  }
  const meta = {
    via: "smart-search",
    ...(input.query ? { query: String(input.query) } : {}),
  }
  return addSource({
    url,
    title: String(input.title || titleOf(content, url)),
    markdown: content,
    meta,
  })
}

async function savePdf(deps, input, url) {
  // Berth 0.41 及更早没有原件接口：明确说出来，不抓正文冒充原件。
  if (typeof berth.knowledge.filesDir !== "function")
    return {
      ok: false,
      url,
      error_type: "unsupported",
      error: "当前 Berth 版本不能保存 PDF 原件，请更新 Berth 后再存",
    }
  const dir = `${await berth.knowledge.filesDir()}/${original.FOLDER}`
  const name = original.fileName(input.title, url)
  const downloaded = await original.download(deps, url, dir, name)
  if (!downloaded.ok)
    return {
      ok: false,
      url,
      error_type: "network_error",
      error: `${downloaded.error}，未保存`,
    }
  const link = await berth.knowledge.fileLink(downloaded.path)
  const saved = await addSource({
    url,
    title: name.replace(/\.pdf$/i, ""),
    markdown: `原件：${link}\n\n来源：<${url}>\n`,
    meta: {
      via: "smart-search",
      file: `${original.FOLDER}/${downloaded.path.split("/").pop()}`,
      ...(input.query ? { query: String(input.query) } : {}),
    },
  })
  return { ...saved, file: downloaded.path }
}

async function addSource(source) {
  try {
    const { id } = await berth.knowledge.addSource(source)
    return { ok: true, url: source.url, id, existed: false }
  } catch (error) {
    if (error?.reason === "conflict")
      return { ok: true, url: source.url, id: error.data?.id, existed: true }
    throw error
  }
}

/** 页面用：一组网址里哪些已存（`{ <url>: 文章 id }`）。 */
async function check(urls) {
  const saved = {}
  for (const url of urls ?? []) {
    const found = await berth.knowledge.findSource(url).catch(() => null)
    if (found) saved[url] = found.id
  }
  return saved
}

export default entry({
  usage: USAGE,
  api: (input) => (input.action === "check" ? check(input.urls) : save(input)),
  cli: (argv) => {
    const { positional, options } = parseArgs(argv)
    if (positional.length !== 1) throw new UsageError("需要一个网址")
    return save({
      url: positional[0],
      title: options.title,
      query: options.query,
    })
  },
})
