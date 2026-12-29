import Defuddle from "defuddle"
import createDOMPurify from "dompurify"
import TurndownService from "turndown"
import { gfm } from "turndown-plugin-gfm"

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
  const maxTextChars =
    typeof options.maxTextChars === "number" &&
    Number.isFinite(options.maxTextChars) &&
    options.maxTextChars > 0
      ? Math.round(options.maxTextChars)
      : DEFAULT_MAX_TEXT_CHARS

  const url = window.location.href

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

  // 在清洗后的离屏容器中规范化图片与链接绝对地址
  const cleanContainer = document.createElement("div")
  cleanContainer.innerHTML = sanitizedHtml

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

  const td = createTurndown()
  const markdown = td
    .turndown(cleanContainer)
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return { markdown: markdown.slice(0, maxTextChars) }
}

globalThis.__berthExtractArticle = extractArticle
