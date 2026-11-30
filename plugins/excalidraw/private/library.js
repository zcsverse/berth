// 素材库（插件数据目录 library/）。两层合在一起：
// - 包里自带的起手模板（private/templates.js）；
// - 用户层 user.json：自己加的素材（模板、参考图、配色、提示词、风格）与移除名单。
// 图库 / 素材库页面经 berth.scripts.run 调；Agent 也可以：
//   berth tools call excalidraw private/library.js --input '{"action":"list"}'
//   berth tools call excalidraw private/library.js --input '{"action":"add","path":"/abs/fig.png","title":"…"}'

import { TEMPLATES } from "./templates.js"
import { layout } from "./layout.js"

const PUBLIC_ROOT =
  "https://raw.githubusercontent.com/excalidraw/excalidraw-libraries/main/"
const publicPath = (path) => {
  if (
    typeof path !== "string" ||
    !path ||
    /[\\:?#\x00-\x1f]/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("invalid public library path")
  return path.split("/").map(encodeURIComponent).join("/")
}
async function publicText(path) {
  const response = await berth.http.fetch(`${PUBLIC_ROOT}${path}`, {
    timeoutMs: 30000,
    retry: { attempts: 3 },
  })
  if (response.status !== 200)
    throw new Error(`Public libraries HTTP ${response.status}`)
  return response.text
}

const IMAGE_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  svg: "image/svg+xml",
}
const TEXT_EXT = ["md", "txt"]
/** 用户素材的子目录。 */
const USER_DIRS = {
  reference: "references",
  template: "templates",
  prompt: "prompts",
  style: "styles",
  palette: "palettes",
}

const libraryDir = () => `${berth.storage.dir}/library`
const extOf = (path) => path.split(".").pop().toLowerCase()
const baseName = (path) => path.split("/").pop()

async function readJson(path) {
  try {
    return JSON.parse(await berth.fs.readText(path))
  } catch (error) {
    if (error.reason === "not-found") return null
    throw error
  }
}

async function readUser() {
  const user = await readJson(`${libraryDir()}/user.json`)
  return { removed: user?.removed ?? [], items: user?.items ?? [] }
}

const writeUser = (user) =>
  berth.fs.writeText(
    `${libraryDir()}/user.json`,
    JSON.stringify(user, null, 1) + "\n"
  )

async function thumbUrl(relative) {
  const mime = IMAGE_MIME[extOf(relative)]
  if (!mime) return null
  const data = await berth.fs.readBase64(`${libraryDir()}/${relative}`)
  return `data:${mime};base64,${data}`
}

/** 卡片上的正文预览：前 4 行非空文字，最多 240 字。 */
function excerpt(text) {
  const lines = String(text)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 4)
  const joined = lines.join("\n")
  return joined.length > 240 ? `${joined.slice(0, 240)}…` : joined
}

/** 画板里的文字（用户模板没有缩略图，用它预览）。 */
function drawingLabels(text) {
  try {
    const labels = JSON.parse(text)
      .elements.filter(
        (element) => element.type === "text" && !element.isDeleted
      )
      .map((element) => element.text.replace(/\s+/g, " "))
    return excerpt(labels.join(" · "))
  } catch {
    return ""
  }
}

/** 文字类素材的全文：条目里带了就用，否则读文件。 */
async function fullText(item) {
  if (item.prompt) return item.prompt
  if (item.kind === "style" || item.kind === "prompt")
    return berth.fs.readText(`${libraryDir()}/${item.path}`)
  return null
}

/** 模板条目：缩略图在页面目录（`page/templates/<id>.png`），页面按相对地址直接显示。 */
const templateItem = ({ id, title, tags }) => ({
  id,
  title,
  tags,
  kind: "template",
  source: "berth",
  thumbAsset: `templates/${id}.png`,
})

/** 列表条目：优先使用条目内已有 excerpt，避免每次 list 全量读盘；去掉提示词全文。 */
async function listItem(item) {
  if (item.source === "berth") return { ...item, hasPrompt: false }
  const { prompt, ...rest } = item
  if (typeof item.excerpt === "string" && item.excerpt.length > 0) {
    return {
      ...rest,
      hasPrompt:
        Boolean(prompt) || item.kind === "style" || item.kind === "prompt",
    }
  }
  if (item.kind === "template" && item.path) {
    const text = await berth.fs
      .readText(`${libraryDir()}/${item.path}`)
      .catch(() => "")
    return {
      ...rest,
      hasPrompt: false,
      excerpt: drawingLabels(text),
    }
  }
  if (item.kind !== "style" && item.kind !== "prompt")
    return { ...rest, hasPrompt: Boolean(prompt) }
  const text = await fullText(item).catch(() => "")
  return { ...rest, hasPrompt: Boolean(text), excerpt: excerpt(text ?? "") }
}

/** 全部条目（模板 + 用户），`removed` 名单里的分开放。 */
async function allItems() {
  const user = await readUser()
  const items = [...TEMPLATES.map(templateItem), ...user.items]
  const removed = new Set(user.removed)
  return {
    user,
    items: items.filter((item) => !removed.has(item.id)),
    removed: items.filter((item) => removed.has(item.id)),
  }
}

async function findItem(id) {
  const template = TEMPLATES.find((entry) => entry.id === id)
  if (template)
    return { ...templateItem(template), structure: template.structure }
  const { user } = await allItems()
  const item = user.items.find((entry) => entry.id === id)
  if (!item) throw new Error(`no library item ${id}`)
  return item
}

/** 不重名的路径：`<dir>/<stem>.<ext>`、`<stem>-2.<ext>`… */
async function freePath(dir, stem, ext) {
  for (let n = 1; ; n++) {
    const path = `${dir}/${stem}${n === 1 ? "" : `-${n}`}.${ext}`
    if (!(await berth.fs.stat(path))) return path
  }
}

const slug = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "item"

async function projectRoot() {
  const project = await berth.env.project()
  if (!project?.root) throw new Error("open a project first")
  return project.root
}

/** 用户素材入库：记进 user.json，返回条目。 */
async function addUserItem(entry) {
  const user = await readUser()
  const taken = new Set(user.items.map((item) => item.id))
  let id = `user-${slug(entry.title)}`
  for (let n = 2; taken.has(id); n++) id = `user-${slug(entry.title)}-${n}`
  const item = { id, source: "user", tags: [], thumb: null, ...entry }
  item.tags = [...new Set([...(entry.tags ?? []), "mine"])]
  user.items.unshift(item)
  await writeUser(user)
  return item
}

/** 文件入库：图片 → 参考，`.excalidraw` → 模板，`.md` / `.txt` → 提示词或风格。路径可相对当前项目。 */
async function addFile(input) {
  const from = input.path.startsWith("/")
    ? input.path
    : `${await projectRoot()}/${input.path}`
  const ext = extOf(from)
  const kind =
    TEXT_EXT.includes(ext) && input.kind === "style"
      ? "style"
      : IMAGE_MIME[ext]
        ? "reference"
        : ext === "excalidraw"
          ? "template"
          : TEXT_EXT.includes(ext)
            ? "prompt"
            : null
  if (!kind)
    throw new Error(
      `cannot add ${baseName(from)}: use an image, .excalidraw, .md or .txt file`
    )
  const stem = baseName(from).slice(0, -(ext.length + 1))
  const to = await freePath(
    `${libraryDir()}/user/${USER_DIRS[kind]}`,
    slug(input.title || stem),
    ext
  )
  await berth.fs.mkdir(to.slice(0, to.lastIndexOf("/")))
  await berth.fs.copy(from, to)
  const path = to.slice(libraryDir().length + 1)
  let previewExcerpt
  if (kind === "template") {
    previewExcerpt = drawingLabels(await berth.fs.readText(to).catch(() => ""))
  } else if (kind === "prompt" || kind === "style") {
    previewExcerpt = excerpt(await berth.fs.readText(to).catch(() => ""))
  }
  return addUserItem({
    kind,
    title: String(input.title || stem).trim(),
    tags: input.tags,
    path,
    thumb: kind === "reference" ? path : null,
    ...(previewExcerpt ? { excerpt: previewExcerpt } : {}),
  })
}

/** 保存粘贴/上传的图片 data URL 为 SVG 包装参考图（纯文本写入，兼容 berth.fs.writeText）。 */
async function addImageData(input) {
  const title = String(input?.title ?? "").trim() || `reference-${Date.now()}`
  const dataUrl = String(input?.dataUrl ?? "").trim()
  const width = Math.max(1, Math.min(4096, Number(input?.width) || 800))
  const height = Math.max(1, Math.min(4096, Number(input?.height) || 600))
  if (!/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(dataUrl)) {
    throw new Error("expected a valid image data URL")
  }
  if (dataUrl.length > 6 * 1024 * 1024) {
    throw new Error("image is too large (max 4MB)")
  }
  const to = await freePath(
    `${libraryDir()}/user/${USER_DIRS.reference}`,
    slug(title),
    "svg"
  )
  await berth.fs.mkdir(to.slice(0, to.lastIndexOf("/")))
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}"><image href="${dataUrl}" width="${width}" height="${height}" preserveAspectRatio="xMidYMid meet"/></svg>\n`
  await berth.fs.writeText(to, svg)
  const path = to.slice(libraryDir().length + 1)
  return addUserItem({
    kind: "reference",
    title,
    tags: input.tags,
    path,
    thumb: path,
  })
}

/**
 * - `list`：`items` 不含提示词全文（`hasPrompt`、文字预览 `excerpt`），`removed` 是移除名单里的条目。
 * - `get {id}`：完整条目，加绝对路径 `file`、缩略图 `thumbUrl`、文字素材的全文 `prompt`。
 * - `create {id}`：用模板在当前项目 `figures/` 下新建画板，返回绝对路径 `path`。
 * - `publicCatalog` / `publicLibrary {source}`：只读官方公开目录和素材文件，需 network 权限。
 * - `exportShapes {content, name?}`：将原生图形素材库导出到项目 figures/，不覆盖同名文件。
 * - `add {path, title?, kind?, tags?}`：把文件加进素材库（复制进 library/user/），按后缀归类。
 * - `addImageData {title, dataUrl, width?, height?, tags?}`：保存粘贴/上传的图片为参考图。
 * - `addText {title, text, kind?, tags?}`：新建提示词或风格说明。
 * - `addPalette {title, colors, tags?}`：添加一组十六进制颜色。
 * - `remove {id}` / `restore {id}`：移出图库 / 放回（文件不删）。
 */
export default async function library(input) {
  const action = input?.action ?? "list"
  if (action === "publicCatalog") {
    const catalog = JSON.parse(await publicText("libraries.json"))
    if (!Array.isArray(catalog))
      throw new Error("invalid public library catalog")
    return catalog
      .filter(
        (item) =>
          item &&
          typeof item.name === "string" &&
          typeof item.source === "string" &&
          item.source.endsWith(".excalidrawlib")
      )
      .map((item) => ({
        id: String(item.id ?? item.source),
        name: item.name,
        source: item.source,
        description:
          typeof item.description === "string" ? item.description : "",
        authors: Array.isArray(item.authors)
          ? item.authors
              .map((author) => author?.name)
              .filter((name) => typeof name === "string")
              .join(", ")
          : "",
      }))
  }
  if (action === "publicLibrary") {
    const source = publicPath(input?.source)
    if (!source.endsWith(".excalidrawlib"))
      throw new Error("expected an .excalidrawlib file")
    return { content: await publicText(`libraries/${source}`) }
  }
  const dir = libraryDir()
  if (action === "list") {
    const { items, removed } = await allItems()
    return {
      dir,
      items: await Promise.all(items.map(listItem)),
      removed: removed.map(({ id, kind, title }) => ({ id, kind, title })),
    }
  }
  if (action === "get") {
    const item = await findItem(input?.id)
    if (item.source === "berth") return item
    return {
      ...item,
      file: `${dir}/${item.path}`,
      thumbUrl: item.thumb ? await thumbUrl(item.thumb) : null,
      prompt: (await fullText(item)) ?? undefined,
    }
  }
  if (action === "create") {
    const item = await findItem(input?.id)
    if (item.kind !== "template")
      throw new Error(`${item.id} is not a template`)
    const root = await projectRoot()
    await berth.fs.mkdir(`${root}/figures`)
    const path = await freePath(
      `${root}/figures`,
      slug(item.title),
      "excalidraw"
    )
    if (item.structure)
      await berth.fs.writeText(
        path,
        JSON.stringify(layout(item.structure), null, 2) + "\n"
      )
    else await berth.fs.copy(`${dir}/${item.path}`, path)
    return { path }
  }
  if (action === "exportShapes") {
    const content = String(input?.content ?? "")
    const data = JSON.parse(content)
    if (data?.type !== "excalidrawlib" || !Array.isArray(data.libraryItems))
      throw new Error("expected an Excalidraw library")
    const root = await projectRoot()
    await berth.fs.mkdir(`${root}/figures`)
    const stem = input?.name ? slug(input.name) : "library"
    const path = await freePath(`${root}/figures`, stem, "excalidrawlib")
    await berth.fs.writeText(path, content)
    return { path }
  }
  if (action === "add") {
    if (!input?.path) throw new Error("add needs path")
    return addFile(input)
  }
  if (action === "addImageData") {
    return addImageData(input)
  }
  if (action === "addText") {
    const title = String(input?.title ?? "").trim()
    const text = String(input?.text ?? "").trim()
    if (!title || !text) throw new Error("addText needs title and text")
    const kind = input.kind === "style" ? "style" : "prompt"
    const to = await freePath(
      `${dir}/user/${USER_DIRS[kind]}`,
      slug(title),
      "md"
    )
    await berth.fs.mkdir(to.slice(0, to.lastIndexOf("/")))
    await berth.fs.writeText(to, text + "\n")
    return addUserItem({
      kind,
      title,
      tags: input.tags,
      path: to.slice(dir.length + 1),
      excerpt: excerpt(text),
    })
  }
  if (action === "addPalette") {
    const title = String(input?.title ?? "").trim()
    const raw = Array.isArray(input?.colors)
      ? input.colors
      : String(input?.colors ?? "")
          .split(/[\s,，;；]+/)
          .filter(Boolean)
    if (
      !title ||
      !raw.length ||
      raw.length > 24 ||
      raw.some((color) => !/^#?(?:[\da-f]{3}|[\da-f]{6})$/i.test(String(color)))
    ) {
      throw new Error(
        "请填写配色名称和 1–24 个十六进制色值，如 #1864AB / Enter a title and 1–24 hex colors"
      )
    }
    const colors = [
      ...new Set(
        raw.map((color) => {
          const hex = String(color).replace(/^#/, "").toUpperCase()
          return `#${hex.length === 3 ? Array.from(hex, (digit) => digit.repeat(2)).join("") : hex}`
        })
      ),
    ]
    const to = await freePath(`${dir}/user/palettes`, slug(title), "md")
    await berth.fs.mkdir(to.slice(0, to.lastIndexOf("/")))
    await berth.fs.writeText(to, `${colors.join(", ")}\n`)
    return addUserItem({
      kind: "palette",
      title,
      colors,
      tags: input.tags,
      path: to.slice(dir.length + 1),
    })
  }
  if (action === "remove" || action === "restore") {
    await findItem(input?.id)
    const user = await readUser()
    const removed = new Set(user.removed)
    if (action === "remove") removed.add(input.id)
    else removed.delete(input.id)
    user.removed = [...removed]
    await writeUser(user)
    return { id: input.id, removed: action === "remove" }
  }
  throw new Error(
    `unknown action ${action}; use list, get, create, add, addImageData, addText, addPalette, remove or restore`
  )
}
