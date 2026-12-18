import Defuddle from "defuddle"
import createDOMPurify from "dompurify"
import TurndownService from "turndown"
import { gfm } from "turndown-plugin-gfm"

const MAX_OUTLINE_ITEMS = 40
const DEFAULT_MAX_TEXT_CHARS = 200_000

/** 将可能为相对路径的图片或链接地址规范化为绝对 URL。 */
function resolveAbsoluteUrl(rawUrl, baseUrl, allowDataImage = false) {
  if (typeof rawUrl !== "string") return ""
  const trimmed = rawUrl.trim()
  if (!trimmed) return ""
  if (allowDataImage && /^data:image\/[a-zA-Z0-9.+-]+/i.test(trimmed)) {
    return trimmed
  }
  try {
    const parsed = new URL(trimmed, baseUrl)
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString()
    }
  } catch {}
  return ""
}

/** 读取页面 canonical URL（若存在且合法）。 */
function readCanonicalUrl(doc, baseUrl) {
  const link = doc.querySelector("link[rel='canonical'][href]")
  const href = link?.getAttribute("href") || ""
  const resolved = resolveAbsoluteUrl(href, baseUrl, false)
  return resolved || null
}

/** 从 meta 标签读取兜底字段。 */
function readMetaContent(doc, selectors) {
  for (const sel of selectors) {
    const el = doc.querySelector(sel)
    const content = el?.getAttribute("content")?.trim()
    if (content) return content
  }
  return ""
}

/** 构造配置了 GFM、代码块语言与图注规则的 Turndown 实例。 */
function createTurndown() {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "*",
    hr: "---",
  })
  td.use(gfm)

  // 保留 fenced 代码块的语言标识（language-xxx / lang-xxx）
  td.addRule("fencedCodeBlockWithLang", {
    filter(node) {
      return (
        node.nodeName === "PRE" &&
        node.firstChild &&
        node.firstChild.nodeName === "CODE"
      )
    },
    replacement(_content, node) {
      const codeEl = node.firstChild
      const cls = codeEl.getAttribute?.("class") || ""
      const langMatch = cls.match(/(?:language-|lang-)([a-zA-Z0-9_+-]+)/)
      const lang = langMatch ? langMatch[1] : ""
      const raw = (codeEl.textContent || "").replace(/\n$/, "")
      const fence = raw.includes("```") ? "~~~~" : "```"
      return `\n\n${fence}${lang}\n${raw}\n${fence}\n\n`
    },
  })

  // 保留 figure 中的图片与 figcaption 图注
  td.addRule("figureWithCaption", {
    filter: "figure",
    replacement(content, node) {
      const captionEl = node.querySelector?.("figcaption")
      const caption = (captionEl?.textContent || "").trim()
      const cleaned = content.trim()
      if (!cleaned) return ""
      if (caption && !cleaned.includes(caption)) {
        return `\n\n${cleaned}\n\n*${caption}*\n\n`
      }
      return `\n\n${cleaned}\n\n`
    },
  })

  return td
}

/** 从 Markdown 正文提取 H1-H3 轻量目录（忽略代码块内注释，最多 40 项）。 */
function extractMarkdownOutline(markdown) {
  const lines = String(markdown || "").split("\n")
  const outline = []
  let inFence = false
  let fenceChar = ""

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
    if (fenceMatch) {
      const ch = fenceMatch[1][0]
      if (!inFence) {
        inFence = true
        fenceChar = ch
      } else if (ch === fenceChar) {
        inFence = false
        fenceChar = ""
      }
      continue
    }
    if (inFence) continue

    const headingMatch = line.match(/^(#{1,3})\s+(.+?)\s*#*$/)
    if (!headingMatch) continue
    const label = headingMatch[2]
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .trim()
    if (!label) continue
    outline.push({
      label: label.slice(0, 120),
      level: headingMatch[1].length,
      line: i + 1,
    })
    if (outline.length >= MAX_OUTLINE_ITEMS) break
  }

  return outline
}

/** 检测当前 DOM 引擎是否完整支持复杂 CSS :has() 选择器（Chromium 原生支持，jsdom nwsapi 不支持嵌套 :not(:has(...))）。 */
function supportsCssHas(doc) {
  try {
    doc.querySelector("div:not(:has(p+p)):not(:has(img))")
    return true
  } catch {
    return false
  }
}

/** 在当前渲染态页面执行正文提取、DOMPurify 清洗与 GFM Markdown 转换。 */
function extractArticle(options = {}) {
  const includeCleanHtml = options.includeCleanHtml !== false
  const maxTextChars =
    typeof options.maxTextChars === "number" &&
    Number.isFinite(options.maxTextChars) &&
    options.maxTextChars > 0
      ? Math.round(options.maxTextChars)
      : DEFAULT_MAX_TEXT_CHARS

  const url = window.location.href
  const canonicalUrl = readCanonicalUrl(document, url)
  const selectionText = (window.getSelection?.()?.toString?.() || "").trim()
  const selection = selectionText || null

  // Defuddle 内部会克隆节点而不改动实时 DOM；显式禁用异步外网拉取
  let parsed = null
  try {
    const defuddle = new Defuddle(document, {
      url,
      useAsync: false,
      removeSmallImages: false,
      removeExactSelectors: supportsCssHas(document),
    })
    parsed = defuddle.parse()
  } catch {
    parsed = null
  }

  let rawContentHtml =
    parsed && typeof parsed.content === "string" ? parsed.content.trim() : ""
  if (!rawContentHtml) {
    const fallbackRoot =
      document.querySelector("article, main, [role='main']") || document.body
    rawContentHtml = fallbackRoot ? fallbackRoot.innerHTML : ""
  }

  // 先将懒加载图片的 data-src / data-original 提升为 src（在离屏容器内完成，避免清洗前丢失）
  const preContainer = document.createElement("div")
  preContainer.innerHTML = rawContentHtml
  for (const img of preContainer.querySelectorAll("img")) {
    const currentSrc = (img.getAttribute("src") || "").trim()
    const lazySrc = (
      img.getAttribute("data-src") ||
      img.getAttribute("data-original") ||
      img.getAttribute("data-lazy-src") ||
      ""
    ).trim()
    if (
      lazySrc &&
      (!currentSrc ||
        currentSrc.startsWith("data:image/gif") ||
        currentSrc.startsWith("data:image/svg+xml"))
    ) {
      img.setAttribute("src", lazySrc)
    }
  }

  // 使用 DOMPurify 严格清洗危险标签、事件处理器、嵌入物与表单输入控件
  const purify = createDOMPurify(window)
  const sanitizedHtml = purify.sanitize(preContainer.innerHTML, {
    FORBID_TAGS: [
      "script",
      "style",
      "iframe",
      "object",
      "embed",
      "applet",
      "form",
      "input",
      "textarea",
      "select",
      "button",
      "noscript",
      "template",
      "base",
      "meta",
      "link",
    ],
    FORBID_ATTR: ["srcdoc", "formaction"],
  })

  // 在清洗后的离屏容器中规范化图片与链接绝对地址，并提取正文图片列表
  const cleanContainer = document.createElement("div")
  cleanContainer.innerHTML = sanitizedHtml

  const images = []
  const seenImageSrc = new Set()
  for (const img of cleanContainer.querySelectorAll("img")) {
    const resolved = resolveAbsoluteUrl(
      img.getAttribute("src") || "",
      url,
      true
    )
    if (!resolved) {
      img.remove()
      continue
    }
    img.setAttribute("src", resolved)
    if (!seenImageSrc.has(resolved)) {
      seenImageSrc.add(resolved)
      const alt = (img.getAttribute("alt") || "").trim()
      const figure = img.closest?.("figure")
      const caption = (
        figure?.querySelector?.("figcaption")?.textContent || ""
      ).trim()
      const entry = { src: resolved, alt }
      if (caption) entry.caption = caption
      images.push(entry)
    }
  }

  for (const a of cleanContainer.querySelectorAll("a[href]")) {
    const resolved = resolveAbsoluteUrl(
      a.getAttribute("href") || "",
      url,
      false
    )
    if (resolved) {
      a.setAttribute("href", resolved)
    } else {
      a.removeAttribute("href")
    }
  }

  const finalCleanHtml = cleanContainer.innerHTML
  const textLength = (cleanContainer.textContent || "")
    .replace(/\s+/g, " ")
    .trim().length

  const td = createTurndown()
  let markdown = td
    .turndown(cleanContainer)
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (markdown.length > maxTextChars) {
    markdown = markdown.slice(0, maxTextChars)
  }

  const outline = extractMarkdownOutline(markdown)

  const title = (
    (parsed && typeof parsed.title === "string" ? parsed.title : "") ||
    document.title ||
    ""
  ).trim()
  const author =
    (
      (parsed && typeof parsed.author === "string" ? parsed.author : "") ||
      readMetaContent(document, [
        "meta[name='author']",
        "meta[property='article:author']",
      ])
    ).trim() || null
  const published =
    (
      (parsed && typeof parsed.published === "string"
        ? parsed.published
        : "") ||
      readMetaContent(document, [
        "meta[property='article:published_time']",
        "meta[name='pubdate']",
      ])
    ).trim() || null
  const siteName =
    (
      (parsed && typeof parsed.site === "string" ? parsed.site : "") ||
      readMetaContent(document, ["meta[property='og:site_name']"])
    ).trim() || null

  const result = {
    url,
    canonicalUrl,
    title,
    author,
    published,
    siteName,
    capturedAt: new Date().toISOString(),
    markdown,
    images,
    outline,
    selection,
    textLength,
  }
  if (includeCleanHtml) {
    result.cleanHtml = finalCleanHtml
  }
  return result
}

globalThis.__berthExtractArticle = extractArticle
